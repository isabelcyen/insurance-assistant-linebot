import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { ZodSchema } from 'zod';

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public fields?: Record<string, string>,
  ) {
    super(message);
  }
}

export const notFound = (what = '資料') => new ApiError(404, 'NOT_FOUND', `找不到${what}`);
export const conflict = (msg = '資料已被更新，請重新整理後再試') => new ApiError(409, 'VERSION_CONFLICT', msg);

export async function body<T>(c: Context, schema: ZodSchema<T>): Promise<T> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new ApiError(400, 'BAD_JSON', '請求內容不是合法的 JSON');
  }
  const r = schema.safeParse(raw);
  if (!r.success) {
    const fields: Record<string, string> = {};
    for (const i of r.error.issues) fields[i.path.join('.') || '_'] = i.message;
    throw new ApiError(422, 'VALIDATION_FAILED', '欄位驗證失敗', fields);
  }
  return r.data;
}

export function errorResponse(err: unknown, c: Context) {
  if (err instanceof ApiError) {
    return c.json({ error: { code: err.code, message: err.message, fields: err.fields } }, err.status as 400);
  }
  if (err instanceof HTTPException) return err.getResponse();
  const msg = err instanceof Error ? err.message : String(err);
  if (msg.includes('PROPOSAL_LIMIT')) return c.json({ error: { code: 'PROPOSAL_LIMIT', message: '每個案件最多 3 個方案' } }, 422);
  console.error('Unhandled error', err);
  return c.json({ error: { code: 'INTERNAL', message: '系統發生錯誤' } }, 500);
}

/** If-Match 版本號（樂觀鎖） */
export function ifMatch(c: Context): number | null {
  const v = c.req.header('if-match');
  if (!v) return null;
  const n = Number(v.replace(/"/g, ''));
  return Number.isInteger(n) ? n : null;
}
