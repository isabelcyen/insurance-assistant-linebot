/** 案件建立、日期欄位連動提醒等共用邏輯 */
import { z } from 'zod';
import { CASE_TYPES, CASE_TYPE_LABEL, initialStatus, findStatus, type CaseType } from '../domain/cases';
import { createRuleFromTemplate, getTemplate, rescheduleRule } from '../domain/reminderService';
import { all, first, insertStmt, run } from '../lib/db';
import { FieldCrypto } from '../lib/crypto';
import { ApiError } from '../lib/http';
import { uuidv7 } from '../lib/id';
import { isDateStr, isoToTaipeiDate, type DateStr } from '../lib/time';
import { applyAnchorOffset, type AnchorOffset } from '../domain/reminders';
import { parseJson } from '../lib/db';

const iso = z.string().refine((s) => !Number.isNaN(Date.parse(s)) && /T/.test(s), 'ISO 8601 時間格式');
const dateStr = z.string().refine(isDateStr, '日期格式需為 YYYY-MM-DD');

/** 各類型的明細欄位（單值）。敏感欄位另列於 SECURE_KEYS */
export const detailSchemas: Record<CaseType, z.ZodTypeAny> = {
  new_business: z
    .object({
      original_needs: z.string().max(4000).optional(),
      need_categories: z.array(z.string()).optional(),
      application_signed_at: dateStr.optional().nullable(),
      submitted_at: dateStr.optional().nullable(),
      medical_exam_at: iso.optional().nullable(),
      medical_exam_place: z.string().max(100).optional().nullable(),
      medical_exam_result: z.enum(['normal', 'extra_premium', 'exclusion', 'postpone', 'decline']).optional().nullable(),
      first_premium_method: z.enum(['card', 'transfer', 'remit', 'cvs', 'other']).optional().nullable(),
      first_premium_amount: z.number().int().nonnegative().optional().nullable(),
      first_premium_status: z.enum(['unpaid', 'paid', 'failed']).optional().nullable(),
      first_premium_paid_at: dateStr.optional().nullable(),
    })
    .strict(),
  renewal: z
    .object({
      expiry_date: dateStr.optional(),
      product_type: z.string().max(60).optional(),
      concern_note: z.string().max(4000).optional().nullable(),
      not_renewed_reason: z.string().max(500).optional().nullable(),
      switched_to: z.string().max(60).optional().nullable(),
    })
    .strict(),
  claim: z
    .object({
      insured_customer_id: z.string().optional().nullable(),
      notified_at: iso.optional().nullable(),
      incident_date: dateStr.optional().nullable(),
      cause_category: z.enum(['illness', 'accident', 'auto', 'other']).optional(),
      domain: z.enum(['personal', 'property']).optional(),
      claim_needs: z.array(z.string()).optional(),
      submit_method: z.enum(['agent', 'customer', 'online']).optional().nullable(),
      docs_due_date: dateStr.optional().nullable(),
      submitted_at: dateStr.optional().nullable(),
      decided_at: dateStr.optional().nullable(),
      paid_at: dateStr.optional().nullable(),
      total_claimed: z.number().int().nonnegative().optional().nullable(),
      total_approved: z.number().int().nonnegative().optional().nullable(),
      rejection_reason: z.string().max(1000).optional().nullable(),
      hospitalized: z.boolean().optional(),
    })
    .strict(),
  accident: z
    .object({
      occurred_at: iso.optional().nullable(),
      location: z.string().max(200).optional().nullable(),
      gps: z.object({ lat: z.number(), lng: z.number() }).optional().nullable(),
      police_report_no: z.string().max(60).optional().nullable(),
      known_offender_date: dateStr.optional().nullable(),
      appraisal_applied_at: dateStr.optional().nullable(),
      mediation_at: iso.optional().nullable(),
      court_hearing_at: iso.optional().nullable(),
    })
    .strict(),
  prospect: z
    .object({
      prospect_type: z.enum(['expiry_redevelop', 'new', 'referral']).optional(),
      referral_source: z.string().max(100).optional().nullable(),
      goal: z.string().max(1000).optional().nullable(),
      expected_premium: z.number().int().nonnegative().optional().nullable(),
      source_policy_id: z.string().optional().nullable(),
    })
    .strict(),
};

/** 存在加密 JSON 的敏感描述欄位 */
export const secureSchemas: Record<CaseType, z.ZodTypeAny> = {
  new_business: z.object({}).strict(),
  renewal: z.object({}).strict(),
  prospect: z.object({}).strict(),
  claim: z.object({ cause_description: z.string().max(4000).optional().nullable() }).strict(),
  accident: z.object({ description: z.string().max(4000).optional().nullable() }).strict(),
};

export const reminderRequest = z.object({
  template_code: z.string(),
  source_date: dateStr.optional().nullable(),
  source_at: iso.optional().nullable(),
});

export const caseInput = z.object({
  case_type: z.enum(CASE_TYPES),
  customer_id: z.string(),
  title: z.string().max(120).optional(),
  status: z.string().optional(),
  progress_summary: z.string().max(1000).optional().nullable(),
  next_appointment_at: iso.optional().nullable(),
  priority: z.enum(['high', 'normal', 'low']).optional(),
  policy_id: z.string().optional().nullable(),
  detail: z.record(z.unknown()).optional(),
  secure: z.record(z.unknown()).optional(),
  reminders: z.array(reminderRequest).optional(),
  auto_reminders: z.boolean().optional(),
  source_case_id: z.string().optional().nullable(),
  created_via: z.enum(['line', 'liff', 'pwa', 'admin', 'import', 'system']).optional(),
});
export type CaseInput = z.infer<typeof caseInput>;

export function validateDetail(t: CaseType, detail: unknown, secure: unknown) {
  const d = detailSchemas[t].safeParse(detail ?? {});
  if (!d.success) throw new ApiError(422, 'VALIDATION_FAILED', '案件明細欄位不正確', Object.fromEntries(d.error.issues.map((i) => [`detail.${i.path.join('.')}`, i.message])));
  const s = secureSchemas[t].safeParse(secure ?? {});
  if (!s.success) throw new ApiError(422, 'VALIDATION_FAILED', '案件敏感欄位不正確', Object.fromEntries(s.error.issues.map((i) => [`secure.${i.path.join('.')}`, i.message])));
  return { detail: d.data as Record<string, unknown>, secure: s.data as Record<string, unknown> };
}

/** 依案件明細的日期欄位，自動對應的提醒範本 */
export function autoReminderRequests(t: CaseType, detail: Record<string, unknown>): Array<z.infer<typeof reminderRequest>> {
  const out: Array<z.infer<typeof reminderRequest>> = [];
  if (t === 'accident') {
    const occurred = detail.occurred_at as string | undefined;
    if (occurred) {
      const d = isoToTaipeiDate(occurred);
      out.push({ template_code: 'accident_scene_docs', source_date: d });
      out.push({ template_code: 'accident_analysis', source_date: d });
      out.push({ template_code: 'accident_appraisal', source_date: d });
      out.push({ template_code: 'compulsory_statute', source_date: d });
    }
    if (detail.known_offender_date) out.push({ template_code: 'accident_complaint', source_date: detail.known_offender_date as string });
    if (detail.mediation_at) out.push({ template_code: 'accident_mediation', source_at: detail.mediation_at as string });
    if (detail.court_hearing_at) out.push({ template_code: 'accident_hearing', source_at: detail.court_hearing_at as string });
  }
  if (t === 'claim') {
    const base = (detail.incident_date as string | undefined) ?? (detail.notified_at ? isoToTaipeiDate(detail.notified_at as string) : undefined);
    if (base) out.push({ template_code: 'claim_statute', source_date: base });
    if (detail.docs_due_date) out.push({ template_code: 'claim_docs', source_date: detail.docs_due_date as string });
  }
  return out;
}

/** 範本對應的「案件明細欄位」：該欄位變更時重算提醒 */
export const TEMPLATE_FIELD: Record<string, { field: string; kind: 'date' | 'at' | 'at_to_date' }> = {
  accident_scene_docs: { field: 'occurred_at', kind: 'at_to_date' },
  accident_analysis: { field: 'occurred_at', kind: 'at_to_date' },
  accident_appraisal: { field: 'occurred_at', kind: 'at_to_date' },
  compulsory_statute: { field: 'occurred_at', kind: 'at_to_date' },
  accident_complaint: { field: 'known_offender_date', kind: 'date' },
  accident_mediation: { field: 'mediation_at', kind: 'at' },
  accident_hearing: { field: 'court_hearing_at', kind: 'at' },
  claim_docs: { field: 'docs_due_date', kind: 'date' },
};

async function collectDates(db: D1Database, ruleIds: string[]): Promise<string[]> {
  if (!ruleIds.length) return [];
  const rows = await all<{ fire_date: string; fire_at: string | null }>(
    db,
    `SELECT fire_date, fire_at FROM reminder_occurrence WHERE rule_id IN (${ruleIds.map(() => '?').join(',')}) AND status = 'scheduled' ORDER BY fire_date, fire_at`,
    ...ruleIds,
  );
  return rows.map((r) => r.fire_at ?? r.fire_date);
}

export async function createCase(db: D1Database, fc: FieldCrypto, agentId: string, now: Date, input: CaseInput): Promise<{ id: string; reminderDates: string[] }> {
  const customer = await first<{ id: string; name: string }>(db, `SELECT id, name FROM customer WHERE id = ? AND agent_id = ? AND deleted_at IS NULL`, input.customer_id, agentId);
  if (!customer) throw new ApiError(404, 'NOT_FOUND', '找不到客戶');
  const t = input.case_type;
  const status = input.status ?? initialStatus(t);
  const st = findStatus(t, status);
  if (!st) throw new ApiError(422, 'VALIDATION_FAILED', `狀態 ${status} 不適用於${CASE_TYPE_LABEL[t]}`);
  if (st.closed) throw new ApiError(422, 'VALIDATION_FAILED', '新案件不能直接是結案狀態');
  const { detail, secure } = validateDetail(t, input.detail, input.secure);
  if (input.policy_id) {
    const p = await first(db, `SELECT id FROM policy WHERE id = ? AND agent_id = ?`, input.policy_id, agentId);
    if (!p) throw new ApiError(404, 'NOT_FOUND', '找不到保單');
  }
  const id = uuidv7();
  const ts = now.toISOString();
  await db.batch([
    insertStmt(db, 'cases', {
      id,
      agent_id: agentId,
      customer_id: customer.id,
      case_type: t,
      status,
      title: input.title?.trim() || `${customer.name} ${CASE_TYPE_LABEL[t]}`,
      progress_summary: input.progress_summary ?? null,
      next_appointment_at: input.next_appointment_at ?? null,
      priority: input.priority ?? 'normal',
      policy_id: input.policy_id ?? null,
      detail,
      detail_secure_enc: Object.keys(secure).length ? await fc.encryptJson(secure) : null,
      source_case_id: input.source_case_id ?? null,
      last_activity_at: ts,
      created_via: input.created_via ?? 'admin',
      created_at: ts,
      updated_at: ts,
    }),
    insertStmt(db, 'case_status_history', { id: uuidv7(), case_id: id, from_status: null, to_status: status, note: '建立案件', at: ts }),
  ]);

  const requests = [...(input.reminders ?? []), ...(input.auto_reminders === false ? [] : autoReminderRequests(t, detail))];
  const ruleIds: string[] = [];
  const seen = new Set<string>();
  for (const r of requests) {
    if (seen.has(r.template_code)) continue;
    seen.add(r.template_code);
    const rid = await createRuleFromTemplate(db, { agentId, caseId: id, customerId: customer.id, templateCode: r.template_code, sourceDate: r.source_date, sourceAt: r.source_at, now });
    if (rid) ruleIds.push(rid);
  }
  if (input.next_appointment_at) {
    const rid = await setAppointment(db, agentId, id, customer.id, input.next_appointment_at, now);
    if (rid) ruleIds.push(rid);
  }
  return { id, reminderDates: await collectDates(db, ruleIds) };
}

/**
 * 設定／改期約訪：更新案件、建立或改期「約訪」提醒（前 15、7、3、1 天＋前 1 小時），並建立約訪待辦。
 * at 為 null 表示取消約訪。
 */
export async function setAppointment(db: D1Database, agentId: string, caseId: string, customerId: string, at: string | null, now: Date): Promise<string | null> {
  const ts = now.toISOString();
  await run(db, `UPDATE cases SET next_appointment_at = ?, updated_at = ? WHERE id = ?`, at, ts, caseId);
  // 舊的約訪待辦（未完成）移除
  await run(db, `DELETE FROM task WHERE case_id = ? AND task_type = 'appointment' AND done_at IS NULL`, caseId);
  const tpl = await getTemplate(db, agentId, 'appointment');
  const existing = tpl ? await first<{ id: string }>(db, `SELECT id FROM reminder_rule WHERE case_id = ? AND template_id = ?`, caseId, tpl.id) : null;
  if (!at) {
    if (existing) {
      await run(db, `UPDATE reminder_rule SET active = 0 WHERE id = ?`, existing.id);
      await run(db, `UPDATE reminder_occurrence SET status = 'cancelled' WHERE rule_id = ? AND status = 'scheduled'`, existing.id);
    }
    return null;
  }
  await insertStmt(db, 'task', { id: uuidv7(), agent_id: agentId, case_id: caseId, customer_id: customerId, task_type: 'appointment', title: '約訪', due_at: at, created_at: ts }).run();
  if (existing) {
    await run(db, `UPDATE reminder_rule SET active = 1 WHERE id = ?`, existing.id);
    await rescheduleRule(db, existing.id, isoToTaipeiDate(at), at, now);
    return existing.id;
  }
  return createRuleFromTemplate(db, { agentId, caseId, customerId, templateCode: 'appointment', sourceAt: at, now });
}

/** 案件明細日期欄位變更後，同步對應範本提醒（新增、改期或停用） */
export async function syncDetailReminders(db: D1Database, agentId: string, caseId: string, customerId: string, t: CaseType, before: Record<string, unknown>, after: Record<string, unknown>, now: Date) {
  const wanted = new Map(autoReminderRequests(t, after).map((r) => [r.template_code, r]));
  for (const [code, map] of Object.entries(TEMPLATE_FIELD)) {
    if (before[map.field] === after[map.field]) continue;
    const tpl = await getTemplate(db, agentId, code);
    if (!tpl) continue;
    const rule = await first<{ id: string }>(db, `SELECT id FROM reminder_rule WHERE case_id = ? AND template_id = ?`, caseId, tpl.id);
    const req = wanted.get(code);
    if (!req) {
      if (rule) {
        await run(db, `UPDATE reminder_rule SET active = 0 WHERE id = ?`, rule.id);
        await run(db, `UPDATE reminder_occurrence SET status = 'cancelled' WHERE rule_id = ? AND status = 'scheduled'`, rule.id);
      }
      continue;
    }
    if (!rule) {
      await createRuleFromTemplate(db, { agentId, caseId, customerId, templateCode: code, sourceDate: req.source_date, sourceAt: req.source_at, now });
      continue;
    }
    const base: DateStr = req.source_date ?? isoToTaipeiDate(req.source_at!);
    const anchorDate = applyAnchorOffset(base, parseJson<AnchorOffset | null>(tpl.anchor_offset, null));
    await run(db, `UPDATE reminder_rule SET active = 1 WHERE id = ?`, rule.id);
    await rescheduleRule(db, rule.id, anchorDate, tpl.anchor_offset ? null : (req.source_at ?? null), now);
  }
}
