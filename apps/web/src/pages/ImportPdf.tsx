import { useEffect, useMemo, useState } from 'react';
import { api } from '../lib/api';
import { ErrorBox } from '../components';
import { buildFubonPcPayload, detectFubonPc } from '../lib/import/fubonPc';
import { buildInsure80Payload, detectInsure80 } from '../lib/import/insure80';
import { extractTextItems, loadPdfJs } from '../lib/import/pdfText';
import type { DocKind, ImportPayload, TextItem } from '../lib/import/types';

interface PersonMatch {
  ref: string;
  status: 'matched' | 'new' | 'ambiguous';
  customer_id: string | null;
  customer_name: string | null;
  by: string | null;
  candidates: { id: string; name: string; birthday: string | null; mobile_masked: string | null }[];
}
interface PolicyPlan {
  ref: string;
  action: 'create' | 'update';
  policy_id: string | null;
  status: 'active' | 'terminated' | 'matured' | 'lapsed';
  renewal: boolean;
  warnings: string[];
}
interface Preview {
  counts: Record<string, number>;
  people: PersonMatch[];
  policies: PolicyPlan[];
}
interface Batch {
  id: string;
  source: string;
  status: 'committed' | 'undone';
  summary: Record<string, number>;
  files: { name: string; kind: string; count: number }[];
  created_at: string;
}

const KIND_LABEL: Record<DocKind, string> = {
  fubon_pc_overview: '富邦產險・總覽',
  fubon_pc_detail: '富邦產險・明細',
  insure80_people: 'insure80・保單人員',
  insure80_policies: 'insure80・主附約內容',
  insure80_index: 'insure80・查詢目錄（內容已含在主附約內容，略過）',
  unknown: '無法辨識',
};
const STATUS_LABEL = { active: '有效', terminated: '已終止', matured: '已到期', lapsed: '停效' };
/** 「to 是 from 的 ___」 */
const RELATIONS = ['配偶', '父親', '母親', '兒子', '女兒', '兄弟', '姊妹', '祖父母', '孫子女', '其他親屬'];
const FREQ_LABEL: Record<string, string> = { annual: '年繳', semiannual: '半年繳', quarterly: '季繳', monthly: '月繳', single: '躉繳' };

function detectKind(items: TextItem[]): DocKind {
  const k = detectFubonPc(items);
  return k !== 'unknown' ? k : detectInsure80(items);
}
const BY_LABEL: Record<string, string> = { national_id: '身分證號相同', name_birthday: '姓名＋生日相同', name_mobile: '姓名＋手機相同' };
const CHUNK = 15;

function maskId(id?: string | null) {
  if (!id) return '';
  return id.length > 4 ? `${id.slice(0, 3)}****${id.slice(-3)}` : id;
}

function rocShort(d?: string | null) {
  if (!d) return '';
  const [y, m, dd] = d.split('-');
  return `${Number(y) - 1911}/${m}/${dd}`;
}

export function PdfImport() {
  const [files, setFiles] = useState<{ name: string; kind: DocKind; note?: string }[]>([]);
  const [payload, setPayload] = useState<ImportPayload | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [decisions, setDecisions] = useState<Record<string, string>>({});
  const [skip, setSkip] = useState<Set<string>>(new Set());
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [result, setResult] = useState<{ batch_id: string; counts: Record<string, number> } | null>(null);
  const [batches, setBatches] = useState<Batch[]>([]);
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const loadBatches = () => api.get<{ items: Batch[] }>('/imports/batches').then((r) => setBatches(r.items)).catch(() => undefined);
  useEffect(() => {
    loadBatches();
  }, []);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setErr(null);
    try {
      await fn();
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(false);
    }
  };

  const onFiles = (list: File[]) =>
    run(async () => {
      setPreview(null);
      setResult(null);
      setSkip(new Set());
      setDecisions({});
      const pdfjs = await loadPdfJs();
      const docs: { name: string; kind: DocKind; items: TextItem[] }[] = [];
      const info: { name: string; kind: DocKind; note?: string }[] = [];
      for (const f of list) {
        const items = await extractTextItems(pdfjs, new Uint8Array(await f.arrayBuffer()));
        const kind = detectKind(items);
        info.push({ name: f.name, kind, note: kind === 'unknown' ? (items.length < 20 ? '看起來是掃描檔或圖片，目前無法讀取' : '不是支援的報表格式') : undefined });
        if (kind !== 'unknown') docs.push({ name: f.name, kind, items });
      }
      setFiles(info);
      if (!docs.length) {
        setPayload(null);
        return;
      }
      const i80 = docs.filter((d) => d.kind.startsWith('insure80'));
      if (i80.length && i80.length !== docs.length) throw new Error('富邦產險與 insure80 的 PDF 請分兩次匯入');
      const p = i80.length ? buildInsure80Payload(docs) : buildFubonPcPayload(docs);
      setPayload(p);
      setPreview(await api.post<Preview>('/imports/pdf/preview', p));
    });

  const people = useMemo(() => new Map((payload?.people ?? []).map((p) => [p.ref, p])), [payload]);
  const plans = useMemo(() => new Map((preview?.policies ?? []).map((p) => [p.ref, p])), [preview]);
  const ambiguous = (preview?.people ?? []).filter((p) => p.status === 'ambiguous');
  const undecided = ambiguous.filter((p) => !decisions[p.ref]);
  const toImport = (payload?.policies ?? []).filter((p) => !skip.has(p.ref));
  const isLife = payload?.source === 'insure80' || payload?.source === 'fubon_life';

  const commit = () =>
    run(async () => {
      if (!payload) return;
      let batchId: string | null = null;
      let map: Record<string, string> = { ...decisions };
      const total: Record<string, number> = {};
      setProgress({ done: 0, total: toImport.length });
      for (let i = 0; i < toImport.length; i += CHUNK) {
        const part = toImport.slice(i, i + CHUNK);
        const refs = new Set([
          ...part.flatMap((p) => [p.policyholder_ref, p.insured_ref, ...p.coverages.map((c) => c.insured_ref ?? '')]),
          ...(payload.relations ?? []).flatMap((r) => [r.from_ref, r.to_ref]),
        ]);
        const r: { batch_id: string; counts: Record<string, number>; people_map: Record<string, string> } = await api.post('/imports/pdf/commit', {
          batch_id: batchId,
          payload: { ...payload, policies: part, people: payload.people.filter((x) => refs.has(x.ref)) },
          decisions: map,
        });
        batchId = r.batch_id;
        map = { ...map, ...r.people_map };
        for (const [k, v] of Object.entries(r.counts)) total[k] = (total[k] ?? 0) + v;
        setProgress({ done: Math.min(i + CHUNK, toImport.length), total: toImport.length });
      }
      total.skipped = (payload.policies.length ?? 0) - toImport.length;
      setResult({ batch_id: batchId!, counts: total });
      setProgress(null);
      setPreview(null);
      loadBatches();
    });

  const undo = (id: string) =>
    run(async () => {
      if (!window.confirm('確定要復原這次匯入？這次新增的客戶、保單與續保案件會被移除，更新過的資料會改回原值。已經有訪談紀錄的案件會保留。')) return;
      const r = await api.post<{ removed: number; restored: number; kept: number }>(`/imports/batches/${id}/undo`, {});
      window.alert(`已復原：移除 ${r.removed} 筆、改回 ${r.restored} 筆、保留 ${r.kept} 筆`);
      if (result?.batch_id === id) setResult(null);
      loadBatches();
    });

  return (
    <>
      <ErrorBox error={err} />
      <div className="card">
        <div className="body">
          <p>
            選擇從<b>富邦產險菁英網</b>列印的 PDF：「產險保單總覽查詢」（各險種都可以）與「產險保單查詢」明細，可一次全選、混在一起。系統會自動判斷種類，並把明細併回總覽。
          </p>
          <p>
            或選擇從 <b>insure80</b> 列印的 PDF：每位客戶的「保單人員」與「主附約內容」，多位客戶可以一次全選，系統會依姓名自動配對。
          </p>
          <p className="muted">PDF 只在這台裝置的瀏覽器內讀取，不會上傳、不會保存；伺服器只收到整理好的欄位。信用卡號、代繳帳號、經辦代號等不會匯入。</p>
          <input type="file" accept="application/pdf,.pdf" multiple disabled={busy} onChange={(e) => {
              const fl = e.target.files;
              if (fl?.length) onFiles(Array.from(fl));
              e.target.value = ''; // 同一批檔案可以再選一次
            }}
          />
          {busy && !progress && <p className="muted">讀取中…</p>}
          {files.length > 0 && (
            <ul style={{ marginTop: 8 }}>
              {files.map((f, i) => (
                <li key={i} style={{ color: f.kind === 'unknown' ? '#c62828' : undefined }}>
                  {f.name}：{KIND_LABEL[f.kind]}
                  {f.note ? `（${f.note}）` : ''}
                  {payload?.files.find((x) => x.name === f.name) ? `，${payload.files.find((x) => x.name === f.name)!.count} 筆` : ''}
                </li>
              ))}
            </ul>
          )}
          {payload?.warnings.map((w, i) => (
            <div key={i} className="banner warn">
              ⚠️ {w}
            </div>
          ))}
        </div>
      </div>

      {preview && payload && (
        <div className="card">
          <div className="body">
            <p>
              👤 客戶：新增 {preview.counts.people_new}、對應既有 {preview.counts.people_matched}
              {preview.counts.people_ambiguous ? `、需要您選擇 ${preview.counts.people_ambiguous}` : ''}
              <br />
              📄 保單：新增 {preview.counts.policies_create}、更新 {preview.counts.policies_update}
              {skip.size ? `、不匯入 ${skip.size}` : ''}
              <br />
              {isLife
                ? '⏰ 有繳費中的保單，會在每日待辦提醒續期保費（週年日前 30／14／7 天）與繳費期滿（前 30 天），天數可在「設定」調整'
                : `⏰ 將自動建立續保案件與提醒（到期前 30／15／10／5／3 天）：${preview.counts.renewals} 件`}
            </p>

            {(payload.relations ?? []).length > 0 && (
              <div className="banner">
                <b>親屬關係（可先不選，之後在客戶頁補）：</b>
                {(payload.relations ?? []).map((r, i) => (
                  <div key={i} className="row" style={{ margin: '6px 0' }}>
                    {people.get(r.to_ref)?.name} 是 {people.get(r.from_ref)?.name} 的
                    <select
                      style={{ width: 'auto' }}
                      value={r.relation ?? ''}
                      onChange={(e) => {
                        const relations = (payload.relations ?? []).map((x, j) => (j === i ? { ...x, relation: e.target.value || null } : x));
                        setPayload({ ...payload, relations });
                      }}
                    >
                      <option value="">（未選）</option>
                      {RELATIONS.map((x) => (
                        <option key={x} value={x}>
                          {x}
                        </option>
                      ))}
                    </select>
                  </div>
                ))}
              </div>
            )}

            {ambiguous.length > 0 && (
              <div className="banner warn">
                <b>以下客戶有同名的既有資料，請選擇是否為同一人：</b>
                {ambiguous.map((m) => {
                  const p = people.get(m.ref)!;
                  return (
                    <div key={m.ref} className="row" style={{ margin: '6px 0' }}>
                      {p.name} {p.birthday ? `（${p.birthday}）` : ''}
                      <select value={decisions[m.ref] ?? ''} onChange={(e) => setDecisions({ ...decisions, [m.ref]: e.target.value })}>
                        <option value="">請選擇…</option>
                        {m.candidates.map((c) => (
                          <option key={c.id} value={c.id}>
                            同一人：{c.name} {c.birthday ?? ''} {c.mobile_masked ?? ''}
                          </option>
                        ))}
                        <option value="new">不是，新增一位客戶</option>
                      </select>
                    </div>
                  );
                })}
              </div>
            )}

            <div style={{ overflowX: 'auto', maxHeight: 480 }}>
              <table className="tbl">
                <thead>
                  <tr>
                    <th>匯入</th>
                    <th>險種</th>
                    <th>被保險人</th>
                    <th>要保人</th>
                    <th>{isLife ? '保險公司／保單號碼' : '車牌／保單號碼'}</th>
                    <th>{isLife ? '生效日／繳費期滿' : '保期'}</th>
                    <th>保費</th>
                    <th>處理</th>
                    <th>提醒事項</th>
                  </tr>
                </thead>
                <tbody>
                  {payload.policies.map((p) => {
                    const plan = plans.get(p.ref);
                    const ins = people.get(p.insured_ref);
                    const hol = people.get(p.policyholder_ref);
                    const insM = preview.people.find((x) => x.ref === p.insured_ref);
                    const warn = [...(plan?.warnings ?? [])];
                    if (plan && plan.status !== 'active') warn.unshift(STATUS_LABEL[plan.status]);
                    return (
                      <tr key={p.ref} style={{ background: skip.has(p.ref) ? '#eee' : warn.length ? '#fff8e1' : undefined }}>
                        <td>
                          <input
                            type="checkbox"
                            checked={!skip.has(p.ref)}
                            onChange={(e) => {
                              const s = new Set(skip);
                              if (e.target.checked) s.delete(p.ref);
                              else s.add(p.ref);
                              setSkip(s);
                            }}
                          />
                        </td>
                        <td style={{ whiteSpace: isLife ? undefined : 'nowrap' }}>{isLife ? p.product_name : p.product_type}</td>
                        <td>
                          {ins?.name}
                          {ins?.kind === 'company' ? '（法人）' : ''}
                          <div className="muted">
                            {maskId(ins?.national_id)} {insM?.status === 'matched' ? `✓ ${BY_LABEL[insM.by ?? ''] ?? '既有客戶'}` : insM?.status === 'new' ? '新客戶' : ''}
                          </div>
                        </td>
                        <td>{hol && hol.ref !== ins?.ref ? hol.name : '同被保險人'}</td>
                        <td>
                          {isLife ? p.insurer : (p.plate ?? '')}
                          {p.policy_no ? <div className="muted">{p.policy_no}</div> : null}
                        </td>
                        <td style={{ whiteSpace: 'nowrap' }}>
                          {isLife ? (
                            <>
                              {rocShort(p.effective_date)}
                              <div className="muted">{p.premium_end_date ? `繳至 ${rocShort(p.premium_end_date)}` : ''}</div>
                            </>
                          ) : (
                            <>
                              {rocShort(p.effective_date)}～{rocShort(p.expiry_date)}
                            </>
                          )}
                        </td>
                        <td style={{ textAlign: 'right' }}>
                          {p.premium?.toLocaleString() ?? ''}
                          {isLife && p.premium === 0 ? <div className="muted">已繳清</div> : null}
                          {isLife && p.premium && p.payment_frequency ? <div className="muted">{FREQ_LABEL[p.payment_frequency]}</div> : null}
                        </td>
                        <td>
                          {plan?.action === 'update' ? '更新' : '新增'}
                          {plan?.renewal ? ' ⏰' : ''}
                          {p.coverages.length ? <div className="muted">明細 {p.coverages.length} 項</div> : null}
                        </td>
                        <td>{warn.join('；')}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <div className="row" style={{ marginTop: 10 }}>
              <button className="btn primary" disabled={busy || !toImport.length || undecided.length > 0} onClick={commit}>
                確認匯入 {toImport.length} 張保單
              </button>
              {undecided.length > 0 && <span className="muted">請先選擇上方 {undecided.length} 位同名客戶</span>}
            </div>
            {progress && (
              <p>
                匯入中… {progress.done} / {progress.total}
              </p>
            )}
          </div>
        </div>
      )}

      {result && (
        <div className="banner ok">
          ✅ 匯入完成：新增客戶 {result.counts.customers_created ?? 0}、補充既有客戶資料 {result.counts.customers_updated ?? 0}；新增保單 {result.counts.policies_created ?? 0}、更新保單{' '}
          {result.counts.policies_updated ?? 0}；建立續保案件 {result.counts.renewal_cases ?? 0} 件；親屬關係 {result.counts.relations ?? 0} 筆。
          <div className="row" style={{ marginTop: 6 }}>
            <button className="btn sm" disabled={busy} onClick={() => undo(result.batch_id)}>
              ↩️ 復原這次匯入
            </button>
          </div>
        </div>
      )}

      {batches.length > 0 && (
        <div className="card">
          <div className="body">
            <b>最近的匯入（7 天內可復原）</b>
            <table className="tbl">
              <tbody>
                {batches.map((b) => {
                  const fresh = Date.now() - Date.parse(b.created_at) < 7 * 86_400_000;
                  return (
                    <tr key={b.id}>
                      <td>{new Date(b.created_at).toLocaleString('zh-TW', { hour12: false })}</td>
                      <td>{b.files.length} 個檔案</td>
                      <td>
                        保單新增 {b.summary.policies_created ?? 0}、更新 {b.summary.policies_updated ?? 0}
                      </td>
                      <td>
                        {b.status === 'undone' ? (
                          <span className="muted">已復原</span>
                        ) : fresh ? (
                          <button className="btn sm" disabled={busy} onClick={() => undo(b.id)}>
                            復原
                          </button>
                        ) : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </>
  );
}
