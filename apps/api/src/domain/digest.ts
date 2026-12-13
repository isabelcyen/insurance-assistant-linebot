/**
 * 每日總表（規格 §2.8、§4.3、§4.4）。
 * 07:30 計算、08:00 推播；LIFF「今日待辦」也讀同一份。
 */
import { CATEGORY_ORDER, type CaseType, type DigestCategory, statusLabel } from './cases';
import { addDays, diffDays, displayDate, isoToTaipeiDate, taipeiTime, type DateStr } from '../lib/time';
import { all } from '../lib/db';
import { FieldCrypto, maskName } from '../lib/crypto';
import { daysLeftLabel, renderTemplate } from './reminders';
import type { AgentSettings } from './settings';

export interface DigestCard {
  key: string; // case:<id> 或 customer:<id>
  caseId: string | null;
  customerId: string;
  customerName: string;
  mobile: string | null;
  category: DigestCategory; // 主分類（決定顏色）
  tags: DigestCategory[]; // 附加標籤（黃／粉）
  title: string;
  status: string | null;
  lines: string[];
  documents: string[];
  stale: boolean;
  priority: number; // 排序用，數字越小越前面
}

export interface DigestPayload {
  date: DateStr;
  total: number;
  counts: Record<DigestCategory, number>;
  cards: DigestCard[];
}

interface CaseRow {
  id: string;
  customer_id: string;
  case_type: CaseType;
  status: string;
  title: string;
  progress_summary: string | null;
  next_appointment_at: string | null;
  last_activity_at: string;
  name: string;
  mobile_enc: string | null;
}

export async function computeDigest(opts: {
  db: D1Database;
  crypto: FieldCrypto;
  agentId: string;
  date: DateStr;
  now: Date;
  settings: AgentSettings;
}): Promise<DigestPayload> {
  const { db, agentId, date, settings } = opts;
  const cards = new Map<string, DigestCard>();
  const mobileCache = new Map<string, string | null>();

  const decMobile = async (enc: string | null) => {
    if (!enc) return null;
    if (!mobileCache.has(enc)) mobileCache.set(enc, await opts.crypto.decrypt(enc));
    return mobileCache.get(enc)!;
  };

  const cardForCase = async (c: CaseRow): Promise<DigestCard> => {
    const key = `case:${c.id}`;
    let card = cards.get(key);
    if (!card) {
      card = {
        key,
        caseId: c.id,
        customerId: c.customer_id,
        customerName: c.name,
        mobile: await decMobile(c.mobile_enc),
        category: c.case_type,
        tags: [],
        title: c.title,
        status: statusLabel(c.case_type, c.status),
        lines: [],
        documents: [],
        stale: false,
        priority: 50,
      };
      if (c.progress_summary) card.lines.push(`進度：${c.progress_summary}`);
      cards.set(key, card);
    }
    return card;
  };

  const caseCols = `c.id, c.customer_id, c.case_type, c.status, c.title, c.progress_summary, c.next_appointment_at, c.last_activity_at, cu.name, cu.mobile_enc`;

  // 1) 今天觸發的提醒
  const occ = await all<CaseRow & { offset_days: number; message: string | null; document_names: string; anchor_date: string; anchor_at: string | null; rule_customer_id: string | null; rule_case_id: string | null }>(
    db,
    `SELECT ${caseCols}, o.offset_days, r.message, r.document_names, r.anchor_date, r.anchor_at, r.customer_id AS rule_customer_id, r.case_id AS rule_case_id
       FROM reminder_occurrence o
       JOIN reminder_rule r ON r.id = o.rule_id
       JOIN cases c ON c.id = r.case_id
       JOIN customer cu ON cu.id = c.customer_id
      WHERE o.agent_id = ? AND o.fire_date = ? AND o.kind = 'digest' AND o.status = 'scheduled' AND c.is_closed = 0 AND r.active = 1`,
    agentId,
    date,
  );
  for (const r of occ) {
    const card = await cardForCase(r);
    const msg = renderTemplate(r.message, { 客戶姓名: r.name, 基準日: r.anchor_date, 基準時間: formatAnchor(r.anchor_date, r.anchor_at) }) || '提醒';
    card.lines.push(`⏰ ${msg}（${daysLeftLabel(date, r.anchor_date)}）`);
    for (const d of JSON.parse(r.document_names || '[]') as string[]) if (!card.documents.includes(d)) card.documents.push(d);
    card.priority = Math.min(card.priority, r.offset_days <= 1 ? 10 : 30);
  }

  // 2) 今天到期的待辦（含逾期未完成）
  const dayEndIso = new Date(Date.parse(`${addDays(date, 1)}T00:00:00+08:00`)).toISOString();
  const tasks = await all<CaseRow & { task_title: string; due_at: string; task_type: string }>(
    db,
    `SELECT ${caseCols}, t.title AS task_title, t.due_at, t.task_type
       FROM task t
       JOIN cases c ON c.id = t.case_id
       JOIN customer cu ON cu.id = c.customer_id
      WHERE t.agent_id = ? AND t.done_at IS NULL AND t.due_at < ? AND c.is_closed = 0
      ORDER BY t.due_at`,
    agentId,
    dayEndIso,
  );
  for (const t of tasks) {
    const card = await cardForCase(t);
    const dueDate = isoToTaipeiDate(t.due_at);
    const overdue = diffDays(dueDate, date);
    const time = new Date(Date.parse(t.due_at) + 8 * 3600_000).toISOString().slice(11, 16);
    card.lines.push(overdue > 0 ? `❗ 待辦逾期 ${overdue} 天：${t.task_title}` : `📌 ${time} ${t.task_title}`);
    card.priority = Math.min(card.priority, overdue > 0 ? 5 : 15);
  }

  // 3) 今天的約訪
  const dayStartIso = new Date(Date.parse(`${date}T00:00:00+08:00`)).toISOString();
  const appts = await all<CaseRow>(
    db,
    `SELECT ${caseCols} FROM cases c JOIN customer cu ON cu.id = c.customer_id
      WHERE c.agent_id = ? AND c.is_closed = 0 AND c.next_appointment_at >= ? AND c.next_appointment_at < ?`,
    agentId,
    dayStartIso,
    dayEndIso,
  );
  for (const a of appts) {
    const card = await cardForCase(a);
    const time = new Date(Date.parse(a.next_appointment_at!) + 8 * 3600_000).toISOString().slice(11, 16);
    const line = `🤝 今天 ${time} 約訪`;
    if (!card.lines.includes(line)) card.lines.push(line);
    card.priority = Math.min(card.priority, 12);
  }

  // 4) 停滯案件：超過 N 天沒有更新
  const staleBefore = new Date(Date.parse(`${addDays(date, -settings.staleDays + 1)}T00:00:00+08:00`)).toISOString();
  const stale = await all<CaseRow>(
    db,
    `SELECT ${caseCols} FROM cases c JOIN customer cu ON cu.id = c.customer_id
      WHERE c.agent_id = ? AND c.is_closed = 0 AND c.last_activity_at < ?
      ORDER BY c.last_activity_at LIMIT 50`,
    agentId,
    staleBefore,
  );
  for (const s of stale) {
    const card = await cardForCase(s);
    const days = diffDays(isoToTaipeiDate(s.last_activity_at), date);
    card.stale = true;
    card.lines.push(`💤 已 ${days} 天未更新，最後狀態：${statusLabel(s.case_type, s.status)}`);
  }

  // 5) 文件待補齊（截止日在 7 天內或已逾期）：只加標籤到已存在或新卡片
  const docs = await all<CaseRow & { doc_name: string; due_date: string | null }>(
    db,
    `SELECT ${caseCols}, d.name AS doc_name, d.due_date
       FROM required_document d
       JOIN cases c ON c.id = d.case_id
       JOIN customer cu ON cu.id = c.customer_id
      WHERE c.agent_id = ? AND c.is_closed = 0 AND d.status = 'pending' AND d.due_date IS NOT NULL AND d.due_date <= ?`,
    agentId,
    addDays(date, 7),
  );
  for (const d of docs) {
    const card = await cardForCase(d);
    if (!card.tags.includes('doc_pending')) card.tags.push('doc_pending');
    const label = `${d.doc_name}（${daysLeftLabel(date, d.due_date!)}）`;
    if (!card.documents.includes(label)) card.documents.push(label);
    card.priority = Math.min(card.priority, 25);
  }

  // 6) 客戶關懷：生日
  const offsets = settings.birthdayOffsets.length ? settings.birthdayOffsets : [0];
  for (const off of offsets) {
    const target = addDays(date, off);
    const md = target.slice(5);
    const bdays = await all<{ id: string; name: string; mobile_enc: string | null; birthday: string }>(
      db,
      `SELECT id, name, mobile_enc, birthday FROM customer
        WHERE agent_id = ? AND deleted_at IS NULL AND birthday IS NOT NULL AND substr(birthday, 6, 5) = ?`,
      agentId,
      md,
    );
    for (const b of bdays) {
      const key = `customer:${b.id}`;
      if (cards.has(key)) continue;
      cards.set(key, {
        key,
        caseId: null,
        customerId: b.id,
        customerName: b.name,
        mobile: await decMobile(b.mobile_enc),
        category: 'care',
        tags: [],
        title: '🎂 生日關懷',
        status: null,
        lines: [off === 0 ? '今天生日，記得送上祝福' : `${off} 天後（${Number(target.slice(5, 7))}/${Number(target.slice(8))}）生日`],
        documents: [],
        stale: false,
        priority: off === 0 ? 20 : 40,
      });
    }
  }

  const list = [...cards.values()].sort(
    (a, b) => a.priority - b.priority || CATEGORY_ORDER.indexOf(a.category) - CATEGORY_ORDER.indexOf(b.category) || a.customerName.localeCompare(b.customerName, 'zh-Hant'),
  );
  if (settings.privacyMode) {
    for (const c of list) {
      c.customerName = maskName(c.customerName);
      c.lines = c.lines.map((l) => l.replace(/NT\$\s?[\d,]+/g, 'NT$***'));
    }
  }

  const counts = Object.fromEntries(CATEGORY_ORDER.map((k) => [k, 0])) as Record<DigestCategory, number>;
  for (const c of list) {
    counts[c.category]++;
    for (const t of c.tags) counts[t]++;
  }
  return { date, total: list.length, counts, cards: list };
}

/** 基準時間顯示：12/20（日）14:00 */
export function formatAnchor(date: DateStr, at: string | null): string {
  const d = displayDate(date);
  if (!at) return d;
  return `${d} ${taipeiTime(new Date(at))}`;
}
