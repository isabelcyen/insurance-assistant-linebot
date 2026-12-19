/** 依座標重組 PDF 文字的共用工具（與 pdf.js 無關，可單獨測試） */
import type { TextItem } from './types';

/**
 * 統一字形：富邦網頁列印的 PDF 會把部分中文字編成「康熙部首」字元（例如 ⼈ U+2F08），
 * 看起來一樣但比對不到；NFKC 會轉回一般中文字，也會把全形英數轉半形。
 */
export function norm(s: string): string {
  return s
    .normalize('NFKC')
    .replace(/[\u2e80-\u2eff]/g, (ch) => RADICAL_SUPPLEMENT[ch] ?? ch)
    .replace(/\u00a0/g, ' ');
}

/** 「部首補充」區的字 NFKC 不會轉換，常見者手動對應（例如地址裡的 ⺠生⻄路） */
const RADICAL_SUPPLEMENT: Record<string, string> = {
  '⺟': '母', '⺠': '民', '⻄': '西', '⻑': '長', '⻘': '青', '⻝': '食', '⻣': '骨', '⻤': '鬼', '⻩': '黃', '⻨': '麥', '⻬': '齊', '⻭': '齒', '⻯': '龍', '⻲': '龜', '⺩': '王', '⺮': '竹',
};

/** 合併同一行、彼此相鄰（間距 < gap）的片段成一格 */
export function mergeCells(items: TextItem[], gap = 2.5, yTol = 2.5): TextItem[] {
  const sorted = [...items].sort((a, b) => a.page - b.page || a.y - b.y || a.x - b.x);
  const lines: TextItem[][] = [];
  for (const it of sorted) {
    const line = lines.find((l) => l[0].page === it.page && Math.abs(l[0].y - it.y) <= yTol);
    if (line) line.push(it);
    else lines.push([it]);
  }
  const out: TextItem[] = [];
  for (const l of lines) {
    l.sort((a, b) => a.x - b.x);
    const merged: TextItem[] = [];
    for (const it of l) {
      const last = merged[merged.length - 1];
      if (last && it.x - (last.x + last.w) < gap) merged[merged.length - 1] = { ...last, w: it.x + it.w - last.x, str: last.str + it.str };
      else merged.push({ ...it });
    }
    out.push(...merged);
  }
  return out;
}

/** 取得某標籤右側同一行的第一格文字（值） */
export function valueRightOf(cells: TextItem[], label: string | RegExp, opts: { yTol?: number; maxDx?: number; page?: number } = {}): string | null {
  const yTol = opts.yTol ?? 3;
  const maxDx = opts.maxDx ?? 220;
  const test = (s: string) => (typeof label === 'string' ? s === label : label.test(s));
  const lab = cells.find((c) => test(c.str) && (opts.page === undefined || c.page === opts.page));
  if (!lab) return null;
  const cands = cells
    .filter((c) => c.page === lab.page && c !== lab && Math.abs(c.y - lab.y) <= yTol && c.x > lab.x + lab.w - 1 && c.x - (lab.x + lab.w) <= maxDx)
    .sort((a, b) => a.x - b.x);
  return cands[0]?.str.trim() ?? null;
}

export interface Column {
  label: string;
  x0: number;
  x1: number;
  center: number;
}

/**
 * 表頭欄位：把表頭片段依 x 區間重疊分群（同一欄的字會折成多行、x 區間互相重疊），
 * 每群組成一個欄位，文字依上到下、左到右串起來。
 */
export function columnsFromHeader(header: TextItem[], tol = 0.5): Column[] {
  const sorted = [...header].sort((a, b) => a.x - b.x);
  const groups: { x0: number; x1: number; items: TextItem[] }[] = [];
  for (const it of sorted) {
    const g = groups[groups.length - 1];
    if (g && it.x <= g.x1 + tol) {
      g.x1 = Math.max(g.x1, it.x + it.w);
      g.items.push(it);
    } else groups.push({ x0: it.x, x1: it.x + it.w, items: [it] });
  }
  return groups.map((g) => ({
    label: g.items
      .sort((a, b) => a.y - b.y || a.x - b.x)
      .map((i) => i.str)
      .join('')
      .replace(/\s/g, ''),
    x0: g.x0,
    x1: g.x1,
    center: (g.x0 + g.x1) / 2,
  }));
}

/** 把一列的片段依中心點分到最近的欄位，回傳各欄文字（上到下、左到右串接） */
export function assignToColumns(items: TextItem[], cols: Column[]): string[] {
  const buckets: TextItem[][] = cols.map(() => []);
  for (const it of items) {
    const cx = it.x + it.w / 2;
    let best = 0;
    let bestD = Infinity;
    cols.forEach((c, i) => {
      // 落在欄位區間內優先，否則取中心最近
      const d = cx >= c.x0 && cx <= c.x1 ? 0 : Math.abs(cx - c.center);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    });
    buckets[best].push(it);
  }
  return buckets.map((b) =>
    b
      .sort((a, b2) => a.y - b2.y || a.x - b2.x)
      .map((i) => i.str)
      .join('')
      .trim(),
  );
}

/** 民國日期 115/12/08 → 2026-12-08；也接受 49/01/24 */
export function rocDate(s: string | null | undefined): string | null {
  if (!s) return null;
  const m = /^(\d{2,3})\/(\d{1,2})\/(\d{1,2})$/.exec(s.trim());
  if (!m) return null;
  const y = Number(m[1]) + 1911;
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** 「1,148」「463.0」「3,000,000元」→ 整數；無法辨識回傳 null */
export function money(s: string | null | undefined): number | null {
  if (!s) return null;
  const t = s.replace(/[,\s元$]/g, '').replace(/^NT/, '');
  if (!/^\d+(\.\d+)?$/.test(t)) return null;
  return Math.round(Number(t));
}

/** 「115/12/08~116/12/08」→ 起訖 */
export function rocRange(s: string | null | undefined): { from: string | null; to: string | null } {
  const [a, b] = (s ?? '').split('~');
  return { from: rocDate(a), to: rocDate(b) };
}

/** 兩個西元日期相差天數 */
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);
}
