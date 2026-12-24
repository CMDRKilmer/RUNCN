import { describe, expect, it } from 'vitest';
import { dispatch } from '@src/infrastructure/prun-api/data/api-messages';
import { cxobStore } from './cxob';

describe('prun-api/data/cxob resetVersion', () => {
  it('increments resetVersion on CLIENT_CONNECTION_OPENED even when fetched is already false', () => {
    const startVersion = cxobStore.resetVersion.value;

    dispatch({ type: 'CLIENT_CONNECTION_OPENED' });
    expect(cxobStore.fetched.value).toBe(false);
    expect(cxobStore.resetVersion.value).toBe(startVersion + 1);

    // Second reconnect while fetched is still false must still bump resetVersion.
    dispatch({ type: 'CLIENT_CONNECTION_OPENED' });
    expect(cxobStore.fetched.value).toBe(false);
    expect(cxobStore.resetVersion.value).toBe(startVersion + 2);
  });

  it('clears getByTicker and bumps resetVersion when fetched transitions from true to false', () => {
    const startVersion = cxobStore.resetVersion.value;

    dispatch({
      type: 'COMEX_BROKER_DATA',
      data: { id: 'b-wipe', ticker: 'WIPE.IC1', supply: 42 },
    });
    expect(cxobStore.fetched.value).toBe(true);
    expect(cxobStore.getByTicker('WIPE.IC1')?.supply).toBe(42);

    dispatch({ type: 'CLIENT_CONNECTION_OPENED' });
    expect(cxobStore.fetched.value).toBe(false);
    expect(cxobStore.getByTicker('WIPE.IC1')).toBeUndefined();
    expect(cxobStore.resetVersion.value).toBe(startVersion + 1);

    dispatch({
      type: 'COMEX_BROKER_DATA',
      data: { id: 'b-wipe', ticker: 'WIPE.IC1', supply: 99 },
    });
    expect(cxobStore.fetched.value).toBe(true);
    expect(cxobStore.getByTicker('WIPE.IC1')?.supply).toBe(99);
  });
});
