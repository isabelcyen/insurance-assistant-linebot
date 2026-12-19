/**
 * 敏感欄位應用層加密（第二層加密，D1 本身已有靜態加密）。
 *
 * - 加密：AES-256-GCM，每筆隨機 96-bit IV，格式 `v<金鑰版本>:<iv b64>:<ciphertext b64>`
 * - 盲索引：HMAC-SHA256（另一把金鑰），用於等值搜尋（手機、車牌、保單號）
 *
 * 金鑰以 base64 形式存在 Workers Secrets：
 *   FIELD_KEYS      JSON，例如 {"1":"<32 bytes b64>","2":"..."}；最大版本號為目前加密用金鑰
 *   BLIND_INDEX_KEY <32 bytes b64>
 */

const enc = new TextEncoder();
const dec = new TextDecoder();

export function b64encode(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

export function b64decode(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export interface CryptoEnv {
  FIELD_KEYS: string;
  BLIND_INDEX_KEY: string;
}

export class FieldCrypto {
  private aesKeys = new Map<number, Promise<CryptoKey>>();
  private hmacKey: Promise<CryptoKey>;
  private currentVersion: number;
  private rawKeys: Record<string, string>;

  constructor(env: CryptoEnv) {
    let parsed: Record<string, string>;
    try {
      parsed = JSON.parse(env.FIELD_KEYS);
    } catch {
      throw new Error('FIELD_KEYS must be JSON like {"1":"<base64 32 bytes>"}');
    }
    const versions = Object.keys(parsed).map(Number).filter((n) => Number.isInteger(n) && n > 0);
    if (versions.length === 0) throw new Error('FIELD_KEYS has no keys');
    this.rawKeys = parsed;
    this.currentVersion = Math.max(...versions);
    const hk = b64decode(env.BLIND_INDEX_KEY);
    if (hk.length < 32) throw new Error('BLIND_INDEX_KEY must be at least 32 bytes');
    this.hmacKey = crypto.subtle.importKey('raw', hk, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  }

  private key(version: number): Promise<CryptoKey> {
    let k = this.aesKeys.get(version);
    if (!k) {
      const raw = this.rawKeys[String(version)];
      if (!raw) throw new Error(`Unknown field key version ${version}`);
      const bytes = b64decode(raw);
      if (bytes.length !== 32) throw new Error(`Field key v${version} must be 32 bytes`);
      k = crypto.subtle.importKey('raw', bytes, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
      this.aesKeys.set(version, k);
    }
    return k;
  }

  async encrypt(plain: string | null | undefined): Promise<string | null> {
    if (plain === null || plain === undefined || plain === '') return null;
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await this.key(this.currentVersion), enc.encode(plain));
    return `v${this.currentVersion}:${b64encode(iv)}:${b64encode(ct)}`;
  }

  async decrypt(token: string | null | undefined): Promise<string | null> {
    if (!token) return null;
    const m = /^v(\d+):([A-Za-z0-9+/=]+):([A-Za-z0-9+/=]+)$/.exec(token);
    if (!m) throw new Error('Malformed ciphertext');
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64decode(m[2]) }, await this.key(Number(m[1])), b64decode(m[3]));
    return dec.decode(pt);
  }

  async encryptJson(v: unknown): Promise<string | null> {
    if (v === null || v === undefined) return null;
    return this.encrypt(JSON.stringify(v));
  }

  async decryptJson<T>(token: string | null | undefined): Promise<T | null> {
    const s = await this.decrypt(token);
    return s === null ? null : (JSON.parse(s) as T);
  }

  /** 盲索引：先正規化再計算 HMAC；scope 用來區分欄位，避免跨欄位比對 */
  async blindIndex(scope: string, value: string | null | undefined): Promise<string | null> {
    if (!value) return null;
    const norm = normalizeForIndex(scope, value);
    if (!norm) return null;
    const sig = await crypto.subtle.sign('HMAC', await this.hmacKey, enc.encode(`${scope}:${norm}`));
    return b64encode(sig);
  }
}

/** 正規化：手機去除符號、車牌轉大寫去空白與連字號 */
export function normalizeForIndex(scope: string, value: string): string {
  const v = value.trim();
  switch (scope) {
    case 'mobile':
    case 'mobile4': {
      let digits = v.replace(/\D/g, '');
      if (digits.startsWith('886')) digits = '0' + digits.slice(3);
      return scope === 'mobile4' ? digits.slice(-4) : digits;
    }
    case 'plate':
      return v.toUpperCase().replace(/[\s\-－]/g, '');
    case 'policy_no':
    case 'national_id':
      return v.toUpperCase().replace(/\s/g, '');
    default:
      return v;
  }
}

/** 遮蔽顯示：0912345678 → 0912-***-678 */
export function maskMobile(m: string | null): string | null {
  if (!m) return null;
  const d = m.replace(/\D/g, '');
  if (d.length < 7) return '***';
  return `${d.slice(0, 4)}-***-${d.slice(-3)}`;
}

/** 隱私模式下的姓名遮蔽：王小明 → 王○明；李四 → 李○ */
export function maskName(name: string): string {
  const chars = [...name];
  if (chars.length <= 1) return name;
  if (chars.length === 2) return chars[0] + '○';
  return chars[0] + '○'.repeat(chars.length - 2) + chars[chars.length - 1];
}

/** 產生新金鑰（部署前在本機執行一次：node -e 或測試中使用） */
export function generateKeyB64(): string {
  return b64encode(crypto.getRandomValues(new Uint8Array(32)));
}
