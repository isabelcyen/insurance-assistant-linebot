/**
 * 協助者（家人、助理）：以自己的 LINE 帳號共用業務員的資料。
 * - 業務員在小助理傳「邀請協助者」取得 24 小時有效的一次性邀請碼
 * - 協助者加好友後傳「加入 <邀請碼>」
 * - 協助者可查詢與更新案件、可收推播；不能再邀請或移除別人
 */
import { all, first, run } from '../lib/db';

export const MAX_HELPERS = 3;
const INVITE_TTL_MS = 24 * 60 * 60 * 1000;
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 去掉易混淆的 I、O、0、1

export interface LineIdentity {
  agentId: string;
  settings: string;
  isHelper: boolean;
}

/** 依 LINE userId 找出所屬業務員（本人或協助者） */
export async function resolveLineUser(db: D1Database, lineUserId: string): Promise<LineIdentity | null> {
  const a = await first<{ id: string; settings: string }>(db, `SELECT id, settings FROM agent WHERE line_user_id = ?`, lineUserId);
  if (a) return { agentId: a.id, settings: a.settings, isHelper: false };
  const h = await first<{ id: string; settings: string }>(
    db,
    `SELECT a.id, a.settings FROM agent_helper h JOIN agent a ON a.id = h.agent_id WHERE h.line_user_id = ?`,
    lineUserId,
  );
  return h ? { agentId: h.id, settings: h.settings, isHelper: true } : null;
}

/** 要一起收推播的協助者 */
export async function helperRecipients(db: D1Database, agentId: string): Promise<string[]> {
  const rows = await all<{ line_user_id: string }>(db, `SELECT line_user_id FROM agent_helper WHERE agent_id = ? AND receive_push = 1 ORDER BY created_at`, agentId);
  return rows.map((r) => r.line_user_id);
}

export async function countHelpers(db: D1Database, agentId: string): Promise<number> {
  return (await first<{ n: number }>(db, `SELECT COUNT(*) AS n FROM agent_helper WHERE agent_id = ?`, agentId))?.n ?? 0;
}

async function sha256Hex(s: string): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
  return [...h].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function randomCode(len = 8): string {
  const buf = new Uint8Array(len);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => ALPHABET[b % ALPHABET.length]).join('');
}

/** 產生新的邀請碼（同一業務員舊的未使用邀請碼一併作廢） */
export async function createInvite(db: D1Database, agentId: string, now: Date): Promise<{ code: string; expiresAt: Date }> {
  const code = randomCode();
  const expiresAt = new Date(now.getTime() + INVITE_TTL_MS);
  await db.batch([
    db.prepare(`DELETE FROM helper_invite WHERE agent_id = ? OR expires_at < ?`).bind(agentId, now.toISOString()),
    db.prepare(`INSERT INTO helper_invite (code_hash, agent_id, expires_at, created_at) VALUES (?, ?, ?, ?)`).bind(await sha256Hex(code), agentId, expiresAt.toISOString(), now.toISOString()),
  ]);
  return { code, expiresAt };
}

export type RedeemResult = 'ok' | 'invalid' | 'full';

/** 使用邀請碼加入成為協助者 */
export async function redeemInvite(db: D1Database, code: string, lineUserId: string, now: Date): Promise<RedeemResult> {
  const hash = await sha256Hex(code.trim().toUpperCase());
  const inv = await first<{ agent_id: string; expires_at: string }>(db, `SELECT agent_id, expires_at FROM helper_invite WHERE code_hash = ?`, hash);
  if (!inv || Date.parse(inv.expires_at) < now.getTime()) return 'invalid';
  if ((await countHelpers(db, inv.agent_id)) >= MAX_HELPERS) return 'full';
  await db.batch([
    db.prepare(`DELETE FROM helper_invite WHERE code_hash = ?`).bind(hash),
    db.prepare(`INSERT INTO agent_helper (line_user_id, agent_id, created_at) VALUES (?, ?, ?)`).bind(lineUserId, inv.agent_id, now.toISOString()),
  ]);
  return 'ok';
}

/** 移除這位業務員的所有協助者，並清掉他們的對話狀態與未用邀請碼 */
export async function removeAllHelpers(db: D1Database, agentId: string): Promise<number> {
  const n = await countHelpers(db, agentId);
  await db.batch([
    db.prepare(`DELETE FROM line_session WHERE agent_id = ? AND line_user_id IN (SELECT line_user_id FROM agent_helper WHERE agent_id = ?)`).bind(agentId, agentId),
    db.prepare(`DELETE FROM agent_helper WHERE agent_id = ?`).bind(agentId),
    db.prepare(`DELETE FROM helper_invite WHERE agent_id = ?`).bind(agentId),
  ]);
  return n;
}

/** 後台二階段驗證密鑰：本人存在 agent，協助者存在 agent_helper（各自獨立） */
export async function getTotpEnc(db: D1Database, agentId: string, lineUserId: string): Promise<string | null> {
  const h = await first<{ totp_secret_enc: string | null }>(db, `SELECT totp_secret_enc FROM agent_helper WHERE agent_id = ? AND line_user_id = ?`, agentId, lineUserId);
  if (h) return h.totp_secret_enc;
  return (await first<{ totp_secret_enc: string | null }>(db, `SELECT totp_secret_enc FROM agent WHERE id = ?`, agentId))?.totp_secret_enc ?? null;
}

export async function setTotpEnc(db: D1Database, agentId: string, lineUserId: string, enc: string): Promise<void> {
  const r = await run(db, `UPDATE agent_helper SET totp_secret_enc = ? WHERE agent_id = ? AND line_user_id = ?`, enc, agentId, lineUserId);
  if (!r.meta.changes) await run(db, `UPDATE agent SET totp_secret_enc = ? WHERE id = ?`, enc, agentId);
}
