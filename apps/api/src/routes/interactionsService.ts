import { z } from 'zod';
import { all, first, insertStmt, run } from '../lib/db';
import { FieldCrypto } from '../lib/crypto';
import { uuidv7 } from '../lib/id';
import { isDateStr } from '../lib/time';
import { setAppointment } from './casesService';
import type { CaseRow } from './cases';

const iso = z.string().refine((s) => !Number.isNaN(Date.parse(s)) && /T/.test(s), 'ISO 8601 時間格式');
const dateStr = z.string().refine(isDateStr, '日期格式需為 YYYY-MM-DD');

export const interactionInput = z.object({
  occurred_at: iso.optional(),
  location: z.string().max(200).optional().nullable(),
  channel: z.enum(['meeting', 'phone', 'line', 'other']).optional(),
  content: z.string().max(20000).optional().nullable(),
  transcript_raw: z.string().max(40000).optional().nullable(),
  input_mode: z.enum(['voice', 'text', 'mixed']).optional(),
  client_uuid: z.string().uuid().optional(),
  /** 同時更新案件的「目前進度」 */
  progress_summary: z.string().max(1000).optional().nullable(),
  /** 再約日期時間 → 自動建立約訪待辦與提醒 */
  next_appointment_at: iso.optional().nullable(),
  tasks: z.array(z.object({ title: z.string().min(1).max(200), due_at: iso, task_type: z.enum(['follow_up', 'appointment', 'document', 'care', 'other']).optional() })).max(20).optional(),
  documents: z.array(z.object({ name: z.string().min(1).max(100), due_date: dateStr.optional().nullable(), owner: z.enum(['customer', 'agent']).optional() })).max(30).optional(),
  attachment_ids: z.array(z.string()).max(30).optional(),
});
export type InteractionInput = z.infer<typeof interactionInput>;

export interface InteractionRow {
  id: string;
  case_id: string;
  occurred_at: string;
  location: string | null;
  channel: string;
  content_enc: string | null;
  transcript_raw_enc: string | null;
  ai_summary: string | null;
  input_mode: string;
  client_uuid: string | null;
  created_via: string;
  created_at: string;
}

export async function serializeInteraction(fc: FieldCrypto, r: InteractionRow) {
  return {
    id: r.id,
    case_id: r.case_id,
    occurred_at: r.occurred_at,
    location: r.location,
    channel: r.channel,
    content: await fc.decrypt(r.content_enc),
    transcript_raw: await fc.decrypt(r.transcript_raw_enc),
    ai_summary: r.ai_summary,
    input_mode: r.input_mode,
    created_via: r.created_via,
    created_at: r.created_at,
  };
}

/** 新增訪談紀錄：寫入內容、附件、待辦、預備文件，並更新案件進度與約訪 */
export async function addInteraction(db: D1Database, fc: FieldCrypto, agentId: string, cs: CaseRow, input: InteractionInput, now: Date, via: string) {
  if (input.client_uuid) {
    const dup = await first<{ id: string }>(db, `SELECT id FROM interaction WHERE client_uuid = ?`, input.client_uuid);
    if (dup) return { id: dup.id, duplicate: true };
  }
  const id = uuidv7();
  const ts = now.toISOString();
  const stmts: D1PreparedStatement[] = [
    insertStmt(db, 'interaction', {
      id,
      case_id: cs.id,
      occurred_at: input.occurred_at ?? ts,
      location: input.location ?? null,
      channel: input.channel ?? 'meeting',
      content_enc: await fc.encrypt(input.content),
      transcript_raw_enc: await fc.encrypt(input.transcript_raw),
      input_mode: input.input_mode ?? 'text',
      client_uuid: input.client_uuid ?? null,
      created_via: via,
      created_at: ts,
    }),
  ];
  for (const t of input.tasks ?? []) {
    stmts.push(insertStmt(db, 'task', { id: uuidv7(), agent_id: agentId, case_id: cs.id, customer_id: cs.customer_id, task_type: t.task_type ?? 'follow_up', title: t.title, due_at: t.due_at, source_interaction_id: id, created_at: ts }));
  }
  for (const d of input.documents ?? []) {
    stmts.push(insertStmt(db, 'required_document', { id: uuidv7(), case_id: cs.id, name: d.name, owner: d.owner ?? 'customer', status: 'pending', due_date: d.due_date ?? null, created_at: ts, updated_at: ts }));
  }
  if (input.attachment_ids?.length) {
    for (const a of input.attachment_ids) {
      stmts.push(db.prepare(`UPDATE attachment SET owner_type = 'interaction', owner_id = ? WHERE id = ? AND agent_id = ?`).bind(id, a, agentId));
    }
  }
  stmts.push(
    db
      .prepare(`UPDATE cases SET last_activity_at = ?, updated_at = ?, progress_summary = COALESCE(?, progress_summary), version = version + 1 WHERE id = ?`)
      .bind(ts, ts, input.progress_summary ?? null, cs.id),
  );
  await db.batch(stmts);
  if (input.next_appointment_at !== undefined && input.next_appointment_at !== cs.next_appointment_at) {
    await setAppointment(db, agentId, cs.id, cs.customer_id, input.next_appointment_at, now);
  }
  return { id, duplicate: false };
}

export async function listAttachments(db: D1Database, ownerType: string, ownerId: string) {
  return all(db, `SELECT id, mime_type, size, caption, created_at FROM attachment WHERE owner_type = ? AND owner_id = ?`, ownerType, ownerId);
}

export async function markTasksDone(db: D1Database, caseId: string, beforeIso: string, now: Date) {
  await run(db, `UPDATE task SET done_at = ? WHERE case_id = ? AND done_at IS NULL AND due_at < ?`, now.toISOString(), caseId, beforeIso);
}
