import { describe, it, expect, vi, beforeEach } from 'vitest';
import { dispatchActionAck, dispatchForce } from '@src/infrastructure/prun-api/data/api-messages';

const sendServerMessageMock = vi.fn();

vi.mock('@src/infrastructure/prun-api/socket-io-middleware', () => ({
  sendServerMessage: (...args: unknown[]) => sendServerMessageMock(...args),
}));

vi.mock('@src/infrastructure/prun-api/data/user-data', () => ({
  companyContextId: { value: 'ctx-company-1' },
}));

import { formatComexLimitAmount, socketGetBrokerData, socketPlaceComexOrder } from './comex-socket';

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
  });
});
