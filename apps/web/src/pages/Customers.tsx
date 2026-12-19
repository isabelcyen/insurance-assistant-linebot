import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, ApiError } from '../lib/api';
import { useMeta, type CaseType, fmtDate, money } from '../lib/meta';
import { useData } from '../lib/useData';
import { Field, clean } from '../lib/forms';
import { ErrorBox } from '../components';

interface Customer {
  id: string;
  name: string;
  gender: string | null;
  birthday: string | null;
  age: number | null;
  insurance_age: number | null;
  mobile: string | null;
  mobile_masked: string | null;
  phone: string | null;
  email: string | null;
  address: string | null;
  national_id: string | null;
  source: string | null;
  tags: string[];
  note: string | null;
}

const EMPTY = { name: '', mobile: '', birthday: '', gender: '', email: '', address: '', national_id: '', source: '', note: '' };

function CustomerForm({ initial = EMPTY, onSaved, submitLabel = '儲存' }: { initial?: typeof EMPTY; onSaved: (id: string | null) => void; submitLabel?: string }) {
  const [v, setV] = useState(initial);
  const [err, setErr] = useState<unknown>(null);
  const f = (k: keyof typeof EMPTY, label: string, type = 'text') => (
    <Field label={label}>
      <input type={type} value={v[k]} onChange={(e) => setV({ ...v, [k]: e.target.value })} />
    </Field>
  );
  return (
    <div>
      <ErrorBox error={err} />
      <div className="grid2">
        {f('name', '客戶姓名＊')}
        {f('mobile', '手機', 'tel')}
        {f('birthday', '生日', 'date')}
        <Field label="性別">
          <select value={v.gender} onChange={(e) => setV({ ...v, gender: e.target.value })}>
            <option value="">—</option>
            <option value="F">女</option>
            <option value="M">男</option>
            <option value="O">其他</option>
          </select>
        </Field>
        {f('email', 'Email', 'email')}
        {f('source', '來源')}
        {f('address', '地址（加密）')}
        {f('national_id', '身分證字號（加密，非必要可不填）')}
      </div>
      <Field label="備註">
        <textarea rows={2} value={v.note} onChange={(e) => setV({ ...v, note: e.target.value })} />
      </Field>
      <button
        className="btn primary"
        onClick={async () => {
          try {
            setErr(null);
            onSaved(await save(clean(v)));
          } catch (e) {
            setErr(e);
          }
        }}
      >
        {submitLabel}
      </button>
    </div>
  );
  async function save(body: Record<string, unknown>): Promise<string | null> {
    const r = await api.post<{ id: string }>('/customers', body);
    return r.id;
  }
}

/** 建案時挑選客戶：搜尋姓名／手機（完整或末 4 碼）／車牌，或直接新增 */
export function CustomerPicker({ value, onChange }: { value: { id: string; name: string } | null; onChange: (c: { id: string; name: string } | null) => void }) {
  const [q, setQ] = useState('');
  const [creating, setCreating] = useState(false);
  const { data } = useData(() => (q.trim().length >= 1 ? api.get<{ items: Customer[] }>(`/customers?q=${encodeURIComponent(q)}&limit=10`) : Promise.resolve({ items: [] })), [q]);
  if (value)
    return (
      <div className="row" style={{ marginBottom: 10 }}>
        <span className="chip">👤 {value.name}</span>
        <button className="btn sm" onClick={() => onChange(null)}>
          更換
        </button>
      </div>
    );
  return (
    <div className="card">
      <div className="body">
        <Field label="客戶（姓名、手機末 4 碼或車牌）">
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="例：王小明 / 5678 / ABC-1234" />
        </Field>
        {data?.items.map((c) => (
          <button key={c.id} className="btn sm" style={{ margin: 2 }} onClick={() => onChange({ id: c.id, name: c.name })}>
            {c.name} {c.mobile_masked ?? ''}
          </button>
        ))}
        <div style={{ marginTop: 8 }}>
          {creating ? (
            <CustomerForm
              initial={{ ...EMPTY, name: /\d/.test(q) ? '' : q }}
              submitLabel="新增並選擇"
              onSaved={async (id) => {
                if (!id) return;
                const c = await api.get<Customer>(`/customers/${id}`);
                onChange({ id, name: c.name });
              }}
            />
          ) : (
            <button className="btn sm" onClick={() => setCreating(true)}>
              ➕ 新客戶
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export function CustomersPage() {
  const [q, setQ] = useState('');
  const [creating, setCreating] = useState(false);
  const nav = useNavigate();
  const { data, error } = useData(() => api.get<{ items: Customer[] }>(`/customers?q=${encodeURIComponent(q)}&limit=100`), [q]);
  return (
    <>
      <h1>👥 客戶</h1>
      <div className="row" style={{ marginBottom: 12 }}>
        <input className="grow" placeholder="搜尋姓名、手機（完整或末 4 碼）、車牌" value={q} onChange={(e) => setQ(e.target.value)} />
        <button className="btn primary" onClick={() => setCreating(!creating)}>
          ➕ 新增客戶
        </button>
      </div>
      {creating && (
        <div className="card">
          <div className="body">
            <CustomerForm onSaved={(id) => id && nav(`/customers/${id}`)} />
          </div>
        </div>
      )}
      <ErrorBox error={error} />
      {data?.items.map((c) => (
        <Link key={c.id} to={`/customers/${c.id}`} className="card" style={{ display: 'block', color: 'inherit' }}>
          <div className="body">
            <div className="row">
              <div className="title grow">{c.name}</div>
              {c.age !== null && <span className="muted">{c.age} 歲（保險年齡 {c.insurance_age}）</span>}
            </div>
            <div className="muted">
              {c.mobile_masked ?? '—'} {c.tags.map((t) => `#${t}`).join(' ')}
            </div>
          </div>
        </Link>
      ))}
    </>
  );
}

const LOB: Record<string, string> = { life: '壽險', health: '健康險', accident: '意外險', property: '產險', auto: '車險', travel: '旅平險', other: '其他' };

interface PolicyBrief {
  id: string;
  line_of_business: string;
  product_type: string | null;
  product_name: string | null;
  insurer: string | null;
  expiry_date: string | null;
  premium_end_date: string | null;
  premium: number | null;
  payment_frequency: string | null;
  status: string;
  role: 'holder' | 'insured';
}
interface RelationBrief {
  id: string;
  customer_id: string;
  name: string;
  relation: string | null;
  direction: 'to' | 'from';
}
const POLICY_STATUS: Record<string, string> = { lapsed: '停效', terminated: '已終止', matured: '已到期', surrendered: '已解約' };

export function CustomerDetailPage() {
  const { id } = useParams();
  const meta = useMeta();
  const [reveal, setReveal] = useState('');
  const [editing, setEditing] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const { data, error, reload } = useData(
    () =>
      api.get<Customer & { policies: PolicyBrief[]; relations: RelationBrief[]; cases: { id: string; case_type: CaseType; status: string; title: string; is_closed: number }[] }>(
        `/customers/${id}${reveal ? `?reveal=${reveal}` : ''}`,
      ),
    [id, reveal],
  );
  const coverage = useData(() => api.get<{ items: { category: string; unit: string | null; total: number }[] }>(`/customers/${id}/coverage-summary`), [id]);
  if (error) {
    if (error instanceof ApiError && error.code === 'MFA_REQUIRED') {
      return (
        <>
          <ErrorBox error={error} />
          <Link className="btn" to="/settings">
            前往設定進行二階段驗證
          </Link>
        </>
      );
    }
    return <ErrorBox error={error} />;
  }
  if (!data) return <div className="center muted">載入中…</div>;
  const c = data;

  const exportData = async () => {
    try {
      const j = await api.get(`/customers/${id}/export`);
      const blob = new Blob([JSON.stringify(j, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `客戶資料_${c.name}.json`;
      a.click();
    } catch (e) {
      setErr(e);
    }
  };

  return (
    <>
      <h1>👤 {c.name}</h1>
      <ErrorBox error={err} />
      <div className="card">
        <div className="body">
          <dl className="kv">
            <dt>手機</dt>
            <dd>{c.mobile ? <a href={`tel:${c.mobile}`}>📞 {c.mobile}</a> : '—'}</dd>
            <dt>生日</dt>
            <dd>{c.birthday ? `${fmtDate(c.birthday)}（${c.age} 歲，保險年齡 ${c.insurance_age}）` : '—'}</dd>
            <dt>Email</dt>
            <dd>{c.email ?? '—'}</dd>
            <dt>地址</dt>
            <dd>
              {c.address ?? '—'}{' '}
              {c.address && !reveal && (
                <button className="btn sm" onClick={() => setReveal('address,national_id')}>
                  👁 顯示完整
                </button>
              )}
            </dd>
            <dt>身分證</dt>
            <dd>{c.national_id ?? '—'}</dd>
            <dt>來源</dt>
            <dd>{c.source ?? '—'}</dd>
            <dt>備註</dt>
            <dd>{c.note ?? '—'}</dd>
          </dl>
          <div className="row" style={{ marginTop: 8 }}>
            <button className="btn sm" onClick={() => setEditing(!editing)}>
              ✏️ 編輯
            </button>
            <Link className="btn sm" to={`/cases/new`}>
              ➕ 建案件
            </Link>
            <Link className="btn sm" to={`/policies/new?customer_id=${c.id}`}>
              ➕ 新增保單
            </Link>
            <button className="btn sm" onClick={exportData}>
              ⬇️ 匯出個資
            </button>
          </div>
          {editing && <CustomerEdit c={c} onDone={() => (setEditing(false), reload())} />}
        </div>
      </div>

      <div className="section">保障總覽（有效保單）</div>
      {coverage.data?.items.length ? (
        <table className="tbl">
          <tbody>
            {coverage.data.items.map((x) => (
              <tr key={x.category + x.unit}>
                <td>{x.category}</td>
                <td>
                  {x.total?.toLocaleString('zh-TW')} {x.unit ?? ''}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <div className="muted">尚無保障明細</div>
      )}

      {data.relations.length > 0 && (
        <>
          <div className="section">親屬與關係人 {data.relations.length}</div>
          <div className="card">
            <div className="body">
              {data.relations.map((x) => (
                <div key={x.id}>
                  <Link to={`/customers/${x.customer_id}`}>{x.name}</Link>
                  {x.relation ? (x.direction === 'to' ? `（${x.relation}）` : `（本人是其${x.relation}）`) : ''}
                </div>
              ))}
            </div>
          </div>
        </>
      )}

      <div className="section">保單 {data.policies.length}</div>
      {data.policies.map((p) => (
        <div className="card" key={p.id}>
          <div className="body">
            {LOB[p.line_of_business]} {p.product_name || p.product_type || ''}｜{p.insurer ?? ''}｜
            {p.expiry_date ? `到期 ${fmtDate(p.expiry_date)}` : p.premium_end_date ? `繳至 ${fmtDate(p.premium_end_date)}` : ''}｜
            {p.premium === 0 && p.payment_frequency ? '已繳清' : money(p.premium)}
            {p.role === 'insured' && <span className="chip">被保險人</span>}
            {p.status !== 'active' && <span className="chip">{POLICY_STATUS[p.status] ?? p.status}</span>}
          </div>
        </div>
      ))}

      <div className="section">案件 {data.cases.length}</div>
      {data.cases.map((x) => (
        <Link key={x.id} className="card" to={`/cases/${x.id}`} style={{ display: 'block', color: 'inherit' }}>
          <div className="bar" style={{ background: meta.categories[x.case_type].color }} />
          <div className="body">
            {meta.categories[x.case_type].icon} {x.title} {x.is_closed ? '✅' : ''}
          </div>
        </Link>
      ))}
    </>
  );
}

function CustomerEdit({ c, onDone }: { c: Customer; onDone: () => void }) {
  const [v, setV] = useState({ name: c.name, mobile: c.mobile ?? '', birthday: c.birthday ?? '', email: c.email ?? '', source: c.source ?? '', note: c.note ?? '' });
  const [err, setErr] = useState<unknown>(null);
  return (
    <div style={{ marginTop: 10 }}>
      <ErrorBox error={err} />
      <div className="grid2">
        {(['name', 'mobile', 'birthday', 'email', 'source'] as const).map((k) => (
          <Field key={k} label={{ name: '客戶姓名', mobile: '手機', birthday: '生日', email: 'Email', source: '來源' }[k]}>
            <input type={k === 'birthday' ? 'date' : 'text'} value={v[k]} onChange={(e) => setV({ ...v, [k]: e.target.value })} />
          </Field>
        ))}
      </div>
      <Field label="備註">
        <textarea value={v.note} onChange={(e) => setV({ ...v, note: e.target.value })} />
      </Field>
      <button
        className="btn primary"
        onClick={() =>
          api
            .patch(`/customers/${c.id}`, Object.fromEntries(Object.entries(v).map(([k, x]) => [k, x === '' ? (k === 'name' ? undefined : null) : x])))
            .then(onDone)
            .catch(setErr)
        }
      >
        儲存
      </button>
    </div>
  );
}
