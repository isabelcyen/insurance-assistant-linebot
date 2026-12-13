import { useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { api } from '../lib/api';
import { TYPE_ORDER, useMeta, type CaseType, localInputToIso } from '../lib/meta';
import { Field, clean } from '../lib/forms';
import { ErrorBox } from '../components';
import { CustomerPicker } from './Customers';

/** 各類型建立時的關鍵欄位（其餘可在案件頁補） */
export function DetailFields({ type, detail, set }: { type: CaseType; detail: Record<string, string>; set: (k: string, v: string) => void }) {
  const inp = (k: string, label: string, t = 'text') => (
    <Field label={label} key={k}>
      <input type={t} value={detail[k] ?? ''} onChange={(e) => set(k, e.target.value)} />
    </Field>
  );
  const sel = (k: string, label: string, opts: [string, string][]) => (
    <Field label={label} key={k}>
      <select value={detail[k] ?? ''} onChange={(e) => set(k, e.target.value)}>
        <option value="">—</option>
        {opts.map(([v, l]) => (
          <option key={v} value={v}>
            {l}
          </option>
        ))}
      </select>
    </Field>
  );
  switch (type) {
    case 'new_business':
      return (
        <>
          <Field label="原始需求">
            <textarea rows={3} value={detail.original_needs ?? ''} onChange={(e) => set('original_needs', e.target.value)} />
          </Field>
          <div className="grid2">
            {inp('application_signed_at', '要保書簽署日', 'date')}
            {inp('submitted_at', '送件日', 'date')}
            {inp('medical_exam_at', '體檢時間', 'datetime-local')}
            {inp('medical_exam_place', '體檢地點')}
            {sel('first_premium_method', '首期保費方式', [['card', '信用卡'], ['transfer', '轉帳'], ['remit', '匯款'], ['cvs', '超商'], ['other', '其他']])}
            {inp('first_premium_amount', '首期保費金額', 'number')}
            {sel('first_premium_status', '首期保費狀態', [['unpaid', '未繳'], ['paid', '已繳'], ['failed', '扣款失敗']])}
            {inp('first_premium_paid_at', '繳費日', 'date')}
          </div>
        </>
      );
    case 'renewal':
      return (
        <div className="grid2">
          {inp('expiry_date', '到期日', 'date')}
          {inp('product_type', '險種')}
          <Field label="客戶在意的點">
            <textarea rows={2} value={detail.concern_note ?? ''} onChange={(e) => set('concern_note', e.target.value)} />
          </Field>
        </div>
      );
    case 'claim':
      return (
        <div className="grid2">
          {inp('notified_at', '通知時間', 'datetime-local')}
          {inp('incident_date', '事故／就醫日', 'date')}
          {sel('cause_category', '原因', [['illness', '疾病'], ['accident', '意外'], ['auto', '車禍'], ['other', '其他']])}
          {sel('domain', '人身／產險', [['personal', '人身'], ['property', '產險']])}
          {sel('submit_method', '送件方式', [['agent', '業務代送'], ['customer', '客戶自送'], ['online', '線上']])}
          {inp('docs_due_date', '文件補齊期限', 'date')}
        </div>
      );
    case 'accident':
      return (
        <div className="grid2">
          {inp('occurred_at', '事故時間', 'datetime-local')}
          {inp('location', '地點')}
          {inp('police_report_no', '報案三聯單號')}
          {inp('known_offender_date', '知悉加害人日（告訴期）', 'date')}
          {inp('mediation_at', '調解時間', 'datetime-local')}
          {inp('court_hearing_at', '開庭時間', 'datetime-local')}
        </div>
      );
    case 'prospect':
      return (
        <div className="grid2">
          {sel('prospect_type', '開發類型', [['expiry_redevelop', '到期再開發'], ['new', '新開發'], ['referral', '轉介紹']])}
          {inp('referral_source', '介紹人')}
          {inp('goal', '目標')}
          {inp('expected_premium', '預估保費', 'number')}
        </div>
      );
  }
}

const DATETIME_KEYS = ['medical_exam_at', 'notified_at', 'occurred_at', 'mediation_at', 'court_hearing_at'];
const NUMERIC_KEYS = ['first_premium_amount', 'expected_premium'];

export function detailPayload(detail: Record<string, string>) {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(detail)) {
    if (v === '') {
      out[k] = null;
      continue;
    }
    out[k] = DATETIME_KEYS.includes(k) ? localInputToIso(v) : NUMERIC_KEYS.includes(k) ? Number(v) : v;
  }
  return out;
}

export function CaseNewPage() {
  const meta = useMeta();
  const nav = useNavigate();
  const [params] = useSearchParams();
  const [type, setType] = useState<CaseType>((params.get('type') as CaseType) ?? 'new_business');
  const [customer, setCustomer] = useState<{ id: string; name: string } | null>(null);
  const [title, setTitle] = useState('');
  const [progress, setProgress] = useState('');
  const [appt, setAppt] = useState('');
  const [detail, setDetail] = useState<Record<string, string>>({});
  const [secureText, setSecureText] = useState('');
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (!customer) return setErr(new Error('請先選擇或新增客戶'));
    setBusy(true);
    setErr(null);
    try {
      const d = Object.fromEntries(Object.entries(detailPayload(detail)).filter(([, v]) => v !== null));
      const secure = secureText ? (type === 'claim' ? { cause_description: secureText } : type === 'accident' ? { description: secureText } : undefined) : undefined;
      const r = await api.post<{ id: string }>('/cases', {
        case_type: type,
        customer_id: customer.id,
        ...clean({ title, progress_summary: progress }),
        next_appointment_at: localInputToIso(appt),
        detail: d,
        secure,
        auto_reminders: true,
        created_via: 'liff',
      });
      nav(`/cases/${r.id}`, { replace: true });
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <h1>➕ 新增案件</h1>
      <div className="tabs">
        {TYPE_ORDER.map((t) => (
          <button key={t} className={`tab ${type === t ? 'active' : ''}`} onClick={() => setType(t)}>
            {meta.categories[t].icon} {meta.case_types[t]}
          </button>
        ))}
      </div>
      <ErrorBox error={err} />
      <CustomerPicker value={customer} onChange={setCustomer} />
      <Field label="案件標題（可留白自動產生）">
        <input value={title} onChange={(e) => setTitle(e.target.value)} />
      </Field>
      <DetailFields type={type} detail={detail} set={(k, v) => setDetail({ ...detail, [k]: v })} />
      {(type === 'claim' || type === 'accident') && (
        <Field label={type === 'claim' ? '事故／病況說明（加密保存，請節制描述）' : '事故經過（加密保存）'}>
          <textarea rows={3} value={secureText} onChange={(e) => setSecureText(e.target.value)} />
        </Field>
      )}
      <Field label="目前進度">
        <input value={progress} onChange={(e) => setProgress(e.target.value)} />
      </Field>
      <Field label="下次約訪">
        <input type="datetime-local" value={appt} onChange={(e) => setAppt(e.target.value)} />
      </Field>
      <p className="muted">日期欄位會依預設範本自動建立提醒（例：車禍滿 7 天申請現場圖、滿 30 天申請初判表；調解前 7／3／1 天與前 1 小時）。建立後可在「提醒」分頁調整。</p>
      <button className="btn primary" disabled={busy} onClick={submit}>
        {busy ? '建立中…' : '建立案件'}
      </button>
    </>
  );
}
