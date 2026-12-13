import { useState } from 'react';
import { api } from '../lib/api';
import { useMeta, type Category, fmtDate } from '../lib/meta';
import { useData } from '../lib/useData';
import { CaseCard, ErrorBox, type DigestCard } from '../components';

interface Digest {
  date: string;
  total: number;
  counts: Record<Category, number>;
  cards: DigestCard[];
}

export function TodayPage() {
  const meta = useMeta();
  const [tab, setTab] = useState<Category | 'all' | 'stale'>('all');
  const { data, error, loading } = useData(() => api.get<Digest>('/digest/today'), []);
  if (loading && !data) return <div className="center muted">載入中…</div>;
  if (error) return <ErrorBox error={error} />;
  if (!data) return null;
  const cards = data.cards.filter((c) => tab === 'all' || (tab === 'stale' ? c.stale : c.category === tab || c.tags.includes(tab)));
  return (
    <>
      <h1>☀️ {fmtDate(data.date)} 今日待辦 {data.total} 件</h1>
      <div className="tabs">
        <button className={`tab ${tab === 'all' ? 'active' : ''}`} onClick={() => setTab('all')}>
          全部 {data.total}
        </button>
        {meta.category_order.map((k) => (
          <button key={k} className={`tab ${tab === k ? 'active' : ''}`} onClick={() => setTab(k)} style={tab === k ? {} : { borderColor: meta.categories[k].color }}>
            {meta.categories[k].icon} {meta.categories[k].label} {data.counts[k]}
          </button>
        ))}
        <button className={`tab ${tab === 'stale' ? 'active' : ''}`} onClick={() => setTab('stale')}>
          💤 停滯 {data.cards.filter((c) => c.stale).length}
        </button>
      </div>
      {cards.length === 0 && <div className="center muted">沒有待辦 🙌</div>}
      {cards.map((c) => (
        <CaseCard key={c.key} card={c} />
      ))}
    </>
  );
}
