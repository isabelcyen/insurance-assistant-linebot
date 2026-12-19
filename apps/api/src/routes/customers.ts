import { Hono } from 'hono';
import { z } from 'zod';
import { audit, svc, type AppEnv } from '../context';
import { all, first, insertStmt, parseJson, updateStmt } from '../lib/db';
import { ApiError, body, notFound } from '../lib/http';
import { uuidv7 } from '../lib/id';
import { ageOn, insuranceAgeOn, isDateStr, taipeiToday } from '../lib/time';
import { FieldCrypto, maskMobile } from '../lib/crypto';

const dateStr = z.string().refine(isDateStr, '日期格式需為 YYYY-MM-DD');

export const customerInput = z.object({
  name: z.string().trim().min(1, '請輸入客戶姓名').max(50),
  mobile: z.string().trim().max(20).optional().nullable(),
  phone: z.string().trim().max(30).optional().nullable(),
  email: z.string().trim().email().max(120).optional().nullable().or(z.literal('')),
  address: z.string().trim().max(200).optional().nullable(),
  national_id: z.string().trim().regex(/^[A-Z][0-9A-Z]\d{8}$/i, '身分證／居留證號格式不正確').optional().nullable().or(z.literal('')),
  birthday: dateStr.optional().nullable(),
  gender: z.enum(['M', 'F', 'O']).optional().nullable(),
  source: z.string().max(50).optional().nullable(),
  tags: z.array(z.string().max(30)).max(20).optional(),
  note: z.string().max(2000).optional().nullable(),
  marketing_opt_out: z.boolean().optional(),
});
export type CustomerInput = z.infer<typeof customerInput>;

export interface CustomerRow {
  id: string;
  agent_id: string;
  name: string;
  kind?: string;
  gender: string | null;
  birthday: string | null;
  national_id_enc: string | null;
  mobile_enc: string | null;
  phone_enc: string | null;
  email_enc: string | null;
  address_enc: string | null;
  source: string | null;
  tags: string;
  note: string | null;
  marketing_opt_out: number;
  created_at: string;
  updated_at: string;
}

/** 加密欄位轉換（新增與更新共用） */
export async function customerColumns(fc: FieldCrypto, input: Partial<CustomerInput>): Promise<Record<string, unknown>> {
  const cols: Record<string, unknown> = {};
  if (input.name !== undefined) cols.name = input.name;
  if (input.gender !== undefined) cols.gender = input.gender;
  if (input.birthday !== undefined) cols.birthday = input.birthday;
  if (input.source !== undefined) cols.source = input.source;
  if (input.tags !== undefined) cols.tags = input.tags;
  if (input.note !== undefined) cols.note = input.note;
  if (input.marketing_opt_out !== undefined) cols.marketing_opt_out = input.marketing_opt_out;
  if (input.mobile !== undefined) {
    cols.mobile_enc = await fc.encrypt(input.mobile);
    cols.mobile_bidx = await fc.blindIndex('mobile', input.mobile);
    cols.mobile_last4_bidx = await fc.blindIndex('mobile4', input.mobile);
  }
  if (input.phone !== undefined) cols.phone_enc = await fc.encrypt(input.phone);
  if (input.email !== undefined) cols.email_enc = await fc.encrypt(input.email || null);
  if (input.address !== undefined) cols.address_enc = await fc.encrypt(input.address);
  if (input.national_id !== undefined) {
    cols.national_id_enc = await fc.encrypt(input.national_id ? input.national_id.toUpperCase() : null);
    cols.national_id_bidx = await fc.blindIndex('national_id', input.national_id || null);
  }
  return cols;
}

export async function serializeCustomer(fc: FieldCrypto, r: CustomerRow, today: string, reveal: Set<string>) {
  const mobile = await fc.decrypt(r.mobile_enc);
  const nid = await fc.decrypt(r.national_id_enc);
  const addr = await fc.decrypt(r.address_enc);
  return {
    id: r.id,
    name: r.name,
    kind: r.kind ?? 'person',
    gender: r.gender,
    birthday: r.birthday,
    age: r.birthday ? ageOn(r.birthday, today) : null,
    insurance_age: r.birthday ? insuranceAgeOn(r.birthday, today) : null,
    mobile, // 業務員需要撥打，手機完整回傳
    mobile_masked: maskMobile(mobile),
    phone: await fc.decrypt(r.phone_enc),
    email: await fc.decrypt(r.email_enc),
    address: reveal.has('address') ? addr : addr ? `${addr.slice(0, 6)}…` : null,
    national_id: reveal.has('national_id') ? nid : nid ? `${nid.slice(0, 2)}******${nid.slice(-2)}` : null,
    source: r.source,
    tags: parseJson<string[]>(r.tags, []),
    note: r.note,
    marketing_opt_out: !!r.marketing_opt_out,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

export async function createCustomer(db: D1Database, fc: FieldCrypto, agentId: string, input: CustomerInput, now: Date): Promise<string> {
  const id = uuidv7();
  const ts = now.toISOString();
  await insertStmt(db, 'customer', { id, agent_id: agentId, ...(await customerColumns(fc, input)), created_at: ts, updated_at: ts }).run();
  return id;
}

export async function getCustomerRow(db: D1Database, agentId: string, id: string): Promise<CustomerRow> {
  const r = await first<CustomerRow>(db, `SELECT * FROM customer WHERE id = ? AND agent_id = ? AND deleted_at IS NULL`, id, agentId);
  if (!r) throw notFound('客戶');
  return r;
}

/** 搜尋：數字 4 碼以上視為手機（完整或末 4 碼）；其他以姓名模糊比對 */
export async function searchCustomers(db: D1Database, fc: FieldCrypto, agentId: string, q: string, limit = 30): Promise<CustomerRow[]> {
  const t = q.trim();
  if (!t) return all<CustomerRow>(db, `SELECT * FROM customer WHERE agent_id = ? AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT ?`, agentId, limit);
  const digits = t.replace(/\D/g, '');
  if (digits.length >= 4 && digits.length === t.replace(/[\s\-]/g, '').length) {
    const full = await fc.blindIndex('mobile', t);
    const last4 = await fc.blindIndex('mobile4', t);
    return all<CustomerRow>(
      db,
      `SELECT * FROM customer WHERE agent_id = ? AND deleted_at IS NULL AND (mobile_bidx = ? OR mobile_last4_bidx = ?) LIMIT ?`,
      agentId,
      full,
      last4,
      limit,
    );
  }
  // 車牌搜尋（含英數與連字號）
  if (/^[A-Za-z0-9\-]{4,10}$/.test(t)) {
    const plate = await fc.blindIndex('plate', t);
    const byPlate = await all<CustomerRow>(
      db,
      `SELECT DISTINCT cu.* FROM customer cu JOIN policy p ON p.customer_id = cu.id WHERE cu.agent_id = ? AND cu.deleted_at IS NULL AND p.plate_bidx = ? LIMIT ?`,
      agentId,
      plate,
      limit,
    );
    if (byPlate.length) return byPlate;
  }
  const like = `%${t.replace(/[%_]/g, '')}%`;
  return all<CustomerRow>(db, `SELECT * FROM customer WHERE agent_id = ? AND deleted_at IS NULL AND name LIKE ? ORDER BY updated_at DESC LIMIT ?`, agentId, like, limit);
}

export const customers = new Hono<AppEnv>();

customers.get('/', async (c) => {
  const { db, fc, agentId, now } = svc(c);
  const rows = await searchCustomers(db, fc, agentId, c.req.query('q') ?? '', Math.min(Number(c.req.query('limit') ?? 30), 100));
  const today = taipeiToday(now);
  return c.json({ items: await Promise.all(rows.map((r) => serializeCustomer(fc, r, today, new Set()))) });
});

customers.post('/', async (c) => {
  const { db, fc, agentId, now } = svc(c);
  const input = await body(c, customerInput);
  const id = await createCustomer(db, fc, agentId, input, now);
  return c.json({ id }, 201);
});

customers.get('/:id', async (c) => {
  const { db, fc, agentId, now } = svc(c);
  const r = await getCustomerRow(db, agentId, c.req.param('id'));
  const reveal = new Set((c.req.query('reveal') ?? '').split(',').filter((x) => ['address', 'national_id'].includes(x)));
  if (reveal.size) {
    if (!c.get('mfa')) throw new ApiError(403, 'MFA_REQUIRED', '檢視完整個資需先通過二階段驗證');
    await audit(db, { agentId, actor: `agent:${agentId}`, action: 'read_sensitive', entity: 'customer', entityId: r.id, detail: [...reveal], ip: c.req.header('cf-connecting-ip'), now });
  }
  // 要保人或被保險人是這位客戶的保單
  const policies = await all<{ id: string; line_of_business: string; product_type: string | null; product_name: string | null; insurer: string | null; expiry_date: string | null; premium_end_date: string | null; premium: number | null; payment_frequency: string | null; status: string; role: string }>(
    db,
    `SELECT id, line_of_business, product_type, product_name, insurer, expiry_date, premium_end_date, premium, payment_frequency, status,
            CASE WHEN customer_id = ?1 THEN 'holder' ELSE 'insured' END AS role
       FROM policy WHERE (customer_id = ?1 OR insured_customer_id = ?1) AND deleted_at IS NULL ORDER BY status, expiry_date, effective_date`,
    r.id,
  );
  // 親屬與關係人（雙向）
  const relations = await all<{ id: string; customer_id: string; name: string; relation: string | null; direction: string }>(
    db,
    `SELECT cr.id, cu.id AS customer_id, cu.name, cr.relation, CASE WHEN cr.customer_id = ?1 THEN 'to' ELSE 'from' END AS direction
       FROM customer_relation cr
       JOIN customer cu ON cu.id = CASE WHEN cr.customer_id = ?1 THEN cr.related_customer_id ELSE cr.customer_id END
      WHERE (cr.customer_id = ?1 OR cr.related_customer_id = ?1) AND cu.deleted_at IS NULL`,
    r.id,
  );
  const cases = await all<{ id: string; case_type: string; status: string; title: string; is_closed: number; last_activity_at: string }>(
    db,
    `SELECT id, case_type, status, title, is_closed, last_activity_at FROM cases WHERE customer_id = ? ORDER BY is_closed, last_activity_at DESC`,
    r.id,
  );
  return c.json({ ...(await serializeCustomer(fc, r, taipeiToday(now), reveal)), policies, cases, relations });
});

customers.patch('/:id', async (c) => {
  const { db, fc, agentId, now } = svc(c);
  const r = await getCustomerRow(db, agentId, c.req.param('id'));
  const input = await body(c, customerInput.partial());
  const stmt = updateStmt(db, 'customer', r.id, { ...(await customerColumns(fc, input)), updated_at: now.toISOString() });
  if (stmt) await stmt.run();
  return c.json({ ok: true });
});

customers.delete('/:id', async (c) => {
  const { db, agentId, now } = svc(c);
  const r = await getCustomerRow(db, agentId, c.req.param('id'));
  await updateStmt(db, 'customer', r.id, { deleted_at: now.toISOString() })!.run();
  return c.json({ ok: true });
});

/** 保障總覽：依保障類別加總有效保單的保額 */
customers.get('/:id/coverage-summary', async (c) => {
  const { db, agentId } = svc(c);
  const r = await getCustomerRow(db, agentId, c.req.param('id'));
  const rows = await all<{ category: string; unit: string | null; total: number }>(
    db,
    `SELECT pc.category, pc.unit, SUM(pc.sum_insured) AS total
       FROM policy_coverage pc JOIN policy p ON p.id = pc.policy_id
      WHERE COALESCE(pc.insured_customer_id, p.insured_customer_id, p.customer_id) = ?
        AND p.status = 'active' AND p.deleted_at IS NULL AND pc.status = 'active'
      GROUP BY pc.category, pc.unit`,
    r.id,
  );
  return c.json({ items: rows });
});

/** 個資匯出（需二階段驗證） */
customers.get('/:id/export', async (c) => {
  const { db, fc, agentId, now } = svc(c);
  if (!c.get('mfa')) throw new ApiError(403, 'MFA_REQUIRED', '匯出個資需先通過二階段驗證');
  const r = await getCustomerRow(db, agentId, c.req.param('id'));
  const customer = await serializeCustomer(fc, r, taipeiToday(now), new Set(['address', 'national_id']));
  const policies = await all(db, `SELECT * FROM policy WHERE customer_id = ?`, r.id);
  const cases = await all<{ id: string }>(db, `SELECT * FROM cases WHERE customer_id = ?`, r.id);
  const interactions = [];
  for (const cs of cases) {
    const rows = await all<{ id: string; occurred_at: string; content_enc: string | null }>(db, `SELECT id, occurred_at, content_enc FROM interaction WHERE case_id = ?`, cs.id);
    for (const i of rows) interactions.push({ id: i.id, case_id: cs.id, occurred_at: i.occurred_at, content: await fc.decrypt(i.content_enc) });
  }
  await audit(db, { agentId, actor: `agent:${agentId}`, action: 'export', entity: 'customer', entityId: r.id, ip: c.req.header('cf-connecting-ip'), now });
  return c.json({ exported_at: now.toISOString(), customer, policies, cases, interactions });
});
