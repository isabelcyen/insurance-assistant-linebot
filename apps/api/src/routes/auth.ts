import { Hono, type MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { audit, fieldCrypto, type AppEnv } from '../context';
import { now } from '../env';
import { first, run } from '../lib/db';
import { ApiError, body } from '../lib/http';
import { signJwt, verifyJwt } from '../lib/jwt';
import { newTotpSecret, verifyTotp } from '../lib/totp';

export const requireAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const h = c.req.header('authorization') ?? '';
  const m = /^Bearer (.+)$/.exec(h);
  if (!m) throw new ApiError(401, 'UNAUTHENTICATED', '請先登入');
  const claims = await verifyJwt(m[1], c.env.JWT_SECRET, now(c.env).getTime());
  if (!claims) throw new ApiError(401, 'UNAUTHENTICATED', '登入已過期，請重新登入');
  c.set('agentId', claims.sub);
  c.set('lineUserId', claims.luid);
  c.set('mfa', claims.mfa);
  await next();
};

const ACCESS_TTL = 12 * 60 * 60; // LIFF／後台工作階段 12 小時

/** 向 LINE 驗證 LIFF 取得的 ID Token，回傳 LINE userId */
export async function verifyLineIdToken(idToken: string, channelId: string, fetcher: typeof fetch = fetch): Promise<string | null> {
  const res = await fetcher('https://api.line.me/oauth2/v2.1/verify', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ id_token: idToken, client_id: channelId }),
  });
  if (!res.ok) return null;
  const j = (await res.json()) as { sub?: string };
  return j.sub ?? null;
}

export const auth = new Hono<AppEnv>();

auth.post('/line', async (c) => {
  const input = await body(c, z.object({ id_token: z.string().min(10) }));
  const sub = await verifyLineIdToken(input.id_token, c.env.LINE_LOGIN_CHANNEL_ID);
  if (!sub) throw new ApiError(401, 'INVALID_ID_TOKEN', 'LINE 登入驗證失敗');
  const agent = await first<{ id: string; totp_secret_enc: string | null }>(c.env.DB, `SELECT id, totp_secret_enc FROM agent WHERE line_user_id = ?`, sub);
  if (!agent) throw new ApiError(403, 'NOT_AGENT', '此 LINE 帳號尚未綁定業務員');
  const t = now(c.env);
  const token = await signJwt({ sub: agent.id, luid: sub, mfa: false }, c.env.JWT_SECRET, ACCESS_TTL, t.getTime());
  await audit(c.env.DB, { agentId: agent.id, actor: `agent:${agent.id}`, action: 'login', detail: { method: 'line' }, ip: c.req.header('cf-connecting-ip'), now: t });
  return c.json({ access_token: token, expires_in: ACCESS_TTL, totp_enrolled: !!agent.totp_secret_enc });
});

/** 第一次設定二階段驗證：產生密鑰（回傳一次供掃描），以驗證碼確認後才生效 */
auth.post('/totp/enroll', requireAuth, async (c) => {
  const db = c.env.DB;
  const agentId = c.get('agentId');
  const a = await first<{ totp_secret_enc: string | null; name: string }>(db, `SELECT totp_secret_enc, name FROM agent WHERE id = ?`, agentId);
  if (a?.totp_secret_enc && !(await fieldCrypto(c.env).decrypt(a.totp_secret_enc))?.startsWith('pending:')) {
    throw new ApiError(409, 'ALREADY_ENROLLED', '已設定二階段驗證');
  }
  const secret = newTotpSecret();
  await run(db, `UPDATE agent SET totp_secret_enc = ? WHERE id = ?`, await fieldCrypto(c.env).encrypt(`pending:${secret}`), agentId);
  const label = encodeURIComponent(`保險小助理:${a?.name ?? 'agent'}`);
  return c.json({ secret, otpauth_url: `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent('保險小助理')}` });
});

auth.post('/totp/verify', requireAuth, async (c) => {
  const input = await body(c, z.object({ code: z.string().regex(/^\d{6}$/) }));
  const db = c.env.DB;
  const agentId = c.get('agentId');
  const fc = fieldCrypto(c.env);
  const a = await first<{ totp_secret_enc: string | null }>(db, `SELECT totp_secret_enc FROM agent WHERE id = ?`, agentId);
  const stored = await fc.decrypt(a?.totp_secret_enc);
  if (!stored) throw new ApiError(409, 'NOT_ENROLLED', '尚未設定二階段驗證');
  const pending = stored.startsWith('pending:');
  const secret = pending ? stored.slice(8) : stored;
  const t = now(c.env);
  if (!(await verifyTotp(secret, input.code, t.getTime()))) {
    await audit(db, { agentId, actor: `agent:${agentId}`, action: 'totp_failed', ip: c.req.header('cf-connecting-ip'), now: t });
    throw new ApiError(401, 'INVALID_CODE', '驗證碼錯誤');
  }
  if (pending) await run(db, `UPDATE agent SET totp_secret_enc = ? WHERE id = ?`, await fc.encrypt(secret), agentId);
  const token = await signJwt({ sub: agentId, luid: c.get('lineUserId'), mfa: true }, c.env.JWT_SECRET, ACCESS_TTL, t.getTime());
  return c.json({ access_token: token, expires_in: ACCESS_TTL });
});

