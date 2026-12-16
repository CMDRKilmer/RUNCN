import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import {
  ALLOWED_ORIGIN,
  BridgeRpcError,
  CLOSE_CODE_UNAUTHORIZED,
  CLOSE_CODE_UNSUPPORTED_PROTOCOL,
  DEFAULT_PORT,
  DEFAULT_RPC_TIMEOUT_MS,
  MCP_AUTH_CLIENT_PREFIX,
  MCP_AUTH_SERVER_PREFIX,
  parseExtensionMessage,
  parseServerMessage,
  PROTOCOL_VERSION,
  RPC_TIMEOUT_BUFFER_MS,
  SERVER_VERSION,
  type PeerRole,
  type RequestMessage,
  type ServerToPeerMessage,
} from './protocol.js';

const HANDSHAKE_TIMEOUT_MS = 10_000;
const CLIENT_RECONNECT_DELAY_MS = 1_000;

/**
 * - `host`: this process owns the WebSocket bridge and the extension connects to it.
 * - `client`: another MCP server instance already owns the bridge, so this process
 *   attaches to it and relays RPC calls through it.
 */
export type BridgeMode = 'host' | 'client';

export interface WsBridgeOptions {
  port?: number;
  token?: string;
  allowAnyOrigin?: boolean;
  defaultTimeoutMs?: number;
  handshakeTimeoutMs?: number;
  log?: (message: string) => void;
}

export interface BridgeConnectionState {
  connected: boolean;
  mode: BridgeMode;
  port: number;
  tokenConfigured: boolean;
  serverVersion: string;
  activeTabs: number;
  extensionVersion?: string;
  companyCode?: string;
  companyName?: string;
  allowWrite?: boolean;
  connectedAt?: number;
}

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
}

interface ClientSession {
  id: string;
  ws: WebSocket;
  authenticated: boolean;
  serverNonce?: string;
  role: PeerRole;
  extensionVersion?: string;
  companyCode?: string;
  companyName?: string;
  allowWrite: boolean;
  connectedAt: number;
  handshakeTimer?: NodeJS.Timeout;
  pending: Map<string, PendingRequest>;
}

interface RelayTarget {
  session: ClientSession;
  targetSession: ClientSession;
  requestId: string;
  method: string;
  timer: NodeJS.Timeout;
}

function isAddressInUse(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) {
    return false;
  }
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'EADDRINUSE';
}

export function computeMcpAuthProof(
  token: string,
  direction: 'client' | 'server',
  peerRole: PeerRole,
  serverNonce: string,
  clientNonce: string,
): string {
  const prefix = direction === 'client' ? MCP_AUTH_CLIENT_PREFIX : MCP_AUTH_SERVER_PREFIX;
  return crypto
    .createHmac('sha256', token)
    .update(`${prefix}${peerRole}:${serverNonce}:${clientNonce}`)
    .digest('base64');
}

export function timingSafeTokenEqual(actual: string, expected: string): boolean {
  const actualBuf = Buffer.from(actual, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (expectedBuf.length === 0 || actualBuf.length === 0) {
    return false;
  }
  if (actualBuf.length !== expectedBuf.length) {
    // Perform a constant-time dummy compare before returning false.
    crypto.timingSafeEqual(expectedBuf, expectedBuf);
    return false;
  }
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

export function computeRpcTimeoutMs(
  params: Record<string, unknown> | undefined,
  defaultTimeoutMs = DEFAULT_RPC_TIMEOUT_MS,
): number {
  const requested = params?.timeoutMs;
  if (typeof requested === 'number' && Number.isFinite(requested) && requested > 0) {
    return Math.max(defaultTimeoutMs, requested + RPC_TIMEOUT_BUFFER_MS);
  }
  return defaultTimeoutMs;
}

export class WsBridge {
  private readonly requestedPort: number;
  private boundPort: number;
  private readonly token: string;
  private readonly allowAnyOrigin: boolean;
  private readonly defaultTimeoutMs: number;
  private readonly handshakeTimeoutMs: number;
  private readonly log: (message: string) => void;

  private readonly httpServer: http.Server;
  private readonly wss: WebSocketServer;
  private readonly sessions = new Set<ClientSession>();
  private readonly authenticatedOrder: ClientSession[] = [];
  private activeSession: ClientSession | undefined;
  private started = false;
  private closed = false;

  private mode: BridgeMode = 'host';
  private clientSocket: WebSocket | undefined;
  private clientReady = false;
  private clientPending = new Map<string, PendingRequest>();
  private clientReconnectTimer: NodeJS.Timeout | undefined;
  private readonly relayTargets = new Map<string, RelayTarget>();
  private remoteExtensionVersion: string | undefined;
  private remoteCompanyCode: string | undefined;
  private remoteCompanyName: string | undefined;
  private remoteAllowWrite = false;
  private remoteActiveTabs: number | undefined;

  constructor(options: WsBridgeOptions = {}) {
    this.requestedPort = options.port ?? DEFAULT_PORT;
    this.boundPort = this.requestedPort;
    this.token = (options.token ?? '').trim();
    this.allowAnyOrigin = options.allowAnyOrigin ?? false;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS;
    this.log = options.log ?? (msg => console.error(`[refined-prun-mcp] ${msg}`));

    this.httpServer = http.createServer((_req, res) => {
      res.writeHead(426, { 'Content-Type': 'text/plain' });
      res.end('Upgrade Required: Refined PrUn MCP WebSocket bridge');
    });

    this.wss = new WebSocketServer({ noServer: true });

    this.httpServer.on('upgrade', (req, socket, head) => {
      if (!this.allowAnyOrigin && req.headers.origin !== ALLOWED_ORIGIN) {
        const originDesc = req.headers.origin ?? '<missing>';
        this.log(`Rejected WebSocket upgrade from disallowed origin: ${originDesc}`);
        socket.write(
          'HTTP/1.1 403 Forbidden\r\n' +
            'Connection: close\r\n' +
            'Content-Type: text/plain\r\n' +
            'Content-Length: 16\r\n' +
            '\r\n' +
            'Forbidden origin',
        );
        socket.destroy();
        return;
      }

      this.wss.handleUpgrade(req, socket, head, ws => {
        this.wss.emit('connection', ws, req);
      });
    });

    this.wss.on('connection', ws => {
      this.handleConnection(ws);
    });
  }

  async start(): Promise<void> {
    if (this.started) {
      return;
    }

    if (this.token.length === 0) {
      this.log(
        'WARNING: RPRUN_MCP_TOKEN is missing or empty. All extension connections will be rejected with close code 4001. ' +
          'Copy your token from XIT SET -> MCP in Prosperous Universe and set RPRUN_MCP_TOKEN in your MCP server env.',
      );
    }

    try {
      await this.listen();
    } catch (err) {
      if (!isAddressInUse(err)) {
        throw err;
      }
      // Another MCP server instance already owns the bridge. Attach to it as a
      // client instead of dying, so several instances can coexist.
      this.log(
        `Port ${this.requestedPort} is already in use; attaching to the running bridge as a client.`,
      );
      this.mode = 'client';
      await this.connectAsClient();
    }

    this.started = true;
  }

  private listen(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        this.httpServer.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        this.httpServer.off('error', onError);
        const addr = this.httpServer.address();
        if (addr !== null && typeof addr !== 'string') {
          this.boundPort = (addr as AddressInfo).port;
        }
        this.mode = 'host';
        this.log(`WebSocket bridge listening on ws://127.0.0.1:${this.boundPort}`);
        resolve();
      };

      this.httpServer.once('error', onError);
      this.httpServer.once('listening', onListening);
      this.httpServer.listen(this.requestedPort, '127.0.0.1');
    });
  }

  private connectAsClient(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${this.requestedPort}`, {
        origin: ALLOWED_ORIGIN,
      });
      this.clientSocket = socket;

      let settled = false;
      const clientNonce = crypto.randomBytes(32).toString('hex');
      let expectedServerProof: string | undefined;
      let challengeHandled = false;
      const handshakeTimer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        socket.terminate();
        reject(new Error(`Timed out attaching to the bridge on port ${this.requestedPort}.`));
      }, this.handshakeTimeoutMs);

      socket.on('message', raw => {
        try {
          this.handleClientMessage(
            raw.toString('utf8'),
            serverNonce => {
              if (challengeHandled) {
                return;
              }
              challengeHandled = true;
              expectedServerProof = computeMcpAuthProof(
                this.token,
                'server',
                'client',
                serverNonce,
                clientNonce,
              );
              const clientProof = computeMcpAuthProof(
                this.token,
                'client',
                'client',
                serverNonce,
                clientNonce,
              );
              socket.send(
                JSON.stringify({
                  type: 'hello',
                  protocolVersion: PROTOCOL_VERSION,
                  role: 'client',
                  clientNonce,
                  clientProof,
                  extensionVersion: `mcp-client/${SERVER_VERSION}`,
                  allowWrite: false,
                }),
              );
            },
            () => expectedServerProof,
            () => {
              if (!settled) {
                settled = true;
                clearTimeout(handshakeTimer);
                resolve();
              }
            },
            err => {
              if (!settled) {
                settled = true;
                clearTimeout(handshakeTimer);
                socket.terminate();
                reject(err);
              }
            },
          );
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          this.log(`Failed to process client bridge message: ${message}`);
        }
      });

      socket.on('error', err => {
        if (!settled) {
          settled = true;
          clearTimeout(handshakeTimer);
          reject(err);
          return;
        }
        this.log(`Bridge client socket error: ${err.message}`);
      });

      socket.on('close', () => {
        this.clientReady = false;
        this.clientSocket = undefined;
        this.rejectClientPending('DISCONNECTED', 'Bridge client disconnected.');
        if (!settled) {
          settled = true;
          clearTimeout(handshakeTimer);
          reject(new Error('Bridge client disconnected during handshake.'));
          return;
        }
        this.scheduleRecovery();
      });
    });
  }

  private handleClientMessage(
    raw: string,
    onChallenge: (serverNonce: string) => void,
    getExpectedServerProof: () => string | undefined,
    onHandshakeAck: () => void,
    onHandshakeFail: (error: Error) => void,
  ): void {
    const msg = parseServerMessage(raw);
    if (msg === undefined) {
      return;
    }

    if (msg.type === 'challenge') {
      onChallenge(msg.serverNonce);
      return;
    }

    if (msg.type === 'hello_ack') {
      const expectedServerProof = getExpectedServerProof();
      if (
        expectedServerProof === undefined ||
        !timingSafeTokenEqual(msg.serverProof, expectedServerProof)
      ) {
        this.log('Rejected bridge host: server authentication proof mismatch.');
        onHandshakeFail(new Error('Bridge host authentication failed (invalid server proof).'));
        return;
      }
      this.clientReady = true;
      this.log(`Attached to the running bridge on ws://127.0.0.1:${this.boundPort}`);
      onHandshakeAck();
      return;
    }

    if (msg.type === 'pong') {
      return;
    }

    if (msg.type === 'state_update') {
      this.remoteCompanyCode = msg.companyCode;
      this.remoteCompanyName = msg.companyName;
      this.remoteAllowWrite = msg.allowWrite;
      this.remoteExtensionVersion = msg.extensionVersion;
      this.remoteActiveTabs = msg.activeTabs;
      return;
    }

    if (msg.type === 'response') {
      const pending = this.clientPending.get(msg.id);
      if (pending === undefined) {
        return;
      }
      clearTimeout(pending.timer);
      this.clientPending.delete(msg.id);
      if (msg.ok) {
        pending.resolve(msg.result);
      } else {
        pending.reject(new BridgeRpcError(msg.error.code, msg.error.message, msg.error.details));
      }
    }
  }

  private rejectClientPending(code: string, reason: string): void {
    for (const pending of this.clientPending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new BridgeRpcError(code, reason));
    }
    this.clientPending.clear();
  }

  /**
   * Recovers the bridge after the peer instance goes away: try to become the
   * host again, otherwise keep retrying the client connection.
   */
  private scheduleRecovery(): void {
    if (this.closed || this.clientReconnectTimer !== undefined) {
      return;
    }

    this.clientReconnectTimer = setTimeout(() => {
      this.clientReconnectTimer = undefined;
      if (this.closed) {
        return;
      }

      void (async () => {
        try {
          await this.listen();
          this.mode = 'host';
          this.log('Took over the WebSocket bridge port.');
        } catch (err) {
          if (!isAddressInUse(err)) {
            this.log(`Failed to recover the bridge: ${(err as Error).message}`);
            this.scheduleRecovery();
            return;
          }
          try {
            this.mode = 'client';
            await this.connectAsClient();
          } catch {
            this.scheduleRecovery();
          }
        }
      })();
    }, CLIENT_RECONNECT_DELAY_MS);
  }

  getPort(): number {
    return this.boundPort;
  }

  isTokenConfigured(): boolean {
    return this.token.length > 0;
  }

  isConnected(): boolean {
    if (this.mode === 'client') {
      return (
        this.clientReady &&
        this.clientSocket !== undefined &&
        this.clientSocket.readyState === WebSocket.OPEN
      );
    }
    return (
      this.activeSession !== undefined &&
      this.activeSession.authenticated &&
      this.activeSession.ws.readyState === WebSocket.OPEN
    );
  }

  getConnectionState(): BridgeConnectionState {
    if (this.mode === 'client') {
      return {
        connected: this.isConnected(),
        mode: 'client',
        port: this.boundPort,
        tokenConfigured: this.token.length > 0,
        serverVersion: SERVER_VERSION,
        activeTabs: this.remoteActiveTabs ?? 0,
        ...(this.remoteExtensionVersion !== undefined
          ? { extensionVersion: this.remoteExtensionVersion }
          : {}),
        ...(this.remoteCompanyCode !== undefined
          ? {
              companyCode: this.remoteCompanyCode,
              companyName: this.remoteCompanyName,
              allowWrite: this.remoteAllowWrite,
            }
          : {}),
      };
    }

    const active = this.isConnected() ? this.activeSession : undefined;
    return {
      connected: active !== undefined,
      mode: 'host',
      port: this.boundPort,
      tokenConfigured: this.token.length > 0,
      serverVersion: SERVER_VERSION,
      activeTabs: this.authenticatedOrder.length,
      ...(active !== undefined
        ? {
            extensionVersion: active.extensionVersion,
            companyCode: active.companyCode,
            companyName: active.companyName,
            allowWrite: active.allowWrite,
            connectedAt: active.connectedAt,
          }
        : {}),
    };
  }

  async call(method: string, params?: Record<string, unknown>): Promise<unknown> {
    if (this.mode === 'client') {
      return await this.callViaClient(method, params);
    }

    const session = this.activeSession;
    if (
      session === undefined ||
      !session.authenticated ||
      session.ws.readyState !== WebSocket.OPEN
    ) {
      throw new BridgeRpcError(
        'NOT_CONNECTED',
        `Refined PrUn extension is not connected on ws://127.0.0.1:${this.boundPort}. ` +
          'Open Prosperous Universe, enable MCP bridge in XIT SET -> MCP, and check RPRUN_MCP_TOKEN.',
      );
    }

    const id = crypto.randomUUID();
    const timeoutMs = computeRpcTimeoutMs(params, this.defaultTimeoutMs);
    const request: RequestMessage = {
      type: 'request',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };

    return await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        session.pending.delete(id);
        reject(
          new BridgeRpcError('TIMEOUT', `RPC request "${method}" timed out after ${timeoutMs}ms.`),
        );
      }, timeoutMs);

      session.pending.set(id, {
        method,
        resolve,
        reject,
        timer,
      });

      try {
        this.send(session.ws, request);
      } catch (err) {
        clearTimeout(timer);
        session.pending.delete(id);
        const message = err instanceof Error ? err.message : String(err);
        reject(new BridgeRpcError('SEND_FAILED', `Failed to send RPC "${method}": ${message}`));
      }
    });
  }

  /**
   * Sends an RPC call through the bridge host, which forwards it to the extension.
   */
  private callViaClient(method: string, params?: Record<string, unknown>): Promise<unknown> {
    const socket = this.clientSocket;
    if (!this.clientReady || socket === undefined || socket.readyState !== WebSocket.OPEN) {
      throw new BridgeRpcError(
        'NOT_CONNECTED',
        `Refined PrUn extension is not connected on ws://127.0.0.1:${this.boundPort}. ` +
          'Open Prosperous Universe, enable MCP bridge in XIT SET -> MCP, and check RPRUN_MCP_TOKEN.',
      );
    }

    const id = crypto.randomUUID();
    const timeoutMs = computeRpcTimeoutMs(params, this.defaultTimeoutMs);
    const request: RequestMessage = {
      type: 'request',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };

    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.clientPending.delete(id);
        reject(
          new BridgeRpcError('TIMEOUT', `RPC request "${method}" timed out after ${timeoutMs}ms.`),
        );
      }, timeoutMs);

      this.clientPending.set(id, { method, resolve, reject, timer });

      try {
        socket.send(JSON.stringify(request));
      } catch (err) {
        clearTimeout(timer);
        this.clientPending.delete(id);
        const message = err instanceof Error ? err.message : String(err);
        reject(new BridgeRpcError('SEND_FAILED', `Failed to send RPC "${method}": ${message}`));
      }
    });
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;

    if (this.clientReconnectTimer !== undefined) {
      clearTimeout(this.clientReconnectTimer);
      this.clientReconnectTimer = undefined;
    }

    this.rejectClientPending('DISCONNECTED', 'MCP server shutting down.');

    for (const session of Array.from(this.sessions)) {
      this.cleanupSession(session, 'MCP server shutting down.');
      try {
        session.ws.terminate();
      } catch {
        // Ignore socket termination errors during shutdown.
      }
    }

    for (const relay of this.relayTargets.values()) {
      clearTimeout(relay.timer);
    }
    this.relayTargets.clear();

    if (this.clientSocket !== undefined) {
      try {
        this.clientSocket.terminate();
      } catch {
        // Ignore socket termination errors during shutdown.
      }
      this.clientSocket = undefined;
    }

    if (this.mode === 'client') {
      // This process never owned the listening socket.
      this.wss.close(() => undefined);
      return;
    }

    await new Promise<void>(resolve => {
      this.wss.close(() => {
        if (!this.started) {
          resolve();
          return;
        }
        this.httpServer.close(() => resolve());
      });
    });
  }

  private handleConnection(ws: WebSocket): void {
    if (this.token.length === 0) {
      ws.close(CLOSE_CODE_UNAUTHORIZED, 'Unauthorized');
      return;
    }

    const serverNonce = crypto.randomBytes(32).toString('hex');
    const session: ClientSession = {
      id: crypto.randomUUID(),
      ws,
      authenticated: false,
      serverNonce,
      role: 'extension',
      allowWrite: false,
      connectedAt: Date.now(),
      pending: new Map(),
    };
    this.sessions.add(session);

    session.handshakeTimer = setTimeout(() => {
      if (!session.authenticated) {
        this.log('Closing extension socket: hello handshake timed out.');
        ws.close(CLOSE_CODE_UNAUTHORIZED, 'Unauthorized');
      }
    }, this.handshakeTimeoutMs);

    try {
      this.send(ws, {
        type: 'challenge',
        protocolVersion: PROTOCOL_VERSION,
        serverNonce,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.log(`Failed to send handshake challenge on session ${session.id}: ${message}`);
      this.cleanupSession(session, 'Failed to send handshake challenge.');
      return;
    }

    ws.on('message', data => {
      const raw = typeof data === 'string' ? data : data.toString('utf8');
      try {
        this.handleMessage(session, raw);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.log(`Failed to process message on session ${session.id}: ${message}`);
      }
    });

    ws.on('close', () => {
      this.cleanupSession(
        session,
        'Refined PrUn extension disconnected while request was in flight.',
      );
    });

    ws.on('error', err => {
      this.log(`WebSocket error on session ${session.id}: ${err.message}`);
      this.cleanupSession(session, `WebSocket error: ${err.message}`);
    });
  }

  private handleMessage(session: ClientSession, raw: string): void {
    const msg = parseExtensionMessage(raw);
    if (msg === undefined) {
      if (!session.authenticated) {
        session.ws.close(CLOSE_CODE_UNAUTHORIZED, 'Unauthorized');
      }
      return;
    }

    if (!session.authenticated) {
      if (msg.type !== 'hello') {
        session.ws.close(CLOSE_CODE_UNAUTHORIZED, 'Unauthorized');
        return;
      }

      if (msg.protocolVersion !== PROTOCOL_VERSION) {
        this.log(`Rejected extension with unsupported protocolVersion=${msg.protocolVersion}.`);
        session.ws.close(CLOSE_CODE_UNSUPPORTED_PROTOCOL, 'Unsupported protocol version');
        return;
      }

      const serverNonce = session.serverNonce;
      session.serverNonce = undefined;
      if (serverNonce === undefined) {
        session.ws.close(CLOSE_CODE_UNAUTHORIZED, 'Unauthorized');
        return;
      }

      const peerRole: PeerRole = msg.role ?? 'extension';
      const expectedClientProof = computeMcpAuthProof(
        this.token,
        'client',
        peerRole,
        serverNonce,
        msg.clientNonce,
      );
      if (!timingSafeTokenEqual(msg.clientProof, expectedClientProof)) {
        this.log('Rejected extension connection: invalid client auth proof.');
        session.ws.close(CLOSE_CODE_UNAUTHORIZED, 'Unauthorized');
        return;
      }

      if (session.handshakeTimer !== undefined) {
        clearTimeout(session.handshakeTimer);
        session.handshakeTimer = undefined;
      }

      session.authenticated = true;
      session.role = peerRole;
      session.extensionVersion = msg.extensionVersion;
      session.companyCode = msg.companyCode;
      session.companyName = msg.companyName;
      session.allowWrite = msg.allowWrite;
      session.connectedAt = Date.now();

      if (session.role === 'extension') {
        this.authenticatedOrder.push(session);
        this.activeSession = session;
      }

      this.log(
        session.role === 'extension'
          ? `Extension authenticated (v${msg.extensionVersion}, company=${msg.companyCode ?? 'unknown'}, allowWrite=${msg.allowWrite}, activeTabs=${this.authenticatedOrder.length}).`
          : `MCP client instance attached (company=${msg.companyCode ?? 'unknown'}).`,
      );

      this.send(session.ws, {
        type: 'hello_ack',
        ok: true,
        serverVersion: SERVER_VERSION,
        serverProof: computeMcpAuthProof(
          this.token,
          'server',
          peerRole,
          serverNonce,
          msg.clientNonce,
        ),
      });

      this.broadcastExtensionState();
      return;
    }

    if (msg.type === 'ping') {
      this.send(session.ws, { type: 'pong' });
      return;
    }

    if (msg.type === 'state_update') {
      session.companyCode = msg.companyCode;
      session.companyName = msg.companyName;
      session.allowWrite = msg.allowWrite;
      this.broadcastExtensionState();
      return;
    }

    if (msg.type === 'request') {
      if (session.role !== 'client') {
        return;
      }
      this.relayRequestToExtension(session, msg);
      return;
    }

    if (msg.type === 'response') {
      const relay = this.relayTargets.get(msg.id);
      if (relay !== undefined) {
        clearTimeout(relay.timer);
        this.relayTargets.delete(msg.id);
        this.send(relay.session.ws, {
          type: 'response',
          id: relay.requestId,
          ok: msg.ok,
          ...(msg.ok ? { result: msg.result } : { error: msg.error }),
        } as ServerToPeerMessage);
        return;
      }

      const pending = session.pending.get(msg.id);
      if (pending === undefined) {
        return;
      }
      clearTimeout(pending.timer);
      session.pending.delete(msg.id);

      if (msg.ok) {
        pending.resolve(msg.result);
      } else {
        pending.reject(new BridgeRpcError(msg.error.code, msg.error.message, msg.error.details));
      }
    }
  }

  /**
   * Forwards an RPC request coming from an attached MCP client instance to the
   * extension and relays the answer back to the client.
   */
  private relayRequestToExtension(session: ClientSession, msg: RequestMessage): void {
    const target = this.activeSession;
    if (target === undefined || !target.authenticated || target.ws.readyState !== WebSocket.OPEN) {
      this.send(session.ws, {
        type: 'response',
        id: msg.id,
        ok: false,
        error: {
          code: 'NOT_CONNECTED',
          message:
            `Refined PrUn extension is not connected on ws://127.0.0.1:${this.boundPort}. ` +
            'Open Prosperous Universe, enable MCP bridge in XIT SET -> MCP, and check RPRUN_MCP_TOKEN.',
        },
      } as ServerToPeerMessage);
      return;
    }

    const forwardId = crypto.randomUUID();
    const timeoutMs = computeRpcTimeoutMs(msg.params, this.defaultTimeoutMs);
    const timer = setTimeout(() => {
      const entry = this.relayTargets.get(forwardId);
      if (entry === undefined) {
        return;
      }
      this.relayTargets.delete(forwardId);
      if (entry.session.ws.readyState === WebSocket.OPEN) {
        try {
          this.send(entry.session.ws, {
            type: 'response',
            id: entry.requestId,
            ok: false,
            error: {
              code: 'TIMEOUT',
              message: `RPC "${entry.method}" timed out after ${timeoutMs}ms.`,
            },
          } as ServerToPeerMessage);
        } catch {
          // Ignore send failures if client disconnected concurrently.
        }
      }
    }, timeoutMs);
    this.relayTargets.set(forwardId, {
      session,
      targetSession: target,
      requestId: msg.id,
      method: msg.method,
      timer,
    });

    try {
      target.ws.send(
        JSON.stringify({
          type: 'request',
          id: forwardId,
          method: msg.method,
          ...(msg.params !== undefined ? { params: msg.params } : {}),
        }),
      );
    } catch (err) {
      clearTimeout(timer);
      this.relayTargets.delete(forwardId);
      const message = err instanceof Error ? err.message : String(err);
      this.send(session.ws, {
        type: 'response',
        id: msg.id,
        ok: false,
        error: {
          code: 'SEND_FAILED',
          message: `Failed to forward RPC "${msg.method}": ${message}`,
        },
      } as ServerToPeerMessage);
    }
  }

  /** Pushes the current extension state to every attached MCP client instance. */
  private broadcastExtensionState(): void {
    const active = this.activeSession;
    if (active === undefined) {
      return;
    }

    for (const session of this.sessions) {
      if (session.role !== 'client' || !session.authenticated) {
        continue;
      }
      if (session.ws.readyState !== WebSocket.OPEN) {
        continue;
      }
      try {
        this.send(session.ws, {
          type: 'state_update',
          companyCode: active.companyCode,
          companyName: active.companyName,
          allowWrite: active.allowWrite,
          extensionVersion: active.extensionVersion,
          activeTabs: this.authenticatedOrder.length,
        });
      } catch {
        // Ignore transient send failures on client sessions.
      }
    }
  }

  private send(ws: WebSocket, message: ServerToPeerMessage): void {
    if (ws.readyState !== WebSocket.OPEN) {
      throw new Error('WebSocket is not open.');
    }
    ws.send(JSON.stringify(message));
  }

  private cleanupSession(session: ClientSession, reason: string): void {
    if (!this.sessions.has(session)) {
      return;
    }
    this.sessions.delete(session);

    if (session.handshakeTimer !== undefined) {
      clearTimeout(session.handshakeTimer);
      session.handshakeTimer = undefined;
    }

    for (const [id, pending] of session.pending.entries()) {
      clearTimeout(pending.timer);
      session.pending.delete(id);
      pending.reject(new BridgeRpcError('DISCONNECTED', reason));
    }

    for (const [forwardId, relay] of Array.from(this.relayTargets.entries())) {
      if (relay.session === session) {
        clearTimeout(relay.timer);
        this.relayTargets.delete(forwardId);
      } else if (relay.targetSession === session) {
        clearTimeout(relay.timer);
        this.relayTargets.delete(forwardId);
        if (relay.session.ws.readyState === WebSocket.OPEN) {
          try {
            this.send(relay.session.ws, {
              type: 'response',
              id: relay.requestId,
              ok: false,
              error: {
                code: 'DISCONNECTED',
                message: reason,
              },
            } as ServerToPeerMessage);
          } catch {
            // Ignore send failures if client disconnected concurrently.
          }
        }
      }
    }

    const idx = this.authenticatedOrder.indexOf(session);
    if (idx !== -1) {
      this.authenticatedOrder.splice(idx, 1);
    }

    if (this.activeSession === session) {
      const fallback = this.authenticatedOrder.at(-1);
      this.activeSession = fallback;
      if (fallback !== undefined) {
        this.log(
          `Active extension tab disconnected; switched active tab to company=${fallback.companyCode ?? 'unknown'}.`,
        );
      } else if (session.authenticated) {
        this.log('Extension disconnected; no active tabs remaining.');
      }
    }
  }
}
