// Bump when the MCP tool contract (parameters/result shapes) changes so mismatched
// extension and server versions are rejected during the hello handshake.
export const MCP_PROTOCOL_VERSION = 3 as const;
export const MCP_DEFAULT_PORT = 24785;
export const MCP_MIN_PORT = 1024;
export const MCP_MAX_PORT = 65535;
export const MCP_WS_AUTH_FAILED_CLOSE_CODE = 4001;
export const MCP_WS_UNSUPPORTED_PROTOCOL_CLOSE_CODE = 4002;
export const MCP_AUTH_CLIENT_PREFIX = 'rprun-mcp-client:';
export const MCP_AUTH_SERVER_PREFIX = 'rprun-mcp-server:';
export const MCP_MIN_NONCE_LENGTH = 16;

export type McpConnectionStatus =
  'disabled' | 'disconnected' | 'connecting' | 'connected' | 'auth_failed';

export interface McpErrorPayload {
  code: string;
  message: string;
  details?: unknown;
}

export interface McpConfigPayload {
  enabled: boolean;
  port: number;
  token: string;
  extensionVersion: string;
  companyCode?: string;
  companyName?: string;
  allowWrite: boolean;
}

// Page -> Content Script messages over the authenticated MessagePort.
export interface IpcMcpConfigMessage extends McpConfigPayload {
  type: 'rp-mcp-config';
}

export interface IpcMcpResponseMessage {
  type: 'rp-mcp-response';
  id: string;
  ok: boolean;
  result?: unknown;
  error?: McpErrorPayload;
}

export interface IpcMcpReconnectMessage {
  type: 'rp-mcp-reconnect';
}

export type PageToHostMcpMessage =
  IpcMcpConfigMessage | IpcMcpResponseMessage | IpcMcpReconnectMessage;

// Content Script -> Page messages over the authenticated MessagePort.
export interface IpcMcpStatusMessage {
  type: 'rp-mcp-status';
  status: McpConnectionStatus;
  error?: string;
}

export interface IpcMcpRequestMessage {
  type: 'rp-mcp-request';
  id: string;
  method: string;
  params?: Record<string, unknown>;
}

export type HostToPageMcpMessage = IpcMcpStatusMessage | IpcMcpRequestMessage;

// WebSocket wire protocol between content script and local MCP server.
export interface WsChallengeMessage {
  type: 'challenge';
  protocolVersion: typeof MCP_PROTOCOL_VERSION;
  serverNonce: string;
}

export interface WsHelloMessage {
  type: 'hello';
  protocolVersion: typeof MCP_PROTOCOL_VERSION;
  role: 'extension';
  clientNonce: string;
  clientProof: string;
  extensionVersion: string;
  companyCode?: string;
  companyName?: string;
  allowWrite: boolean;
}

export interface WsHelloAckMessage {
  type: 'hello_ack';
  ok: true;
  serverVersion?: string;
  serverProof: string;
}

export interface WsStateUpdateMessage {
  type: 'state_update';
  companyCode?: string;
  companyName?: string;
  allowWrite: boolean;
}

export interface WsPingMessage {
  type: 'ping';
}

export interface WsPongMessage {
  type: 'pong';
}

export interface WsRequestMessage {
  type: 'request';
  id: string;
  method: string;
  params?: Record<string, unknown>;
}

export type WsResponseMessage =
  | {
      type: 'response';
      id: string;
      ok: true;
      result: unknown;
    }
  | {
      type: 'response';
      id: string;
      ok: false;
      error: McpErrorPayload;
    };

export function isValidMcpPort(port: unknown): port is number {
  return (
    typeof port === 'number' &&
    Number.isInteger(port) &&
    port >= MCP_MIN_PORT &&
    port <= MCP_MAX_PORT
  );
}

export function isMcpConnectionStatus(value: unknown): value is McpConnectionStatus {
  return (
    value === 'disabled' ||
    value === 'disconnected' ||
    value === 'connecting' ||
    value === 'connected' ||
    value === 'auth_failed'
  );
}

export function generateMcpToken(): string {
  const bytes = new Uint8Array(16);
  if (
    typeof globalThis.crypto !== 'undefined' &&
    typeof globalThis.crypto.getRandomValues === 'function'
  ) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += (bytes[i] as number).toString(16).padStart(2, '0');
  }
  return hex;
}
