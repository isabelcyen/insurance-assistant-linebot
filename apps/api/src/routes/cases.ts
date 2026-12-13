import { Hono } from 'hono';
import { z } from 'zod';
import { svc, type AppEnv } from '../context';
import { CASE_TYPES, CASE_TYPE_LABEL, findStatus, isClosingStatus, statusLabel, type CaseType } from '../domain/cases';
import { cancelCaseReminders, createRule, reactivateCaseReminders } from '../domain/reminderService';
import { all, first, insertStmt, parseJson, run, updateStmt } from '../lib/db';
import { FieldCrypto } from '../lib/crypto';
import { ApiError, body, conflict, ifMatch, notFound } from '../lib/http';
import { uuidv7 } from '../lib/id';
import { isDateStr, isoToTaipeiDate } from '../lib/time';
import { caseInput, createCase, setAppointment, syncDetailReminders, validateDetail } from './casesService';
import { addInteraction, interactionInput, serializeInteraction } from './interactionsService';

const dateStr = z.string().refine(isDateStr, '日期格式需為 YYYY-MM-DD');
const iso = z.string().refine((s) => !Number.isNaN(Date.parse(s)) && /T/.test(s), 'ISO 8601 時間格式');

export interface CaseRow {
  id: string;
  agent_id: string;
  customer_id: string;
  case_type: CaseType;
  status: string;
  is_closed: number;
  close_result: string | null;
  close_reason: string | null;
  closed_at: string | null;
  title: string;
  progress_summary: string | null;
  next_appointment_at: string | null;
  priority: string;
  policy_id: string | null;
  detail: string;
  detail_secure_enc: string | null;
  source_case_id: string | null;
  last_activity_at: string;
  version: number;
  created_via: string;
  created_at: string;
  updated_at: string;
}

export async function getCaseRow(db: D1Database, agentId: string, id: string): Promise<CaseRow> {
  const r = await first<CaseRow>(db, `SELECT * FROM cases WHERE id = ? AND agent_id = ?`, id, agentId);
  if (!r) throw notFound('案件');
  return r;
}

async function serializeCase(fc: FieldCrypto, r: CaseRow, withSecure: boolean) {
  return {
    id: r.id,
    customer_id: r.customer_id,
    case_type: r.case_type,
    case_type_label: CASE_TYPE_LABEL[r.case_type],
    status: r.status,
    status_label: statusLabel(r.case_type, r.status),
    is_closed: !!r.is_closed,
    close_result: r.close_result,
    close_reason: r.close_reason,
    closed_at: r.closed_at,
    title: r.title,
    progress_summary: r.progress_summary,
    next_appointment_at: r.next_appointment_at,
    priority: r.priority,
    policy_id: r.policy_id,
    detail: parseJson<Record<string, unknown>>(r.detail, {}),
    secure: withSecure ? ((await fc.decryptJson<Record<string, unknown>>(r.detail_secure_enc)) ?? {}) : undefined,
    source_case_id: r.source_case_id,
    last_activity_at: r.last_activity_at,
    version: r.version,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

export const cases = new Hono<AppEnv>();

cases.get('/', async (c) => {
  const { db, fc, agentId } = svc(c);
  const where = ['c.agent_id = ?'];
  const params: unknown[] = [agentId];
  const type = c.req.query('type');
  if (type) {
    if (!(CASE_TYPES as readonly string[]).includes(type)) throw new ApiError(422, 'VALIDATION_FAILED', '案件類型不正確');
    where.push('c.case_type = ?');
    params.push(type);
  }
  const closed = c.req.query('closed');
  where.push('c.is_closed = ?');
  params.push(closed === 'true' ? 1 : 0);
  const status = c.req.query('status');
  if (status) {
    where.push('c.status = ?');
    params.push(status);
  }
  if (c.req.query('tag') === 'doc_pending') where.push(`EXISTS (SELECT 1 FROM required_document d WHERE d.case_id = c.id AND d.status = 'pending')`);
  if (c.req.query('customer_id')) {
    where.push('c.customer_id = ?');
    params.push(c.req.query('customer_id'));
  }
  const q = c.req.query('q');
  if (q) {
    where.push('(c.title LIKE ? OR cu.name LIKE ?)');
    params.push(`%${q}%`, `%${q}%`);
  }
  const rows = await all<CaseRow & { customer_name: string; pending_docs: number; plate_bidx: string | null; expiry_date: string | null }>(
    db,
    `SELECT c.*, cu.name AS customer_name, p.plate_bidx, p.expiry_date,
            (SELECT COUNT(*) FROM required_document d WHERE d.case_id = c.id AND d.status = 'pending') AS pending_docs
       FROM cases c JOIN customer cu ON cu.id = c.customer_id LEFT JOIN policy p ON p.id = c.policy_id
      WHERE ${where.join(' AND ')}
      ORDER BY ${closed === 'true' ? 'c.closed_at DESC' : 'c.last_activity_at DESC'} LIMIT 500`,
    ...params,
  );
  const items = await Promise.all(
    rows.map(async (r) => ({ ...(await serializeCase(fc, r, false)), customer_name: r.customer_name, pending_docs: r.pending_docs, group_key: r.plate_bidx, policy_expiry_date: r.expiry_date })),
  );
  return c.json({ items });
});

cases.post('/', async (c) => {
  const { db, fc, agentId, now } = svc(c);
  const input = await body(c, caseInput);
  const res = await createCase(db, fc, agentId, now, input);
  return c.json({ id: res.id, reminders: res.reminderDates }, 201);
});

cases.get('/:id', async (c) => {
  const { db, fc, agentId } = svc(c);
  const r = await getCaseRow(db, agentId, c.req.param('id'));
  const id = r.id;
  const [customer, interactions, documents, tasks, rules, history] = await Promise.all([
    first<{ id: string; name: string; mobile_enc: string | null }>(db, `SELECT id, name, mobile_enc FROM customer WHERE id = ?`, r.customer_id),
    all(db, `SELECT * FROM interaction WHERE case_id = ? ORDER BY occurred_at DESC LIMIT 100`, id),
    all(db, `SELECT * FROM required_document WHERE case_id = ? ORDER BY status, due_date`, id),
    all(db, `SELECT * FROM task WHERE case_id = ? ORDER BY done_at IS NOT NULL, due_at`, id),
    all(db, `SELECT r.*, (SELECT json_group_array(json_object('kind', o.kind, 'fire_date', o.fire_date, 'fire_at', o.fire_at, 'status', o.status)) FROM reminder_occurrence o WHERE o.rule_id = r.id) AS occurrences FROM reminder_rule r WHERE r.case_id = ?`, id),
    all(db, `SELECT * FROM case_status_history WHERE case_id = ? ORDER BY at`, id),
  ]);
  const extra: Record<string, unknown> = {};
  if (r.case_type === 'new_business' || r.case_type === 'prospect') {
    extra.proposals = await all(db, `SELECT * FROM proposal WHERE case_id = ? ORDER BY label`, id);
    extra.underwriting_inquiries = await all(db, `SELECT * FROM underwriting_inquiry WHERE case_id = ? ORDER BY inquired_at DESC`, id);
  }
  if (r.case_type === 'renewal') {
    const quotes = await all<{ id: string }>(db, `SELECT * FROM renewal_quote WHERE case_id = ? ORDER BY quoted_at DESC`, id);
    extra.quotes = await Promise.all(quotes.map(async (q) => ({ ...q, plans: await all(db, `SELECT * FROM renewal_quote_plan WHERE quote_id = ? ORDER BY created_at`, q.id) })));
  }
  if (r.case_type === 'claim') extra.claim_items = await all(db, `SELECT * FROM claim_item WHERE case_id = ? ORDER BY created_at`, id);
  if (r.case_type === 'accident') {
    const parties = await all<{ id: string; role: string; name_enc: string | null; plate_enc: string | null; insurer: string | null; contact_enc: string | null; note: string | null }>(db, `SELECT * FROM accident_party WHERE case_id = ?`, id);
    extra.parties = await Promise.all(parties.map(async (p) => ({ id: p.id, role: p.role, name: await fc.decrypt(p.name_enc), plate: await fc.decrypt(p.plate_enc), insurer: p.insurer, contact: await fc.decrypt(p.contact_enc), note: p.note })));
    const injuries = await all<{ id: string; body_part: string | null; diagnosis_enc: string | null; hospital: string | null; visit_date: string | null; rest_days: number | null }>(db, `SELECT * FROM accident_injury WHERE case_id = ?`, id);
    extra.injuries = await Promise.all(injuries.map(async (i) => ({ ...i, diagnosis_enc: undefined, diagnosis: await fc.decrypt(i.diagnosis_enc) })));
    extra.negotiations = await all(db, `SELECT * FROM negotiation_record WHERE case_id = ? ORDER BY occurred_at DESC`, id);
    extra.court_references = await all(db, `SELECT * FROM court_reference WHERE case_id = ? ORDER BY judgment_date DESC`, id);
  }
  return c.json({
    ...(await serializeCase(fc, r, true)),
    customer: customer ? { id: customer.id, name: customer.name, mobile: await fc.decrypt(customer.mobile_enc) } : null,
    interactions: await Promise.all(interactions.map((i) => serializeInteraction(fc, i as never))),
    documents,
    tasks,
    reminder_rules: rules.map((x) => ({ ...(x as Record<string, unknown>), occurrences: parseJson((x as { occurrences: string }).occurrences, []) })),
    status_history: history,
    ...extra,
  });
});

const casePatch = z.object({
  title: z.string().max(120).optional(),
  progress_summary: z.string().max(1000).optional().nullable(),
  priority: z.enum(['high', 'normal', 'low']).optional(),
  policy_id: z.string().optional().nullable(),
  next_appointment_at: iso.optional().nullable(),
  detail: z.record(z.unknown()).optional(), // 以合併方式更新
  secure: z.record(z.unknown()).optional(),
});

cases.patch('/:id', async (c) => {
  const { db, fc, agentId, now } = svc(c);
  const r = await getCaseRow(db, agentId, c.req.param('id'));
  const v = ifMatch(c);
  if (v !== null && v !== r.version) throw conflict();
  const input = await body(c, casePatch);
  const beforeDetail = parseJson<Record<string, unknown>>(r.detail, {});
  const beforeSecure = (await fc.decryptJson<Record<string, unknown>>(r.detail_secure_enc)) ?? {};
  const merged = validateDetail(r.case_type, { ...beforeDetail, ...(input.detail ?? {}) }, { ...beforeSecure, ...(input.secure ?? {}) });
  const ts = now.toISOString();
  const res = await updateStmt(
    db,
    'cases',
    r.id,
    {
      title: input.title,
      progress_summary: input.progress_summary,
      priority: input.priority,
      policy_id: input.policy_id,
      detail: input.detail ? merged.detail : undefined,
      detail_secure_enc: input.secure ? await fc.encryptJson(merged.secure) : undefined,
      version: r.version + 1,
      last_activity_at: ts,
      updated_at: ts,
    },
    'AND version = ?',
    [r.version],
  )!.run();
  if (!res.meta.changes) throw conflict();
  if (input.detail) await syncDetailReminders(db, agentId, r.id, r.customer_id, r.case_type, beforeDetail, merged.detail, now);
  if (input.next_appointment_at !== undefined && input.next_appointment_at !== r.next_appointment_at) {
    await setAppointment(db, agentId, r.id, r.customer_id, input.next_appointment_at, now);
  }
  return c.json({ ok: true, version: r.version + 1 });
});

async function changeStatus(db: D1Database, r: CaseRow, to: string, note: string | null, now: Date, closeInfo?: { result?: string | null; reason?: string | null }) {
  const st = findStatus(r.case_type, to);
  if (!st) throw new ApiError(422, 'VALIDATION_FAILED', `狀態 ${to} 不適用於${CASE_TYPE_LABEL[r.case_type]}`);
  const ts = now.toISOString();
  const closing = !!st.closed;
  if (closing && !(closeInfo?.reason || note)) throw new ApiError(422, 'VALIDATION_FAILED', '結案需填寫結案原因', { reason: '必填' });
  await db.batch([
    db
      .prepare(`UPDATE cases SET status = ?, is_closed = ?, closed_at = ?, close_result = ?, close_reason = ?, version = version + 1, last_activity_at = ?, updated_at = ? WHERE id = ?`)
      .bind(to, closing ? 1 : 0, closing ? ts : null, closing ? (closeInfo?.result ?? to) : null, closing ? (closeInfo?.reason ?? note) : null, ts, ts, r.id),
    insertStmt(db, 'case_status_history', { id: uuidv7(), case_id: r.id, from_status: r.status, to_status: to, note, at: ts }),
  ]);
  if (closing) await cancelCaseReminders(db, r.id);
  else if (r.is_closed) await reactivateCaseReminders(db, r.id, now);
}

cases.post('/:id/status', async (c) => {
  const { db, agentId, now } = svc(c);
  const r = await getCaseRow(db, agentId, c.req.param('id'));
  const input = await body(c, z.object({ status: z.string(), note: z.string().max(1000).optional().nullable(), reason: z.string().max(1000).optional().nullable() }));
  await changeStatus(db, r, input.status, input.note ?? null, now, { reason: input.reason ?? null });
  return c.json({ ok: true, status: input.status, is_closed: isClosingStatus(r.case_type, input.status) });
});

cases.post('/:id/close', async (c) => {
  const { db, agentId, now } = svc(c);
  const r = await getCaseRow(db, agentId, c.req.param('id'));
  const input = await body(c, z.object({ status: z.string(), reason: z.string().min(1, '請填寫結案原因').max(1000) }));
  if (!isClosingStatus(r.case_type, input.status)) throw new ApiError(422, 'VALIDATION_FAILED', '請選擇結案狀態');
  await changeStatus(db, r, input.status, input.reason, now, { result: input.status, reason: input.reason });
  return c.json({ ok: true });
});

cases.post('/:id/reopen', async (c) => {
  const { db, agentId, now } = svc(c);
  const r = await getCaseRow(db, agentId, c.req.param('id'));
  if (!r.is_closed) throw new ApiError(422, 'NOT_CLOSED', '案件尚未結案');
  const input = await body(c, z.object({ status: z.string(), note: z.string().max(1000).optional() }));
  if (isClosingStatus(r.case_type, input.status)) throw new ApiError(422, 'VALIDATION_FAILED', '重新開啟需選擇進行中的狀態');
  await changeStatus(db, r, input.status, input.note ?? '重新開啟', now);
  return c.json({ ok: true });
});

/** 開發成交 → 轉新件（保留訪談紀錄於原案件，新案件以 source_case_id 關聯） */
cases.post('/:id/convert-to-new-business', async (c) => {
  const { db, fc, agentId, now } = svc(c);
  const r = await getCaseRow(db, agentId, c.req.param('id'));
  if (r.case_type !== 'prospect') throw new ApiError(422, 'VALIDATION_FAILED', '只有開發案件可以轉新件');
  const res = await createCase(db, fc, agentId, now, { case_type: 'new_business', customer_id: r.customer_id, title: r.title.replace('開發', '新件'), source_case_id: r.id, progress_summary: r.progress_summary });
  // 方案複製到新件
  const props = await all<Record<string, unknown>>(db, `SELECT * FROM proposal WHERE case_id = ?`, r.id);
  if (props.length) await db.batch(props.map((p) => insertStmt(db, 'proposal', { ...p, id: uuidv7(), case_id: res.id, created_at: now.toISOString() })));
  await changeStatus(db, r, 'won', '成交，已轉新件', now, { result: 'won', reason: '成交，已轉新件' });
  return c.json({ id: res.id }, 201);
});

/** 車禍 → 產生理賠案件 */
cases.post('/:id/spawn-claim', async (c) => {
  const { db, fc, agentId, now } = svc(c);
  const r = await getCaseRow(db, agentId, c.req.param('id'));
  if (r.case_type !== 'accident') throw new ApiError(422, 'VALIDATION_FAILED', '只有車禍案件可以產生理賠案件');
  const input = await body(c, z.object({ title: z.string().max(120).optional(), policy_id: z.string().optional().nullable(), claim_needs: z.array(z.string()).optional() }));
  const d = parseJson<Record<string, unknown>>(r.detail, {});
  const res = await createCase(db, fc, agentId, now, {
    case_type: 'claim',
    customer_id: r.customer_id,
    title: input.title,
    policy_id: input.policy_id ?? null,
    source_case_id: r.id,
    detail: { cause_category: 'auto', incident_date: d.occurred_at ? isoToTaipeiDate(d.occurred_at as string) : undefined, claim_needs: input.claim_needs },
  });
  return c.json({ id: res.id }, 201);
});

// ── 方案（新件／開發，最多 3 個） ──
const proposalInput = z.object({
  label: z.enum(['A', 'B', 'C']),
  insurer: z.string().max(60).optional().nullable(),
  product_name: z.string().max(120).optional().nullable(),
  annual_premium: z.number().int().nonnegative().optional().nullable(),
  payment_years: z.number().int().positive().max(100).optional().nullable(),
  coverage_summary: z.string().max(2000).optional().nullable(),
  note: z.string().max(2000).optional().nullable(),
  proposal_pdf_attachment_id: z.string().optional().nullable(),
});

async function requireType(db: D1Database, agentId: string, id: string, types: CaseType[]) {
  const r = await getCaseRow(db, agentId, id);
  if (!types.includes(r.case_type)) throw new ApiError(422, 'VALIDATION_FAILED', `此功能只適用於${types.map((t) => CASE_TYPE_LABEL[t]).join('／')}`);
  return r;
}

async function touch(db: D1Database, caseId: string, now: Date) {
  await run(db, `UPDATE cases SET last_activity_at = ?, updated_at = ? WHERE id = ?`, now.toISOString(), now.toISOString(), caseId);
}

cases.post('/:id/proposals', async (c) => {
  const { db, agentId, now } = svc(c);
  const r = await requireType(db, agentId, c.req.param('id'), ['new_business', 'prospect']);
  const input = await body(c, proposalInput);
  const id = uuidv7();
  await insertStmt(db, 'proposal', { id, case_id: r.id, ...input, created_at: now.toISOString() }).run();
  await touch(db, r.id, now);
  return c.json({ id }, 201);
});

cases.patch('/:id/proposals/:pid', async (c) => {
  const { db, agentId } = svc(c);
  const r = await requireType(db, agentId, c.req.param('id'), ['new_business', 'prospect']);
  const input = await body(c, proposalInput.partial());
  const stmt = updateStmt(db, 'proposal', c.req.param('pid'), input, 'AND case_id = ?', [r.id]);
  if (stmt && !(await stmt.run()).meta.changes) throw notFound('方案');
  return c.json({ ok: true });
});

cases.delete('/:id/proposals/:pid', async (c) => {
  const { db, agentId } = svc(c);
  const r = await requireType(db, agentId, c.req.param('id'), ['new_business', 'prospect']);
  await run(db, `DELETE FROM proposal WHERE id = ? AND case_id = ?`, c.req.param('pid'), r.id);
  return c.json({ ok: true });
});

cases.post('/:id/proposals/:pid/select', async (c) => {
  const { db, agentId, now } = svc(c);
  const r = await requireType(db, agentId, c.req.param('id'), ['new_business', 'prospect']);
  const p = await first(db, `SELECT id FROM proposal WHERE id = ? AND case_id = ?`, c.req.param('pid'), r.id);
  if (!p) throw notFound('方案');
  await db.batch([
    db.prepare(`UPDATE proposal SET is_selected = 0 WHERE case_id = ?`).bind(r.id),
    db.prepare(`UPDATE proposal SET is_selected = 1 WHERE id = ?`).bind(c.req.param('pid')),
  ]);
  await touch(db, r.id, now);
  return c.json({ ok: true });
});

// ── 照會（回覆期限自動提醒） ──
const inquiryInput = z.object({
  inquired_at: dateStr,
  content: z.string().min(1).max(2000),
  required_items: z.string().max(2000).optional().nullable(),
  reply_deadline: dateStr.optional().nullable(),
});

cases.post('/:id/underwriting-inquiries', async (c) => {
  const { db, agentId, now } = svc(c);
  const r = await requireType(db, agentId, c.req.param('id'), ['new_business']);
  const input = await body(c, inquiryInput);
  const id = uuidv7();
  await insertStmt(db, 'underwriting_inquiry', { id, case_id: r.id, ...input, created_at: now.toISOString() }).run();
  if (r.status !== 'underwriting_inquiry' && findStatus('new_business', 'underwriting_inquiry')) await changeStatus(db, r, 'underwriting_inquiry', '收到照會', now);
  if (input.reply_deadline) {
    const { createRuleFromTemplate } = await import('../domain/reminderService');
    await createRuleFromTemplate(db, { agentId, caseId: r.id, customerId: r.customer_id, templateCode: 'inquiry_deadline', sourceDate: input.reply_deadline, now });
  }
  await touch(db, r.id, now);
  return c.json({ id }, 201);
});

cases.patch('/:id/underwriting-inquiries/:iid', async (c) => {
  const { db, agentId, now } = svc(c);
  const r = await requireType(db, agentId, c.req.param('id'), ['new_business']);
  const input = await body(c, z.object({ replied_at: dateStr.optional().nullable(), result: z.string().max(1000).optional().nullable() }));
  const stmt = updateStmt(db, 'underwriting_inquiry', c.req.param('iid'), input, 'AND case_id = ?', [r.id]);
  if (stmt && !(await stmt.run()).meta.changes) throw notFound('照會');
  await touch(db, r.id, now);
  return c.json({ ok: true });
});

// ── 續保報價（一家保險公司多方案，由客戶挑選） ──
cases.post('/:id/quotes', async (c) => {
  const { db, agentId, now } = svc(c);
  const r = await requireType(db, agentId, c.req.param('id'), ['renewal']);
  const input = await body(c, z.object({ insurer: z.string().min(1).max(60), quoted_at: dateStr, valid_until: dateStr.optional().nullable(), quote_attachment_id: z.string().optional().nullable() }));
  const id = uuidv7();
  await insertStmt(db, 'renewal_quote', { id, case_id: r.id, ...input, created_at: now.toISOString() }).run();
  if (['pending_contact', 'contacted'].includes(r.status)) await changeStatus(db, r, 'quoted', `${input.insurer} 報價`, now);
  await touch(db, r.id, now);
  return c.json({ id }, 201);
});

const planInput = z.object({
  name: z.string().min(1).max(60),
  coverage_detail: z.string().max(2000).optional().nullable(),
  sum_insured: z.record(z.unknown()).optional(),
  premium: z.number().int().nonnegative().optional().nullable(),
});

async function getQuote(db: D1Database, caseId: string, qid: string) {
  const q = await first<{ id: string }>(db, `SELECT id FROM renewal_quote WHERE id = ? AND case_id = ?`, qid, caseId);
  if (!q) throw notFound('報價');
  return q;
}

cases.post('/:id/quotes/:qid/plans', async (c) => {
  const { db, agentId, now } = svc(c);
  const r = await requireType(db, agentId, c.req.param('id'), ['renewal']);
  const q = await getQuote(db, r.id, c.req.param('qid'));
  const input = await body(c, planInput);
  const id = uuidv7();
  await insertStmt(db, 'renewal_quote_plan', { id, quote_id: q.id, ...input, sum_insured: input.sum_insured ?? {}, created_at: now.toISOString() }).run();
  return c.json({ id }, 201);
});

cases.post('/:id/quotes/:qid/plans/:plid/select', async (c) => {
  const { db, agentId, now } = svc(c);
  const r = await requireType(db, agentId, c.req.param('id'), ['renewal']);
  const q = await getQuote(db, r.id, c.req.param('qid'));
  const plan = await first(db, `SELECT id FROM renewal_quote_plan WHERE id = ? AND quote_id = ?`, c.req.param('plid'), q.id);
  if (!plan) throw notFound('方案');
  await db.batch([
    db.prepare(`UPDATE renewal_quote_plan SET is_selected = 0 WHERE quote_id IN (SELECT id FROM renewal_quote WHERE case_id = ?)`).bind(r.id),
    db.prepare(`UPDATE renewal_quote_plan SET is_selected = 1 WHERE id = ?`).bind(c.req.param('plid')),
  ]);
  await touch(db, r.id, now);
  return c.json({ ok: true, case_status: r.status, selected_plan_id: c.req.param('plid') });
});

// ── 理賠核定明細 ──
cases.post('/:id/claim-items', async (c) => {
  const { db, agentId, now } = svc(c);
  const r = await requireType(db, agentId, c.req.param('id'), ['claim']);
  const input = await body(c, z.object({ item: z.string().min(1).max(100), claimed_amount: z.number().int().nonnegative().optional().nullable(), approved_amount: z.number().int().nonnegative().optional().nullable() }));
  const id = uuidv7();
  await insertStmt(db, 'claim_item', { id, case_id: r.id, ...input, created_at: now.toISOString() }).run();
  // 同步總額
  const sum = await first<{ claimed: number | null; approved: number | null }>(db, `SELECT SUM(claimed_amount) AS claimed, SUM(approved_amount) AS approved FROM claim_item WHERE case_id = ?`, r.id);
  const detail = { ...parseJson<Record<string, unknown>>(r.detail, {}), total_claimed: sum?.claimed ?? null, total_approved: sum?.approved ?? null };
  await run(db, `UPDATE cases SET detail = ?, last_activity_at = ?, updated_at = ? WHERE id = ?`, JSON.stringify(detail), now.toISOString(), now.toISOString(), r.id);
  return c.json({ id }, 201);
});

// ── 車禍：當事人、傷勢、協商、判決收藏 ──
cases.post('/:id/parties', async (c) => {
  const { db, fc, agentId, now } = svc(c);
  const r = await requireType(db, agentId, c.req.param('id'), ['accident']);
  const input = await body(c, z.object({ role: z.enum(['counterparty', 'witness', 'other']).optional(), name: z.string().max(50).optional().nullable(), plate: z.string().max(12).optional().nullable(), insurer: z.string().max(60).optional().nullable(), contact: z.string().max(100).optional().nullable(), note: z.string().max(1000).optional().nullable() }));
  const id = uuidv7();
  await insertStmt(db, 'accident_party', {
    id,
    case_id: r.id,
    role: input.role ?? 'counterparty',
    name_enc: await fc.encrypt(input.name),
    plate_enc: await fc.encrypt(input.plate?.toUpperCase()),
    insurer: input.insurer ?? null,
    contact_enc: await fc.encrypt(input.contact),
    note: input.note ?? null,
    created_at: now.toISOString(),
  }).run();
  await touch(db, r.id, now);
  return c.json({ id }, 201);
});

cases.post('/:id/injuries', async (c) => {
  const { db, fc, agentId, now } = svc(c);
  const r = await requireType(db, agentId, c.req.param('id'), ['accident']);
  const input = await body(c, z.object({ body_part: z.string().max(50).optional().nullable(), diagnosis: z.string().max(1000).optional().nullable(), hospital: z.string().max(100).optional().nullable(), visit_date: dateStr.optional().nullable(), rest_days: z.number().int().nonnegative().optional().nullable() }));
  const id = uuidv7();
  await insertStmt(db, 'accident_injury', { id, case_id: r.id, body_part: input.body_part ?? null, diagnosis_enc: await fc.encrypt(input.diagnosis), hospital: input.hospital ?? null, visit_date: input.visit_date ?? null, rest_days: input.rest_days ?? null, created_at: now.toISOString() }).run();
  await touch(db, r.id, now);
  return c.json({ id }, 201);
});

cases.post('/:id/negotiations', async (c) => {
  const { db, agentId, now } = svc(c);
  const r = await requireType(db, agentId, c.req.param('id'), ['accident']);
  const input = await body(c, z.object({ occurred_at: iso, counterparty: z.string().max(100).optional().nullable(), content: z.string().max(4000).optional().nullable(), result: z.string().max(1000).optional().nullable(), next_date: iso.optional().nullable() }));
  const id = uuidv7();
  await insertStmt(db, 'negotiation_record', { id, case_id: r.id, ...input, created_at: now.toISOString() }).run();
  // 下次協商／調解時間 → 調解提醒
  if (input.next_date) {
    const before = parseJson<Record<string, unknown>>(r.detail, {});
    const after = { ...before, mediation_at: input.next_date };
    await run(db, `UPDATE cases SET detail = ? WHERE id = ?`, JSON.stringify(after), r.id);
    await syncDetailReminders(db, agentId, r.id, r.customer_id, 'accident', before, after, now);
  }
  await touch(db, r.id, now);
  return c.json({ id }, 201);
});

cases.post('/:id/court-references', async (c) => {
  const { db, agentId, now } = svc(c);
  const r = await requireType(db, agentId, c.req.param('id'), ['accident']);
  const input = await body(c, z.object({ court: z.string().max(60).optional().nullable(), case_no: z.string().max(100).optional().nullable(), judgment_date: dateStr.optional().nullable(), injury: z.string().max(200).optional().nullable(), awarded_solatium: z.number().int().nonnegative().optional().nullable(), url: z.string().url().max(500).optional().nullable(), note: z.string().max(1000).optional().nullable() }));
  const id = uuidv7();
  await insertStmt(db, 'court_reference', { id, case_id: r.id, ...input, created_at: now.toISOString() }).run();
  return c.json({ id }, 201);
});

/** 司法院裁判書查詢連結（預帶車禍關鍵字） */
cases.get('/:id/judgment-search-link', async (c) => {
  const { db, agentId } = svc(c);
  await requireType(db, agentId, c.req.param('id'), ['accident']);
  const injury = c.req.query('injury') ?? '';
  const keyword = ['車禍', '精神慰撫金', injury].filter(Boolean).join('&');
  return c.json({
    url: 'https://judgment.judicial.gov.tw/FJUD/default.aspx',
    keyword,
    hint: '開啟後於「全文內容」貼上關鍵字查詢（司法院網站不支援以網址直接帶入條件）',
  });
});

// ── 預備文件 ──
const docInput = z.object({ name: z.string().min(1).max(100), owner: z.enum(['customer', 'agent']).optional(), status: z.enum(['pending', 'received', 'not_applicable']).optional(), due_date: dateStr.optional().nullable(), attachment_id: z.string().optional().nullable() });

cases.get('/:id/documents', async (c) => {
  const { db, agentId } = svc(c);
  const r = await getCaseRow(db, agentId, c.req.param('id'));
  return c.json({ items: await all(db, `SELECT * FROM required_document WHERE case_id = ? ORDER BY status, due_date`, r.id) });
});

cases.post('/:id/documents', async (c) => {
  const { db, agentId, now } = svc(c);
  const r = await getCaseRow(db, agentId, c.req.param('id'));
  const input = await body(c, z.union([docInput, z.array(docInput).max(30)]));
  const list = Array.isArray(input) ? input : [input];
  const ts = now.toISOString();
  const ids = list.map(() => uuidv7());
  await db.batch(list.map((d, i) => insertStmt(db, 'required_document', { id: ids[i], case_id: r.id, name: d.name, owner: d.owner ?? 'customer', status: d.status ?? 'pending', due_date: d.due_date ?? null, attachment_id: d.attachment_id ?? null, created_at: ts, updated_at: ts })));
  await touch(db, r.id, now);
  return c.json({ ids }, 201);
});

cases.patch('/:id/documents/:did', async (c) => {
  const { db, agentId, now } = svc(c);
  const r = await getCaseRow(db, agentId, c.req.param('id'));
  const input = await body(c, docInput.partial());
  const stmt = updateStmt(db, 'required_document', c.req.param('did'), { ...input, updated_at: now.toISOString() }, 'AND case_id = ?', [r.id]);
  if (stmt && !(await stmt.run()).meta.changes) throw notFound('文件');
  await touch(db, r.id, now);
  return c.json({ ok: true });
});

// ── 訪談紀錄 ──
cases.get('/:id/interactions', async (c) => {
  const { db, fc, agentId } = svc(c);
  const r = await getCaseRow(db, agentId, c.req.param('id'));
  const rows = await all(db, `SELECT * FROM interaction WHERE case_id = ? ORDER BY occurred_at DESC`, r.id);
  return c.json({ items: await Promise.all(rows.map((i) => serializeInteraction(fc, i as never))) });
});

cases.post('/:id/interactions', async (c) => {
  const s = svc(c);
  const r = await getCaseRow(s.db, s.agentId, c.req.param('id'));
  const input = await body(c, interactionInput);
  const res = await addInteraction(s.db, s.fc, s.agentId, r, input, s.now, 'liff');
  return c.json(res, res.duplicate ? 200 : 201);
});

// ── 提醒規則 ──
const ruleInput = z.object({
  anchor_type: z.enum(['expiry_date', 'appointment', 'document_due', 'birthday', 'statute_deadline', 'inquiry_deadline', 'custom']),
  anchor_date: dateStr,
  anchor_at: iso.optional().nullable(),
  offsets_days: z.array(z.number().int().min(0).max(365)).max(20),
  lead_minutes: z.array(z.number().int().min(0).max(10080)).max(5).optional(),
  message: z.string().max(500).optional().nullable(),
  document_names: z.array(z.string().max(100)).max(30).optional(),
});

cases.post('/:id/reminder-rules', async (c) => {
  const { db, agentId, now } = svc(c);
  const r = await getCaseRow(db, agentId, c.req.param('id'));
  const input = await body(c, ruleInput);
  if (input.lead_minutes?.length && !input.anchor_at) throw new ApiError(422, 'VALIDATION_FAILED', '設定「前幾分鐘」提醒需要指定時間', { anchor_at: '必填' });
  const id = await createRule(db, { agentId, caseId: r.id, customerId: r.customer_id, anchorType: input.anchor_type, anchorDate: input.anchor_date, anchorAt: input.anchor_at ?? null, offsetsDays: input.offsets_days, leadMinutes: input.lead_minutes ?? [], message: input.message ?? null, documentNames: input.document_names ?? [] }, now);
  return c.json({ id }, 201);
});
