import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api } from '../lib/api';
import { TYPE_ORDER, useMeta, type CaseType, fmtDate } from '../lib/meta';
import { useData } from '../lib/useData';
import { ErrorBox } from '../components';

interface CaseItem {
  id: string;
  case_type: CaseType;
  status_label: string;
  title: string;
  customer_name: string;
  progress_summary: string | null;
  next_appointment_at: string | null;
  last_activity_at: string;
  pending_docs: number;
  group_key: string | null;
  policy_expiry_date: string | null;
  close_reason: string | null;
}

export function CasesPage({ quick = false }: { quick?: boolean }) {
  const meta = useMeta();
  const [params, setParams] = useSearchParams();
  const type = (params.get('type') as CaseType | null) ?? null;
  const closed = params.get('closed') === 'true';
  const [q, setQ] = useState('');
  const qs = new URLSearchParams();
  if (type) qs.set('type', type);
  if (closed) qs.set('closed', 'true');
  if (q) qs.set('q', q);
  const { data, error } = useData(() => api.get<{ items: CaseItem[] }>(`/cases?${qs}`), [type, closed, q]);
  const set = (k: string, v: string | null) => {
    const p = new URLSearchParams(params);
    if (v) p.set(k, v);
    else p.delete(k);
    setParams(p);
  };

  // 續保：同車牌（強制險＋任意險）合併顯示
  const groups = new Map<string, CaseItem[]>();
  for (const c of data?.items ?? []) {
    const key = c.case_type === 'renewal' && c.group_key ? `g:${c.group_key}` : c.id;
    groups.set(key, [...(groups.get(key) ?? []), c]);
  }

  return (
    <>
      <h1>{quick ? '🎤 快速紀錄：選擇案件' : closed ? '✅ 已結案' : '📂 案件'}</h1>
      <div className="tabs">
        <button className={`tab ${!type ? 'active' : ''}`} onClick={() => set('type', null)}>
          全部
        </button>
        {TYPE_ORDER.map((t) => (
          <button key={t} className={`tab ${type === t ? 'active' : ''}`} onClick={() => set('type', t)}>
            {meta.categories[t].icon} {meta.case_types[t]}
          </button>
        ))}
        <button className={`tab ${closed ? 'active' : ''}`} onClick={() => set('closed', closed ? null : 'true')}>
          ✅ 已結案
        </button>
      </div>
      <div className="row" style={{ marginBottom: 12 }}>
        <input className="grow" placeholder="搜尋客戶姓名或案件標題" value={q} onChange={(e) => setQ(e.target.value)} />
        {!quick && (
          <Link className="btn primary" to="/cases/new">
            ➕ 新增案件
          </Link>
        )}
      </div>
      <ErrorBox error={error} />
      {[...groups.values()].map((list) => (
        <div className="card" key={list[0].id}>
          <div className="bar" style={{ background: meta.categories[list[0].case_type].color }} />
          <div className="body">
            {list.length > 1 && <div className="muted">🚗 同車牌 {list.length} 張保單</div>}
            {list.map((c) => (
              <Link key={c.id} to={`/cases/${c.id}${quick ? '#record' : ''}`} style={{ display: 'block', color: 'inherit', padding: '4px 0' }}>
                <div className="row">
                  <div className="title grow">{c.title}</div>
                  <span className="chip">{c.status_label}</span>
                  {c.pending_docs > 0 && (
                    <span className="chip" style={{ background: meta.categories.doc_pending.color }}>
                      🟡 待補 {c.pending_docs}
                    </span>
                  )}
                </div>
                <div className="muted">
                  {c.customer_name}
                  {c.policy_expiry_date ? `｜到期 ${fmtDate(c.policy_expiry_date)}` : ''}
                  {c.next_appointment_at ? `｜約訪 ${new Date(c.next_appointment_at).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', hour12: false })}` : ''}
                </div>
                {c.progress_summary && <div className="muted">進度：{c.progress_summary}</div>}
                {closed && c.close_reason && <div className="muted">結案原因：{c.close_reason}</div>}
              </Link>
            ))}
          </div>
        </div>
      ))}
      {data && data.items.length === 0 && <div className="center muted">沒有案件</div>}
    </>
  );
}
