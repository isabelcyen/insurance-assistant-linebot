import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { api } from './api';

export type CaseType = 'new_business' | 'renewal' | 'claim' | 'accident' | 'prospect';
export type Category = CaseType | 'doc_pending' | 'care';

export interface Meta {
  case_types: Record<CaseType, string>;
  status_flow: Record<CaseType, { code: string; label: string; closed?: boolean }[]>;
  categories: Record<Category, { label: string; color: string; icon: string }>;
  category_order: Category[];
}

const Ctx = createContext<Meta | null>(null);

export function MetaProvider({ children }: { children: ReactNode }) {
  const [meta, setMeta] = useState<Meta | null>(() => {
    const cached = localStorage.getItem('ia.meta');
    return cached ? JSON.parse(cached) : null;
  });
  useEffect(() => {
    api
      .get<Meta>('/meta')
      .then((m) => {
        setMeta(m);
        localStorage.setItem('ia.meta', JSON.stringify(m)); // 只是定義，不含個資，可離線使用
      })
      .catch(() => {});
  }, []);
  if (!meta) return <div className="center muted">載入中…</div>;
  return <Ctx.Provider value={meta}>{children}</Ctx.Provider>;
}

export function useMeta(): Meta {
  const m = useContext(Ctx);
  if (!m) throw new Error('MetaProvider missing');
  return m;
}

export const TYPE_ORDER: CaseType[] = ['new_business', 'renewal', 'claim', 'accident', 'prospect'];

/** 台灣時間顯示 */
export function fmtDateTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  return d.toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', month: 'numeric', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
}
export function fmtDate(s: string | null | undefined): string {
  if (!s) return '';
  const d = new Date(s.length === 10 ? `${s}T00:00:00+08:00` : s);
  return d.toLocaleDateString('zh-TW', { timeZone: 'Asia/Taipei', year: 'numeric', month: 'numeric', day: 'numeric', weekday: 'short' });
}
export function money(n: number | null | undefined): string {
  return n === null || n === undefined ? '' : `NT$${n.toLocaleString('zh-TW')}`;
}
/** <input type="datetime-local"> 的值（台灣時間）↔ ISO */
export function localInputToIso(v: string): string | null {
  return v ? new Date(`${v}:00+08:00`).toISOString() : null;
}
export function isoToLocalInput(iso: string | null | undefined): string {
  if (!iso) return '';
  return new Date(Date.parse(iso) + 8 * 3600_000).toISOString().slice(0, 16);
}
