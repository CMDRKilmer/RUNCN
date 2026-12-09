// Shared challenge-response helper for the privileged IPC handshake.
//
// The per-session nonce never travels over the transferred MessagePort.
// The host (content script) sends a random challenge on the candidate
// port, the page answers with HMAC-SHA-256(nonce, challenge). A listener
// that manages to observe the port therefore only learns a
// challenge-bound MAC instead of a reusable secret, and cannot use it to
// authenticate a port of its own: every candidate port receives a fresh
// challenge, so a captured proof is useless on another port.
//
// The helper lives in its own module because both sides of the handshake
// need it: the page bundle (MAIN world) and the content script bundle
// (ISOLATED world) each inline their own copy.

const encoder = new TextEncoder();

function bytesToBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) {
    s += String.fromCharCode(bytes[i] as number);
  }
  return btoa(s);
}

export async function computeIpcAuthProof(nonce: string, challenge: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(nonce) as BufferSource,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    encoder.encode(challenge) as BufferSource,
  );
  return bytesToBase64(new Uint8Array(signature));
}

export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}
