/** 待辦、今日總表、設定、提醒規則、附件 */
import { Hono } from 'hono';
import { z } from 'zod';
import { svc, type AppEnv } from '../context';
import { computeDigest } from '../domain/digest';
import { CASE_TYPE_LABEL, CATEGORY_META, CATEGORY_ORDER, STATUS_FLOW } from '../domain/cases';
import { regenerateOccurrences } from '../domain/reminderService';
import { readSettings } from '../domain/settings';
import { normalizeLeadMinutes, normalizeOffsets, planExactOccurrences, planOccurrences } from '../domain/reminders';
import { all, first, insertStmt, run, updateStmt } from '../lib/db';
import { ApiError, body, notFound } from '../lib/http';
import { uuidv7 } from '../lib/id';
import { isDateStr, taipeiToday } from '../lib/time';
import { getCaseRow } from './cases';

const iso = z.string().refine((s) => !Number.isNaN(Date.parse(s)) && /T/.test(s), 'ISO 8601 時間格式');
const dateStr = z.string().refine(isDateStr, '日期格式需為 YYYY-MM-DD');

export const misc = new Hono<AppEnv>();

/** 前端共用的定義：案件類型、狀態流程、分類顏色 */
misc.get('/meta', (c) => c.json({ case_types: CASE_TYPE_LABEL, status_flow: STATUS_FLOW, categories: CATEGORY_META, category_order: CATEGORY_ORDER }));

// ── 今日總表 ──
misc.get('/digest/:date', async (c) => {
  const { db, fc, agentId, now } = svc(c);
  const p = c.req.param('date');
  const date = p === 'today' ? taipeiToday(now) : p;
  if (!isDateStr(date)) throw new ApiError(422, 'VALIDATION_FAILED', '日期格式需為 YYYY-MM-DD 或 today');
  const agent = await first<{ settings: string }>(db, `SELECT settings FROM agent WHERE id = ?`, agentId);
  const payload = await computeDigest({ db, crypto: fc, agentId, date, now, settings: readSettings(agent?.settings) });
  return c.json(payload);
});

misc.get('/cases-stale', async (c) => {
  const { db, fc, agentId, now } = svc(c);
  const agent = await first<{ settings: string }>(db, `SELECT settings FROM agent WHERE id = ?`, agentId);
  const settings = readSettings(agent?.settings);
  const days = Number(c.req.query('days') ?? settings.staleDays);
  const payload = await computeDigest({ db, crypto: fc, agentId, date: taipeiToday(now), now, settings: { ...settings, staleDays: days } });
  return c.json({ items: payload.cards.filter((x) => x.stale) });
});

// ── 待辦 ──
misc.get('/tasks', async (c) => {
  const { db, agentId } = svc(c);
  const open = c.req.query('open') !== 'false';
  const rows = await all(
    db,
    `SELECT t.*, cu.name AS customer_name, c.title AS case_title, c.case_type FROM task t
       LEFT JOIN customer cu ON cu.id = t.customer_id LEFT JOIN cases c ON c.id = t.case_id
      WHERE t.agent_id = ? AND (t.done_at IS NULL) = ? ORDER BY t.due_at LIMIT 300`,
    agentId,
    open ? 1 : 0,
  );
  return c.json({ items: rows });
});

misc.post('/tasks', async (c) => {
  const { db, agentId, now } = svc(c);
  const input = await body(c, z.object({ case_id: z.string().optional().nullable(), customer_id: z.string().optional().nullable(), task_type: z.enum(['follow_up', 'appointment', 'document', 'care', 'other']), title: z.string().min(1).max(200), due_at: iso }));
  let customerId = input.customer_id ?? null;
  if (input.case_id) customerId = (await getCaseRow(db, agentId, input.case_id)).customer_id;
  const id = uuidv7();
  await insertStmt(db, 'task', { id, agent_id: agentId, case_id: input.case_id ?? null, customer_id: customerId, task_type: input.task_type, title: input.title, due_at: input.due_at, created_at: now.toISOString() }).run();
  return c.json({ id }, 201);
});

misc.patch('/tasks/:id', async (c) => {
  const { db, agentId } = svc(c);
  const input = await body(c, z.object({ title: z.string().min(1).max(200).optional(), due_at: iso.optional() }));
  const stmt = updateStmt(db, 'task', c.req.param('id'), input, 'AND agent_id = ?', [agentId]);
  if (stmt && !(await stmt.run()).meta.changes) throw notFound('待辦');
  return c.json({ ok: true });
});

misc.post('/tasks/:id/done', async (c) => {
  const { db, agentId, now } = svc(c);
  const res = await run(db, `UPDATE task SET done_at = ? WHERE id = ? AND agent_id = ? AND done_at IS NULL`, now.toISOString(), c.req.param('id'), agentId);
  if (!res.meta.changes) throw notFound('未完成的待辦');
  await run(db, `UPDATE cases SET last_activity_at = ? WHERE id = (SELECT case_id FROM task WHERE id = ?)`, now.toISOString(), c.req.param('id'));
  return c.json({ ok: true });
});

// ── 提醒規則 ──
misc.post('/reminder-rules/preview', async (c) => {
  const { now } = svc(c);
  const input = await body(c, z.object({ anchor_date: dateStr, anchor_at: iso.optional().nullable(), offsets_days: z.array(z.number().int()), lead_minutes: z.array(z.number().int()).optional(), recurring_yearly: z.boolean().optional() }));
  try {
    const today = taipeiToday(now);
    const items = [
      ...planOccurrences({ anchorDate: input.anchor_date, offsets: normalizeOffsets(input.offsets_days), today, recurringYearly: input.recurring_yearly }),
      ...(input.anchor_at ? planExactOccurrences({ anchorAt: input.anchor_at, leadMinutes: normalizeLeadMinutes(input.lead_minutes ?? []), now }) : []),
    ];
    return c.json({ items });
  } catch (e) {
    throw new ApiError(422, 'VALIDATION_FAILED', (e as Error).message);
  }
});

misc.patch('/reminder-rules/:id', async (c) => {
  const { db, agentId, now } = svc(c);
  const rule = await first<{ id: string }>(db, `SELECT id FROM reminder_rule WHERE id = ? AND agent_id = ?`, c.req.param('id'), agentId);
  if (!rule) throw notFound('提醒');
  const input = await body(
    c,
    z.object({ anchor_date: dateStr.optional(), anchor_at: iso.optional().nullable(), offsets_days: z.array(z.number().int().min(0).max(365)).optional(), lead_minutes: z.array(z.number().int().min(0).max(10080)).optional(), message: z.string().max(500).optional().nullable(), document_names: z.array(z.string()).optional(), active: z.boolean().optional() }),
  );
  const patch: Record<string, unknown> = { ...input, updated_at: now.toISOString() };
  if (input.offsets_days) patch.offsets_days = normalizeOffsets(input.offsets_days);
  if (input.lead_minutes) patch.lead_minutes = normalizeLeadMinutes(input.lead_minutes);
  await updateStmt(db, 'reminder_rule', rule.id, patch)!.run();
  if (input.anchor_date || input.anchor_at !== undefined) await run(db, `DELETE FROM reminder_occurrence WHERE rule_id = ?`, rule.id);
  await regenerateOccurrences(db, rule.id, now);
  return c.json({ ok: true });
});

misc.delete('/reminder-rules/:id', async (c) => {
  const { db, agentId } = svc(c);
  await run(db, `DELETE FROM reminder_rule WHERE id = ? AND agent_id = ?`, c.req.param('id'), agentId);
  return c.json({ ok: true });
});

misc.get('/reminder-templates', async (c) => {
  const { db, agentId } = svc(c);
  return c.json({ items: await all(db, `SELECT * FROM reminder_template WHERE agent_id IS NULL OR agent_id = ? ORDER BY agent_id IS NULL, code`, agentId) });
});

/** 自訂範本：以相同 code 覆寫系統預設 */
misc.put('/reminder-templates/:code', async (c) => {
  const { db, agentId, now } = svc(c);
  const code = c.req.param('code');
  const sys = await first<Record<string, unknown>>(db, `SELECT * FROM reminder_template WHERE code = ? AND agent_id IS NULL`, code);
  if (!sys) throw notFound('範本');
  const input = await body(c, z.object({ name: z.string().max(60).optional(), offsets_days: z.array(z.number().int().min(0).max(365)), lead_minutes: z.array(z.number().int().min(0).max(10080)).optional(), message_template: z.string().max(500).optional(), default_documents: z.array(z.string().max(100)).optional() }));
  await run(db, `DELETE FROM reminder_template WHERE code = ? AND agent_id = ?`, code, agentId);
  await insertStmt(db, 'reminder_template', {
    ...sys,
    id: uuidv7(),
    agent_id: agentId,
    name: input.name ?? sys.name,
    offsets_days: normalizeOffsets(input.offsets_days),
    lead_minutes: input.lead_minutes ? normalizeLeadMinutes(input.lead_minutes) : sys.lead_minutes,
    message_template: input.message_template ?? sys.message_template,
    default_documents: input.default_documents ?? sys.default_documents,
    created_at: now.toISOString(),
  }).run();
  return c.json({ ok: true });
});

// ── 設定 ──
const settingsInput = z.object({
  skipWeekends: z.boolean().optional(),
  staleDays: z.number().int().min(1).max(60).optional(),
  appointmentLeadMinutes: z.number().int().min(0).max(1440).optional(),
  privacyMode: z.boolean().optional(),
  birthdayOffsets: z.array(z.number().int().min(0).max(30)).max(5).optional(),
  premiumDueOffsets: z.array(z.number().int().min(0).max(60)).max(5).optional(),
  premiumEndOffsets: z.array(z.number().int().min(0).max(90)).max(5).optional(),
});

misc.get('/settings', async (c) => {
  const { db, agentId } = svc(c);
  const a = await first<{ settings: string; name: string }>(db, `SELECT settings, name FROM agent WHERE id = ?`, agentId);
  return c.json({ name: a?.name, ...readSettings(a?.settings) });
});

misc.patch('/settings', async (c) => {
  const { db, agentId, now } = svc(c);
  const input = await body(c, settingsInput);
  const a = await first<{ settings: string }>(db, `SELECT settings FROM agent WHERE id = ?`, agentId);
  const merged = { ...readSettings(a?.settings), ...input };
  await run(db, `UPDATE agent SET settings = ?, updated_at = ? WHERE id = ?`, JSON.stringify(merged), now.toISOString(), agentId);
  return c.json(merged);
});

// ── 附件（照片、PDF、錄音）：經 Worker 上傳／下載，存 R2 私有 bucket ──
const MAX_UPLOAD = 25 * 1024 * 1024;
const ALLOWED = /^(image\/(jpeg|png|webp|heic|heif)|application\/pdf|audio\/(mpeg|mp4|m4a|x-m4a|aac|webm|ogg|wav)|video\/(mp4|quicktime))$/;

misc.post('/attachments', async (c) => {
  const { db, agentId, now, env } = svc(c);
  const form = await c.req.formData();
  const file = form.get('file');
  if (!(file instanceof File)) throw new ApiError(422, 'VALIDATION_FAILED', '請選擇檔案', { file: '必填' });
  if (file.size > MAX_UPLOAD) throw new ApiError(413, 'TOO_LARGE', '檔案不可超過 25 MB');
  if (!ALLOWED.test(file.type)) throw new ApiError(415, 'UNSUPPORTED_TYPE', `不支援的檔案類型 ${file.type}`);
  const ownerType = String(form.get('owner_type') ?? 'case');
  const ownerId = String(form.get('owner_id') ?? '');
  if (!['case', 'interaction', 'policy', 'customer', 'proposal', 'quote', 'document'].includes(ownerType) || !ownerId) throw new ApiError(422, 'VALIDATION_FAILED', 'owner_type／owner_id 不正確');
  if (ownerType === 'case') await getCaseRow(db, agentId, ownerId);
  const id = uuidv7();
  const buf = await file.arrayBuffer();
  const sha = [...new Uint8Array(await crypto.subtle.digest('SHA-256', buf))].map((b) => b.toString(16).padStart(2, '0')).join('');
  const key = `${agentId}/${ownerType}/${ownerId}/${id}`;
  await env.FILES.put(key, buf, { httpMetadata: { contentType: file.type } });
  await insertStmt(db, 'attachment', { id, agent_id: agentId, owner_type: ownerType, owner_id: ownerId, storage_key: key, mime_type: file.type, size: file.size, caption: (form.get('caption') as string) || null, sha256: sha, created_at: now.toISOString() }).run();
  return c.json({ id }, 201);
});

misc.get('/attachments/:id/content', async (c) => {
  const { db, agentId, env } = svc(c);
  const a = await first<{ storage_key: string; mime_type: string }>(db, `SELECT storage_key, mime_type FROM attachment WHERE id = ? AND agent_id = ?`, c.req.param('id'), agentId);
  if (!a) throw notFound('附件');
  const obj = await env.FILES.get(a.storage_key);
  if (!obj) throw notFound('附件內容');
  return new Response(obj.body, { headers: { 'content-type': a.mime_type, 'cache-control': 'private, no-store' } });
});
