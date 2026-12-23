import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  dispatch,
  dispatchActionAck,
  dispatchForce,
} from '@src/infrastructure/prun-api/data/api-messages';
import { cxobStore } from '@src/infrastructure/prun-api/data/cxob';

const sendServerMessageMock = vi.fn();

vi.mock('@src/infrastructure/prun-api/socket-io-middleware', () => ({
  sendServerMessage: (...args: unknown[]) => sendServerMessageMock(...args),
}));

vi.mock('@src/infrastructure/prun-api/data/user-data', () => ({
  companyContextId: { value: 'ctx-company-1' },
}));

import {
  ComexOrderUnconfirmedError,
  formatComexLimitAmount,
  socketGetBrokerData,
  socketPlaceComexOrder,
} from './comex-socket';

describe('comex-socket', () => {
  beforeEach(() => {
    sendServerMessageMock.mockReset();
  });

  describe('formatComexLimitAmount', () => {
    it('matches game client 3-sig-fig formatting for prices >= 1', () => {
      expect(formatComexLimitAmount(1060)).toBe('1.06e+3');
      expect(formatComexLimitAmount(141)).toBe('141');
      expect(formatComexLimitAmount(51)).toBe('51.0');
      expect(formatComexLimitAmount(14.9)).toBe('14.9');
      expect(formatComexLimitAmount(39900)).toBe('3.99e+4');
      expect(formatComexLimitAmount(55000)).toBe('5.50e+4');
      expect(formatComexLimitAmount(1.25)).toBe('1.25');
    });

    it('respects currency decimals for prices < 1', () => {
      expect(formatComexLimitAmount(0.5)).toBe('0.50');
      expect(formatComexLimitAmount(0.05)).toBe('0.05');
    });

    it('rounds conservatively by order direction so limits are never exceeded', () => {
      // Buying (floor): never rounds above user limit
      expect(formatComexLimitAmount(149.9, 2, 'floor')).toBe('149');
      expect(formatComexLimitAmount(1069, 2, 'floor')).toBe('1.06e+3');
      expect(formatComexLimitAmount(14.99, 2, 'floor')).toBe('14.9');
      expect(formatComexLimitAmount(0.159, 2, 'floor')).toBe('0.15');
      // Exact values remain unchanged
      expect(formatComexLimitAmount(1060, 2, 'floor')).toBe('1.06e+3');
      expect(formatComexLimitAmount(0.29, 2, 'floor')).toBe('0.29');
      // Selling (ceil): never rounds below user limit
      expect(formatComexLimitAmount(149.1, 2, 'ceil')).toBe('150');
      expect(formatComexLimitAmount(1061, 2, 'ceil')).toBe('1.07e+3');
      expect(formatComexLimitAmount(0.151, 2, 'ceil')).toBe('0.16');
      expect(formatComexLimitAmount(1060, 2, 'ceil')).toBe('1.06e+3');
      // Sub-cent price floored to 2 decimals yields '0.00' (caught by socketPlaceComexOrder)
      expect(formatComexLimitAmount(0.009, 2, 'floor')).toBe('0.00');
    });

    it('throws for non-positive and non-finite prices', () => {
      expect(() => formatComexLimitAmount(0)).toThrow();
      expect(() => formatComexLimitAmount(-5)).toThrow();
      expect(() => formatComexLimitAmount(NaN)).toThrow();
      expect(() => formatComexLimitAmount(Infinity)).toThrow();
    });
  });

  describe('socketGetBrokerData', () => {
    it('sends COMEX_GET_BROKER_DATA and resolves on matching COMEX_BROKER_DATA', async () => {
      sendServerMessageMock.mockImplementation((msg: { payload: { actionId: string } }) => {
        const actionId = msg.payload.actionId;
        const broker = { ticker: 'KOM.IC1', sellingOrders: [], buyingOrders: [] };
        queueMicrotask(() => {
          dispatchActionAck({
            actionId,
            status: 0,
            message: { messageType: 'COMEX_BROKER_DATA', payload: broker },
          });
          dispatchForce({ type: 'COMEX_BROKER_DATA', data: broker, actionId });
        });
        return true;
      });

      const result = await socketGetBrokerData('KOM.IC1');
      expect(result.ticker).toBe('KOM.IC1');
      expect(sendServerMessageMock).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'comex-registry',
          messageType: 'COMEX_GET_BROKER_DATA',
          contextId: 'ctx-company-1',
          payload: expect.objectContaining({ ticker: 'KOM.IC1' }),
        }),
      );
    });

    it('rejects when socket is not ready', async () => {
      sendServerMessageMock.mockReturnValue(false);
      await expect(socketGetBrokerData('KOM.IC1')).rejects.toThrow('socket 未就绪');
    });

    it('rejects on non-zero ack status', async () => {
      sendServerMessageMock.mockImplementation((msg: { payload: { actionId: string } }) => {
        queueMicrotask(() => {
          dispatchActionAck({ actionId: msg.payload.actionId, status: 2, message: null });
        });
        return true;
      });

      await expect(socketGetBrokerData('BAD.IC1')).rejects.toThrow('状态码 2');
    });

    it('rejects immediately on status 0 ack with unexpected inner messageType', async () => {
      sendServerMessageMock.mockImplementation((msg: { payload: { actionId: string } }) => {
        queueMicrotask(() => {
          dispatchActionAck({
            actionId: msg.payload.actionId,
            status: 0,
            message: { messageType: 'UNEXPECTED_EVENT', payload: {} },
          });
        });
        return true;
      });

      await expect(socketGetBrokerData('BAD.IC1', 5000)).rejects.toThrow(
        '获取订单簿失败：UNEXPECTED_EVENT',
      );
    });

    it('rejects on custom timeoutMs and ignores late broker responses in cxobStore', async () => {
      vi.useFakeTimers();
      try {
        let timedOutActionId = '';
        sendServerMessageMock.mockImplementation((msg: { payload: { actionId: string } }) => {
          timedOutActionId = msg.payload.actionId;
          return true;
        });
        const promise = socketGetBrokerData('SLOW.IC1', 5000);
        const expectation = expect(promise).rejects.toThrow('获取 SLOW.IC1 订单簿超时');
        await vi.advanceTimersByTimeAsync(4999);
        expect(sendServerMessageMock).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        await expectation;

        // Newer response arrives and writes fresh supply = 200.
        dispatch({
          type: 'COMEX_BROKER_DATA',
          data: { id: 'b-slow', ticker: 'SLOW.IC1', supply: 200 },
          actionId: 'fresh-action-id',
        });
        expect(cxobStore.getByTicker('SLOW.IC1')?.supply).toBe(200);

        // Late response for the timed-out actionId must not overwrite the newer snapshot.
        dispatch({
          type: 'COMEX_BROKER_DATA',
          data: { id: 'b-slow', ticker: 'SLOW.IC1', supply: 10 },
          actionId: timedOutActionId,
        });
        expect(cxobStore.getByTicker('SLOW.IC1')?.supply).toBe(200);
      } finally {
        vi.useRealTimers();
      }
    });

    it('rejects pending broker requests on CLIENT_CONNECTION_OPENED and blocks late stale writes', async () => {
      let oldActionId = '';
      sendServerMessageMock.mockImplementation((msg: { payload: { actionId: string } }) => {
        oldActionId = msg.payload.actionId;
        return true;
      });
      const promise = socketGetBrokerData('RECON.IC1', 5000);
      dispatch({ type: 'CLIENT_CONNECTION_OPENED' });
      await expect(promise).rejects.toThrow('连接已重置');

      dispatch({
        type: 'COMEX_BROKER_DATA',
        data: { id: 'b-recon', ticker: 'RECON.IC1', supply: 500 },
        actionId: 'post-reconnect-action',
      });
      expect(cxobStore.getByTicker('RECON.IC1')?.supply).toBe(500);

      // Late packet from pre-reconnect actionId must be dropped.
      dispatch({
        type: 'COMEX_BROKER_DATA',
        data: { id: 'b-recon', ticker: 'RECON.IC1', supply: 1 },
        actionId: oldActionId,
      });
      expect(cxobStore.getByTicker('RECON.IC1')?.supply).toBe(500);
    });
  });

  describe('socketPlaceComexOrder', () => {
    it('sends COMEX_PLACE_ORDER with formatted limit and resolves on status 0', async () => {
      sendServerMessageMock.mockImplementation((msg: { payload: { actionId: string } }) => {
        queueMicrotask(() => {
          dispatchActionAck({ actionId: msg.payload.actionId, status: 0, message: null });
        });
        return true;
      });

      await socketPlaceComexOrder({
        comExId: 'ex-id-1',
        materialId: 'mat-id-1',
        type: 'BUYING',
        amount: 9,
        price: 1060,
        currency: 'ICA',
        storeId: 'store-id-1',
      });

      expect(sendServerMessageMock).toHaveBeenCalledWith(
        expect.objectContaining({
          messageType: 'COMEX_PLACE_ORDER',
          contextId: 'ctx-company-1',
          payload: expect.objectContaining({
            comExId: 'ex-id-1',
            material: 'mat-id-1',
            type: 'BUYING',
            amount: 9,
            limit: { amount: '1.06e+3', currency: 'ICA' },
            storeId: 'store-id-1',
          }),
        }),
      );
      // COMEX_PLACE_ORDER must NOT include a `to` field
      expect(sendServerMessageMock.mock.calls[0][0]).not.toHaveProperty('to');
    });

    it('rejects with error detail on non-zero ack status', async () => {
      sendServerMessageMock.mockImplementation((msg: { payload: { actionId: string } }) => {
        queueMicrotask(() => {
          dispatchActionAck({
            actionId: msg.payload.actionId,
            status: 1,
            message: { messageType: 'ERROR', payload: { message: 'Insufficient funds' } },
          });
        });
        return true;
      });

      await expect(
        socketPlaceComexOrder({
          comExId: 'ex-id-1',
          materialId: 'mat-id-1',
          type: 'BUYING',
          amount: 10,
          price: 100,
          currency: 'ICA',
          storeId: 'store-id-1',
        }),
      ).rejects.toThrow('下单失败：Insufficient funds');
    });

    it('rejects with ComexOrderUnconfirmedError on timeout', async () => {
      vi.useFakeTimers();
      try {
        sendServerMessageMock.mockReturnValue(true);
        const promise = socketPlaceComexOrder({
          comExId: 'ex-id-1',
          materialId: 'mat-id-1',
          type: 'BUYING',
          amount: 10,
          price: 100,
          currency: 'ICA',
          storeId: 'store-id-1',
        });
        const expectation = expect(promise).rejects.toBeInstanceOf(ComexOrderUnconfirmedError);
        await vi.advanceTimersByTimeAsync(15000);
        await expectation;
      } finally {
        vi.useRealTimers();
      }
    });

    it('rejects invalid amount, price, or 0.00 floored limit without sending', async () => {
      const base = {
        comExId: 'ex-id-1',
        materialId: 'mat-id-1',
        type: 'BUYING' as const,
        amount: 10,
        price: 100,
        currency: 'ICA',
        storeId: 'store-id-1',
      };

      await expect(socketPlaceComexOrder({ ...base, amount: 0 })).rejects.toThrow('无效的下单数量');
      await expect(socketPlaceComexOrder({ ...base, amount: NaN })).rejects.toThrow(
        '无效的下单数量',
      );
      await expect(socketPlaceComexOrder({ ...base, price: 0 })).rejects.toThrow('无效的下单价格');
      await expect(socketPlaceComexOrder({ ...base, price: -1 })).rejects.toThrow('无效的下单价格');
      await expect(socketPlaceComexOrder({ ...base, price: Infinity })).rejects.toThrow(
        '无效的下单价格',
      );
      await expect(
        socketPlaceComexOrder({ ...base, price: 0.009, currencyDecimals: 2 }),
      ).rejects.toThrow('大于 0');
      expect(sendServerMessageMock).not.toHaveBeenCalled();
    });
  });
});
