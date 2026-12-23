import { beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick, reactive } from 'vue';

const { mockUserData } = vi.hoisted(() => ({
  mockUserData: {
    tileState: {} as Record<string, Record<string, unknown>>,
  },
}));

vi.mock('@src/store/user-data', () => ({
  userData: mockUserData,
}));

vi.mock('@src/infrastructure/prun-api/data/tiles', () => ({
  tilesStore: {
    entities: { value: undefined },
    listener: undefined,
  },
}));

vi.mock('@src/infrastructure/prun-api/data/screens', () => ({
  context: { value: undefined },
}));

vi.mock('@src/infrastructure/prun-api/data/user-data', () => ({
  companyContextId: { value: undefined },
}));

import { getTileState } from './user-data-tiles';

describe('getTileState', () => {
  beforeEach(() => {
    mockUserData.tileState = reactive({});
  });

  it('shares the same reactive object across concurrent persistent calls before Vue flush', async () => {
    const first = getTileState<{ entries?: Record<string, string> }>('contgen-import-embed');
    const second = getTileState<{ entries?: Record<string, string> }>('contgen-import-embed');

    expect(first).toBe(second);
    first.entries ??= {};
    first.entries['CD-AAAA-0001'] = 'a';
    second.entries ??= {};
    second.entries['CD-BBBB-0002'] = 'b';

    await nextTick();
    expect(mockUserData.tileState['contgen-import-embed']).toEqual({
      entries: {
        'CD-AAAA-0001': 'a',
        'CD-BBBB-0002': 'b',
      },
    });
  });
});
