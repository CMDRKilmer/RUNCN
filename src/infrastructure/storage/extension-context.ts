export function isExtensionContextValid(): boolean {
  try {
    return (
      typeof chrome !== 'undefined' &&
      typeof chrome.runtime !== 'undefined' &&
      typeof chrome.runtime.id === 'string' &&
      chrome.runtime.id.length > 0
    );
  } catch {
    return false;
  }
}

const CONTEXT_INVALIDATED_PATTERN = /extension context invalidated/i;

export function isExtensionContextInvalidatedError(error: unknown): boolean {
  if (typeof error === 'string') {
    return CONTEXT_INVALIDATED_PATTERN.test(error);
  }
  if (error instanceof Error) {
    return CONTEXT_INVALIDATED_PATTERN.test(error.message);
  }
  return false;
}
