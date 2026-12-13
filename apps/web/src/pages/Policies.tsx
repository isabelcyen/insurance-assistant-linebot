import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { api } from '../lib/api';
import { fmtDate, money } from '../lib/meta';
import { useData } from '../lib/useData';
import { Field } from '../lib/forms';
import { ErrorBox } from '../components';
import { CustomerPicker } from './Customers';

const LOB: [string, string][] = [
  ['auto', '車險'],
  ['property', '產險'],
  ['life', '壽險'],
  ['health', '健康險'],
  ['accident', '意外險'],
  ['travel', '旅平險'],
  ['other', '其他'],
];
const LOB_LABEL = Object.fromEntries(LOB);

interface Policy {
  id: string;
  customer_id: string;
  customer_name: string;
  line_of_business: string;
  product_type: string | null;
  auto_kind: string | null;
  insurer: string | null;
  product_name: string | null;
  policy_no: string | null;
  expiry_date: string | null;
  premium: number | null;
  status: string;
  vehicle: { plate: string | null; make: string | null; model: string | null; manufactured: string | null };
  group_key: string | null;
}

export function PoliciesPage() {
  const [within, setWithin] = useState('60');
  const [line, setLine] = useState('');
  const qs = new URLSearchParams();
  if (within) qs.set('expiring_within', within);
  if (line) qs.set('line', line);
  const { data, error } = useData(() => api.get<{ items: Policy[] }>(`/policies?${qs}`), [within, line]);
  return (
    <>
      <h1>📄 保單</h1>
      <div className="row" style={{ marginBottom: 12 }}>
        <select value={within} onChange={(e) => setWithin(e.target.value)}>
          <option value="30">30 天內到期</option>
          <option value="60">60 天內到期</option>
          <option value="90">90 天內到期</option>
          <option value="">全部</option>
        </select>
        <select value={line} onChange={(e) => setLine(e.target.value)}>
          <option value="">全部險別</option>
          {LOB.map(([v, l]) => (
            <option key={v} value={v}>
              {l}
            </option>
          ))}
        </select>
        <Link className="btn primary" to="/policies/new">
          ➕ 新增保單
        </Link>
        <Link className="btn" to="/imports">
          📥 匯入 CSV
        </Link>
      </div>
      <ErrorBox error={error} />
      <div style={{ overflowX: 'auto' }}>
        <table className="tbl">
          <thead>
            <tr>
              <th>到期</th>
              <th>客戶姓名</th>
              <th>險別</th>
              <th>保險公司</th>
              <th>車牌／車型</th>
              <th>保費</th>
            </tr>
          </thead>
          <tbody>
            {data?.items.map((p) => (
              <tr key={p.id}>
                <td>{fmtDate(p.expiry_date)}</td>
                <td>
                  <Link to={`/customers/${p.customer_id}`}>{p.customer_name}</Link>
                </td>
                <td>
                  {LOB_LABEL[p.line_of_business]}
                  {p.auto_kind === 'compulsory' ? '・強制' : p.auto_kind === 'voluntary' ? '・任意' : ''} {p.product_type ?? ''}
                </td>
                <td>{p.insurer}</td>
                <td>
                  {p.vehicle.plate} {[p.vehicle.make, p.vehicle.model].filter(Boolean).join(' ')}
                </td>
                <td>{money(p.premium)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {data && data.items.length === 0 && <div className="center muted">沒有保單</div>}
    </>
  );
}

export function PolicyNewPage() {
  const nav = useNavigate();
  const [params] = useSearchParams();
  const [customer, setCustomer] = useState<{ id: string; name: string } | null>(null);
  const [v, setV] = useState<Record<string, string>>({ line_of_business: 'auto', auto_kind: 'voluntary' });
  const [autoRenewal, setAutoRenewal] = useState(true);
  const [err, setErr] = useState<unknown>(null);
  const preCustomer = params.get('customer_id');
  useData(async () => {
    if (preCustomer && !customer) {
      const c = await api.get<{ id: string; name: string }>(`/customers/${preCustomer}`);
      setCustomer({ id: c.id, name: c.name });
    }
  }, [preCustomer]);

  const f = (k: string, label: string, type = 'text') => (
    <Field label={label}>
      <input type={type} value={v[k] ?? ''} onChange={(e) => setV({ ...v, [k]: e.target.value })} />
    </Field>
  );
  const isAuto = v.line_of_business === 'auto';
  const num = (k: string) => (v[k] ? Number(v[k]) : undefined);
  const str = (k: string) => v[k] || undefined;

  const submit = async () => {
    if (!customer) return setErr(new Error('請先選擇客戶'));
    try {
      setErr(null);
      const r = await api.post<{ id: string; renewal_case_id: string | null }>('/policies', {
        customer_id: customer.id,
        line_of_business: v.line_of_business,
        auto_kind: isAuto ? v.auto_kind : undefined,
        product_type: str('product_type'),
        insurer: str('insurer'),
        product_name: str('product_name'),
        policy_no: str('policy_no'),
        insured_name: str('insured_name'),
        effective_date: str('effective_date'),
        expiry_date: str('expiry_date'),
        premium_end_date: str('premium_end_date'),
        premium: num('premium'),
        vehicle: isAuto ? { plate: str('plate'), make: str('make'), model: str('model'), manufactured: str('manufactured') } : undefined,
        previous_year: isAuto ? { premium: num('py_premium'), claim_count: num('py_claim_count'), claim_amount: num('py_claim_amount') } : undefined,
        auto_create_renewal: autoRenewal,
      });
      nav(r.renewal_case_id ? `/cases/${r.renewal_case_id}` : `/customers/${customer.id}`);
    } catch (e) {
      setErr(e);
    }
  };

  return (
    <>
      <h1>➕ 新增保單</h1>
      <ErrorBox error={err} />
      <CustomerPicker value={customer} onChange={setCustomer} />
      <div className="grid2">
        <Field label="險別">
          <select value={v.line_of_business} onChange={(e) => setV({ ...v, line_of_business: e.target.value })}>
            {LOB.map(([x, l]) => (
              <option key={x} value={x}>
                {l}
              </option>
            ))}
          </select>
        </Field>
        {isAuto && (
          <Field label="強制／任意">
            <select value={v.auto_kind} onChange={(e) => setV({ ...v, auto_kind: e.target.value })}>
              <option value="compulsory">強制險</option>
              <option value="voluntary">任意險</option>
            </select>
          </Field>
        )}
        {f('product_type', '險種（例：甲式車體、一年期壽險）')}
        {f('insurer', '保險公司')}
        {f('product_name', '商品名稱')}
        {f('policy_no', '保單號碼（加密）')}
        {f('insured_name', '被保險人')}
        {f('effective_date', '生效日', 'date')}
        {f('expiry_date', '到期日', 'date')}
        {!isAuto && f('premium_end_date', '繳費期滿日', 'date')}
        {f('premium', '保費', 'number')}
      </div>
      {isAuto && (
        <>
          <div className="section">🚗 車輛</div>
          <div className="grid2">
            {f('plate', '車牌（加密，可用於搜尋）')}
            {f('make', '廠牌')}
            {f('model', '車型')}
            {f('manufactured', '出廠年月', 'month')}
            {f('py_premium', '上年度保費', 'number')}
            {f('py_claim_count', '上年度理賠次數', 'number')}
            {f('py_claim_amount', '上年度理賠金額', 'number')}
          </div>
        </>
      )}
      <label className="row" style={{ margin: '10px 0' }}>
        <input type="checkbox" checked={autoRenewal} onChange={(e) => setAutoRenewal(e.target.checked)} />
        自動建立續保案件與提醒（產險／車險：前 30、15、10、5、3 天）
      </label>
      <button className="btn primary" onClick={submit}>
        儲存保單
      </button>
    </>
  );
}
