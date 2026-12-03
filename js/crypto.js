// 暗号化した問題データ（GitHub Pages 用）を開く。
// - data.enc は tools/build.py が作る：PBKDF2-SHA256 で合言葉から鍵を作り、AES-256-GCM で gzip した JSON を暗号化
// - 一度開けた鍵はこの端末に記憶する（合言葉そのものは保存しない）
const KEY_STORE = 'atpl.key';

export const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
export function toB64(u8) {
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
  return btoa(s);
}

let KEY = null;

/** 合言葉から 256bit の鍵を作る */
export async function deriveKey(pass, kdf) {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pass.normalize('NFC')), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: fromB64(kdf.salt), iterations: kdf.iter }, base, 256,
  );
  return new Uint8Array(bits);
}

export function cachedKey(kdf) {
  try {
    const k = JSON.parse(localStorage.getItem(KEY_STORE));
    return k && k.salt === kdf.salt ? fromB64(k.key) : null;
  } catch { return null; }
}
export const saveKey = (kdf, raw) => localStorage.setItem(KEY_STORE, JSON.stringify({ salt: kdf.salt, key: toB64(raw) }));
export const forgetKey = () => localStorage.removeItem(KEY_STORE);
export const hasKey = () => !!localStorage.getItem(KEY_STORE);

/** data.enc を開く。鍵が違えば例外 */
export async function openEnvelope(env, raw) {
  const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(env.iv) }, key, fromB64(env.ct));
  const text = await new Response(new Blob([pt]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
  KEY = key;
  return JSON.parse(text);
}

/** 画像など（先頭12バイトが IV、残りが暗号文）を復号する */
export async function decryptBytes(buf) {
  const u = new Uint8Array(buf);
  return crypto.subtle.decrypt({ name: 'AES-GCM', iv: u.subarray(0, 12) }, KEY, u.subarray(12));
}
