import { isProxy, isReactive, isRef, ref, toRaw, watch, type Ref } from 'vue';
import { userData } from '@src/store/user-data';
import { companyStore } from '@src/infrastructure/prun-api/data/company';
import { onIpcMessage, postIpcMessage } from '@src/infrastructure/storage/api-key-gateway';
import config from '@src/infrastructure/shell/config';
import {
  generateMcpToken,
  isMcpConnectionStatus,
  type IpcMcpConfigMessage,
  type IpcMcpRequestMessage,
  type IpcMcpResponseMessage,
  type McpConnectionStatus,
} from './protocol';

export type { McpConnectionStatus } from './protocol';

export interface McpToolContext {
  allowWrite: boolean;
}

export interface McpToolDefinition {
  name: string;
  requiresWrite: boolean;
  handler: (params: Record<string, unknown>, ctx: McpToolContext) => Promise<unknown> | unknown;
}

export class McpBridgeError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'McpBridgeError';
  }
}

export interface McpBridge {
  registerTool(def: McpToolDefinition): void;
  registerTools(defs: McpToolDefinition[]): void;
  listRegisteredTools(): { name: string; requiresWrite: boolean }[];
  status: Ref<McpConnectionStatus>;
  lastError: Ref<string | undefined>;
  requestCount: Ref<number>;
  reconnect(): void;
  start(): void;
}

export interface McpBridgeDeps {
  getSettings: () => UserData.McpSettings;
  getCompany: () => { code?: string; name?: string } | undefined;
  getExtensionVersion: () => string;
  postMessage: (payload: Record<string, unknown>) => Promise<boolean>;
  onMessage: (handler: (data: Record<string, unknown>) => void) => () => void;
}

const MAX_SERIALIZE_DEPTH = 32;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function toJsonSafe(value: unknown): unknown {
  const visiting = new WeakSet<object>();

  const visit = (input: unknown, depth: number): unknown => {
    if (input === null || typeof input === 'string' || typeof input === 'boolean') {
      return input;
    }
    if (typeof input === 'number') {
      return Number.isFinite(input) ? input : null;
    }
    if (typeof input === 'bigint') {
      return input.toString();
    }
    if (input === undefined || typeof input === 'function' || typeof input === 'symbol') {
      return undefined;
    }
    if (isRef(input)) {
      return visit(input.value, depth);
    }
    if (typeof input !== 'object') {
      return undefined;
    }

    const raw = isReactive(input) || isProxy(input) ? toRaw(input) : input;
    if (raw instanceof Date) {
      return Number.isNaN(raw.getTime()) ? null : raw.toISOString();
    }
    if (depth >= MAX_SERIALIZE_DEPTH) {
      return '[MaxDepth]';
    }
    if (visiting.has(raw)) {
      return '[Circular]';
    }

    visiting.add(raw);
    try {
      if (Array.isArray(raw)) {
        const result: unknown[] = [];
        for (const item of raw) {
          const converted = visit(item, depth + 1);
          result.push(converted === undefined ? null : converted);
        }
        return result;
      }
      if (raw instanceof Set) {
        const result: unknown[] = [];
        for (const item of raw) {
          const converted = visit(item, depth + 1);
          result.push(converted === undefined ? null : converted);
        }
        return result;
      }
      if (raw instanceof Map) {
        const result: Record<string, unknown> = {};
        for (const [k, v] of raw.entries()) {
          const converted = visit(v, depth + 1);
          if (converted !== undefined) {
            result[String(k)] = converted;
          }
        }
        return result;
      }
      const record = raw as Record<string, unknown>;
      const result: Record<string, unknown> = {};
      for (const key of Object.keys(record)) {
        const converted = visit(record[key], depth + 1);
        if (converted !== undefined) {
          result[key] = converted;
        }
      }
      return result;
    } finally {
      visiting.delete(raw);
    }
  };

  return visit(value, 0);
}

export function createMcpBridge(deps: McpBridgeDeps): McpBridge & {
  handleRequest: (req: IpcMcpRequestMessage) => Promise<IpcMcpResponseMessage>;
} {
  const tools = new Map<string, McpToolDefinition>();
  const status = ref<McpConnectionStatus>('disabled');
  const lastError = ref<string | undefined>(undefined);
  const requestCount = ref(0);

  let started = false;
  let hasSentConfig = false;

  const registerTool = (def: McpToolDefinition) => {
    tools.set(def.name, def);
  };

  const registerTools = (defs: McpToolDefinition[]) => {
    for (const def of defs) {
      tools.set(def.name, def);
    }
  };

  const listRegisteredTools = () => {
    const list: { name: string; requiresWrite: boolean }[] = [];
    for (const tool of tools.values()) {
      list.push({ name: tool.name, requiresWrite: tool.requiresWrite });
    }
    return list;
  };

  const handleRequest = async (req: IpcMcpRequestMessage): Promise<IpcMcpResponseMessage> => {
    requestCount.value += 1;
    const tool = tools.get(req.method);
    if (tool === undefined) {
      return {
        type: 'rp-mcp-response',
        id: req.id,
        ok: false,
        error: {
          code: 'UNKNOWN_METHOD',
          message: `Unknown MCP method: ${req.method}`,
        },
      };
    }

    const allowWrite = deps.getSettings().allowWrite === true;
    if (tool.requiresWrite && !allowWrite) {
      return {
        type: 'rp-mcp-response',
        id: req.id,
        ok: false,
        error: {
          code: 'WRITE_DISABLED',
          message: 'MCP 写操作未启用，请在 XIT SET -> MCP 中手动开启',
        },
      };
    }

    try {
      const rawResult = await tool.handler(req.params ?? {}, { allowWrite });
      const safeResult = toJsonSafe(rawResult);
      return {
        type: 'rp-mcp-response',
        id: req.id,
        ok: true,
        result: safeResult === undefined ? null : safeResult,
      };
    } catch (error) {
      if (error instanceof McpBridgeError) {
        const safeDetails = error.details !== undefined ? toJsonSafe(error.details) : undefined;
        return {
          type: 'rp-mcp-response',
          id: req.id,
          ok: false,
          error: {
            code: error.code,
            message: error.message,
            ...(safeDetails !== undefined ? { details: safeDetails } : {}),
          },
        };
      }
      const message = error instanceof Error ? error.message : String(error);
      return {
        type: 'rp-mcp-response',
        id: req.id,
        ok: false,
        error: {
          code: 'INTERNAL_ERROR',
          message,
        },
      };
    }
  };

  const buildConfigMessage = (): IpcMcpConfigMessage => {
    const mcp = deps.getSettings();
    const company = deps.getCompany();
    return {
      type: 'rp-mcp-config',
      enabled: mcp.enabled === true,
      port: mcp.port,
      token: mcp.token,
      extensionVersion: deps.getExtensionVersion(),
      companyCode: company?.code,
      companyName: company?.name,
      allowWrite: mcp.allowWrite === true,
    };
  };

  const pushConfig = async () => {
    const payload = buildConfigMessage();
    if (!payload.enabled && !hasSentConfig) {
      status.value = 'disabled';
      lastError.value = undefined;
      return;
    }
    const sent = await deps.postMessage(payload as unknown as Record<string, unknown>);
    if (sent) {
      hasSentConfig = true;
      return;
    }
    if (payload.enabled) {
      status.value = 'disconnected';
      lastError.value = '扩展 IPC 通道未就绪，请刷新页面重试';
    }
  };

  const onHostMessage = (data: Record<string, unknown>) => {
    const type = data.type;
    if (type === 'rp-mcp-status') {
      if (isMcpConnectionStatus(data.status)) {
        status.value = data.status;
        lastError.value =
          typeof data.error === 'string' && data.error.length > 0 ? data.error : undefined;
      }
      return;
    }
    if (type === 'rp-mcp-request') {
      const id = data.id;
      const method = data.method;
      if (typeof id !== 'string' || typeof method !== 'string') {
        return;
      }
      const params = isPlainRecord(data.params) ? data.params : undefined;
      void (async () => {
        const response = await handleRequest({
          type: 'rp-mcp-request',
          id,
          method,
          params,
        });
        await deps.postMessage(response as unknown as Record<string, unknown>);
      })();
    }
  };

  const start = () => {
    if (started) {
      return;
    }
    started = true;

    const settings = deps.getSettings();
    if (typeof settings.token !== 'string' || settings.token.length === 0) {
      settings.token = generateMcpToken();
    }

    deps.onMessage(onHostMessage);

    watch(
      () => {
        const mcp = deps.getSettings();
        const company = deps.getCompany();
        return [
          mcp.enabled,
          mcp.allowWrite,
          mcp.port,
          mcp.token,
          company?.code,
          company?.name,
        ] as const;
      },
      () => {
        void pushConfig();
      },
      { immediate: true },
    );
  };

  const reconnect = () => {
    const mcp = deps.getSettings();
    if (!mcp.enabled) {
      return;
    }
    if (!hasSentConfig) {
      void pushConfig();
      return;
    }
    void deps.postMessage({ type: 'rp-mcp-reconnect' });
  };

  return {
    registerTool,
    registerTools,
    listRegisteredTools,
    status,
    lastError,
    requestCount,
    reconnect,
    start,
    handleRequest,
  };
}

const defaultBridge = createMcpBridge({
  getSettings: () => userData.settings.mcp,
  getCompany: () => {
    const company = companyStore.value;
    if (company === undefined) {
      return undefined;
    }
    return { code: company.code, name: company.name };
  },
  getExtensionVersion: () => config.version,
  postMessage: postIpcMessage,
  onMessage: onIpcMessage,
});

export const mcpBridge: McpBridge = {
  registerTool: defaultBridge.registerTool,
  registerTools: defaultBridge.registerTools,
  listRegisteredTools: defaultBridge.listRegisteredTools,
  status: defaultBridge.status,
  lastError: defaultBridge.lastError,
  requestCount: defaultBridge.requestCount,
  reconnect: defaultBridge.reconnect,
  start: defaultBridge.start,
};
