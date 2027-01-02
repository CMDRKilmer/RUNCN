// XIT GOVH 的只读 DATA_GET_DATA 请求封装。
//
// 游戏原生 POPR / LR / POPID 等窗口底层也是通过这条 WebSocket action 取数；
// 直接从面板发同样的请求，可以省掉逐个打开 / 关闭原生窗口和等待 DOM 的时间。

import {
  onActionAck,
  onApiMessage,
  onApiMessageForce,
  type ActionAck,
} from '@src/infrastructure/prun-api/data/api-messages';
import { companyContextId } from '@src/infrastructure/prun-api/data/user-data';
import { sendServerMessage } from '@src/infrastructure/prun-api/socket-io-middleware';

const DEFAULT_TIMEOUT_MS = 8000;

export interface GovhDataResponse<T> {
  path: string[];
  body: T;
}

interface PendingDataRequest {
  resolve: (result: GovhDataResponse<unknown>) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const pending = new Map<string, PendingDataRequest>();

function rejectAllPending(reason: string) {
  for (const request of pending.values()) {
    clearTimeout(request.timer);
    request.reject(new Error(reason));
  }
  pending.clear();
}

onApiMessage({
  CLIENT_CONNECTION_OPENED() {
    rejectAllPending('游戏连接已重置');
  },
});

onApiMessageForce({
  DATA_DATA(data: { path?: string[]; body?: unknown }, actionId?: string) {
    if (actionId === undefined) {
      return;
    }
    const request = pending.get(actionId);
    if (request === undefined) {
      return;
    }
    clearTimeout(request.timer);
    pending.delete(actionId);
    request.resolve({ path: data.path ?? [], body: data.body });
  },
});

onActionAck((ack: ActionAck) => {
  if (ack.actionId === undefined || ack.status === 0) {
    return;
  }
  const request = pending.get(ack.actionId);
  if (request === undefined) {
    return;
  }
  clearTimeout(request.timer);
  pending.delete(ack.actionId);
  request.reject(new Error(`游戏数据请求失败（状态 ${ack.status ?? '未知'}）`));
});

export function requestGovhData<T>(
  path: string[],
  filters: Record<string, unknown> | null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<GovhDataResponse<T>> {
  const contextId = companyContextId.value;
  if (contextId === undefined) {
    return Promise.reject(new Error('公司上下文未就绪'));
  }

  const actionId = crypto.randomUUID();
  return new Promise<GovhDataResponse<T>>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(actionId);
      reject(new Error(`游戏数据请求超时（${path.join('/')}）`));
    }, timeoutMs);
    pending.set(actionId, {
      resolve: result => resolve({ path: result.path, body: result.body as T }),
      reject,
      timer,
    });
    try {
      const sent = sendServerMessage({
        messageType: 'DATA_GET_DATA',
        payload: { path, filters, actionId },
        contextId,
      });
      if (!sent) {
        clearTimeout(timer);
        pending.delete(actionId);
        reject(new Error('游戏 socket 未就绪'));
      }
    } catch (error) {
      clearTimeout(timer);
      pending.delete(actionId);
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}
