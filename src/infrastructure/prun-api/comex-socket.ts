import {
  type ActionAck,
  onActionAck,
  onApiMessage,
  onApiMessageForce,
} from '@src/infrastructure/prun-api/data/api-messages';
import { markBrokerActionStale } from '@src/infrastructure/prun-api/data/cxob';
import { companyContextId } from '@src/infrastructure/prun-api/data/user-data';
import { sendServerMessage } from '@src/infrastructure/prun-api/socket-io-middleware';

/**
 * 交易所（COMEX）WebSocket 协议封装。
 *
 * 协议字段均来自游戏实采（2026-12-21，IC1 交易所 35 笔真实买单录制）：
 * 1. 拉取订单簿：
 *    请求 `{ to: 'comex-registry', messageType: 'COMEX_GET_BROKER_DATA', payload: { ticker, actionId }, contextId }`
 *    回执 `ACTION_COMPLETED { actionId, status: 0, message: { messageType: 'COMEX_BROKER_DATA', payload } }`
 * 2. 提交订单：
 *    请求 `{ messageType: 'COMEX_PLACE_ORDER', payload: { comExId, material, type, amount, limit: { amount, currency }, storeId, actionId }, contextId }`
 *    注意：实采中 `COMEX_PLACE_ORDER` 不带 `to` 字段，`actionId` 为 UUID 位于 `payload` 内，
 *    `limit.amount` 为字符串（>= 1 价格严格为 <= 3 位有效数字，如 `"1.06e+3"`、`"51.0"`、`"141"`、`"14.9"`）。
 *    注意：`SELLING`（`ceil`）分支目前暂无调用方且未经过游戏实采录制，保留仅作对称实现。
 *    回执 `ACTION_COMPLETED { actionId, status: 0, message: null }`，随后服务端推送
 *    `COMEX_TRADER_ORDER_ADDED` / `COMEX_TRADER_ORDER_UPDATED` / `STORAGE_CHANGE`。
 */

const COMEX_TIMEOUT_MS = 15000;

export class ComexOrderUnconfirmedError extends Error {}

export interface ComexPlaceOrderParams {
  comExId: string;
  materialId: string;
  type: 'BUYING' | 'SELLING';
  amount: number;
  price: number;
  currency: string;
  currencyDecimals?: number;
  storeId: string;
}

interface PendingBrokerRequest {
  resolve: (broker: PrunApi.CXBroker) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingOrderRequest {
  resolve: () => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const pendingBrokers = new Map<string, PendingBrokerRequest>();
const pendingOrders = new Map<string, PendingOrderRequest>();

onApiMessage({
  CLIENT_CONNECTION_OPENED() {
    for (const [actionId, req] of pendingBrokers) {
      clearTimeout(req.timer);
      markBrokerActionStale(actionId);
      req.reject(new Error('游戏连接已重置，请重试'));
    }
    pendingBrokers.clear();
  },
});

onApiMessageForce({
  COMEX_BROKER_DATA(data: PrunApi.CXBroker, actionId?: string) {
    if (!actionId) {
      return;
    }
    const req = pendingBrokers.get(actionId);
    if (!req) {
      return;
    }
    clearTimeout(req.timer);
    pendingBrokers.delete(actionId);
    req.resolve(data);
  },
});

onActionAck((ack: ActionAck) => {
  const { actionId, status, message } = ack;
  if (!actionId) {
    return;
  }

  const brokerReq = pendingBrokers.get(actionId);
  if (brokerReq) {
    if (
      status === 0 &&
      (message as { messageType?: unknown } | null | undefined)?.messageType === 'COMEX_BROKER_DATA'
    ) {
      // 紧随其后的 COMEX_BROKER_DATA 分发会完成 resolve。
      return;
    }
    clearTimeout(brokerReq.timer);
    pendingBrokers.delete(actionId);
    brokerReq.reject(new Error(formatAckError('获取订单簿失败', status, message)));
    return;
  }

  const orderReq = pendingOrders.get(actionId);
  if (orderReq) {
    clearTimeout(orderReq.timer);
    pendingOrders.delete(actionId);
    if (status === 0) {
      orderReq.resolve();
    } else {
      orderReq.reject(new Error(formatAckError('下单失败', status, message)));
    }
  }
});

function formatAckError(prefix: string, status: number | undefined, message: unknown): string {
  const detail = extractAckMessage(message);
  if (detail) {
    return `${prefix}：${detail}`;
  }
  if (status !== undefined && status !== 0) {
    return `${prefix}（状态码 ${status}）`;
  }
  return prefix;
}

function extractAckMessage(message: unknown): string | undefined {
  if (!message || typeof message !== 'object') {
    return typeof message === 'string' && message.trim() ? message.trim() : undefined;
  }
  const obj = message as { messageType?: unknown; payload?: unknown };
  if (typeof obj.payload === 'string' && obj.payload.trim()) {
    return obj.payload.trim();
  }
  if (obj.payload && typeof obj.payload === 'object') {
    const payload = obj.payload as Record<string, unknown>;
    for (const key of ['message', 'reason', 'error', 'code']) {
      if (typeof payload[key] === 'string' && payload[key].trim()) {
        return payload[key].trim();
      }
    }
  }
  if (typeof obj.messageType === 'string' && obj.messageType.trim()) {
    return obj.messageType.trim();
  }
  return undefined;
}

const ROUND_EPS = 1e-9;

function roundConservatively(value: number, mode: 'floor' | 'ceil' | 'round'): number {
  if (mode === 'floor') {
    return Math.floor(value + ROUND_EPS);
  }
  if (mode === 'ceil') {
    return Math.ceil(value - ROUND_EPS);
  }
  return Math.round(value);
}

/**
 * 格式化 COMEX_PLACE_ORDER 的 limit.amount：
 * 游戏客户端对 >= 1 的价格严格使用 <= 3 位有效数字（如 "1.06e+3"、"51.0"、"141"、"14.9"），
 * 对 < 1 的价格按币种小数位格式化（避免超过允许小数位）。
 * 支持按委托方向保守舍入（买单 floor 不高于限价；卖单 ceil 不低于限价，目前暂无调用方且未实采）。
 */
export function formatComexLimitAmount(
  price: number,
  decimals = 2,
  rounding: 'floor' | 'ceil' | 'round' = 'round',
): string {
  if (!Number.isFinite(price) || price <= 0) {
    throw new Error(`无效的委托价格：${price}`);
  }
  if (price < 1) {
    const factor = 10 ** decimals;
    const rounded = roundConservatively(price * factor, rounding) / factor;
    return rounded.toFixed(decimals);
  }
  const exp = Math.floor(Math.log10(price));
  const sigDigits = Math.min(decimals, Math.max(0, 2 - exp));
  const stepPower = Math.max(exp - 2, -decimals);
  const scale = 10 ** -stepPower;
  const rounded = roundConservatively(price * scale, rounding) / scale;
  return Number(rounded.toFixed(sigDigits)).toPrecision(3);
}

/** 通过游戏 socket 拉取指定 ticker（如 "KOM.IC1"）的最新订单簿。 */
export function socketGetBrokerData(
  cxTicker: string,
  timeoutMs = COMEX_TIMEOUT_MS,
): Promise<PrunApi.CXBroker> {
  const contextId = companyContextId.value;
  if (!contextId) {
    return Promise.reject(new Error('公司上下文未就绪，请稍后重试'));
  }
  const actionId = crypto.randomUUID();
  return new Promise<PrunApi.CXBroker>((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingBrokers.delete(actionId);
      markBrokerActionStale(actionId);
      reject(new Error(`获取 ${cxTicker} 订单簿超时`));
    }, timeoutMs);
    pendingBrokers.set(actionId, { resolve, reject, timer });

    let sent: boolean;
    try {
      sent = sendServerMessage({
        to: 'comex-registry',
        messageType: 'COMEX_GET_BROKER_DATA',
        payload: {
          ticker: cxTicker,
          actionId,
        },
        contextId,
      });
    } catch (error) {
      clearTimeout(timer);
      pendingBrokers.delete(actionId);
      reject(error);
      return;
    }
    if (!sent) {
      clearTimeout(timer);
      pendingBrokers.delete(actionId);
      reject(new Error('游戏 socket 未就绪，请刷新页面后重试'));
    }
  });
}

/** 通过游戏 socket 直接提交交易所买单/卖单。 */
export function socketPlaceComexOrder(
  params: ComexPlaceOrderParams,
  timeoutMs = COMEX_TIMEOUT_MS,
): Promise<void> {
  const contextId = companyContextId.value;
  if (!contextId) {
    return Promise.reject(new Error('公司上下文未就绪，请稍后重试'));
  }
  if (!Number.isFinite(params.amount) || params.amount <= 0) {
    return Promise.reject(new Error(`无效的下单数量：${params.amount}`));
  }
  if (!Number.isFinite(params.price) || params.price <= 0) {
    return Promise.reject(new Error(`无效的下单价格：${params.price}`));
  }
  const limitAmount = formatComexLimitAmount(
    params.price,
    params.currencyDecimals,
    // 仅 BUYING 已实采；SELLING（ceil）目前暂无调用方且未实采。
    params.type === 'BUYING' ? 'floor' : 'ceil',
  );
  const limitValue = Number(limitAmount);
  if (!Number.isFinite(limitValue) || limitValue <= 0) {
    return Promise.reject(new Error(`格式化后的委托价格必须大于 0：${limitAmount}`));
  }
  const actionId = crypto.randomUUID();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingOrders.delete(actionId);
      reject(
        new ComexOrderUnconfirmedError(
          '下单结果未确认（超时未收到回执），订单可能已提交，请先核对挂单再重试',
        ),
      );
    }, timeoutMs);
    pendingOrders.set(actionId, { resolve, reject, timer });

    let sent: boolean;
    try {
      sent = sendServerMessage({
        messageType: 'COMEX_PLACE_ORDER',
        payload: {
          comExId: params.comExId,
          material: params.materialId,
          type: params.type,
          amount: params.amount,
          limit: {
            amount: limitAmount,
            currency: params.currency,
          },
          storeId: params.storeId,
          actionId,
        },
        contextId,
      });
    } catch (error) {
      clearTimeout(timer);
      pendingOrders.delete(actionId);
      reject(error);
      return;
    }
    if (!sent) {
      clearTimeout(timer);
      pendingOrders.delete(actionId);
      reject(new Error('游戏 socket 未就绪，请刷新页面后重试'));
    }
  });
}
