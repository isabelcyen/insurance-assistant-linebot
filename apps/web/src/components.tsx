import { Link } from 'react-router-dom';
import { useMeta, type Category } from './lib/meta';

export interface DigestCard {
  key: string;
  caseId: string | null;
  customerId: string;
  customerName: string;
  mobile: string | null;
  category: Category;
  tags: Category[];
  title: string;
  status: string | null;
  lines: string[];
  documents: string[];
  stale: boolean;
}

export function CaseCard({ card }: { card: DigestCard }) {
  const meta = useMeta();
  const cat = meta.categories[card.category];
  return (
    <div className="card">
      <div className="bar" style={{ background: cat.color }} />
      <div className="body">
        <div className="row">
          <div className="title grow">
            {cat.icon} {cat.label}｜{card.customerName}
          </div>
          {card.tags.map((t) => (
            <span key={t} className="chip" style={{ background: meta.categories[t].color, color: t === 'doc_pending' ? '#333' : '#fff' }}>
              {meta.categories[t].icon} {meta.categories[t].label}
            </span>
          ))}
        </div>
        <div>{card.title}</div>
        {card.status && <div className="muted">狀態：{card.status}</div>}
        {card.lines.map((l, i) => (
          <div key={i} className="muted">
            {l}
          </div>
        ))}
        {card.documents.length > 0 && <div className="muted">📄 預備：{card.documents.join('、')}</div>}
        <div className="row" style={{ marginTop: 8 }}>
          {card.mobile && (
            <a className="btn sm" href={`tel:${card.mobile.replace(/[^\d+]/g, '')}`}>
              📞 撥打
            </a>
          )}
          {card.caseId ? (
            <Link className="btn sm primary" to={`/cases/${card.caseId}`}>
              ✏️ 開啟案件
            </Link>
          ) : (
            <Link className="btn sm" to={`/customers/${card.customerId}`}>
              👤 客戶資料
            </Link>
          )}
        </div>
      </div>
    </div>
  );
}

export function ErrorBox({ error }: { error: unknown }) {
  if (!error) return null;
  const e = error as { message?: string; fields?: Record<string, string> };
  return (
    <div className="banner err">
      {e.message ?? String(error)}
      {e.fields && (
        <ul>
          {Object.entries(e.fields).map(([k, v]) => (
            <li key={k}>
              {k}：{v}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** 多選天數 chips（提醒設定） */
export function OffsetChips({ value, onChange, options = [30, 15, 10, 7, 5, 3, 1, 0] }: { value: number[]; onChange: (v: number[]) => void; options?: number[] }) {
  return (
    <div className="chips-input">
      {options.map((o) => (
        <button type="button" key={o} className={`tab ${value.includes(o) ? 'active' : ''}`} onClick={() => onChange(value.includes(o) ? value.filter((x) => x !== o) : [...value, o].sort((a, b) => b - a))}>
          {o === 0 ? '當天' : `前 ${o} 天`}
        </button>
      ))}
    </div>
  );
}
