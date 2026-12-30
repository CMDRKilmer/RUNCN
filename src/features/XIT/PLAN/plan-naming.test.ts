import { describe, expect, it, vi } from 'vitest';

vi.mock('@src/infrastructure/prun-api/data/planets', () => ({
  planetsStore: {
    find: (input: string) => {
      const normalized = input.trim().toUpperCase();
      return normalized === 'LS-014A' ? { naturalId: 'LS-014a' } : undefined;
    },
  },
}));

import { planetNaturalId, planetToken } from './plan-naming';

describe('planet naming', () => {
  it('resolves case-insensitive planet input to its natural ID', () => {
    expect(planetNaturalId(' ls-014a ')).toBe('LS-014a');
    expect(planetToken('LS-014A')).toBe('LS-014a');
  });

  it('falls back to a token without whitespace or underscores', () => {
    expect(planetToken(' LS_015b ')).toBe('LS-015b');
  });
});
