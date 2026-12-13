/** 提醒規則的建立、重算與取消 */
import { all, first, insertStmt, parseJson, run } from '../lib/db';
import { uuidv7 } from '../lib/id';
import { isoToTaipeiDate, taipeiToday, type DateStr } from '../lib/time';
import { applyAnchorOffset, normalizeLeadMinutes, normalizeOffsets, planExactOccurrences, planOccurrences, type AnchorOffset } from './reminders';

export interface ReminderRuleInput {
  agentId: string;
  caseId: string | null;
  customerId: string | null;
  templateId?: string | null;
  anchorType: string;
  anchorDate: DateStr;
  anchorAt?: string | null;
  offsetsDays: number[];
  leadMinutes?: number[];
  message?: string | null;
  documentNames?: string[];
  recurringYearly?: boolean;
}

export interface TemplateRow {
  id: string;
  code: string;
  name: string;
  anchor_type: string;
  anchor_offset: string | null;
  offsets_days: string;
  lead_minutes: string;
  message_template: string | null;
  default_documents: string;
}

export async function getTemplate(db: D1Database, agentId: string, code: string): Promise<TemplateRow | null> {
  // 業務員自訂範本優先，其次系統預設
  return first<TemplateRow>(
    db,
    `SELECT * FROM reminder_template WHERE code = ? AND (agent_id = ? OR agent_id IS NULL) ORDER BY agent_id IS NULL LIMIT 1`,
    code,
    agentId,
  );
}

/**
 * 依範本建立提醒。sourceDate 為原始日期（例：到期日、事故日）；sourceAt 為含時間的原始時刻（例：約訪時間）。
 * 範本若有 anchor_offset（例：事故日＋7 天），基準日＝原始日期＋偏移，此時不使用小時級提醒。
 */
export async function createRuleFromTemplate(
  db: D1Database,
  opts: { agentId: string; caseId: string | null; customerId: string | null; templateCode: string; sourceDate?: DateStr | null; sourceAt?: string | null; now: Date; messageOverride?: string },
): Promise<string | null> {
  const tpl = await getTemplate(db, opts.agentId, opts.templateCode);
  if (!tpl) throw new Error(`Unknown reminder template ${opts.templateCode}`);
  const base = opts.sourceDate ?? (opts.sourceAt ? isoToTaipeiDate(opts.sourceAt) : null);
  if (!base) return null;
  const off = parseJson<AnchorOffset | null>(tpl.anchor_offset, null);
  const anchorDate = applyAnchorOffset(base, off);
  return createRule(db, {
    agentId: opts.agentId,
    caseId: opts.caseId,
    customerId: opts.customerId,
    templateId: tpl.id,
    anchorType: tpl.anchor_type,
    anchorDate,
    anchorAt: off ? null : (opts.sourceAt ?? null),
    offsetsDays: parseJson<number[]>(tpl.offsets_days, []),
    leadMinutes: off ? [] : parseJson<number[]>(tpl.lead_minutes, []),
    message: opts.messageOverride ?? tpl.message_template,
    documentNames: parseJson<string[]>(tpl.default_documents, []),
    recurringYearly: tpl.anchor_type === 'birthday',
  }, opts.now);
}

export async function createRule(db: D1Database, input: ReminderRuleInput, now: Date): Promise<string> {
  const id = uuidv7();
  const ts = now.toISOString();
  const offsets = normalizeOffsets(input.offsetsDays);
  const leads = normalizeLeadMinutes(input.leadMinutes ?? []);
  if (leads.length && !input.anchorAt) throw new Error('lead_minutes requires anchor_at');
  await insertStmt(db, 'reminder_rule', {
    id,
    agent_id: input.agentId,
    case_id: input.caseId,
    customer_id: input.customerId,
    template_id: input.templateId ?? null,
    anchor_type: input.anchorType,
    anchor_date: input.anchorDate,
    anchor_at: input.anchorAt ?? null,
    offsets_days: offsets,
    lead_minutes: leads,
    deliver_mode: leads.length ? 'exact_time' : 'digest',
    message: input.message ?? null,
    document_names: input.documentNames ?? [],
    recurring_yearly: input.recurringYearly ? 1 : 0,
    active: 1,
    created_at: ts,
    updated_at: ts,
  }).run();
  await regenerateOccurrences(db, id, now);
  return id;
}

interface RuleRow {
  id: string;
  agent_id: string;
  anchor_date: string;
  anchor_at: string | null;
  offsets_days: string;
  lead_minutes: string;
  recurring_yearly: number;
  active: number;
}

/** 刪除尚未送出的提醒實例，依目前規則重新產生 */
export async function regenerateOccurrences(db: D1Database, ruleId: string, now: Date): Promise<number> {
  const rule = await first<RuleRow>(db, `SELECT * FROM reminder_rule WHERE id = ?`, ruleId);
  if (!rule) return 0;
  await run(db, `DELETE FROM reminder_occurrence WHERE rule_id = ? AND status IN ('scheduled', 'cancelled')`, ruleId);
  if (!rule.active) return 0;
  const today = taipeiToday(now);
  const planned = [
    ...planOccurrences({ anchorDate: rule.anchor_date, offsets: parseJson<number[]>(rule.offsets_days, []), today, recurringYearly: !!rule.recurring_yearly }),
    ...(rule.anchor_at ? planExactOccurrences({ anchorAt: rule.anchor_at, leadMinutes: parseJson<number[]>(rule.lead_minutes, []), now }) : []),
  ];
  if (!planned.length) return 0;
  const sent = await all<{ kind: string; offset_days: number; offset_minutes: number }>(
    db,
    `SELECT kind, offset_days, offset_minutes FROM reminder_occurrence WHERE rule_id = ?`,
    ruleId,
  );
  const sentKeys = new Set(sent.map((s) => `${s.kind}:${s.offset_days}:${s.offset_minutes}`));
  const stmts = planned
    .filter((p) => !sentKeys.has(`${p.kind}:${p.offsetDays}:${p.offsetMinutes}`))
    .map((p) =>
      insertStmt(db, 'reminder_occurrence', {
        id: uuidv7(),
        rule_id: ruleId,
        agent_id: rule.agent_id,
        kind: p.kind,
        fire_date: p.fireDate,
        fire_at: p.fireAt,
        offset_days: p.offsetDays,
        offset_minutes: p.offsetMinutes,
        status: 'scheduled',
      }),
    );
  if (stmts.length) await db.batch(stmts);
  return stmts.length;
}

/** 基準日期／時刻變更（例如約訪改期）：更新規則並重算 */
export async function rescheduleRule(db: D1Database, ruleId: string, anchorDate: DateStr, anchorAt: string | null, now: Date): Promise<void> {
  // 改期後應重新提醒：先移除舊的已送出紀錄的去重效果
  await run(db, `DELETE FROM reminder_occurrence WHERE rule_id = ?`, ruleId);
  await run(db, `UPDATE reminder_rule SET anchor_date = ?, anchor_at = ?, updated_at = ? WHERE id = ?`, anchorDate, anchorAt, now.toISOString(), ruleId);
  await regenerateOccurrences(db, ruleId, now);
}

/** 結案時取消所有未送出的提醒 */
export async function cancelCaseReminders(db: D1Database, caseId: string): Promise<void> {
  await db.batch([
    db.prepare(`UPDATE reminder_occurrence SET status = 'cancelled' WHERE status = 'scheduled' AND rule_id IN (SELECT id FROM reminder_rule WHERE case_id = ?)`).bind(caseId),
    db.prepare(`UPDATE reminder_rule SET active = 0 WHERE case_id = ?`).bind(caseId),
  ]);
}

/** 重新開啟案件時恢復提醒 */
export async function reactivateCaseReminders(db: D1Database, caseId: string, now: Date): Promise<void> {
  const rules = await all<{ id: string }>(db, `SELECT id FROM reminder_rule WHERE case_id = ?`, caseId);
  await run(db, `UPDATE reminder_rule SET active = 1 WHERE case_id = ?`, caseId);
  for (const r of rules) await regenerateOccurrences(db, r.id, now);
}
