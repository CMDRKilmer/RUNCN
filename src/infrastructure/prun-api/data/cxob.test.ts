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
});
