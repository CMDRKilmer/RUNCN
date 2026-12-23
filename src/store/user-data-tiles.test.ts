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

  it('does not let a stale watcher delete or overwrite a replacement state object', async () => {
    const oldState = getTileState<{ value?: string }>('contgen-import-embed');
    oldState.value = 'old';
    await nextTick();
    expect(mockUserData.tileState['contgen-import-embed']).toEqual({ value: 'old' });

    // 模拟外部裁剪删除后，新调用挂入全新的对象。
    delete mockUserData.tileState['contgen-import-embed'];
    const freshState = getTileState<{ value?: string }>('contgen-import-embed');
    freshState.value = 'fresh';
    await nextTick();
    expect(mockUserData.tileState['contgen-import-embed']).toEqual({ value: 'fresh' });

    // 清空旧引用不应误删新对象；重写旧引用也不应覆盖新对象。
    delete oldState.value;
    await nextTick();
    expect(mockUserData.tileState['contgen-import-embed']).toEqual({ value: 'fresh' });

    oldState.value = 'stale';
    await nextTick();
    expect(mockUserData.tileState['contgen-import-embed']).toEqual({ value: 'fresh' });
  });
});
