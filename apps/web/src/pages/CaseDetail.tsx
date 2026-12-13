import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { api, isNetworkError } from '../lib/api';
import { useMeta, type CaseType, fmtDate, fmtDateTime, isoToLocalInput, localInputToIso, money } from '../lib/meta';
import { useData } from '../lib/useData';
import { Field, newUuid } from '../lib/forms';
import { openAttachment, uploadFile } from '../lib/attach';
import { speechSupported, startDictation } from '../lib/speech';
import * as outbox from '../lib/outbox';
import { ErrorBox, OffsetChips } from '../components';
import { DetailFields, detailPayload } from './CaseNew';

type Row = Record<string, any>;
interface CaseDetail {
  id: string;
  customer_id: string;
  case_type: CaseType;
  status: string;
  status_label: string;
  is_closed: boolean;
  close_reason: string | null;
  title: string;
  progress_summary: string | null;
  next_appointment_at: string | null;
  detail: Record<string, unknown>;
  secure: Record<string, unknown>;
  version: number;
  last_activity_at: string;
  customer: { id: string; name: string; mobile: string | null } | null;
  interactions: Row[];
  documents: Row[];
  tasks: Row[];
  reminder_rules: Row[];
  status_history: Row[];
  proposals?: Row[];
  underwriting_inquiries?: Row[];
  quotes?: (Row & { plans: Row[] })[];
  claim_items?: Row[];
  parties?: Row[];
  injuries?: Row[];
  negotiations?: Row[];
  court_references?: Row[];
}

type Tab = 'timeline' | 'data' | 'docs' | 'reminders';

export function CaseDetailPage() {
  const { id } = useParams();
  const loc = useLocation();
  const meta = useMeta();
  const [tab, setTab] = useState<Tab>('timeline');
  const { data, error, reload } = useData(() => api.get<CaseDetail>(`/cases/${id}`), [id]);
  if (error) return <ErrorBox error={error} />;
  if (!data) return <div className="center muted">載入中…</div>;
  const cat = meta.categories[data.case_type];
  const pendingDocs = data.documents.filter((d) => d.status === 'pending').length;

  return (
    <>
      <div className="card">
        <div className="bar" style={{ background: cat.color }} />
        <div className="body">
          <div className="row">
            <h1 className="grow" style={{ margin: 0 }}>
              {cat.icon} {data.title}
            </h1>
            <span className="chip">{data.status_label}</span>
            {data.is_closed && <span className="chip">✅ 已結案</span>}
          </div>
          {data.customer && (
            <div className="row" style={{ marginTop: 6 }}>
              <Link to={`/customers/${data.customer.id}`}>👤 {data.customer.name}</Link>
              {data.customer.mobile && (
                <a className="btn sm" href={`tel:${data.customer.mobile}`}>
                  📞 撥打
                </a>
              )}
            </div>
          )}
          {data.progress_summary && <div className="muted">進度：{data.progress_summary}</div>}
          {data.next_appointment_at && <div className="muted">📅 下次約訪：{fmtDateTime(data.next_appointment_at)}</div>}
          {data.is_closed && data.close_reason && <div className="muted">結案原因：{data.close_reason}</div>}
          <StatusBar c={data} onDone={reload} />
        </div>
      </div>

      <div className="tabs">
        {(
          [
            ['timeline', `🕒 時間軸 ${data.interactions.length}`],
            ['data', '📋 資料'],
            ['docs', `📄 文件${pendingDocs ? `（待補 ${pendingDocs}）` : ''}`],
            ['reminders', `🔔 提醒 ${data.reminder_rules.filter((r) => r.active).length}`],
          ] as [Tab, string][]
        ).map(([k, l]) => (
          <button key={k} className={`tab ${tab === k ? 'active' : ''}`} onClick={() => setTab(k)}>
            {l}
          </button>
        ))}
      </div>

      {tab === 'timeline' && <Timeline c={data} onDone={reload} autoFocus={loc.hash === '#record'} />}
      {tab === 'data' && <DataTab c={data} onDone={reload} />}
      {tab === 'docs' && <DocsTab c={data} onDone={reload} />}
      {tab === 'reminders' && <RemindersTab c={data} onDone={reload} />}
    </>
  );
}

// ── 狀態 ─────────────────────────────────────────────
function StatusBar({ c, onDone }: { c: CaseDetail; onDone: () => void }) {
  const meta = useMeta();
  const nav = useNavigate();
  const flow = meta.status_flow[c.case_type];
  const [to, setTo] = useState('');
  const [reason, setReason] = useState('');
  const [err, setErr] = useState<unknown>(null);
  const target = flow.find((s) => s.code === to);

  const apply = async () => {
    try {
      setErr(null);
      if (c.is_closed && target && !target.closed) await api.post(`/cases/${c.id}/reopen`, { status: to, note: reason || undefined });
      else if (target?.closed) await api.post(`/cases/${c.id}/close`, { status: to, reason });
      else await api.post(`/cases/${c.id}/status`, { status: to, note: reason || null });
      setTo('');
      setReason('');
      onDone();
    } catch (e) {
      setErr(e);
    }
  };

  return (
    <div style={{ marginTop: 10 }}>
      <ErrorBox error={err} />
      <div className="row">
        <select value={to} onChange={(e) => setTo(e.target.value)}>
          <option value="">變更狀態…</option>
          {flow
            .filter((s) => s.code !== c.status)
            .map((s) => (
              <option key={s.code} value={s.code}>
                {s.closed ? '🏁 ' : ''}
                {s.label}
              </option>
            ))}
        </select>
        {to && <input className="grow" placeholder={target?.closed ? '結案原因（必填）' : '備註'} value={reason} onChange={(e) => setReason(e.target.value)} />}
        {to && (
          <button className="btn primary sm" onClick={apply} disabled={!!target?.closed && !reason.trim()}>
            確定
          </button>
        )}
      </div>
      <div className="row" style={{ marginTop: 6 }}>
        {c.case_type === 'prospect' && !c.is_closed && (
          <button
            className="btn sm"
            onClick={() =>
              api
                .post<{ id: string }>(`/cases/${c.id}/convert-to-new-business`, {})
                .then((r) => nav(`/cases/${r.id}`))
                .catch(setErr)
            }
          >
            🧡 成交轉新件
          </button>
        )}
        {c.case_type === 'accident' && (
          <button
            className="btn sm"
            onClick={() =>
              api
                .post<{ id: string }>(`/cases/${c.id}/spawn-claim`, {})
                .then((r) => nav(`/cases/${r.id}`))
                .catch(setErr)
            }
          >
            ❤️ 建立理賠案
          </button>
        )}
      </div>
    </div>
  );
}

// ── 時間軸＋新增紀錄（離線時存入加密暫存） ─────────────────────
function Timeline({ c, onDone, autoFocus }: { c: CaseDetail; onDone: () => void; autoFocus: boolean }) {
  const [content, setContent] = useState('');
  const [channel, setChannel] = useState('meeting');
  const [progress, setProgress] = useState('');
  const [appt, setAppt] = useState('');
  const [docs, setDocs] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [listening, setListening] = useState(false);
  const stopRef = useRef<(() => void) | null>(null);
  const ta = useRef<HTMLTextAreaElement>(null);
  const [pending, setPending] = useState<outbox.OutboxItem[]>([]);

  useEffect(() => {
    if (autoFocus) ta.current?.focus();
  }, [autoFocus]);
  useEffect(() => {
    const load = () => outbox.list().then((l) => setPending(l.filter((x) => x.caseId === c.id)));
    load();
    return outbox.subscribe(load);
  }, [c.id]);

  const dictate = () => {
    if (listening) {
      stopRef.current?.();
      return;
    }
    const base = content ? content + '\n' : '';
    let finalText = '';
    setListening(true);
    stopRef.current = startDictation(
      (t, final) => {
        if (final) finalText += t;
        setContent(base + finalText + (final ? '' : t));
      },
      () => setListening(false),
    );
  };

  const submit = async () => {
    if (!content.trim() && !files.length) return;
    setBusy(true);
    setErr(null);
    setMsg(null);
    const uuid = newUuid();
    const payload: Record<string, unknown> = {
      content: content.trim() || null,
      channel,
      input_mode: 'text',
      occurred_at: new Date().toISOString(),
      progress_summary: progress.trim() || undefined,
      next_appointment_at: localInputToIso(appt) ?? undefined,
      documents: docs
        .split(/[、,，\n]/)
        .map((s) => s.trim())
        .filter(Boolean)
        .map((name) => ({ name })),
    };
    try {
      const attachment_ids: string[] = [];
      for (const f of files) attachment_ids.push(await uploadFile(f, 'case', c.id));
      await api.post(`/cases/${c.id}/interactions`, { ...payload, attachment_ids, client_uuid: uuid });
      reset();
      setMsg('✅ 已儲存');
      onDone();
    } catch (e) {
      if (isNetworkError(e)) {
        // 離線：文字內容加密暫存，附件（照片）需連線後再補傳
        await outbox.enqueue({ id: uuid, caseId: c.id, caseTitle: c.title, createdAt: new Date().toISOString(), payload });
        reset();
        setMsg(files.length ? '📴 已離線暫存文字紀錄；照片／檔案請於恢復網路後再上傳' : '📴 已離線暫存，恢復網路後自動上傳');
      } else setErr(e);
    } finally {
      setBusy(false);
    }
  };
  const reset = () => {
    setContent('');
    setProgress('');
    setAppt('');
    setDocs('');
    setFiles([]);
  };

  return (
    <>
      <div className="card" id="record">
        <div className="body">
          <ErrorBox error={err} />
          {msg && <div className="banner ok">{msg}</div>}
          <Field label="訪談／進度紀錄（內容加密保存）">
            <textarea ref={ta} rows={5} value={content} onChange={(e) => setContent(e.target.value)} placeholder="例：今天和客戶討論 B 方案，下週二再約…" />
          </Field>
          <div className="row">
            {speechSupported() && (
              <button className={`btn sm ${listening ? 'danger' : ''}`} onClick={dictate}>
                {listening ? '⏹ 停止口述' : '🎤 口述'}
              </button>
            )}
            <select value={channel} onChange={(e) => setChannel(e.target.value)}>
              <option value="meeting">面談</option>
              <option value="phone">電話</option>
              <option value="line">LINE</option>
              <option value="other">其他</option>
            </select>
            <label className="btn sm">
              📎 照片／檔案{files.length ? `（${files.length}）` : ''}
              <input type="file" multiple accept="image/*,application/pdf,audio/*" hidden onChange={(e) => setFiles([...(e.target.files ?? [])])} />
            </label>
          </div>
          <div className="grid2" style={{ marginTop: 8 }}>
            <Field label="更新目前進度">
              <input value={progress} onChange={(e) => setProgress(e.target.value)} placeholder={c.progress_summary ?? ''} />
            </Field>
            <Field label="再約時間（自動建立約訪提醒）">
              <input type="datetime-local" value={appt} onChange={(e) => setAppt(e.target.value)} />
            </Field>
          </div>
          <Field label="需預備／待補文件（以頓號分隔）">
            <input value={docs} onChange={(e) => setDocs(e.target.value)} placeholder="診斷證明書、收據正本" />
          </Field>
          <button className="btn primary" disabled={busy} onClick={submit}>
            {busy ? '儲存中…' : '💾 儲存紀錄'}
          </button>
        </div>
      </div>

      {pending.map((p) => (
        <div className="card" key={p.id}>
          <div className="body">
            <div className="muted">⏳ 待上傳（離線暫存）{fmtDateTime(p.createdAt)}</div>
            <div style={{ whiteSpace: 'pre-wrap' }}>{String(p.payload.content ?? '')}</div>
          </div>
        </div>
      ))}

      <div className="timeline">
        {c.interactions.map((i) => (
          <div className="item" key={i.id}>
            <div className="muted">
              {fmtDateTime(i.occurred_at)}｜{{ meeting: '面談', phone: '電話', line: 'LINE', other: '其他' }[i.channel as string] ?? i.channel}
              {i.input_mode === 'voice' ? '｜🎤 語音' : ''}
            </div>
            <div style={{ whiteSpace: 'pre-wrap' }}>{i.content}</div>
            {i.transcript_raw && i.transcript_raw !== i.content && (
              <details>
                <summary className="muted">語音原文</summary>
                <div style={{ whiteSpace: 'pre-wrap' }}>{i.transcript_raw}</div>
              </details>
            )}
          </div>
        ))}
        {c.status_history.map((h) => (
          <div className="item muted" key={h.id}>
            {fmtDateTime(h.at)}｜狀態 → {h.to_status}
            {h.note ? `（${h.note}）` : ''}
          </div>
        ))}
      </div>
    </>
  );
}

// ── 資料 ─────────────────────────────────────────────
function toStrings(d: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(d)) {
    if (v === null || v === undefined || typeof v === 'object') continue;
    out[k] = typeof v === 'string' && /T\d\d:/.test(v) ? isoToLocalInput(v) : String(v);
  }
  return out;
}

function DataTab({ c, onDone }: { c: CaseDetail; onDone: () => void }) {
  const [detail, setDetail] = useState<Record<string, string>>(() => toStrings(c.detail));
  const [title, setTitle] = useState(c.title);
  const [secureText, setSecureText] = useState(String(c.secure?.cause_description ?? c.secure?.description ?? ''));
  const [err, setErr] = useState<unknown>(null);
  const [saved, setSaved] = useState(false);

  const save = async () => {
    try {
      setErr(null);
      const d = detailPayload(detail);
      // 只送出既有或有值的欄位，避免 null 覆蓋未使用欄位
      for (const k of Object.keys(d)) if (d[k] === null && c.detail[k] === undefined) delete d[k];
      const secure = c.case_type === 'claim' ? { cause_description: secureText || null } : c.case_type === 'accident' ? { description: secureText || null } : undefined;
      await api.patch(`/cases/${c.id}`, { title, detail: d, secure }, { 'if-match': `"${c.version}"` });
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
      onDone();
    } catch (e) {
      setErr(e);
    }
  };

  return (
    <>
      <div className="card">
        <div className="body">
          <ErrorBox error={err} />
          <Field label="案件標題">
            <input value={title} onChange={(e) => setTitle(e.target.value)} />
          </Field>
          <DetailFields type={c.case_type} detail={detail} set={(k, v) => setDetail({ ...detail, [k]: v })} />
          {(c.case_type === 'claim' || c.case_type === 'accident') && (
            <Field label={c.case_type === 'claim' ? '事故／病況說明（加密）' : '事故經過（加密）'}>
              <textarea rows={3} value={secureText} onChange={(e) => setSecureText(e.target.value)} />
            </Field>
          )}
          <button className="btn primary" onClick={save}>
            {saved ? '✅ 已儲存' : '儲存'}
          </button>
          <p className="muted">日期變更後，相關提醒會自動重新排程。</p>
        </div>
      </div>
      {(c.case_type === 'new_business' || c.case_type === 'prospect') && <Proposals c={c} onDone={onDone} />}
      {c.case_type === 'new_business' && <Inquiries c={c} onDone={onDone} />}
      {c.case_type === 'renewal' && <Quotes c={c} onDone={onDone} />}
      {c.case_type === 'claim' && <ClaimItems c={c} onDone={onDone} />}
      {c.case_type === 'accident' && <AccidentSections c={c} onDone={onDone} />}
    </>
  );
}

/** 通用：小型新增表單 */
function MiniForm({ fields, onSubmit, label = '新增' }: { fields: [key: string, label: string, type?: string][]; onSubmit: (v: Record<string, string>) => Promise<unknown>; label?: string }) {
  const [v, setV] = useState<Record<string, string>>({});
  const [err, setErr] = useState<unknown>(null);
  const [open, setOpen] = useState(false);
  if (!open)
    return (
      <button className="btn sm" onClick={() => setOpen(true)}>
        ➕ {label}
      </button>
    );
  return (
    <div style={{ marginTop: 8 }}>
      <ErrorBox error={err} />
      <div className="grid2">
        {fields.map(([k, l, t]) => (
          <Field key={k} label={l}>
            {t === 'textarea' ? <textarea rows={2} value={v[k] ?? ''} onChange={(e) => setV({ ...v, [k]: e.target.value })} /> : <input type={t ?? 'text'} value={v[k] ?? ''} onChange={(e) => setV({ ...v, [k]: e.target.value })} />}
          </Field>
        ))}
      </div>
      <div className="row">
        <button
          className="btn primary sm"
          onClick={() =>
            onSubmit(v)
              .then(() => (setV({}), setOpen(false), setErr(null)))
              .catch(setErr)
          }
        >
          儲存
        </button>
        <button className="btn sm" onClick={() => setOpen(false)}>
          取消
        </button>
      </div>
    </div>
  );
}

/** 表單字串 → API 值 */
function vals(v: Record<string, string>, numeric: string[] = [], datetime: string[] = []) {
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) {
    if (x === '') continue;
    out[k] = numeric.includes(k) ? Number(x) : datetime.includes(k) ? localInputToIso(x) : x;
  }
  return out;
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="card">
      <div className="body">
        <div className="title">{title}</div>
        {children}
      </div>
    </div>
  );
}

function Proposals({ c, onDone }: { c: CaseDetail; onDone: () => void }) {
  const list = c.proposals ?? [];
  const [err, setErr] = useState<unknown>(null);
  const used = new Set(list.map((p) => p.label));
  const next = (['A', 'B', 'C'] as const).find((l) => !used.has(l));
  const attachPdf = async (pid: string, f: File) => {
    try {
      const aid = await uploadFile(f, 'proposal', pid);
      await api.patch(`/cases/${c.id}/proposals/${pid}`, { proposal_pdf_attachment_id: aid });
      onDone();
    } catch (e) {
      setErr(e);
    }
  };
  return (
    <Section title={`建議書方案（最多 3 個）${list.length}/3`}>
      <ErrorBox error={err} />
      <table className="tbl">
        <tbody>
          {list.map((p) => (
            <tr key={p.id}>
              <td>
                <b>{p.label}</b> {p.is_selected ? '⭐ 客戶選定' : ''}
              </td>
              <td>
                {p.insurer} {p.product_name}
                <div className="muted">
                  {money(p.annual_premium)}
                  {p.payment_years ? `／${p.payment_years} 年期` : ''}
                </div>
                {p.coverage_summary && <div className="muted">{p.coverage_summary}</div>}
              </td>
              <td>
                {p.proposal_pdf_attachment_id ? (
                  <button className="btn sm" onClick={() => openAttachment(p.proposal_pdf_attachment_id).catch(setErr)}>
                    📄 PDF
                  </button>
                ) : (
                  <label className="btn sm">
                    📎 附 PDF
                    <input type="file" accept="application/pdf" hidden onChange={(e) => e.target.files?.[0] && attachPdf(p.id, e.target.files[0])} />
                  </label>
                )}
                {!p.is_selected && (
                  <button className="btn sm" onClick={() => api.post(`/cases/${c.id}/proposals/${p.id}/select`, {}).then(onDone).catch(setErr)}>
                    選定
                  </button>
                )}
                <button className="btn sm danger" onClick={() => api.del(`/cases/${c.id}/proposals/${p.id}`).then(onDone).catch(setErr)}>
                  刪除
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {next && (
        <MiniForm
          label={`方案 ${next}`}
          fields={[
            ['insurer', '保險公司'],
            ['product_name', '商品名稱'],
            ['annual_premium', '年繳保費', 'number'],
            ['payment_years', '繳費年期', 'number'],
            ['coverage_summary', '保障重點', 'textarea'],
          ]}
          onSubmit={(v) => api.post(`/cases/${c.id}/proposals`, { label: next, ...vals(v, ['annual_premium', 'payment_years']) }).then(onDone)}
        />
      )}
    </Section>
  );
}

function Inquiries({ c, onDone }: { c: CaseDetail; onDone: () => void }) {
  const list = c.underwriting_inquiries ?? [];
  const [err, setErr] = useState<unknown>(null);
  return (
    <Section title="照會">
      <ErrorBox error={err} />
      {list.map((q) => (
        <div key={q.id} style={{ borderBottom: '1px solid #eee', padding: '6px 0' }}>
          <div>
            {fmtDate(q.inquired_at)} {q.content}
          </div>
          <div className="muted">
            回覆期限 {fmtDate(q.reply_due_date)}
            {q.replied_at ? `｜已回覆 ${fmtDate(q.replied_at)} ${q.result ?? ''}` : ''}
          </div>
          {!q.replied_at && (
            <button className="btn sm" onClick={() => api.patch(`/cases/${c.id}/underwriting-inquiries/${q.id}`, { replied_at: new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' }) }).then(onDone).catch(setErr)}>
              ✓ 今天已回覆
            </button>
          )}
        </div>
      ))}
      <MiniForm
        label="照會"
        fields={[
          ['inquired_at', '照會日', 'date'],
          ['reply_due_date', '回覆期限（自動提醒）', 'date'],
          ['content', '照會內容', 'textarea'],
        ]}
        onSubmit={(v) => api.post(`/cases/${c.id}/underwriting-inquiries`, vals(v)).then(onDone)}
      />
    </Section>
  );
}

function Quotes({ c, onDone }: { c: CaseDetail; onDone: () => void }) {
  const [err, setErr] = useState<unknown>(null);
  return (
    <Section title="續保報價（同一保險公司可多方案供客戶挑選）">
      <ErrorBox error={err} />
      {(c.quotes ?? []).map((q) => (
        <div key={q.id} style={{ borderBottom: '1px solid #eee', padding: '6px 0' }}>
          <div>
            <b>{q.insurer}</b> 報價日 {fmtDate(q.quoted_at)}
            {q.valid_until ? `｜有效至 ${fmtDate(q.valid_until)}` : ''}
          </div>
          <table className="tbl">
            <tbody>
              {q.plans.map((p: Row) => (
                <tr key={p.id}>
                  <td>
                    {p.name} {p.is_selected ? '⭐' : ''}
                  </td>
                  <td>{money(p.premium)}</td>
                  <td className="muted">{p.coverage_detail}</td>
                  <td>
                    {!p.is_selected && (
                      <button className="btn sm" onClick={() => api.post(`/cases/${c.id}/quotes/${q.id}/plans/${p.id}/select`, {}).then(onDone).catch(setErr)}>
                        客戶選這個
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <MiniForm
            label="方案"
            fields={[
              ['name', '方案名稱（例：甲式＋第三人 300 萬）'],
              ['premium', '保費', 'number'],
              ['coverage_detail', '內容', 'textarea'],
            ]}
            onSubmit={(v) => api.post(`/cases/${c.id}/quotes/${q.id}/plans`, vals(v, ['premium'])).then(onDone)}
          />
        </div>
      ))}
      <MiniForm
        label="報價"
        fields={[
          ['insurer', '保險公司'],
          ['quoted_at', '報價日', 'date'],
          ['valid_until', '有效期限', 'date'],
        ]}
        onSubmit={(v) => api.post(`/cases/${c.id}/quotes`, vals(v)).then(onDone)}
      />
    </Section>
  );
}

function ClaimItems({ c, onDone }: { c: CaseDetail; onDone: () => void }) {
  const list = c.claim_items ?? [];
  return (
    <Section title="理賠項目">
      <table className="tbl">
        <tbody>
          {list.map((x) => (
            <tr key={x.id}>
              <td>{x.item}</td>
              <td>申請 {money(x.claimed_amount)}</td>
              <td>核定 {money(x.approved_amount)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <MiniForm
        label="項目"
        fields={[
          ['item', '項目（住院日額、手術…）'],
          ['claimed_amount', '申請金額', 'number'],
          ['approved_amount', '核定金額', 'number'],
        ]}
        onSubmit={(v) => api.post(`/cases/${c.id}/claim-items`, vals(v, ['claimed_amount', 'approved_amount'])).then(onDone)}
      />
    </Section>
  );
}

function AccidentSections({ c, onDone }: { c: CaseDetail; onDone: () => void }) {
  const [err, setErr] = useState<unknown>(null);
  return (
    <>
      <Section title="當事人">
        {(c.parties ?? []).map((p) => (
          <div key={p.id} className="muted">
            {{ counterparty: '對方', witness: '證人', other: '其他' }[p.role as string]}｜{p.name ?? ''} {p.plate ?? ''} {p.insurer ?? ''} {p.contact ?? ''}
          </div>
        ))}
        <MiniForm
          label="當事人"
          fields={[
            ['name', '姓名'],
            ['plate', '車牌'],
            ['insurer', '保險公司'],
            ['contact', '聯絡方式'],
            ['note', '備註'],
          ]}
          onSubmit={(v) => api.post(`/cases/${c.id}/parties`, { role: 'counterparty', ...vals(v) }).then(onDone)}
        />
      </Section>
      <Section title="傷勢（加密）">
        {(c.injuries ?? []).map((i) => (
          <div key={i.id} className="muted">
            {i.body_part} {i.diagnosis} {i.hospital} {fmtDate(i.visit_date)} {i.rest_days ? `休養 ${i.rest_days} 天` : ''}
          </div>
        ))}
        <MiniForm
          label="傷勢"
          fields={[
            ['body_part', '部位'],
            ['diagnosis', '診斷（請節制描述）'],
            ['hospital', '醫院'],
            ['visit_date', '就醫日', 'date'],
            ['rest_days', '休養天數', 'number'],
          ]}
          onSubmit={(v) => api.post(`/cases/${c.id}/injuries`, vals(v, ['rest_days'])).then(onDone)}
        />
      </Section>
      <Section title="協商／調解紀錄">
        {(c.negotiations ?? []).map((n) => (
          <div key={n.id} style={{ borderBottom: '1px solid #eee', padding: '4px 0' }}>
            <div className="muted">
              {fmtDateTime(n.occurred_at)} {n.counterparty}
            </div>
            <div>{n.content}</div>
            {n.result && <div className="muted">結果：{n.result}</div>}
          </div>
        ))}
        <MiniForm
          label="紀錄"
          fields={[
            ['occurred_at', '時間', 'datetime-local'],
            ['counterparty', '對象'],
            ['content', '內容', 'textarea'],
            ['result', '結果'],
            ['next_date', '下次時間', 'datetime-local'],
          ]}
          onSubmit={(v) => api.post(`/cases/${c.id}/negotiations`, vals(v, [], ['occurred_at', 'next_date'])).then(onDone)}
        />
      </Section>
      <Section title="判決參考（慰撫金）">
        <ErrorBox error={err} />
        {(c.court_references ?? []).map((r) => (
          <div key={r.id} className="muted">
            {r.court} {r.case_no} {fmtDate(r.judgment_date)} {r.injury} 慰撫金 {money(r.awarded_solatium)}{' '}
            {r.url && (
              <a href={r.url} target="_blank" rel="noreferrer">
                連結
              </a>
            )}
          </div>
        ))}
        <div className="row">
          <button
            className="btn sm"
            onClick={() =>
              api
                .get<{ url: string }>(`/cases/${c.id}/judgment-search-link`)
                .then((r) => window.open(r.url, '_blank'))
                .catch(setErr)
            }
          >
            🔍 司法院裁判書查詢
          </button>
          <MiniForm
            label="判決"
            fields={[
              ['court', '法院'],
              ['case_no', '字號'],
              ['judgment_date', '判決日', 'date'],
              ['injury', '傷勢'],
              ['awarded_solatium', '慰撫金', 'number'],
              ['url', '網址'],
            ]}
            onSubmit={(v) => api.post(`/cases/${c.id}/court-references`, vals(v, ['awarded_solatium'])).then(onDone)}
          />
        </div>
      </Section>
    </>
  );
}

// ── 文件 ─────────────────────────────────────────────
function DocsTab({ c, onDone }: { c: CaseDetail; onDone: () => void }) {
  const [err, setErr] = useState<unknown>(null);
  const setStatus = (d: Row, status: string) => api.patch(`/cases/${c.id}/documents/${d.id}`, { status }).then(onDone).catch(setErr);
  const attach = async (d: Row, f: File) => {
    try {
      const aid = await uploadFile(f, 'document', d.id, d.name);
      await api.patch(`/cases/${c.id}/documents/${d.id}`, { attachment_id: aid, status: 'received' });
      onDone();
    } catch (e) {
      setErr(e);
    }
  };
  return (
    <Section title="文件清單">
      <ErrorBox error={err} />
      <table className="tbl">
        <tbody>
          {c.documents.map((d) => (
            <tr key={d.id}>
              <td>{d.status === 'received' ? '✅' : d.status === 'not_applicable' ? '➖' : '🟡'}</td>
              <td>
                {d.name}
                <div className="muted">
                  {d.owner === 'agent' ? '業務備' : '客戶提供'}
                  {d.due_date ? `｜期限 ${fmtDate(d.due_date)}` : ''}
                </div>
              </td>
              <td>
                {d.attachment_id && (
                  <button className="btn sm" onClick={() => openAttachment(d.attachment_id).catch(setErr)}>
                    檢視
                  </button>
                )}
                {d.status === 'pending' && (
                  <>
                    <button className="btn sm" onClick={() => setStatus(d, 'received')}>
                      已收
                    </button>
                    <label className="btn sm">
                      📷 拍照
                      <input type="file" accept="image/*,application/pdf" capture="environment" hidden onChange={(e) => e.target.files?.[0] && attach(d, e.target.files[0])} />
                    </label>
                    <button className="btn sm" onClick={() => setStatus(d, 'not_applicable')}>
                      不需要
                    </button>
                  </>
                )}
                {d.status !== 'pending' && (
                  <button className="btn sm" onClick={() => setStatus(d, 'pending')}>
                    改回待補
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <MiniForm
        label="文件"
        fields={[
          ['name', '文件名稱'],
          ['due_date', '期限', 'date'],
        ]}
        onSubmit={(v) => api.post(`/cases/${c.id}/documents`, vals(v)).then(onDone)}
      />
    </Section>
  );
}

// ── 提醒 ─────────────────────────────────────────────
const ANCHOR_LABEL: Record<string, string> = { expiry_date: '到期日', appointment: '約訪', document_due: '文件期限', birthday: '生日', statute_deadline: '時效', inquiry_deadline: '照會期限', custom: '自訂' };
const LEAD_OPTIONS = [60, 120, 1440];

function LeadChips({ value, onChange }: { value: number[]; onChange: (v: number[]) => void }) {
  return (
    <div className="chips-input">
      {LEAD_OPTIONS.map((o) => (
        <button type="button" key={o} className={`tab ${value.includes(o) ? 'active' : ''}`} onClick={() => onChange(value.includes(o) ? value.filter((x) => x !== o) : [...value, o].sort((a, b) => b - a))}>
          {o >= 1440 ? `前 ${o / 1440} 天（同時刻）` : `前 ${o / 60} 小時`}
        </button>
      ))}
    </div>
  );
}

function RuleCard({ r, onDone }: { r: Row; onDone: () => void }) {
  const [offsets, setOffsets] = useState<number[]>(JSON.parse(r.offsets_days ?? '[]'));
  const [lead, setLead] = useState<number[]>(JSON.parse(r.lead_minutes ?? '[]'));
  const [date, setDate] = useState<string>(r.anchor_date);
  const [at, setAt] = useState<string>(isoToLocalInput(r.anchor_at));
  const [err, setErr] = useState<unknown>(null);
  const [edit, setEdit] = useState(false);
  const occ = (r.occurrences as Row[]).filter((o) => o.status === 'scheduled').sort((a, b) => String(a.fire_at ?? a.fire_date).localeCompare(String(b.fire_at ?? b.fire_date)));
  const save = () => {
    const anchor_at = localInputToIso(at);
    return api
      .patch(`/reminder-rules/${r.id}`, { anchor_date: anchor_at ? new Date(anchor_at).toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' }) : date, anchor_at, offsets_days: offsets, lead_minutes: anchor_at ? lead : [] })
      .then(() => (setEdit(false), onDone()))
      .catch(setErr);
  };
  return (
    <div className="card">
      <div className="body">
        <ErrorBox error={err} />
        <div className="row">
          <div className="title grow">
            🔔 {r.message || ANCHOR_LABEL[r.anchor_type]}
            {!r.active && '（已停用）'}
          </div>
          <button className="btn sm" onClick={() => setEdit(!edit)}>
            ✏️
          </button>
        </div>
        <div className="muted">
          基準：{ANCHOR_LABEL[r.anchor_type]} {r.anchor_at ? fmtDateTime(r.anchor_at) : fmtDate(r.anchor_date)}｜{JSON.parse(r.offsets_days).map((d: number) => (d === 0 ? '當天' : `前${d}天`)).join('、')}
          {JSON.parse(r.lead_minutes ?? '[]').length ? `｜${JSON.parse(r.lead_minutes).map((m: number) => (m >= 1440 ? `前${m / 1440}天` : `前${m / 60}小時`)).join('、')}` : ''}
        </div>
        <div className="muted">
          待提醒：
          {occ.length ? occ.map((o) => (o.kind === 'exact' ? fmtDateTime(o.fire_at) : `${fmtDate(o.fire_date)} 08:00`)).join('、') : '無'}
        </div>
        {edit && (
          <div style={{ marginTop: 8 }}>
            <div className="grid2">
              <Field label="基準日期">
                <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
              </Field>
              <Field label="基準時間（約訪／調解等）">
                <input type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} />
              </Field>
            </div>
            <Field label="08:00 總表中提醒">
              <OffsetChips value={offsets} onChange={setOffsets} />
            </Field>
            {at && (
              <Field label="準時單獨推播">
                <LeadChips value={lead} onChange={setLead} />
              </Field>
            )}
            <div className="row">
              <button className="btn primary sm" onClick={save}>
                儲存
              </button>
              <button className="btn sm" onClick={() => api.patch(`/reminder-rules/${r.id}`, { active: !r.active }).then(onDone).catch(setErr)}>
                {r.active ? '停用' : '啟用'}
              </button>
              <button className="btn sm danger" onClick={() => api.del(`/reminder-rules/${r.id}`).then(onDone).catch(setErr)}>
                刪除
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function RemindersTab({ c, onDone }: { c: CaseDetail; onDone: () => void }) {
  const [open, setOpen] = useState(false);
  const [date, setDate] = useState('');
  const [at, setAt] = useState('');
  const [offsets, setOffsets] = useState<number[]>([7, 3, 1]);
  const [lead, setLead] = useState<number[]>([60]);
  const [message, setMessage] = useState('');
  const [preview, setPreview] = useState<Row[]>([]);
  const [err, setErr] = useState<unknown>(null);

  const anchorAt = localInputToIso(at);
  const anchorDate = anchorAt ? new Date(anchorAt).toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' }) : date;
  useEffect(() => {
    if (!anchorDate) return setPreview([]);
    api
      .post<{ items: Row[] }>('/reminder-rules/preview', { anchor_date: anchorDate, anchor_at: anchorAt, offsets_days: offsets, lead_minutes: anchorAt ? lead : [] })
      .then((r) => setPreview(r.items))
      .catch(() => setPreview([]));
  }, [anchorDate, anchorAt, offsets.join(), lead.join()]);

  const create = () =>
    api
      .post(`/cases/${c.id}/reminder-rules`, { anchor_type: 'custom', anchor_date: anchorDate, anchor_at: anchorAt, offsets_days: offsets, lead_minutes: anchorAt ? lead : [], message: message || null })
      .then(() => (setOpen(false), setMessage(''), onDone()))
      .catch(setErr);

  return (
    <>
      {c.reminder_rules.map((r) => (
        <RuleCard key={r.id + r.updated_at} r={r} onDone={onDone} />
      ))}
      {c.reminder_rules.length === 0 && <div className="muted center">尚無提醒</div>}
      {open ? (
        <div className="card">
          <div className="body">
            <ErrorBox error={err} />
            <Field label="提醒內容">
              <input value={message} onChange={(e) => setMessage(e.target.value)} placeholder="例：申請鑑定、繳費截止" />
            </Field>
            <div className="grid2">
              <Field label="基準日期">
                <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
              </Field>
              <Field label="或基準時間（可加前 N 小時）">
                <input type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} />
              </Field>
            </div>
            <Field label="08:00 總表中提醒">
              <OffsetChips value={offsets} onChange={setOffsets} />
            </Field>
            {at && (
              <Field label="準時單獨推播">
                <LeadChips value={lead} onChange={setLead} />
              </Field>
            )}
            {preview.length > 0 && <div className="muted">將於：{preview.map((p) => (p.fire_at ? fmtDateTime(p.fire_at) : fmtDate(p.fire_date))).join('、')} 提醒</div>}
            <button className="btn primary sm" disabled={!anchorDate || !offsets.length} onClick={create}>
              建立提醒
            </button>
          </div>
        </div>
      ) : (
        <button className="btn" onClick={() => setOpen(true)}>
          ➕ 自訂提醒
        </button>
      )}
    </>
  );
}
