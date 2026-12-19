import { afterEach, describe, expect, it, vi } from 'vitest';
import { reactive, ref } from 'vue';

vi.mock('@src/infrastructure/shell/config', () => ({
  default: { version: '26.12.15-test' },
  consumeIpcNonce: () => '',
}));

vi.mock('@src/infrastructure/storage/api-key-gateway', () => ({
  postIpcMessage: vi.fn(async () => true),
  onIpcMessage: vi.fn(() => () => {}),
}));

import { createMcpBridge, McpBridgeError, toJsonSafe } from './bridge';
import { createMcpWsRelay } from './ws-relay';
import {
  MCP_AUTH_CLIENT_PREFIX,
  MCP_AUTH_SERVER_PREFIX,
  MCP_PROTOCOL_VERSION,
  MCP_WS_AUTH_FAILED_CLOSE_CODE,
  MCP_WS_UNSUPPORTED_PROTOCOL_CLOSE_CODE,
  type IpcMcpRequestMessage,
} from './protocol';
import { computeIpcAuthProof } from '@src/infrastructure/storage/ipc-auth';
import { migrateUserData } from '@src/store/user-data-migrations';

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  closed = false;
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;

  constructor(public readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.closed = true;
    this.readyState = 3;
  }

  emitOpen() {
    this.readyState = 1;
    this.onopen?.({} as Event);
  }

  emitMessage(payload: unknown) {
    this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
  }

  emitClose(code: number, reason = '') {
    this.readyState = 3;
    this.onclose?.({ code, reason } as CloseEvent);
  }
}

describe('createMcpBridge', () => {
  function createHarness(overrides?: Partial<UserData.McpSettings>) {
    const settings = reactive<UserData.McpSettings>({
      enabled: false,
      allowWrite: false,
      port: 24785,
      token: '0123456789abcdef0123456789abcdef',
      ...overrides,
    });
    const company = ref<{ code?: string; name?: string } | undefined>({
      code: 'TEST',
      name: 'Test Corp',
    });
    const posted: Record<string, unknown>[] = [];
    const handlers = new Set<(data: Record<string, unknown>) => void>();

    const bridge = createMcpBridge({
      getSettings: () => settings,
      getCompany: () => company.value,
      getExtensionVersion: () => '26.12.15',
      postMessage: async payload => {
        posted.push(payload);
        return true;
      },
      onMessage: handler => {
        handlers.add(handler);
        return () => {
          handlers.delete(handler);
        };
      },
    });

    const emitHost = (data: Record<string, unknown>) => {
      for (const handler of handlers) {
        handler(data);
      }
    };

    return { bridge, settings, company, posted, emitHost };
  }

  it('dispatches registered read-only tools and increments requestCount', async () => {
    const { bridge } = createHarness();
    const handler = vi.fn(
      async (params: Record<string, unknown>, ctx: { allowWrite: boolean }) => ({
        echo: params.value,
        writeFlag: ctx.allowWrite,
      }),
    );
    bridge.registerTool({ name: 'prun_echo', requiresWrite: false, handler });

    expect(bridge.listRegisteredTools()).toEqual([{ name: 'prun_echo', requiresWrite: false }]);

    const response = await bridge.handleRequest({
      type: 'rp-mcp-request',
      id: 'req-1',
      method: 'prun_echo',
      params: { value: 42 },
    });

    expect(handler).toHaveBeenCalledWith({ value: 42 }, { allowWrite: false });
    expect(bridge.requestCount.value).toBe(1);
    expect(response).toEqual({
      type: 'rp-mcp-response',
      id: 'req-1',
      ok: true,
      result: { echo: 42, writeFlag: false },
    });
  });

  it('returns UNKNOWN_METHOD when tool is not registered', async () => {
    const { bridge } = createHarness();

    const response = await bridge.handleRequest({
      type: 'rp-mcp-request',
      id: 'req-2',
      method: 'prun_nonexistent',
    });

    expect(bridge.requestCount.value).toBe(1);
    expect(response.ok).toBe(false);
    expect(response.error?.code).toBe('UNKNOWN_METHOD');
    expect(response.error?.message).toContain('prun_nonexistent');
  });

  it('blocks requiresWrite tools with WRITE_DISABLED when allowWrite is false', async () => {
    const { bridge, settings } = createHarness({ allowWrite: false });
    const handler = vi.fn(() => ({ mutated: true }));
    bridge.registerTools([{ name: 'prun_mutate', requiresWrite: true, handler }]);

    const blocked = await bridge.handleRequest({
      type: 'rp-mcp-request',
      id: 'req-3',
      method: 'prun_mutate',
    });

    expect(handler).not.toHaveBeenCalled();
    expect(blocked).toEqual({
      type: 'rp-mcp-response',
      id: 'req-3',
      ok: false,
      error: {
        code: 'WRITE_DISABLED',
        message: 'MCP 写操作未启用，请在 XIT SET -> MCP 中手动开启',
      },
    });

    settings.allowWrite = true;
    const allowed = await bridge.handleRequest({
      type: 'rp-mcp-request',
      id: 'req-4',
      method: 'prun_mutate',
    });

    expect(handler).toHaveBeenCalledTimes(1);
    expect(allowed).toEqual({
      type: 'rp-mcp-response',
      id: 'req-4',
      ok: true,
      result: { mutated: true },
    });
  });

  it('preserves McpBridgeError code, message, and details', async () => {
    const { bridge } = createHarness();
    bridge.registerTool({
      name: 'prun_bad_param',
      requiresWrite: false,
      handler: () => {
        throw new McpBridgeError('INVALID_PARAMS', 'Missing ticker', {
          field: 'ticker',
          nested: reactive({ bad: Number.NaN }),
        });
      },
    });

    const response = await bridge.handleRequest({
      type: 'rp-mcp-request',
      id: 'req-5',
      method: 'prun_bad_param',
    });

    expect(response).toEqual({
      type: 'rp-mcp-response',
      id: 'req-5',
      ok: false,
      error: {
        code: 'INVALID_PARAMS',
        message: 'Missing ticker',
        details: {
          field: 'ticker',
          nested: { bad: null },
        },
      },
    });
  });

  it('wraps generic Error as INTERNAL_ERROR', async () => {
    const { bridge } = createHarness();
    bridge.registerTool({
      name: 'prun_crash',
      requiresWrite: false,
      handler: () => {
        throw new Error('Unexpected store failure');
      },
    });

    const response = await bridge.handleRequest({
      type: 'rp-mcp-request',
      id: 'req-6',
      method: 'prun_crash',
    });

    expect(response).toEqual({
      type: 'rp-mcp-response',
      id: 'req-6',
      ok: false,
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Unexpected store failure',
      },
    });
  });

  it('handles start, status updates, incoming IPC requests, and reconnect', async () => {
    const { bridge, posted, emitHost } = createHarness({ enabled: true });
    bridge.registerTool({
      name: 'prun_ping',
      requiresWrite: false,
      handler: () => ({ pong: true }),
    });

    bridge.start();
    await Promise.resolve();

    expect(posted[0]).toMatchObject({
      type: 'rp-mcp-config',
      enabled: true,
      port: 24785,
      extensionVersion: '26.12.15',
      companyCode: 'TEST',
      companyName: 'Test Corp',
      allowWrite: false,
    });

    emitHost({ type: 'rp-mcp-status', status: 'connected' });
    expect(bridge.status.value).toBe('connected');
    expect(bridge.lastError.value).toBeUndefined();

    emitHost({ type: 'rp-mcp-status', status: 'auth_failed', error: 'Unauthorized' });
    expect(bridge.status.value).toBe('auth_failed');
    expect(bridge.lastError.value).toBe('Unauthorized');

    emitHost({ type: 'rp-mcp-request', id: 'ipc-1', method: 'prun_ping', params: {} });
    await vi.waitFor(() => {
      expect(posted.some(x => x.type === 'rp-mcp-response' && x.id === 'ipc-1')).toBe(true);
    });
    expect(posted.find(x => x.type === 'rp-mcp-response' && x.id === 'ipc-1')).toEqual({
      type: 'rp-mcp-response',
      id: 'ipc-1',
      ok: true,
      result: { pong: true },
    });

    bridge.reconnect();
    expect(posted[posted.length - 1]).toEqual({ type: 'rp-mcp-reconnect' });
  });

  it('re-sends rp-mcp-config on reconnect when initial config delivery failed', async () => {
    const settings = reactive<UserData.McpSettings>({
      enabled: true,
      allowWrite: false,
      port: 24785,
      token: '0123456789abcdef0123456789abcdef',
    });
    const posted: Record<string, unknown>[] = [];
    let allowSend = false;

    const bridge = createMcpBridge({
      getSettings: () => settings,
      getCompany: () => ({ code: 'TEST', name: 'Test Corp' }),
      getExtensionVersion: () => '26.12.15',
      postMessage: async payload => {
        posted.push(payload);
        return allowSend;
      },
      onMessage: () => () => {},
    });

    bridge.start();
    await Promise.resolve();

    expect(posted).toHaveLength(1);
    expect(posted[0].type).toBe('rp-mcp-config');
    expect(bridge.status.value).toBe('disconnected');
    expect(bridge.lastError.value).toBe('扩展 IPC 通道未就绪，请刷新页面重试');

    allowSend = true;
    bridge.reconnect();
    await Promise.resolve();

    expect(posted).toHaveLength(2);
    expect(posted[1].type).toBe('rp-mcp-config');

    bridge.reconnect();
    await Promise.resolve();

    expect(posted).toHaveLength(3);
    expect(posted[2]).toEqual({ type: 'rp-mcp-reconnect' });
  });

  it('sanitizes reactive proxies, circular references, and non-finite numbers', () => {
    const circular: Record<string, unknown> = { ok: true };
    circular.self = circular;
    const state = reactive({
      count: 3,
      badNum: Number.POSITIVE_INFINITY,
      nestedRef: ref('hello'),
      circular,
    });

    expect(toJsonSafe(state)).toEqual({
      count: 3,
      badNum: null,
      nestedRef: 'hello',
      circular: { ok: true, self: '[Circular]' },
    });
  });
});

describe('createMcpWsRelay', () => {
  afterEach(() => {
    FakeWebSocket.instances = [];
    vi.useRealTimers();
  });

  it('completes mutual HMAC hello handshake, forwards requests/responses, sends state_update and pings', async () => {
    vi.useFakeTimers();
    const statuses: { status: string; error?: string }[] = [];
    const requests: IpcMcpRequestMessage[] = [];

    const relay = createMcpWsRelay(
      {
        onStatus: (status, error) => statuses.push({ status, error }),
        onRequest: req => requests.push(req),
      },
      { createWebSocket: url => new FakeWebSocket(url) as unknown as WebSocket },
    );

    relay.updateConfig({
      enabled: true,
      port: 24785,
      token: 'secret-token',
      extensionVersion: '26.12.15',
      companyCode: 'ABC',
      companyName: 'Alpha Corp',
      allowWrite: false,
    });

    expect(FakeWebSocket.instances).toHaveLength(1);
    const ws = FakeWebSocket.instances[0];
    expect(ws.url).toBe('ws://127.0.0.1:24785');
    expect(statuses[statuses.length - 1]).toEqual({ status: 'connecting', error: undefined });

    ws.emitOpen();
    expect(ws.sent).toHaveLength(0);

    const serverNonce = 'fedcba9876543210fedcba9876543210';
    ws.emitMessage({ type: 'challenge', protocolVersion: MCP_PROTOCOL_VERSION, serverNonce });
    await vi.waitFor(() => {
      expect(ws.sent).toHaveLength(1);
    });
    const hello = JSON.parse(ws.sent[0]) as Record<string, unknown>;
    expect(hello.type).toBe('hello');
    expect(hello.protocolVersion).toBe(MCP_PROTOCOL_VERSION);
    expect(hello.role).toBe('extension');
    expect('token' in hello).toBe(false);
    expect(typeof hello.clientNonce).toBe('string');
    const clientNonce = hello.clientNonce as string;
    const proofInput = `extension:${serverNonce}:${clientNonce}`;
    const expectedClientProof = await computeIpcAuthProof(
      'secret-token',
      `${MCP_AUTH_CLIENT_PREFIX}${proofInput}`,
    );
    expect(hello.clientProof).toBe(expectedClientProof);
    expect(hello.extensionVersion).toBe('26.12.15');
    expect(hello.companyCode).toBe('ABC');
    expect(hello.companyName).toBe('Alpha Corp');
    expect(hello.allowWrite).toBe(false);

    const validServerProof = await computeIpcAuthProof(
      'secret-token',
      `${MCP_AUTH_SERVER_PREFIX}${proofInput}`,
    );
    ws.emitMessage({
      type: 'hello_ack',
      ok: true,
      serverVersion: '0.1.0',
      serverProof: validServerProof,
    });
    expect(statuses[statuses.length - 1]).toEqual({ status: 'connected', error: undefined });

    // Sends state_update without reconnecting when allowWrite changes.
    relay.updateConfig({
      enabled: true,
      port: 24785,
      token: 'secret-token',
      extensionVersion: '26.12.15',
      companyCode: 'ABC',
      companyName: 'Alpha Corp',
      allowWrite: true,
    });
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(JSON.parse(ws.sent[1])).toEqual({
      type: 'state_update',
      companyCode: 'ABC',
      companyName: 'Alpha Corp',
      allowWrite: true,
    });

    // Forwards request and response.
    ws.emitMessage({ type: 'request', id: 'r1', method: 'prun_status', params: { x: 1 } });
    expect(requests).toEqual([
      { type: 'rp-mcp-request', id: 'r1', method: 'prun_status', params: { x: 1 } },
    ]);

    relay.sendResponse({ type: 'rp-mcp-response', id: 'r1', ok: true, result: { ok: true } });
    expect(JSON.parse(ws.sent[2])).toEqual({
      type: 'response',
      id: 'r1',
      ok: true,
      result: { ok: true },
    });

    // Sends periodic ping every 25s.
    vi.advanceTimersByTime(25_000);
    expect(JSON.parse(ws.sent[3])).toEqual({ type: 'ping' });

    relay.dispose();
  });

  it('rejects rogue server with invalid serverProof and refuses requests', async () => {
    vi.useFakeTimers();
    const statuses: { status: string; error?: string }[] = [];
    const requests: IpcMcpRequestMessage[] = [];

    const relay = createMcpWsRelay(
      {
        onStatus: (status, error) => statuses.push({ status, error }),
        onRequest: req => requests.push(req),
      },
      { createWebSocket: url => new FakeWebSocket(url) as unknown as WebSocket },
    );

    relay.updateConfig({
      enabled: true,
      port: 24785,
      token: 'secret-token',
      extensionVersion: '26.12.15',
      allowWrite: true,
    });

    const ws = FakeWebSocket.instances[0];
    ws.emitOpen();
    ws.emitMessage({
      type: 'challenge',
      protocolVersion: MCP_PROTOCOL_VERSION,
      serverNonce: '00112233445566778899aabbccddeeff',
    });
    await vi.waitFor(() => {
      expect(ws.sent).toHaveLength(1);
    });

    ws.emitMessage({
      type: 'hello_ack',
      ok: true,
      serverVersion: '0.1.0',
      serverProof: 'forged-server-proof',
    });
    expect(ws.closed).toBe(true);
    expect(statuses[statuses.length - 1]?.status).toBe('auth_failed');

    ws.emitMessage({ type: 'request', id: 'r-rogue', method: 'prun_status', params: {} });
    expect(requests).toHaveLength(0);

    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
    relay.dispose();
  });

  it('closes hung handshake after timeout and schedules reconnect', () => {
    vi.useFakeTimers();
    const statuses: { status: string; error?: string }[] = [];

    const relay = createMcpWsRelay(
      {
        onStatus: (status, error) => statuses.push({ status, error }),
        onRequest: () => {},
      },
      { createWebSocket: url => new FakeWebSocket(url) as unknown as WebSocket },
    );

    relay.updateConfig({
      enabled: true,
      port: 24785,
      token: 'secret-token',
      extensionVersion: '26.12.15',
      allowWrite: false,
    });

    const first = FakeWebSocket.instances[0];
    first.emitOpen();

    vi.advanceTimersByTime(9_999);
    expect(first.closed).toBe(false);
    expect(statuses[statuses.length - 1]?.status).toBe('connecting');

    vi.advanceTimersByTime(1);
    expect(first.closed).toBe(true);
    expect(statuses[statuses.length - 1]?.status).toBe('disconnected');

    vi.advanceTimersByTime(2_000);
    expect(FakeWebSocket.instances).toHaveLength(2);
    relay.dispose();
  });

  it('rejects a mismatched server protocol version on challenge without sending hello', () => {
    vi.useFakeTimers();
    const statuses: { status: string; error?: string }[] = [];

    const relay = createMcpWsRelay(
      {
        onStatus: (status, error) => statuses.push({ status, error }),
        onRequest: () => {},
      },
      { createWebSocket: url => new FakeWebSocket(url) as unknown as WebSocket },
    );

    relay.updateConfig({
      enabled: true,
      port: 24785,
      token: 'secret-token',
      extensionVersion: '26.12.15',
      allowWrite: false,
    });

    const first = FakeWebSocket.instances[0];
    first.emitOpen();
    first.emitMessage({
      type: 'challenge',
      protocolVersion: MCP_PROTOCOL_VERSION - 1,
      serverNonce: 'fedcba9876543210fedcba9876543210',
    });

    expect(first.sent).toHaveLength(0);
    expect(first.closed).toBe(true);
    expect(statuses[statuses.length - 1]?.status).toBe('disconnected');
    expect(statuses[statuses.length - 1]?.error).toContain('协议版本不匹配');

    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.instances).toHaveLength(1);

    relay.reconnect();
    expect(FakeWebSocket.instances).toHaveLength(2);
    relay.dispose();
  });

  it('stops auto-reconnect on close code 4002 until reconnect() is called', () => {
    vi.useFakeTimers();
    const statuses: { status: string; error?: string }[] = [];

    const relay = createMcpWsRelay(
      {
        onStatus: (status, error) => statuses.push({ status, error }),
        onRequest: () => {},
      },
      { createWebSocket: url => new FakeWebSocket(url) as unknown as WebSocket },
    );

    relay.updateConfig({
      enabled: true,
      port: 24785,
      token: 'secret-token',
      extensionVersion: '26.12.15',
      allowWrite: false,
    });

    const first = FakeWebSocket.instances[0];
    first.emitOpen();
    first.emitClose(MCP_WS_UNSUPPORTED_PROTOCOL_CLOSE_CODE, 'Unsupported protocol version');

    expect(statuses[statuses.length - 1]?.status).toBe('disconnected');
    expect(statuses[statuses.length - 1]?.error).toContain('协议版本不匹配');

    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.instances).toHaveLength(1);

    relay.reconnect();
    expect(FakeWebSocket.instances).toHaveLength(2);
    relay.dispose();
  });

  it('stops auto-reconnect on close code 4001 until reconnect() is called', () => {
    vi.useFakeTimers();
    const statuses: { status: string; error?: string }[] = [];

    const relay = createMcpWsRelay(
      {
        onStatus: (status, error) => statuses.push({ status, error }),
        onRequest: () => {},
      },
      { createWebSocket: url => new FakeWebSocket(url) as unknown as WebSocket },
    );

    relay.updateConfig({
      enabled: true,
      port: 24785,
      token: 'bad-token',
      extensionVersion: '26.12.15',
      allowWrite: false,
    });

    const first = FakeWebSocket.instances[0];
    first.emitOpen();
    first.emitClose(MCP_WS_AUTH_FAILED_CLOSE_CODE, 'Unauthorized');

    expect(statuses[statuses.length - 1]).toEqual({
      status: 'auth_failed',
      error: 'Unauthorized',
    });

    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.instances).toHaveLength(1);

    relay.reconnect();
    expect(FakeWebSocket.instances).toHaveLength(2);
    relay.dispose();
  });

  it('reconnects with exponential backoff on normal disconnect', () => {
    vi.useFakeTimers();
    const relay = createMcpWsRelay(
      {
        onStatus: () => {},
        onRequest: () => {},
      },
      { createWebSocket: url => new FakeWebSocket(url) as unknown as WebSocket },
    );

    relay.updateConfig({
      enabled: true,
      port: 24785,
      token: 'valid-token',
      extensionVersion: '26.12.15',
      allowWrite: false,
    });

    FakeWebSocket.instances[0].emitClose(1006);
    vi.advanceTimersByTime(1_999);
    expect(FakeWebSocket.instances).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeWebSocket.instances).toHaveLength(2);

    FakeWebSocket.instances[1].emitClose(1006);
    vi.advanceTimersByTime(3_999);
    expect(FakeWebSocket.instances).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(FakeWebSocket.instances).toHaveLength(3);

    relay.dispose();
  });
});

describe('MCP userData migration', () => {
  it('populates default settings.mcp with 32-char hex token for existing users', () => {
    const legacy = {
      settings: {
        disabled: [],
        sidebar: [],
      },
      balanceHistory: { v1: [], v2: [], v3: [] },
      migrations: ['10.03.2026 Checkpoint'],
    };

    const migrated = migrateUserData(legacy);

    expect(migrated.settings.mcp.enabled).toBe(false);
    expect(migrated.settings.mcp.allowWrite).toBe(false);
    expect(migrated.settings.mcp.port).toBe(24785);
    expect(migrated.settings.mcp.token).toMatch(/^[0-9a-f]{32}$/);
  });
});
