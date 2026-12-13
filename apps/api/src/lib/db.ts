/** D1 小工具 */
export function parseJson<T>(s: string | null | undefined, fallback: T): T {
  if (!s) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
}

export async function first<T>(db: D1Database, sql: string, ...params: unknown[]): Promise<T | null> {
  return (await db.prepare(sql).bind(...params).first<T>()) ?? null;
}

export async function all<T>(db: D1Database, sql: string, ...params: unknown[]): Promise<T[]> {
  const r = await db.prepare(sql).bind(...params).all<T>();
  return r.results ?? [];
}

export async function run(db: D1Database, sql: string, ...params: unknown[]): Promise<D1Result> {
  return db.prepare(sql).bind(...params).run();
}

/** 依物件產生 INSERT 敘述（只接受程式內固定的欄位名稱，勿傳入使用者提供的 key） */
export function insertStmt(db: D1Database, table: string, row: Record<string, unknown>): D1PreparedStatement {
  const keys = Object.keys(row).filter((k) => row[k] !== undefined);
  for (const k of [table, ...keys]) if (!/^[a-z_][a-z0-9_]*$/.test(k)) throw new Error(`Bad identifier ${k}`);
  const sql = `INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`;
  return db.prepare(sql).bind(...keys.map((k) => normalize(row[k])));
}

/** 依物件產生 UPDATE（欄位名稱需在白名單內） */
export function updateStmt(
  db: D1Database,
  table: string,
  id: string,
  patch: Record<string, unknown>,
  extraWhere = '',
  extraParams: unknown[] = [],
): D1PreparedStatement | null {
  const keys = Object.keys(patch).filter((k) => patch[k] !== undefined);
  if (keys.length === 0) return null;
  for (const k of [table, ...keys]) if (!/^[a-z_][a-z0-9_]*$/.test(k)) throw new Error(`Bad identifier ${k}`);
  const sql = `UPDATE ${table} SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ? ${extraWhere}`;
  return db.prepare(sql).bind(...keys.map((k) => normalize(patch[k])), id, ...extraParams);
}

function normalize(v: unknown): unknown {
  if (v === undefined) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v !== null && typeof v === 'object') return JSON.stringify(v);
  return v;
}
