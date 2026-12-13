import { b64decode } from '../lib/crypto';

/** 驗證 x-line-signature（HMAC-SHA256(channel secret, raw body) 的 base64），常數時間比較 */
export async function verifyLineSignature(channelSecret: string, rawBody: string, signature: string | null): Promise<boolean> {
  if (!signature) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(channelSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  let sig: Uint8Array;
  try {
    sig = b64decode(signature);
  } catch {
    return false;
  }
  // subtle.verify 本身為常數時間比較
  return crypto.subtle.verify('HMAC', key, sig, new TextEncoder().encode(rawBody));
}
