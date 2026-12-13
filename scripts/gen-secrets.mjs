// 產生部署用金鑰：node scripts/gen-secrets.mjs
// 輸出後依序貼到 `npx wrangler secret put <名稱>`，並另外安全保存（遺失 FIELD_KEYS 將無法解密資料）
import { randomBytes } from 'node:crypto';
const b64 = (n) => randomBytes(n).toString('base64');
console.log('FIELD_KEYS      =', JSON.stringify({ 1: b64(32) }));
console.log('BLIND_INDEX_KEY =', b64(32));
console.log('JWT_SECRET      =', b64(48));
console.log('BOOTSTRAP_CODE  =', randomBytes(6).toString('hex').toUpperCase());
