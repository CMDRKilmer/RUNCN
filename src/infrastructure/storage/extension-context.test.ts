import { afterEach, describe, expect, it, vi } from 'vitest';
import { isExtensionContextInvalidatedError, isExtensionContextValid } from './extension-context';

describe('extension-context', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('treats a missing or empty runtime id as an invalid extension context', () => {
    vi.stubGlobal('chrome', undefined);
    expect(isExtensionContextValid()).toBe(false);

    vi.stubGlobal('chrome', { runtime: {} });
    expect(isExtensionContextValid()).toBe(false);

    vi.stubGlobal('chrome', { runtime: { id: 'extension-id' } });
    expect(isExtensionContextValid()).toBe(true);
  });

  it('recognises extension-context-invalidated errors only', () => {
    expect(isExtensionContextInvalidatedError(new Error('Extension context invalidated.'))).toBe(
      true,
    );
    expect(isExtensionContextInvalidatedError('Extension context invalidated.')).toBe(true);
    expect(isExtensionContextInvalidatedError(new Error('QUOTA_BYTES quota exceeded'))).toBe(false);
  });
});
