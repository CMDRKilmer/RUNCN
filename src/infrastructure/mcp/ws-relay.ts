import { computeIpcAuthProof, constantTimeEqual } from '@src/infrastructure/storage/ipc-auth';
import {
  MCP_AUTH_CLIENT_PREFIX,
  MCP_AUTH_SERVER_PREFIX,
  MCP_MIN_NONCE_LENGTH,
  MCP_PROTOCOL_VERSION,
  MCP_WS_AUTH_FAILED_CLOSE_CODE,
  MCP_WS_UNSUPPORTED_PROTOCOL_CLOSE_CODE,
  generateMcpToken,
  isValidMcpPort,
  type IpcMcpRequestMessage,
  type IpcMcpResponseMessage,
  type McpConfigPayload,
  type McpConnectionStatus,
  type WsHelloMessage,
  type WsPingMessage,
  type WsResponseMessage,
  type WsStateUpdateMessage,
} from './protocol';

const INITIAL_BACKOFF_MS = 2_000;
const MAX_BACKOFF_MS = 15_000;
const HANDSHAKE_TIMEOUT_MS = 10_000;
const PING_INTERVAL_MS = 25_000;
const WS_OPEN_READY_STATE = 1;

export interface McpWsRelayCallbacks {
  onStatus: (status: McpConnectionStatus, error?: string) => void;
  onRequest: (request: IpcMcpRequestMessage) => void;
}

export interface McpWsRelayOptions {
  createWebSocket?: (url: string) => WebSocket;
}

export interface McpWsRelay {
  updateConfig: (config: McpConfigPayload) => void;
  sendResponse: (response: IpcMcpResponseMessage) => void;
  reconnect: () => void;
  getStatus: () => { status: McpConnectionStatus; error?: string };
  dispose: () => void;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function createMcpWsRelay(
  callbacks: McpWsRelayCallbacks,
  options?: McpWsRelayOptions,
): McpWsRelay {
  const createSocket = options?.createWebSocket ?? ((url: string) => new WebSocket(url));

  let disposed = false;
  let config: McpConfigPayload | null = null;
  let ws: WebSocket | null = null;
  let handshakeComplete = false;
  let challengeReceived = false;
  let expectedServerProof: string | null = null;
  let authFailed = false;
  let protocolFailed = false;
  let currentStatus: McpConnectionStatus = 'disabled';
  let currentError: string | undefined;
  let backoffMs = INITIAL_BACKOFF_MS;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;

  const setStatus = (status: McpConnectionStatus, error?: string) => {
    if (currentStatus === status && currentError === error) {
      return;
    }
    currentStatus = status;
    currentError = error;
    if (!disposed) {
      callbacks.onStatus(status, error);
    }
  };

  const clearReconnectTimer = () => {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const clearHandshakeTimer = () => {
    if (handshakeTimer !== null) {
      clearTimeout(handshakeTimer);
      handshakeTimer = null;
    }
  };

  const clearPingTimer = () => {
    if (pingTimer !== null) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
  };

  const closeCurrentSocket = () => {
    clearReconnectTimer();
    clearHandshakeTimer();
    clearPingTimer();
    handshakeComplete = false;
    challengeReceived = false;
    expectedServerProof = null;
    if (ws !== null) {
      const socket = ws;
      ws = null;
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      try {
        socket.close();
      } catch {
        // Ignore errors while closing a stale socket.
      }
    }
  };

  const startPingTimer = (socket: WebSocket) => {
    clearPingTimer();
    pingTimer = setInterval(() => {
      if (disposed || ws !== socket || socket.readyState !== WS_OPEN_READY_STATE) {
        clearPingTimer();
        return;
      }
      const ping: WsPingMessage = { type: 'ping' };
      try {
        socket.send(JSON.stringify(ping));
      } catch {
        // Let the close event handle reconnect.
      }
    }, PING_INTERVAL_MS);
  };

  const scheduleReconnect = () => {
    if (disposed || authFailed || protocolFailed || config === null || !config.enabled) {
      return;
    }
    if (reconnectTimer !== null) {
      return;
    }
    const delay = backoffMs;
    backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  };

  const sendStateUpdate = () => {
    if (
      disposed ||
      config === null ||
      ws === null ||
      !handshakeComplete ||
      ws.readyState !== WS_OPEN_READY_STATE
    ) {
      return;
    }
    const msg: WsStateUpdateMessage = {
      type: 'state_update',
      companyCode: config.companyCode,
      companyName: config.companyName,
      allowWrite: config.allowWrite,
    };
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // Ignore send errors on closing sockets.
    }
  };

  const connect = () => {
    if (disposed || config === null || !config.enabled) {
      return;
    }
    if (!isValidMcpPort(config.port)) {
      closeCurrentSocket();
      setStatus('disconnected', '本地端口必须在 1024-65535 之间');
      return;
    }
    if (config.token.trim().length === 0) {
      closeCurrentSocket();
      setStatus('disconnected', '鉴权 Token 不能为空');
      return;
    }

    closeCurrentSocket();
    setStatus('connecting');

    let socket: WebSocket;
    try {
      socket = createSocket(`ws://127.0.0.1:${config.port}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setStatus('disconnected', message);
      scheduleReconnect();
      return;
    }

    ws = socket;
    challengeReceived = false;
    expectedServerProof = null;

    handshakeTimer = setTimeout(() => {
      handshakeTimer = null;
      if (disposed || ws !== socket || handshakeComplete) {
        return;
      }
      ws = null;
      challengeReceived = false;
      expectedServerProof = null;
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      try {
        socket.close();
      } catch {
        // Ignore close errors after handshake timeout.
      }
      setStatus('disconnected', '握手超时，请确认本机 Refined PrUn MCP Server 正在运行');
      scheduleReconnect();
    }, HANDSHAKE_TIMEOUT_MS);

    socket.onopen = () => {
      // Wait for server challenge message before sending hello proof.
    };

    socket.onmessage = (event: MessageEvent) => {
      if (disposed || ws !== socket) {
        return;
      }
      if (typeof event.data !== 'string') {
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!isPlainRecord(parsed)) {
        return;
      }
      const type = parsed.type;
      if (type === 'challenge') {
        if (handshakeComplete || challengeReceived || config === null) {
          return;
        }
        if (parsed.protocolVersion !== MCP_PROTOCOL_VERSION) {
          clearHandshakeTimer();
          expectedServerProof = null;
          protocolFailed = true;
          if (ws === socket) {
            ws = null;
            handshakeComplete = false;
            challengeReceived = false;
          }
          clearPingTimer();
          try {
            socket.close(MCP_WS_UNSUPPORTED_PROTOCOL_CLOSE_CODE, 'Unsupported protocol version');
          } catch {
            // Ignore close errors.
          }
          setStatus(
            'disconnected',
            `MCP 协议版本不匹配（扩展 ${MCP_PROTOCOL_VERSION}），请同时更新浏览器扩展与 MCP Server`,
          );
          return;
        }
        const serverNonce = parsed.serverNonce;
        if (typeof serverNonce !== 'string' || serverNonce.length < MCP_MIN_NONCE_LENGTH) {
          return;
        }
        challengeReceived = true;
        const token = config.token.trim();
        const extensionVersion = config.extensionVersion;
        const companyCode = config.companyCode;
        const companyName = config.companyName;
        const allowWrite = config.allowWrite;
        const clientNonce = generateMcpToken();

        void (async () => {
          try {
            const proofInput = `extension:${serverNonce}:${clientNonce}`;
            const [clientProof, serverProof] = await Promise.all([
              computeIpcAuthProof(token, `${MCP_AUTH_CLIENT_PREFIX}${proofInput}`),
              computeIpcAuthProof(token, `${MCP_AUTH_SERVER_PREFIX}${proofInput}`),
            ]);
            if (disposed || ws !== socket || socket.readyState !== WS_OPEN_READY_STATE) {
              return;
            }
            expectedServerProof = serverProof;
            const hello: WsHelloMessage = {
              type: 'hello',
              protocolVersion: MCP_PROTOCOL_VERSION,
              role: 'extension',
              clientNonce,
              clientProof,
              extensionVersion,
              companyCode,
              companyName,
              allowWrite,
            };
            socket.send(JSON.stringify(hello));
          } catch (error) {
            if (disposed || ws !== socket) {
              return;
            }
            const message = error instanceof Error ? error.message : String(error);
            setStatus('disconnected', message);
          }
        })();
        return;
      }
      if (type === 'hello_ack' && parsed.ok === true) {
        const serverProof = parsed.serverProof;
        if (
          expectedServerProof === null ||
          typeof serverProof !== 'string' ||
          !constantTimeEqual(serverProof, expectedServerProof)
        ) {
          clearHandshakeTimer();
          expectedServerProof = null;
          challengeReceived = false;
          authFailed = true;
          const reason = '服务端身份校验失败，请确认本机监听端口为可信的 Refined PrUn MCP Server';
          try {
            socket.close(MCP_WS_AUTH_FAILED_CLOSE_CODE, 'Server authentication failed');
          } catch {
            // Ignore close errors.
          }
          if (ws === socket) {
            clearPingTimer();
            ws = null;
            handshakeComplete = false;
          }
          setStatus('auth_failed', reason);
          return;
        }
        clearHandshakeTimer();
        expectedServerProof = null;
        handshakeComplete = true;
        backoffMs = INITIAL_BACKOFF_MS;
        setStatus('connected');
        startPingTimer(socket);
        return;
      }
      if (type === 'pong') {
        return;
      }
      if (type === 'request') {
        if (!handshakeComplete) {
          return;
        }
        const id = parsed.id;
        const method = parsed.method;
        if (typeof id !== 'string' || typeof method !== 'string') {
          return;
        }
        const params = isPlainRecord(parsed.params) ? parsed.params : undefined;
        callbacks.onRequest({
          type: 'rp-mcp-request',
          id,
          method,
          params,
        });
      }
    };

    socket.onerror = () => {
      // Browser always emits onclose after onerror; handle state transition there.
    };

    socket.onclose = (event: CloseEvent) => {
      if (disposed || ws !== socket) {
        return;
      }
      clearHandshakeTimer();
      clearPingTimer();
      ws = null;
      handshakeComplete = false;
      challengeReceived = false;
      expectedServerProof = null;

      if (config === null || !config.enabled) {
        setStatus('disabled');
        return;
      }
      if (event.code === MCP_WS_AUTH_FAILED_CLOSE_CODE) {
        authFailed = true;
        const reason =
          typeof event.reason === 'string' && event.reason.length > 0
            ? event.reason
            : 'Token 鉴权失败，请确认 MCP Server 环境变量与扩展 Token 一致';
        setStatus('auth_failed', reason);
        return;
      }
      if (event.code === MCP_WS_UNSUPPORTED_PROTOCOL_CLOSE_CODE) {
        protocolFailed = true;
        setStatus('disconnected', 'MCP 协议版本不匹配，请同时更新浏览器扩展与 MCP Server');
        return;
      }
      const reason =
        typeof event.reason === 'string' && event.reason.length > 0 ? event.reason : undefined;
      setStatus('disconnected', reason);
      scheduleReconnect();
    };
  };

  return {
    updateConfig(nextConfig: McpConfigPayload) {
      if (disposed) {
        return;
      }
      const prev = config;
      config = { ...nextConfig };

      if (!nextConfig.enabled) {
        authFailed = false;
        protocolFailed = false;
        backoffMs = INITIAL_BACKOFF_MS;
        closeCurrentSocket();
        setStatus('disabled');
        return;
      }

      if (!isValidMcpPort(nextConfig.port)) {
        authFailed = false;
        protocolFailed = false;
        closeCurrentSocket();
        setStatus('disconnected', '本地端口必须在 1024-65535 之间');
        return;
      }
      if (nextConfig.token.trim().length === 0) {
        authFailed = false;
        protocolFailed = false;
        closeCurrentSocket();
        setStatus('disconnected', '鉴权 Token 不能为空');
        return;
      }

      const connectionChanged =
        prev === null ||
        prev.enabled !== nextConfig.enabled ||
        prev.port !== nextConfig.port ||
        prev.token !== nextConfig.token;

      if (connectionChanged) {
        authFailed = false;
        protocolFailed = false;
        backoffMs = INITIAL_BACKOFF_MS;
        connect();
        return;
      }

      const stateChanged =
        prev.allowWrite !== nextConfig.allowWrite ||
        prev.companyCode !== nextConfig.companyCode ||
        prev.companyName !== nextConfig.companyName;

      if (ws !== null && handshakeComplete && ws.readyState === WS_OPEN_READY_STATE) {
        if (stateChanged) {
          sendStateUpdate();
        }
        return;
      }

      if (ws === null && !authFailed && !protocolFailed && reconnectTimer === null) {
        connect();
      }
    },

    sendResponse(response: IpcMcpResponseMessage) {
      if (disposed || ws === null || !handshakeComplete || ws.readyState !== WS_OPEN_READY_STATE) {
        return;
      }
      const wire: WsResponseMessage = response.ok
        ? {
            type: 'response',
            id: response.id,
            ok: true,
            result: response.result,
          }
        : {
            type: 'response',
            id: response.id,
            ok: false,
            error: response.error ?? {
              code: 'INTERNAL_ERROR',
              message: 'Unknown MCP error',
            },
          };
      try {
        ws.send(JSON.stringify(wire));
      } catch {
        // Ignore send failure; disconnect lifecycle will notify the page.
      }
    },

    reconnect() {
      if (disposed || config === null || !config.enabled) {
        return;
      }
      authFailed = false;
      protocolFailed = false;
      backoffMs = INITIAL_BACKOFF_MS;
      connect();
    },

    getStatus() {
      return { status: currentStatus, error: currentError };
    },

    dispose() {
      disposed = true;
      closeCurrentSocket();
    },
  };
}
