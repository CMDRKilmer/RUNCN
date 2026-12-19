// Bump when the MCP tool contract (parameters/result shapes) changes so mismatched
// extension and server versions are rejected during the hello handshake.
export const PROTOCOL_VERSION = 2;
export const SERVER_VERSION = '0.1.0';
export const DEFAULT_PORT = 24785;
export const ALLOWED_ORIGIN = 'https://apex.prosperousuniverse.com';
export const CLOSE_CODE_UNAUTHORIZED = 4001;
export const CLOSE_CODE_UNSUPPORTED_PROTOCOL = 4002;
export const DEFAULT_RPC_TIMEOUT_MS = 30_000;
export const RPC_TIMEOUT_BUFFER_MS = 5_000;
export const MCP_AUTH_CLIENT_PREFIX = 'rprun-mcp-client:';
export const MCP_AUTH_SERVER_PREFIX = 'rprun-mcp-server:';
export const MIN_CLIENT_NONCE_LENGTH = 16;

/**
 * Peer role announced during the hello handshake.
 * - `extension`: the Refined PrUn browser extension (default, keeps backward compatibility).
 * - `client`: another MCP server instance attaching to an already running bridge.
 */
export type PeerRole = 'extension' | 'client';

export interface HelloMessage {
  type: 'hello';
  protocolVersion: number;
  clientNonce: string;
  clientProof: string;
  extensionVersion: string;
  companyCode?: string;
  companyName?: string;
  allowWrite: boolean;
  role?: PeerRole;
}

export interface StateUpdateMessage {
  type: 'state_update';
  companyCode?: string;
  companyName?: string;
  allowWrite: boolean;
  extensionVersion?: string;
  activeTabs?: number;
}

export interface PingMessage {
  type: 'ping';
}

export interface RpcErrorPayload {
  code: string;
  message: string;
  details?: unknown;
}

export interface ResponseOkMessage {
  type: 'response';
  id: string;
  ok: true;
  result: unknown;
}

export interface ResponseErrorMessage {
  type: 'response';
  id: string;
  ok: false;
  error: RpcErrorPayload;
}

export type ResponseMessage = ResponseOkMessage | ResponseErrorMessage;

export type ExtensionToServerMessage =
  HelloMessage | StateUpdateMessage | PingMessage | ResponseMessage | RequestMessage;

export interface ChallengeMessage {
  type: 'challenge';
  protocolVersion: number;
  serverNonce: string;
}

export interface HelloAckMessage {
  type: 'hello_ack';
  ok: true;
  serverVersion: string;
  serverProof: string;
}

export interface PongMessage {
  type: 'pong';
}

export interface RequestMessage {
  type: 'request';
  id: string;
  method: string;
  params?: Record<string, unknown>;
}

export type ServerToExtensionMessage =
  ChallengeMessage | HelloAckMessage | PongMessage | RequestMessage;

/** Messages the bridge host sends to any attached peer (extension or MCP client). */
export type ServerToPeerMessage =
  | ChallengeMessage
  | HelloAckMessage
  | PongMessage
  | RequestMessage
  | ResponseMessage
  | StateUpdateMessage;

export class BridgeRpcError extends Error {
  readonly code: string;
  readonly details?: unknown;

  constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'BridgeRpcError';
    this.code = code;
    this.details = details;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseExtensionMessage(raw: string): ExtensionToServerMessage | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }

  if (!isRecord(parsed) || typeof parsed.type !== 'string') {
    return undefined;
  }

  if (parsed.type === 'ping') {
    return { type: 'ping' };
  }

  if (parsed.type === 'hello') {
    if (
      typeof parsed.protocolVersion !== 'number' ||
      typeof parsed.clientNonce !== 'string' ||
      parsed.clientNonce.length < MIN_CLIENT_NONCE_LENGTH ||
      typeof parsed.clientProof !== 'string' ||
      parsed.clientProof.length === 0 ||
      typeof parsed.extensionVersion !== 'string' ||
      typeof parsed.allowWrite !== 'boolean'
    ) {
      return undefined;
    }

    return {
      type: 'hello',
      protocolVersion: parsed.protocolVersion,
      clientNonce: parsed.clientNonce,
      clientProof: parsed.clientProof,
      extensionVersion: parsed.extensionVersion,
      companyCode: typeof parsed.companyCode === 'string' ? parsed.companyCode : undefined,
      companyName: typeof parsed.companyName === 'string' ? parsed.companyName : undefined,
      allowWrite: parsed.allowWrite,
      role: parsed.role === 'client' ? 'client' : 'extension',
    };
  }

  if (parsed.type === 'state_update') {
    if (typeof parsed.allowWrite !== 'boolean') {
      return undefined;
    }

    return {
      type: 'state_update',
      companyCode: typeof parsed.companyCode === 'string' ? parsed.companyCode : undefined,
      companyName: typeof parsed.companyName === 'string' ? parsed.companyName : undefined,
      allowWrite: parsed.allowWrite,
      extensionVersion:
        typeof parsed.extensionVersion === 'string' ? parsed.extensionVersion : undefined,
      activeTabs: typeof parsed.activeTabs === 'number' ? parsed.activeTabs : undefined,
    };
  }

  if (parsed.type === 'response') {
    return parseResponseMessage(parsed);
  }

  if (parsed.type === 'request') {
    if (typeof parsed.id !== 'string' || typeof parsed.method !== 'string') {
      return undefined;
    }

    return {
      type: 'request',
      id: parsed.id,
      method: parsed.method,
      params: isRecord(parsed.params) ? parsed.params : undefined,
    };
  }

  return undefined;
}

function parseResponseMessage(parsed: Record<string, unknown>): ResponseMessage | undefined {
  if (typeof parsed.id !== 'string' || typeof parsed.ok !== 'boolean') {
    return undefined;
  }

  if (parsed.ok) {
    return {
      type: 'response',
      id: parsed.id,
      ok: true,
      result: parsed.result,
    };
  }

  if (!isRecord(parsed.error)) {
    return {
      type: 'response',
      id: parsed.id,
      ok: false,
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Extension returned malformed error payload.',
      },
    };
  }

  const code = typeof parsed.error.code === 'string' ? parsed.error.code : 'INTERNAL_ERROR';
  const message =
    typeof parsed.error.message === 'string' ? parsed.error.message : 'Unknown extension error.';

  return {
    type: 'response',
    id: parsed.id,
    ok: false,
    error: {
      code,
      message,
      ...(parsed.error.details !== undefined ? { details: parsed.error.details } : {}),
    },
  };
}

/** Parses messages sent by the bridge host to an attached peer. */
export function parseServerMessage(raw: string): ServerToPeerMessage | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }

  if (!isRecord(parsed) || typeof parsed.type !== 'string') {
    return undefined;
  }

  if (parsed.type === 'challenge') {
    if (
      typeof parsed.protocolVersion !== 'number' ||
      typeof parsed.serverNonce !== 'string' ||
      parsed.serverNonce.length < MIN_CLIENT_NONCE_LENGTH
    ) {
      return undefined;
    }
    return {
      type: 'challenge',
      protocolVersion: parsed.protocolVersion,
      serverNonce: parsed.serverNonce,
    };
  }

  if (parsed.type === 'hello_ack') {
    if (
      parsed.ok !== true ||
      typeof parsed.serverVersion !== 'string' ||
      typeof parsed.serverProof !== 'string' ||
      parsed.serverProof.length === 0
    ) {
      return undefined;
    }
    return {
      type: 'hello_ack',
      ok: true,
      serverVersion: parsed.serverVersion,
      serverProof: parsed.serverProof,
    };
  }

  if (parsed.type === 'pong') {
    return { type: 'pong' };
  }

  if (parsed.type === 'state_update') {
    if (typeof parsed.allowWrite !== 'boolean') {
      return undefined;
    }
    return {
      type: 'state_update',
      companyCode: typeof parsed.companyCode === 'string' ? parsed.companyCode : undefined,
      companyName: typeof parsed.companyName === 'string' ? parsed.companyName : undefined,
      allowWrite: parsed.allowWrite,
      extensionVersion:
        typeof parsed.extensionVersion === 'string' ? parsed.extensionVersion : undefined,
      activeTabs: typeof parsed.activeTabs === 'number' ? parsed.activeTabs : undefined,
    };
  }

  if (parsed.type === 'response') {
    return parseResponseMessage(parsed);
  }

  return undefined;
}
