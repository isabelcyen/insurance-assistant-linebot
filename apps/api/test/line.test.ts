import { describe, expect, it } from 'vitest';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { app } from '../src/index';
import { handleAssistantEvents, onTranscribed, type LineEvent } from '../src/line/assistant';
import { b64encode } from '../src/lib/crypto';
import { sendAllDigests, sendDueExactReminders } from '../src/jobs/scheduled';
import { digestMessages } from '../src/line/flex';
import { api, FakeLine, lastText, seedAgent, testEnv } from './helpers';

async function sign(secret: string, body: string) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64encode(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)));
}

let seq = 0;
function ev(userId: string, partial: Partial<LineEvent>): LineEvent {
  return { type: 'message', webhookEventId: `evt-${Date.now()}-${seq++}`, replyToken: 'rt', source: { type: 'user', userId }, ...partial };
}

describe('LINE Webhook', () => {
  it('簽章錯誤回 401，正確回 200', async () => {
    const e = testEnv();
    const body = JSON.stringify({ events: [] });
    const bad = await app.request('/line/webhook/assistant', { method: 'POST', body, headers: { 'x-line-signature': 'nope' } }, e, createExecutionContext());
    expect(bad.status).toBe(401);
    const ctx = createExecutionContext();
    const ok = await app.request('/line/webhook/assistant', { method: 'POST', body, headers: { 'x-line-signature': await sign(e.LINE_ASSISTANT_CHANNEL_SECRET, body) } }, e, ctx);
    await waitOnExecutionContext(ctx);
    expect(ok.status).toBe(200);
  });

  it('未綁定的使用者被拒絕；同一事件重送只處理一次', async () => {
    const e = testEnv({ BOOTSTRAP_CODE: undefined });
    const line = new FakeLine();
    const event = ev('Ustranger', { message: { id: 'm1', type: 'text', text: '你好' } });
    await handleAssistantEvents([event, event], { env: e, line, waitUntil: () => {} });
    expect(line.replies).toHaveLength(1);
    expect(lastText(line.replies[0])).toContain('僅供授權');
  });

  it('更新流程：點「更新」→ 傳文字與照片 →「完成」→「儲存」寫入訪談紀錄', async () => {
    const e = testEnv();
    const a = await seedAgent(e);
    const c = api(e, a.token);
    const cu = await c.post('/customers', { name: '王小明', mobile: '0912345678' });
    const k = await c.post('/cases', { case_type: 'renewal', customer_id: cu.json.id, title: '王小明 車險續保' });
    const line = new FakeLine();
    const deps = { env: e, line, waitUntil: () => {} };
    await handleAssistantEvents([ev(a.lineUserId, { type: 'postback', postback: { data: `a=update&case=${k.json.id}` } })], deps);
    expect(lastText(line.replies.at(-1))).toContain('更新「王小明 車險續保」');
    await handleAssistantEvents([ev(a.lineUserId, { message: { id: 'm2', type: 'text', text: '客戶想比較 B 方案，下週三再聯絡' } })], deps);
    await handleAssistantEvents([ev(a.lineUserId, { message: { id: 'img1', type: 'image' } })], deps);
    expect(lastText(line.replies.at(-1))).toContain('附件 1 個');
    await handleAssistantEvents([ev(a.lineUserId, { message: { id: 'm3', type: 'text', text: '完成' } })], deps);
    expect(JSON.stringify(line.replies.at(-1))).toContain('確認更新');
    await handleAssistantEvents([ev(a.lineUserId, { type: 'postback', postback: { data: `a=save&case=${k.json.id}` } })], deps);
    expect(lastText(line.replies.at(-1))).toContain('已儲存');
    const cs = await c.get(`/cases/${k.json.id}`);
    expect(cs.json.interactions).toHaveLength(1);
    expect(cs.json.interactions[0].content).toContain('B 方案');
    const att = await e.DB.prepare(`SELECT owner_type, owner_id FROM attachment WHERE agent_id = ?`).bind(a.id).first<any>();
    expect(att).toMatchObject({ owner_type: 'interaction', owner_id: cs.json.interactions[0].id });
  });

  it('語音逐字稿加入草稿並通知確認', async () => {
    const e = testEnv();
    const a = await seedAgent(e);
    const c = api(e, a.token);
    const cu = await c.post('/customers', { name: '陳大文' });
    const k = await c.post('/cases', { case_type: 'claim', customer_id: cu.json.id });
    const draft = JSON.stringify({ texts: [], transcripts: [], attachmentIds: ['att-1'], pendingAudio: 1 });
    await e.DB.prepare(`INSERT INTO line_session (line_user_id, agent_id, mode, case_id, draft, expires_at, updated_at) VALUES (?, ?, 'updating_case', ?, ?, ?, ?)`)
      .bind(a.lineUserId, a.id, k.json.id, draft, '2099-01-01T00:00:00Z', '2026-12-13T00:00:00Z')
      .run();
    const line = new FakeLine();
    await onTranscribed(e, line, { lineUserId: a.lineUserId, agentId: a.id, attachmentId: 'att-1', transcript: '客戶住院三天，需要診斷證明' });
    expect(lastText(line.pushes[0].messages)).toContain('逐字稿');
    const s = await e.DB.prepare(`SELECT draft FROM line_session WHERE line_user_id = ?`).bind(a.lineUserId).first<any>();
    expect(JSON.parse(s.draft)).toMatchObject({ transcripts: ['客戶住院三天，需要診斷證明'], pendingAudio: 0 });
  });

  it('傳客戶姓名或手機末 4 碼可查到案件；傳「今天」回覆今日總表（免費的 reply）', async () => {
    const e = testEnv();
    const a = await seedAgent(e);
    const c = api(e, a.token);
    const cu = await c.post('/customers', { name: '林美麗', mobile: '0922000111' });
    await c.post('/cases', { case_type: 'prospect', customer_id: cu.json.id, title: '林美麗 長照規劃' });
    const line = new FakeLine();
    await handleAssistantEvents([ev(a.lineUserId, { message: { id: 'q1', type: 'text', text: '0111' } })], { env: e, line, waitUntil: () => {} });
    expect(JSON.stringify(line.replies[0])).toContain('林美麗 長照規劃');
    await handleAssistantEvents([ev(a.lineUserId, { message: { id: 'q2', type: 'text', text: '今天' } })], { env: e, line, waitUntil: () => {} });
    expect(JSON.stringify(line.replies[1])).toContain('今日小助理待辦');
    expect(line.pushes).toHaveLength(0);
  });

  it('第一次以綁定碼建立業務員', async () => {
    const e = testEnv();
    await e.DB.prepare(`DELETE FROM agent WHERE role = 'owner' AND id NOT IN (SELECT agent_id FROM customer)`).run();
    const owners = await e.DB.prepare(`SELECT COUNT(*) AS n FROM agent WHERE role = 'owner'`).first<any>();
    const line = new FakeLine();
    await handleAssistantEvents([ev('Unewowner', { message: { id: 'b1', type: 'text', text: '綁定 SETUP-1234' } })], { env: e, line, waitUntil: () => {} });
    if (owners.n === 0) expect(lastText(line.replies[0])).toContain('綁定完成');
    else expect(lastText(line.replies[0])).toContain('已有業務員');
  });
});

describe('排程', () => {
  it('08:00 推送每日總表，重送不重複', async () => {
    const e = testEnv({ FAKE_NOW: '2026-12-21T00:00:00.000Z' });
    const a = await seedAgent(e);
    const c = api(e, a.token);
    const cu = await c.post('/customers', { name: '王小明' });
    await c.post('/policies', { customer_id: cu.json.id, line_of_business: 'auto', expiry_date: '2027-01-20', auto_create_renewal: true });
    const line = new FakeLine();
    await sendAllDigests(e, '2026-12-21', line);
    const mine = line.pushes.filter((p) => p.to === a.lineUserId);
    expect(mine).toHaveLength(1);
    expect(mine[0].retryKey).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.stringify(mine[0].messages)).toContain('王小明');
    await sendAllDigests(e, '2026-12-21', line);
    expect(line.pushes.filter((p) => p.to === a.lineUserId)).toHaveLength(1);
    const occ = await e.DB.prepare(`SELECT status FROM reminder_occurrence WHERE agent_id = ? AND fire_date = '2026-12-21'`).bind(a.id).first<any>();
    expect(occ.status).toBe('sent');
  });

  it('週末關閉時不推', async () => {
    const e = testEnv({ FAKE_NOW: '2026-12-19T00:00:00.000Z' }); // 週六
    const a = await seedAgent(e);
    await api(e, a.token).patch('/settings', { skipWeekends: true });
    const line = new FakeLine();
    await sendAllDigests(e, '2026-12-19', line);
    expect(line.pushes.filter((p) => p.to === a.lineUserId)).toHaveLength(0);
  });

  it('約訪前 1 小時：時間到才推，且只推一次', async () => {
    const setup = testEnv();
    const a = await seedAgent(setup);
    const c = api(setup, a.token);
    const cu = await c.post('/customers', { name: '李四' });
    await c.post('/cases', { case_type: 'new_business', customer_id: cu.json.id, title: '李四 新件', next_appointment_at: '2026-12-13T06:00:00.000Z' }); // 台灣 14:00
    const line = new FakeLine();
    await sendDueExactReminders(testEnv({ FAKE_NOW: '2026-12-13T04:55:00.000Z' }), line);
    expect(line.pushes.filter((p) => p.to === a.lineUserId)).toHaveLength(0);
    await sendDueExactReminders(testEnv({ FAKE_NOW: '2026-12-13T05:00:00.000Z' }), line);
    const mine = line.pushes.filter((p) => p.to === a.lineUserId);
    expect(mine).toHaveLength(1);
    expect(lastText(mine[0].messages)).toContain('1 小時後');
    expect(lastText(mine[0].messages)).toContain('12/13（日） 14:00');
    await sendDueExactReminders(testEnv({ FAKE_NOW: '2026-12-13T05:05:00.000Z' }), line);
    expect(line.pushes.filter((p) => p.to === a.lineUserId)).toHaveLength(1);
  });
});

describe('Flex 訊息', () => {
  it('超過 12 件時最後一張為「查看全部」', () => {
    const cards = Array.from({ length: 15 }, (_, i) => ({ key: `k${i}`, caseId: `c${i}`, customerId: 'cu', customerName: `客戶${i}`, mobile: null, category: 'renewal' as const, tags: [], title: `案件${i}`, status: '待聯繫', lines: [], documents: [], stale: false, priority: 1 }));
    const msgs = digestMessages({ date: '2026-12-14', total: 15, counts: { new_business: 0, renewal: 15, claim: 0, accident: 0, prospect: 0, doc_pending: 0, care: 0 }, cards }, 'https://liff.line.me/x');
    const carousel = (msgs[1] as any).contents.contents;
    expect(carousel).toHaveLength(12);
    expect(JSON.stringify(carousel[11])).toContain('還有 4 件');
  });
});

describe('部署檢查', () => {
  it('LineClient 會去掉 token 前後空白', async () => {
    let auth = '';
    const c = new (await import('../src/line/client')).LineClient(' tok \n', (async (_u: any, init: any) => {
      auth = init.headers.authorization;
      return new Response('{}', { status: 200 });
    }) as any);
    expect(await c.checkToken()).toBe(200);
    expect(auth).toBe('Bearer tok');
  });

  it('預設 fetcher 以全域函式呼叫 fetch（避免 Workers 的 Illegal invocation）', async () => {
    const orig = globalThis.fetch;
    let seenThis: unknown = 'unset';
    // 模擬 Workers 原生 fetch：被當成其他物件的方法呼叫就丟錯
    globalThis.fetch = function (this: unknown) {
      seenThis = this;
      if (this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation');
      return Promise.resolve(new Response('{}', { status: 200 }));
    } as any;
    try {
      const { LineClient } = await import('../src/line/client');
      expect(await new LineClient('tok').checkToken()).toBe(200);
      expect(seenThis === undefined || seenThis === globalThis).toBe(true);
    } finally {
      globalThis.fetch = orig;
    }
  });
});
