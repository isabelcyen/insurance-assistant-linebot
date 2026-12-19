import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { secureHeaders } from 'hono/secure-headers';
import type { AppEnv } from './context';
import type { Env, JobMessage } from './env';
import { errorResponse } from './lib/http';
import { verifyLineSignature } from './line/signature';
import { LineClient } from './line/client';
import { handleAssistantEvents, type LineEvent } from './line/assistant';
import { auth, requireAuth } from './routes/auth';
import { customers } from './routes/customers';
import { policies } from './routes/policies';
import { cases } from './routes/cases';
import { misc } from './routes/misc';
import { imports } from './routes/imports';
import { policyImport } from './routes/policyImport';
import { runScheduled } from './jobs/scheduled';
import { handleQueue } from './jobs/queue';

export const app = new Hono<AppEnv>();

app.use('*', secureHeaders());
app.onError(errorResponse);
app.notFound((c) => c.json({ error: { code: 'NOT_FOUND', message: '找不到此路徑' } }, 404));

app.get('/health', (c) => c.json({ ok: true }));

/** 部署檢查：確認各項設定是否齊全、LINE access token 是否有效（不回傳任何密鑰內容） */
app.get('/health/line', async (c) => {
  const e = c.env;
  let tokenStatus = 0;
  let tokenError = '';
  try {
    tokenStatus = await new LineClient(e.LINE_ASSISTANT_ACCESS_TOKEN).checkToken();
  } catch (err) {
    tokenStatus = -1;
    tokenError = err instanceof Error ? `${err.name}: ${err.message}`.slice(0, 200) : 'unknown';
  }
  const set = (v?: string) => !!v && v.trim().length > 0;
  const checks = {
    access_token: tokenStatus === 200 ? 'ok' : tokenStatus === 401 ? 'invalid（LINE_ASSISTANT_ACCESS_TOKEN 錯誤或已失效）' : `error ${tokenStatus}${tokenError ? ` ${tokenError}` : ''}`,
    channel_secret: set(e.LINE_ASSISTANT_CHANNEL_SECRET) ? 'set' : 'missing',
    login_channel_id: /^\d+$/.test((e.LINE_LOGIN_CHANNEL_ID ?? '').trim()) ? 'ok' : 'invalid',
    bootstrap_code: set(e.BOOTSTRAP_CODE) ? 'set' : 'missing',
    field_keys: set(e.FIELD_KEYS) ? 'set' : 'missing',
    owner_bound: !!(await e.DB.prepare(`SELECT 1 FROM agent WHERE role = 'owner' LIMIT 1`).first()),
  };
  return c.json({ ok: tokenStatus === 200, checks });
});

/** 「保險小助理」Webhook：驗簽 → 立即回 200 → 背景處理 */
app.post('/line/webhook/assistant', async (c) => {
  const raw = await c.req.text();
  const ok = await verifyLineSignature((c.env.LINE_ASSISTANT_CHANNEL_SECRET ?? '').trim(), raw, c.req.header('x-line-signature') ?? null);
  if (!ok) return c.json({ error: { code: 'BAD_SIGNATURE', message: 'invalid signature' } }, 401);
  const payload = JSON.parse(raw) as { events?: LineEvent[] };
  const events = payload.events ?? [];
  const line = new LineClient(c.env.LINE_ASSISTANT_ACCESS_TOKEN);
  c.executionCtx.waitUntil(handleAssistantEvents(events, { env: c.env, line, waitUntil: (p) => c.executionCtx.waitUntil(p) }));
  return c.json({ ok: true });
});

const api = new Hono<AppEnv>();
api.use('*', cors({ origin: (o, c) => (c.env.ALLOWED_ORIGINS ?? '').split(',').includes(o) ? o : null, allowHeaders: ['authorization', 'content-type', 'if-match', 'idempotency-key'], allowMethods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'], credentials: false }));
api.route('/auth', auth);
api.use('*', async (c, next) => {
  if (c.req.path.startsWith('/api/v1/auth/line')) return next();
  return requireAuth(c, next);
});
api.route('/customers', customers);
api.route('/policies', policies);
api.route('/cases', cases);
api.route('/imports', policyImport); // 須在 imports 之前（避免 /:id 吃掉 /pdf）
api.route('/imports', imports);
api.route('/', misc);
app.route('/api/v1', api);

export default {
  fetch: app.fetch,
  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(runScheduled(event.cron, env));
  },
  async queue(batch: MessageBatch<JobMessage>, env: Env) {
    await handleQueue(batch, env);
  },
} satisfies ExportedHandler<Env, JobMessage>;
