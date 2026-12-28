import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  dispatch,
  dispatchActionAck,
  dispatchForce,
} from '@src/infrastructure/prun-api/data/api-messages';
import {
  corporationHqPlanetId,
  corporationHqPlanetName,
  corporationProjectsStore,
  corporationStore,
  requestCorporationData,
} from '@src/infrastructure/prun-api/data/corporation';
import { companyStore } from '@src/infrastructure/prun-api/data/company';
import { userDataStore } from '@src/infrastructure/prun-api/data/user-data';

const sentMessages: unknown[] = [];

vi.mock('@src/infrastructure/prun-api/socket-io-middleware', () => ({
  sendServerMessage: (msg: unknown) => {
    sentMessages.push(msg);
    return true;
  },
}));

describe('corporation HQ store', () => {
  beforeEach(() => {
    sentMessages.length = 0;
    dispatch({ type: 'CLIENT_CONNECTION_OPENED' });
    companyStore.value = { id: 'my-company-id' } as PrunApi.CompanyData;
    userDataStore.contexts = [{ id: 'my-company-id', type: 'COMPANY' }] as PrunApi.UserContext[];
  });

  it('requests CORPORATION_GET_DATA & CORPORATION_GET_PROJECTS_DATA and extracts completed HQ planet', () => {
    expect(requestCorporationData()).toBe(true);
    expect(sentMessages.length).toBe(2);

    const projReq = sentMessages[0] as {
      messageType: string;
      payload: { actionId: string };
      contextId: string;
    };
    const corpReq = sentMessages[1] as {
      messageType: string;
      payload: { actionId: string };
      contextId: string;
    };
    expect(projReq.messageType).toBe('CORPORATION_GET_PROJECTS_DATA');
    expect(corpReq.messageType).toBe('CORPORATION_GET_DATA');
    expect(projReq.contextId).toBe('my-company-id');
    expect(corporationProjectsStore.loading.value).toBe(true);

    dispatchForce({
      type: 'CORPORATION_DATA',
      actionId: corpReq.payload.actionId,
      data: {
        id: 'corp-1',
        name: '琉璃主权资本',
        code: 'FOXV',
        totalShares: 8000,
        shareholders: [
          {
            company: { id: 'my-company-id', name: 'Me', code: 'ME' },
            shares: 1000,
            relativeShare: 0.125,
          },
        ],
        balances: [],
      },
    });
    dispatchForce({
      type: 'CORPORATION_PROJECTS_DATA',
      actionId: projReq.payload.actionId,
      data: {
        corporationId: 'corp-1',
        projects: [
          {
            id: 'proj-wip',
            naturalId: 'P.WIP.1',
            type: 'HQ',
            address: {
              lines: [
                { entity: { id: 's2', naturalId: 'XX-001', name: 'Sys' }, type: 'SYSTEM' },
                { entity: { id: 'p2', naturalId: 'XX-001b', name: 'Unfinished' }, type: 'PLANET' },
              ],
            },
            completionDate: null,
          },
          {
            id: 'proj-hq',
            naturalId: 'P.XU.QTN',
            type: 'HQ',
            address: {
              lines: [
                {
                  entity: { id: 's1', naturalId: 'AW-844', name: 'Liuli Central Sector' },
                  type: 'SYSTEM',
                },
                { entity: { id: 'p1', naturalId: 'AW-844a', name: 'Euu' }, type: 'PLANET' },
              ],
            },
            completionDate: { timestamp: 1773488533676 },
          },
        ],
      },
    });

    expect(corporationStore.value?.code).toBe('FOXV');
    expect(corporationProjectsStore.fetched.value).toBe(true);
    expect(corporationProjectsStore.loading.value).toBe(false);
    expect(corporationHqPlanetId.value).toBe('AW-844a');
    expect(corporationHqPlanetName.value).toBe('Euu');

    // 打开其他集团的项目不应覆盖己方集团总部
    dispatch({
      type: 'CORPORATION_PROJECT_DATA',
      data: {
        id: 'foreign-hq-id',
        naturalId: 'P.OTHER.1',
        type: 'HQ',
        address: {
          lines: [{ entity: { id: 'pf', naturalId: 'ZZ-999z', name: 'Other' }, type: 'PLANET' }],
        },
        completionDate: { timestamp: 1800000000000 },
      },
    });
    expect(corporationHqPlanetId.value).toBe('AW-844a');
  });

  it('clears loading and marks fetched when player has no corporation (empty ack)', () => {
    expect(requestCorporationData()).toBe(true);
    const projReq = sentMessages[0] as { payload: { actionId: string } };
    dispatchActionAck({ actionId: projReq.payload.actionId, status: 5, message: null });

    expect(corporationProjectsStore.loading.value).toBe(false);
    expect(corporationProjectsStore.fetched.value).toBe(true);
    expect(corporationHqPlanetId.value).toBeUndefined();
  });

  it('keeps fetched=false and allows retry when server returns a non-empty error ack', () => {
    expect(requestCorporationData()).toBe(true);
    const projReq = sentMessages[0] as { payload: { actionId: string } };
    dispatchActionAck({
      actionId: projReq.payload.actionId,
      status: 500,
      message: { messageType: 'ERROR', payload: { message: 'Temporary failure' } },
    });

    expect(corporationProjectsStore.loading.value).toBe(false);
    expect(corporationProjectsStore.fetched.value).toBe(false);
    // 非空错误回执不锁定为“确认无总部”，服务恢复后可再次请求
    expect(requestCorporationData()).toBe(true);
    expect(sentMessages.length).toBe(4);
  });

  it('ignores foreign corporation projects before own corporationId is known and allows retry after timeout', () => {
    vi.useFakeTimers();
    try {
      // 未拉取己方集团前打开他人集团，绝不得污染己方 HQ 或置 fetched=true。
      dispatch({
        type: 'CORPORATION_PROJECTS_DATA',
        data: {
          corporationId: 'foreign-corp',
          projects: [
            {
              id: 'foreign-hq',
              naturalId: 'P.FOR.1',
              type: 'HQ',
              address: {
                lines: [
                  { entity: { id: 'pf', naturalId: 'ZZ-999z', name: 'Foreign' }, type: 'PLANET' },
                ],
              },
              completionDate: { timestamp: 1800000000000 },
            },
          ],
        },
      });
      expect(corporationProjectsStore.fetched.value).toBe(false);
      expect(corporationHqPlanetId.value).toBeUndefined();

      // 首次请求超时后不锁死，后续调用可正常重试。
      expect(requestCorporationData()).toBe(true);
      expect(corporationProjectsStore.loading.value).toBe(true);
      vi.advanceTimersByTime(10_500);
      expect(corporationProjectsStore.loading.value).toBe(false);
      expect(corporationProjectsStore.fetched.value).toBe(false);
      expect(requestCorporationData()).toBe(true);
      expect(sentMessages.length).toBe(4);
    } finally {
      vi.useRealTimers();
    }
  });
});
