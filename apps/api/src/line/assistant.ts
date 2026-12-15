/**
 * 「保險小助理」Webhook 事件處理（規格 §3.5、§3.6、§9.2）
 * 對話狀態：idle → updating_case（累積文字／語音／照片）→ 按「儲存」寫入訪談紀錄
 */
import { fieldCrypto } from '../context';
import { now as envNow, type Env } from '../env';
import { CASE_TYPE_LABEL, statusLabel, type CaseType } from '../domain/cases';
import { computeDigest, type DigestCard } from '../domain/digest';
import { readSettings } from '../domain/settings';
import { countHelpers, createInvite, MAX_HELPERS, redeemInvite, removeAllHelpers, resolveLineUser } from '../domain/helpers';
import { all, first, insertStmt, parseJson, run } from '../lib/db';
import { uuidv7 } from '../lib/id';
import { addDays, taipeiToday } from '../lib/time';
import { searchCustomers } from '../routes/customers';
import { addInteraction } from '../routes/interactionsService';
import type { CaseRow } from '../routes/cases';
import { LineClient, qrMessage, qrPostback, text, type LineMessage } from './client';
import { caseListCarousel, confirmBubble, digestMessages } from './flex';

export interface LineEvent {
  type: string;
  webhookEventId?: string;
  replyToken?: string;
  source?: { type: string; userId?: string };
  message?: { id: string; type: string; text?: string; fileName?: string; duration?: number };
  postback?: { data: string };
  deliveryContext?: { isRedelivery?: boolean };
}

export interface Draft {
  texts: string[];
  transcripts: string[];
  attachmentIds: string[];
  pendingAudio: number;
}

const EMPTY_DRAFT: Draft = { texts: [], transcripts: [], attachmentIds: [], pendingAudio: 0 };
const SESSION_TTL_MS = 30 * 60 * 1000;

interface Session {
  line_user_id: string;
  agent_id: string;
  mode: 'idle' | 'updating_case' | 'confirming';
  case_id: string | null;
  draft: string;
  expires_at: string | null;
}

export interface HandlerDeps {
  env: Env;
  line: LineClient;
  waitUntil: (p: Promise<unknown>) => void;
}

const HELP = [
  '📘 保險小助理使用方式',
  '・傳「今天」：今日待辦總表',
  '・傳「明天」：明日待辦',
  '・傳客戶姓名、手機末 4 碼或車牌：查詢該客戶的案件',
  '・在案件卡片按「🎤 口述／文字更新」，再傳語音、文字或照片，最後按「完成」確認儲存',
  '・選單「➕ 新增案件」可開啟表單',
  '・傳「邀請協助者」：產生邀請碼，讓家人或助理用自己的 LINE 一起使用（業務員本人才能邀請）',
].join('\n');

export async function handleAssistantEvents(events: LineEvent[], deps: HandlerDeps): Promise<void> {
  for (const ev of events) {
    try {
      await handleEvent(ev, deps);
    } catch (e) {
      console.error('assistant event failed', ev.type, e);
      if (ev.replyToken) await deps.line.reply(ev.replyToken, [text('抱歉，處理時發生錯誤，請稍後再試。')]).catch(() => {});
    }
  }
}

async function handleEvent(ev: LineEvent, deps: HandlerDeps) {
  const { env, line } = deps;
  const db = env.DB;
  if (ev.webhookEventId) {
    const ins = await run(db, `INSERT OR IGNORE INTO webhook_event (event_id, received_at) VALUES (?, ?)`, ev.webhookEventId, envNow(env).toISOString());
    if (!ins.meta.changes) return; // LINE 重送的事件，已處理過
  }
  const userId = ev.source?.userId;
  if (!userId || ev.source?.type !== 'user') return;
  const ident = await resolveLineUser(db, userId);
  const agent = ident ? { id: ident.agentId, settings: ident.settings } : null;
  const reply = (msgs: LineMessage[]) => (ev.replyToken ? line.reply(ev.replyToken, msgs) : Promise.resolve());

  if (!agent) {
    if (ev.type === 'message' && ev.message?.type === 'text') {
      const j = /^加入\s+(\S+)$/.exec(ev.message.text?.trim() ?? '');
      if (j) {
        const r = await redeemInvite(db, j[1], userId, envNow(env));
        if (r === 'ok') return reply([text(`✅ 已加入成為協助者！你和業務員會看到同一份客戶與案件資料。\n\n${HELP}`)]);
        if (r === 'full') return reply([text(`協助者已達上限（${MAX_HELPERS} 位），請業務員先移除再邀請。`)]);
        return reply([text('邀請碼無效或已過期，請請業務員重新傳「邀請協助者」取得新的邀請碼。')]);
      }
      const m = /^綁定\s+(\S+)$/.exec(ev.message.text?.trim() ?? '');
      const code = (env.BOOTSTRAP_CODE ?? '').trim().toUpperCase();
      if (m && code && m[1].toUpperCase() === code) {
        const owner = await first(db, `SELECT id FROM agent WHERE role = 'owner' LIMIT 1`);
        if (owner) return reply([text('已有業務員綁定此系統，無法再次使用綁定碼。')]);
        const ts = envNow(env).toISOString();
        await insertStmt(db, 'agent', { id: uuidv7(), line_user_id: userId, name: '業務員', role: 'owner', settings: '{}', created_at: ts, updated_at: ts }).run();
        return reply([text(`✅ 綁定完成！\n\n${HELP}`)]);
      }
    }
    return reply([text('此帳號僅供授權的業務員使用。')]);
  }

  const now = envNow(env);
  let session = await loadSession(db, userId, agent.id, now);

  // 工作階段逾時：有內容就自動儲存
  if (session.mode !== 'idle' && session.expires_at && Date.parse(session.expires_at) < now.getTime()) {
    const saved = await saveDraft(env, agent.id, session, now, true);
    session = await resetSession(db, userId, agent.id, now);
    if (saved) await line.push(userId, [text(`⏱ 上次的更新超過 30 分鐘未完成，已自動儲存到「${saved}」。`)]).catch(() => {});
  }

  if (ev.type === 'follow') return reply([text(`歡迎使用保險小助理！\n\n${HELP}`)]);

  if (ev.type === 'postback' && ev.postback) return handlePostback(ev.postback.data, session, agent, deps, reply, now);

  if (ev.type !== 'message' || !ev.message) return;
  const msg = ev.message;

  if (msg.type === 'text') {
    const t = (msg.text ?? '').trim();
    if (session.mode === 'updating_case' && session.case_id) {
      if (t === '完成') return showConfirm(env, session, reply);
      if (t === '取消') {
        await resetSession(db, userId, agent.id, now);
        return reply([text('已取消這次更新。')]);
      }
      const d = draftOf(session);
      d.texts.push(t);
      await saveSession(db, { ...session, draft: JSON.stringify(d) }, now);
      return reply([text(`✏️ 已加入（文字 ${d.texts.length} 段${d.attachmentIds.length ? `、附件 ${d.attachmentIds.length} 個` : ''}）。可繼續傳，或按「完成」。`, updatingQuickReplies(session.case_id))]);
    }
    if (['今天', '今日', '待辦'].includes(t)) return replyDigest(env, agent, taipeiToday(now), now, reply);
    if (t === '明天') return replyDigest(env, agent, addDays(taipeiToday(now), 1), now, reply);
    if (['說明', 'help', '？', '?'].includes(t.toLowerCase())) return reply([text(HELP)]);
    if (t === '邀請協助者' || t === '移除協助者' || t === '協助者') {
      if (ident!.isHelper) return reply([text('只有業務員本人可以管理協助者。')]);
      const n = await countHelpers(db, agent.id);
      if (t === '移除協助者') {
        const removed = await removeAllHelpers(db, agent.id);
        return reply([text(removed ? `已移除 ${removed} 位協助者，他們將無法再查看資料。` : '目前沒有協助者。')]);
      }
      if (t === '協助者') return reply([text(`目前有 ${n} 位協助者（上限 ${MAX_HELPERS} 位）。\n傳「邀請協助者」產生邀請碼，傳「移除協助者」全部移除。`)]);
      if (n >= MAX_HELPERS) return reply([text(`協助者已達上限（${MAX_HELPERS} 位），請先傳「移除協助者」。`)]);
      const inv = await createInvite(db, agent.id, now);
      return reply([
        text(`👥 協助者邀請碼（24 小時內有效、只能用一次）：\n\n${inv.code}\n\n請對方用自己的 LINE 加「保險小助理」好友，傳：\n加入 ${inv.code}\n\n協助者能查看與更新你所有的客戶與案件，也會收到每日總表與提醒。之後可傳「移除協助者」取消。`),
      ]);
    }
    return replyCustomerCases(env, agent.id, t, reply);
  }

  if (['image', 'audio', 'video', 'file'].includes(msg.type)) {
    const attId = await storeLineContent(env, line, agent.id, session, msg);
    const d = draftOf(session);
    d.attachmentIds.push(attId);
    if (msg.type === 'audio') d.pendingAudio++;
    await saveSession(db, { ...session, draft: JSON.stringify(d) }, now);
    if (msg.type === 'audio') {
      await env.JOBS.send({ kind: 'transcribe', agentId: agent.id, attachmentId: attId, lineUserId: userId, caseId: session.case_id });
    }
    if (session.mode === 'updating_case' && session.case_id) {
      const what = msg.type === 'audio' ? '🎤 收到語音，轉文字中…' : '📎 已附加';
      return reply([text(`${what}（附件 ${d.attachmentIds.length} 個）。可繼續傳，或按「完成」。`, updatingQuickReplies(session.case_id))]);
    }
    // 尚未選案件：列出最近的進行中案件讓使用者選
    const recent = await all<{ id: string; title: string; case_type: CaseType }>(db, `SELECT id, title, case_type FROM cases WHERE agent_id = ? AND is_closed = 0 ORDER BY last_activity_at DESC LIMIT 12`, agent.id);
    if (!recent.length) return reply([text('已暫存。目前沒有進行中的案件，請先從選單新增案件。')]);
    return reply([text('已暫存。這是要更新哪個案件？（也可以直接傳客戶姓名搜尋）', recent.map((r) => qrPostback(`${CASE_TYPE_LABEL[r.case_type]} ${r.title}`, `a=update&case=${r.id}&keep=1`)))]);
  }
}

function updatingQuickReplies(caseId: string) {
  return [qrPostback('✅ 完成', `a=done&case=${caseId}`, '完成'), qrPostback('取消', `a=cancel&case=${caseId}`, '取消')];
}

async function handlePostback(
  data: string,
  session: Session,
  agent: { id: string; settings: string },
  deps: HandlerDeps,
  reply: (m: LineMessage[]) => Promise<void>,
  now: Date,
) {
  const { env } = deps;
  const db = env.DB;
  const p = new URLSearchParams(data);
  const a = p.get('a');
  const caseId = p.get('case');
  const cs = caseId ? await first<CaseRow>(db, `SELECT * FROM cases WHERE id = ? AND agent_id = ?`, caseId, agent.id) : null;
  if (caseId && !cs) return reply([text('找不到這個案件，可能已被刪除。')]);

  switch (a) {
    case 'update': {
      const keep = p.get('keep') === '1';
      const draft = keep ? draftOf(session) : { ...EMPTY_DRAFT };
      await saveSession(db, { ...session, mode: 'updating_case', case_id: cs!.id, draft: JSON.stringify(draft) }, now);
      const kept = keep && (draft.attachmentIds.length || draft.texts.length) ? `（已帶入剛才的 ${draft.attachmentIds.length + draft.texts.length} 項內容）` : '';
      return reply([text(`📝 更新「${cs!.title}」${kept}\n目前狀態：${statusLabel(cs!.case_type, cs!.status)}\n${cs!.progress_summary ? `目前進度：${cs!.progress_summary}\n` : ''}\n請直接傳語音、文字或照片，傳完按「完成」。`, updatingQuickReplies(cs!.id))]);
    }
    case 'done':
      if (session.mode !== 'updating_case' || session.case_id !== caseId) return reply([text('這次更新已結束，請重新按「更新」。')]);
      return showConfirm(env, session, reply);
    case 'save': {
      if (session.case_id !== caseId || session.mode === 'idle') return reply([text('這次更新已結束或已儲存。')]);
      const d = draftOf(session);
      if (d.pendingAudio > 0) return reply([text('🎤 語音還在轉文字，請稍候幾秒再按「儲存」。', [qrPostback('儲存', `a=save&case=${caseId}`)])]);
      const title = await saveDraft(env, agent.id, session, now, false);
      await resetSession(db, session.line_user_id, agent.id, now);
      return reply([text(title ? `✅ 已儲存到「${title}」的訪談紀錄。` : '沒有內容可儲存。')]);
    }
    case 'cancel':
      await resetSession(db, session.line_user_id, agent.id, now);
      return reply([text('已取消這次更新。')]);
    case 'ack': {
      const endIso = new Date(Date.parse(`${addDays(taipeiToday(now), 1)}T00:00:00+08:00`)).toISOString();
      await run(db, `UPDATE task SET done_at = ? WHERE case_id = ? AND done_at IS NULL AND due_at < ?`, now.toISOString(), cs!.id, endIso);
      await addInteraction(db, fieldCrypto(env), agent.id, cs!, { content: '今日已處理（LINE 快速標記）', channel: 'line' }, now, 'line');
      return reply([text(`✓ 「${cs!.title}」今日已處理，今天到期的待辦已完成。`)]);
    }
    default:
      return reply([text(HELP)]);
  }
}

async function showConfirm(env: Env, session: Session, reply: (m: LineMessage[]) => Promise<void>) {
  const d = draftOf(session);
  const cs = await first<{ title: string }>(env.DB, `SELECT title FROM cases WHERE id = ?`, session.case_id);
  const content = composeContent(d);
  if (d.pendingAudio > 0) {
    return reply([text(`🎤 還有 ${d.pendingAudio} 段語音在轉文字，完成後會再通知您確認。`)]);
  }
  if (!content && !d.attachmentIds.length) return reply([text('還沒有任何內容，請先傳語音、文字或照片。')]);
  await env.DB.prepare(`UPDATE line_session SET mode = 'confirming' WHERE line_user_id = ?`).bind(session.line_user_id).run();
  return reply([confirmBubble({ caseTitle: cs?.title ?? '', text: content, attachments: d.attachmentIds.length, liffUrl: env.LIFF_URL, caseId: session.case_id! })]);
}

export function composeContent(d: Draft): string {
  return [...d.transcripts.map((t) => `🎤 ${t}`), ...d.texts].join('\n');
}

/** 將草稿寫入訪談紀錄，回傳案件標題；無內容時回傳 null */
async function saveDraft(env: Env, agentId: string, session: Session, now: Date, auto: boolean): Promise<string | null> {
  if (!session.case_id) return null;
  const d = draftOf(session);
  const content = composeContent(d);
  if (!content && !d.attachmentIds.length) return null;
  const cs = await first<CaseRow>(env.DB, `SELECT * FROM cases WHERE id = ? AND agent_id = ?`, session.case_id, agentId);
  if (!cs) return null;
  const mode = d.transcripts.length && d.texts.length ? 'mixed' : d.transcripts.length ? 'voice' : 'text';
  await addInteraction(
    env.DB,
    fieldCrypto(env),
    agentId,
    cs,
    {
      content: auto ? `${content}\n（逾時自動儲存）` : content,
      transcript_raw: d.transcripts.join('\n') || null,
      input_mode: mode,
      channel: 'line',
      attachment_ids: d.attachmentIds,
    },
    now,
    'line',
  );
  return cs.title;
}

async function replyDigest(env: Env, agent: { id: string; settings: string }, date: string, now: Date, reply: (m: LineMessage[]) => Promise<void>) {
  const payload = await computeDigest({ db: env.DB, crypto: fieldCrypto(env), agentId: agent.id, date, now, settings: readSettings(agent.settings) });
  return reply(digestMessages(payload, env.LIFF_URL));
}

async function replyCustomerCases(env: Env, agentId: string, q: string, reply: (m: LineMessage[]) => Promise<void>) {
  const fc = fieldCrypto(env);
  const found = await searchCustomers(env.DB, fc, agentId, q, 5);
  if (!found.length) return reply([text(`找不到「${q}」。可以傳客戶姓名、手機末 4 碼或車牌查詢，或傳「說明」看使用方式。`, [qrMessage('今天', '今天'), qrMessage('說明', '說明')])]);
  const cards: DigestCard[] = [];
  for (const cu of found) {
    const rows = await all<CaseRow>(env.DB, `SELECT * FROM cases WHERE customer_id = ? AND is_closed = 0 ORDER BY last_activity_at DESC LIMIT 6`, cu.id);
    const mobile = await fc.decrypt(cu.mobile_enc);
    for (const r of rows) {
      cards.push({
        key: `case:${r.id}`,
        caseId: r.id,
        customerId: cu.id,
        customerName: cu.name,
        mobile,
        category: r.case_type,
        tags: [],
        title: r.title,
        status: statusLabel(r.case_type, r.status),
        lines: [r.progress_summary ? `進度：${r.progress_summary}` : '尚無進度摘要', `最後更新：${taipeiToday(new Date(r.last_activity_at))}`],
        documents: [],
        stale: false,
        priority: 0,
      });
    }
    if (!rows.length) {
      cards.push({ key: `customer:${cu.id}`, caseId: null, customerId: cu.id, customerName: cu.name, mobile, category: 'care', tags: [], title: '目前沒有進行中的案件', status: null, lines: [], documents: [], stale: false, priority: 0 });
    }
  }
  return reply([caseListCarousel(cards, env.LIFF_URL, `${q} 的案件`)]);
}

async function storeLineContent(env: Env, line: LineClient, agentId: string, session: Session, msg: NonNullable<LineEvent['message']>): Promise<string> {
  const { body, contentType } = await line.getContent(msg.id);
  const id = uuidv7();
  const ownerType = session.case_id ? 'case' : 'line_draft';
  const ownerId = session.case_id ?? session.line_user_id;
  const key = `${agentId}/${ownerType}/${ownerId}/${id}`;
  await env.FILES.put(key, body, { httpMetadata: { contentType } });
  const sha = [...new Uint8Array(await crypto.subtle.digest('SHA-256', body))].map((b) => b.toString(16).padStart(2, '0')).join('');
  await insertStmt(env.DB, 'attachment', {
    id,
    agent_id: agentId,
    owner_type: ownerType,
    owner_id: ownerId,
    storage_key: key,
    mime_type: contentType,
    size: body.byteLength,
    caption: msg.fileName ?? null,
    sha256: sha,
    created_at: envNow(env).toISOString(),
  }).run();
  return id;
}

// ── session ──
export function draftOf(s: Pick<Session, 'draft'>): Draft {
  return { ...EMPTY_DRAFT, ...parseJson<Partial<Draft>>(s.draft, {}) };
}

async function loadSession(db: D1Database, userId: string, agentId: string, now: Date): Promise<Session> {
  const s = await first<Session>(db, `SELECT * FROM line_session WHERE line_user_id = ?`, userId);
  if (s) return s;
  return resetSession(db, userId, agentId, now);
}

async function resetSession(db: D1Database, userId: string, agentId: string, now: Date): Promise<Session> {
  const s: Session = { line_user_id: userId, agent_id: agentId, mode: 'idle', case_id: null, draft: JSON.stringify(EMPTY_DRAFT), expires_at: null };
  await saveSession(db, s, now);
  return s;
}

async function saveSession(db: D1Database, s: Session, now: Date) {
  const expires = s.mode === 'idle' ? null : new Date(now.getTime() + SESSION_TTL_MS).toISOString();
  await db
    .prepare(
      `INSERT INTO line_session (line_user_id, agent_id, mode, case_id, draft, expires_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(line_user_id) DO UPDATE SET mode = excluded.mode, case_id = excluded.case_id, draft = excluded.draft, expires_at = excluded.expires_at, updated_at = excluded.updated_at`,
    )
    .bind(s.line_user_id, s.agent_id, s.mode, s.case_id, s.draft, expires, now.toISOString())
    .run();
}

/** 語音轉文字完成後（由 Queue consumer 呼叫）：把逐字稿加入草稿並通知 */
export async function onTranscribed(env: Env, line: LineClient, opts: { lineUserId: string; agentId: string; attachmentId: string; transcript: string | null }) {
  const now = envNow(env);
  const s = await first<Session>(env.DB, `SELECT * FROM line_session WHERE line_user_id = ?`, opts.lineUserId);
  if (opts.transcript) {
    await run(env.DB, `UPDATE attachment SET caption = COALESCE(caption, ?) WHERE id = ?`, '語音', opts.attachmentId);
  }
  if (!s) return;
  const d = draftOf(s);
  if (!d.attachmentIds.includes(opts.attachmentId)) {
    // 草稿已儲存或取消：逐字稿只保留在附件說明
    return;
  }
  d.pendingAudio = Math.max(0, d.pendingAudio - 1);
  if (opts.transcript) d.transcripts.push(opts.transcript);
  await saveSession(env.DB, { ...s, draft: JSON.stringify(d) }, now);
  const msg = opts.transcript ? `🎤 逐字稿：\n${opts.transcript}` : '🎤 語音已存檔（尚未設定語音轉文字服務，或辨識失敗）。';
  const qr = s.case_id ? [qrPostback('✅ 完成並確認', `a=done&case=${s.case_id}`, '完成')] : undefined;
  await line.push(opts.lineUserId, [text(msg, qr)]);
}
