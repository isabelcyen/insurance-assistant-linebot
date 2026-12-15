// 排程（Cron Triggers 以 UTC 設定）：
//   "30 23 * * *"   台灣 07:30 計算當日總表
//   "0 0 * * *"     台灣 08:00 推送每日總表
//   "*\/5 * * * *"  每 5 分鐘送出小時級提醒（例：約訪、調解前 1 小時）
import { fieldCrypto } from '../context';
import { now as envNow, type Env } from '../env';
import { computeDigest, formatAnchor } from '../domain/digest';
import { readSettings } from '../domain/settings';
import { helperRecipients } from '../domain/helpers';
import { renderTemplate } from '../domain/reminders';
import { all, first, run } from '../lib/db';
import { uuidv7 } from '../lib/id';
import { taipeiToday, weekday } from '../lib/time';
import { LineClient, text } from '../line/client';
import { digestMessages } from '../line/flex';

export async function computeAllDigests(env: Env, date: string) {
  const agents = await all<{ id: string; settings: string }>(env.DB, `SELECT id, settings FROM agent`);
  const t = envNow(env);
  for (const a of agents) {
    const payload = await computeDigest({ db: env.DB, crypto: fieldCrypto(env), agentId: a.id, date, now: t, settings: readSettings(a.settings) });
    await env.DB
      .prepare(
        `INSERT INTO daily_digest (id, agent_id, digest_date, payload, status, created_at) VALUES (?, ?, ?, ?, 'computed', ?)
         ON CONFLICT(agent_id, digest_date) DO UPDATE SET payload = excluded.payload WHERE daily_digest.status != 'sent'`,
      )
      .bind(uuidv7(), a.id, date, JSON.stringify(payload), t.toISOString())
      .run();
  }
}

export async function sendAllDigests(env: Env, date: string, line: LineClient) {
  const agents = await all<{ id: string; settings: string; line_user_id: string }>(env.DB, `SELECT id, settings, line_user_id FROM agent`);
  const t = envNow(env);
  for (const a of agents) {
    const settings = readSettings(a.settings);
    const wd = weekday(date);
    if (settings.skipWeekends && (wd === 0 || wd === 6)) continue;
    const existing = await first<{ id: string; status: string }>(env.DB, `SELECT id, status FROM daily_digest WHERE agent_id = ? AND digest_date = ?`, a.id, date);
    if (existing?.status === 'sent') continue;
    // 推播前重新計算，確保 07:30 之後的變更也納入
    const payload = await computeDigest({ db: env.DB, crypto: fieldCrypto(env), agentId: a.id, date, now: t, settings });
    const digestId = existing?.id ?? uuidv7();
    try {
      // 以日期＋業務員產生固定 retry key，重試時 LINE 不會重複推播
      await line.push(a.line_user_id, digestMessages(payload, env.LIFF_URL), await retryKey(`${a.id}:${date}`));
      await env.DB.batch([
        env.DB
          .prepare(
            `INSERT INTO daily_digest (id, agent_id, digest_date, payload, status, sent_at, created_at) VALUES (?, ?, ?, ?, 'sent', ?, ?)
             ON CONFLICT(agent_id, digest_date) DO UPDATE SET payload = excluded.payload, status = 'sent', sent_at = excluded.sent_at, error = NULL`,
          )
          .bind(digestId, a.id, date, JSON.stringify(payload), t.toISOString(), t.toISOString()),
        env.DB.prepare(`UPDATE reminder_occurrence SET status = 'sent', sent_at = ?, digest_id = ? WHERE agent_id = ? AND fire_date = ? AND kind = 'digest' AND status = 'scheduled'`).bind(t.toISOString(), digestId, a.id, date),
      ]);
      await pushToHelpers(env, line, a.id, digestMessages(payload, env.LIFF_URL), `${a.id}:${date}`);
    } catch (e) {
      console.error('digest push failed', a.id, e);
      await env.DB
        .prepare(
          `INSERT INTO daily_digest (id, agent_id, digest_date, payload, status, error, created_at) VALUES (?, ?, ?, ?, 'failed', ?, ?)
           ON CONFLICT(agent_id, digest_date) DO UPDATE SET status = 'failed', error = excluded.error`,
        )
        .bind(digestId, a.id, date, JSON.stringify(payload), String(e).slice(0, 500), t.toISOString())
        .run();
      throw e; // 讓 Cron 記錄失敗；下一次排程（或手動重送）會補送
    }
  }
}

/** 送出已到時間的小時級提醒 */
export async function sendDueExactReminders(env: Env, line: LineClient) {
  const t = envNow(env);
  const due = await all<{ id: string; agent_id: string; rule_id: string; offset_minutes: number; line_user_id: string; message: string | null; anchor_date: string; anchor_at: string | null; name: string; title: string; case_id: string; is_closed: number }>(
    env.DB,
    `SELECT o.id, o.agent_id, o.rule_id, o.offset_minutes, a.line_user_id, r.message, r.anchor_date, r.anchor_at, cu.name, c.title, c.id AS case_id, c.is_closed
       FROM reminder_occurrence o
       JOIN reminder_rule r ON r.id = o.rule_id
       JOIN agent a ON a.id = o.agent_id
       JOIN cases c ON c.id = r.case_id
       JOIN customer cu ON cu.id = c.customer_id
      WHERE o.kind = 'exact' AND o.status = 'scheduled' AND o.fire_at <= ? AND r.active = 1
      ORDER BY o.fire_at LIMIT 100`,
    t.toISOString(),
  );
  for (const o of due) {
    if (o.is_closed) {
      await run(env.DB, `UPDATE reminder_occurrence SET status = 'cancelled' WHERE id = ?`, o.id);
      continue;
    }
    // 錯過太久（> 2 小時，例如服務中斷）就不送，避免約訪結束後才提醒
    const anchor = o.anchor_at ? Date.parse(o.anchor_at) : 0;
    if (anchor && t.getTime() > anchor) {
      await run(env.DB, `UPDATE reminder_occurrence SET status = 'skipped' WHERE id = ?`, o.id);
      continue;
    }
    const lead = o.offset_minutes >= 60 && o.offset_minutes % 60 === 0 ? `${o.offset_minutes / 60} 小時` : `${o.offset_minutes} 分鐘`;
    const body = renderTemplate(o.message, { 客戶姓名: o.name, 基準日: o.anchor_date, 基準時間: formatAnchor(o.anchor_date, o.anchor_at) }) || o.title;
    try {
      const msgs = [text(`⏰ ${lead}後：${body}\n案件：${o.title}\n${env.LIFF_URL}/cases/${o.case_id}`)];
      await line.push(o.line_user_id, msgs, await retryKey(o.id));
      await run(env.DB, `UPDATE reminder_occurrence SET status = 'sent', sent_at = ? WHERE id = ?`, t.toISOString(), o.id);
      await pushToHelpers(env, line, o.agent_id, msgs, o.id);
    } catch (e) {
      console.error('exact reminder failed', o.id, e);
    }
  }
}

/** 同步推給協助者；個別失敗只記錄，不影響業務員本人的推播狀態 */
async function pushToHelpers(env: Env, line: LineClient, agentId: string, messages: Parameters<LineClient['push']>[1], seed: string) {
  for (const to of await helperRecipients(env.DB, agentId)) {
    try {
      await line.push(to, messages, await retryKey(`${seed}:${to}`));
    } catch (e) {
      console.error('helper push failed', agentId, e);
    }
  }
}

/** 由字串產生穩定的 UUID 格式 retry key */
async function retryKey(seed: string): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(seed)));
  h[6] = (h[6] & 0x0f) | 0x40;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = [...h.slice(0, 16)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

export async function runScheduled(cron: string, env: Env) {
  const line = new LineClient(env.LINE_ASSISTANT_ACCESS_TOKEN);
  const today = taipeiToday(envNow(env));
  if (cron === '30 23 * * *') return computeAllDigests(env, today);
  if (cron === '0 0 * * *') return sendAllDigests(env, today, line);
  if (cron === '*/5 * * * *') return sendDueExactReminders(env, line);
  console.warn('unknown cron', cron);
}

