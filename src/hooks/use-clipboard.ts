export function useClipboard() {
  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (e) {
      console.error('Failed to copy to clipboard', e);
      return false;
    }
  }

  return { copy };
}
