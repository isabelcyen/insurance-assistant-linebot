import type { ReactNode } from 'react';

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
    </label>
  );
}

/** 表單值清理：空字串 → undefined，數字欄位轉數字 */
export function clean<T extends Record<string, unknown>>(v: T, numeric: string[] = []): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) {
    if (x === '' || x === undefined) continue;
    out[k] = numeric.includes(k) ? Number(x) : x;
  }
  return out as Partial<T>;
}

export function newUuid(): string {
  return crypto.randomUUID();
}
