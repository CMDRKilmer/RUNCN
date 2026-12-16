import { isProxy, isReactive, isRef, toRaw } from 'vue';
import { McpBridgeError } from '@src/infrastructure/mcp/bridge';
import {
  getEntityNameFromAddress,
  getEntityNaturalIdFromAddress,
} from '@src/infrastructure/prun-api/data/addresses';

const DEFAULT_MAX_DEPTH = 12;

export function sanitizeJson(value: unknown, maxDepth = DEFAULT_MAX_DEPTH): unknown {
  const seen = new WeakSet<object>();

  const walk = (input: unknown, depth: number): unknown => {
    if (input === null || input === undefined) {
      return input ?? null;
    }
    if (typeof input === 'number') {
      return Number.isFinite(input) ? input : null;
    }
    if (typeof input === 'string' || typeof input === 'boolean') {
      return input;
    }
    if (typeof input === 'bigint') {
      return Number.isSafeInteger(Number(input)) ? Number(input) : input.toString();
    }
    if (typeof input !== 'object') {
      return undefined;
    }
    if (isRef(input)) {
      return walk(input.value, depth);
    }
    if (isReactive(input) || isProxy(input)) {
      const raw = toRaw(input);
      if (raw !== input) {
        return walk(raw, depth);
      }
    }
    if (input instanceof Date) {
      return Number.isNaN(input.getTime()) ? null : input.toISOString();
    }
    if (depth >= maxDepth) {
      return '[MaxDepth]';
    }
    if (seen.has(input)) {
      return '[Circular]';
    }
    seen.add(input);
    try {
      if (Array.isArray(input)) {
        const out: unknown[] = [];
        for (const item of input) {
          const converted = walk(item, depth + 1);
          out.push(converted === undefined ? null : converted);
        }
        return out;
      }
      if (input instanceof Set) {
        const out: unknown[] = [];
        for (const item of input) {
          const converted = walk(item, depth + 1);
          out.push(converted === undefined ? null : converted);
        }
        return out;
      }
      if (input instanceof Map) {
        const out: Record<string, unknown> = {};
        for (const [k, v] of input.entries()) {
          const converted = walk(v, depth + 1);
          if (converted !== undefined) {
            out[String(k)] = converted;
          }
        }
        return out;
      }
      const record = input as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(record)) {
        const rawVal = record[key];
        if (rawVal === undefined || typeof rawVal === 'function' || typeof rawVal === 'symbol') {
          continue;
        }
        const converted = walk(rawVal, depth + 1);
        if (converted !== undefined) {
          out[key] = converted;
        }
      }
      return out;
    } finally {
      seen.delete(input);
    }
  };

  return walk(value, 0);
}

export function optString(params: Record<string, unknown>, key: string): string | undefined {
  const val = params[key];
  if (val === undefined || val === null) {
    return undefined;
  }
  if (typeof val !== 'string') {
    throw new McpBridgeError('INVALID_PARAMS', `参数 ${key} 必须是字符串`);
  }
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function reqString(params: Record<string, unknown>, key: string): string {
  const val = optString(params, key);
  if (val === undefined) {
    throw new McpBridgeError('INVALID_PARAMS', `缺少必需参数 ${key}`);
  }
  return val;
}

export function optNumber(params: Record<string, unknown>, key: string): number | undefined {
  const val = params[key];
  if (val === undefined || val === null) {
    return undefined;
  }
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    throw new McpBridgeError('INVALID_PARAMS', `参数 ${key} 必须是有效数字`);
  }
  return val;
}

export function optBoolean(params: Record<string, unknown>, key: string): boolean | undefined {
  const val = params[key];
  if (val === undefined || val === null) {
    return undefined;
  }
  if (typeof val !== 'boolean') {
    throw new McpBridgeError('INVALID_PARAMS', `参数 ${key} 必须是布尔值`);
  }
  return val;
}

export function optStringArray(params: Record<string, unknown>, key: string): string[] | undefined {
  const val = params[key];
  if (val === undefined || val === null) {
    return undefined;
  }
  if (!Array.isArray(val) || !val.every(x => typeof x === 'string')) {
    throw new McpBridgeError('INVALID_PARAMS', `参数 ${key} 必须是字符串数组`);
  }
  return val;
}

export function optRecord(
  params: Record<string, unknown>,
  key: string,
): Record<string, unknown> | undefined {
  const val = params[key];
  if (val === undefined || val === null) {
    return undefined;
  }
  if (typeof val !== 'object' || Array.isArray(val)) {
    throw new McpBridgeError('INVALID_PARAMS', `参数 ${key} 必须是对象`);
  }
  return val as Record<string, unknown>;
}

export function optPositiveNumberMap(
  params: Record<string, unknown>,
  key: string,
): Record<string, number> | undefined {
  const record = optRecord(params, key);
  if (record === undefined) {
    return undefined;
  }
  const result: Record<string, number> = {};
  for (const [rawTicker, rawAmount] of Object.entries(record)) {
    const ticker = rawTicker.trim().toUpperCase();
    if (ticker.length === 0) {
      throw new McpBridgeError('INVALID_PARAMS', `参数 ${key} 包含空物料代码`);
    }
    if (typeof rawAmount !== 'number' || !Number.isFinite(rawAmount) || rawAmount < 0) {
      throw new McpBridgeError('INVALID_PARAMS', `参数 ${key}.${ticker} 必须是非负有限数字`);
    }
    const rounded = Math.ceil(rawAmount);
    if (rounded > 0) {
      result[ticker] = (result[ticker] ?? 0) + rounded;
    }
  }
  return result;
}

export function matchesAddressQuery(
  address: PrunApi.Address | null | undefined,
  query: string,
): boolean {
  if (address === null || address === undefined) {
    return false;
  }
  const needle = query.toLowerCase();
  const naturalId = getEntityNaturalIdFromAddress(address);
  if (naturalId !== undefined && naturalId.toLowerCase().includes(needle)) {
    return true;
  }
  const name = getEntityNameFromAddress(address);
  if (name !== undefined && name.toLowerCase().includes(needle)) {
    return true;
  }
  for (const line of address.lines) {
    const entity = line.entity;
    if (entity === undefined) {
      continue;
    }
    if (
      entity.naturalId.toLowerCase().includes(needle) ||
      entity.name.toLowerCase().includes(needle) ||
      entity.id.toLowerCase() === needle
    ) {
      return true;
    }
  }
  return false;
}
