import { Hono } from 'hono';
import { z } from 'zod';
import { svc, type AppEnv } from '../context';
import { all, first, insertStmt, parseJson, updateStmt } from '../lib/db';
import { body, notFound } from '../lib/http';
import { uuidv7 } from '../lib/id';
import { isDateStr, taipeiToday } from '../lib/time';
import { FieldCrypto } from '../lib/crypto';
import { getCustomerRow } from './customers';
import { createCase } from './casesService';

const dateStr = z.string().refine(isDateStr, '日期格式需為 YYYY-MM-DD');

export const policyInput = z.object({
  customer_id: z.string(),
  insured_customer_id: z.string().optional().nullable(),
  insured_name: z.string().max(50).optional().nullable(),
  line_of_business: z.enum(['life', 'health', 'accident', 'property', 'auto', 'travel', 'other']),
  product_type: z.string().max(60).optional().nullable(),
  auto_kind: z.enum(['compulsory', 'voluntary']).optional().nullable(),
  insurer: z.string().max(60).optional().nullable(),
  product_name: z.string().max(120).optional().nullable(),
  policy_no: z.string().max(60).optional().nullable(),
  effective_date: dateStr.optional().nullable(),
  expiry_date: dateStr.optional().nullable(),
  premium_end_date: dateStr.optional().nullable(),
  premium: z.number().int().nonnegative().optional().nullable(),
  payment_frequency: z.enum(['annual', 'semiannual', 'quarterly', 'monthly', 'single']).optional().nullable(),
  payment_method: z.string().max(30).optional().nullable(),
  status: z.enum(['active', 'lapsed', 'terminated', 'matured', 'surrendered']).optional(),
  vehicle: z
    .object({
      plate: z.string().max(12).optional().nullable(),
      make: z.string().max(40).optional().nullable(),
      model: z.string().max(60).optional().nullable(),
      manufactured: z.string().regex(/^\d{4}-\d{2}$/, '出廠年月格式需為 YYYY-MM').optional().nullable(),
    })
    .optional(),
  previous_year: z
    .object({
      premium: z.number().int().nonnegative().optional().nullable(),
      claim_count: z.number().int().nonnegative().optional().nullable(),
      claim_amount: z.number().int().nonnegative().optional().nullable(),
      note: z.string().max(200).optional().nullable(),
    })
    .optional(),
  beneficiaries: z.array(z.object({ name: z.string(), relation: z.string().optional(), share: z.number().optional() })).optional(),
  note: z.string().max(2000).optional().nullable(),
  coverages: z
    .array(z.object({ category: z.string(), item_name: z.string(), sum_insured: z.number().int().optional().nullable(), unit: z.string().optional().nullable(), is_rider: z.boolean().optional() }))
    .optional(),
  auto_create_renewal: z.boolean().optional(),
  renewal_template_code: z.string().optional(),
});
export type PolicyInput = z.infer<typeof policyInput>;

async function policyColumns(fc: FieldCrypto, p: Partial<PolicyInput>): Promise<Record<string, unknown>> {
  const c: Record<string, unknown> = {};
  const direct = ['customer_id', 'insured_customer_id', 'insured_name', 'line_of_business', 'product_type', 'auto_kind', 'insurer', 'product_name', 'effective_date', 'expiry_date', 'premium_end_date', 'premium', 'payment_frequency', 'payment_method', 'status', 'note'] as const;
  for (const k of direct) if (p[k] !== undefined) c[k] = p[k];
  if (p.policy_no !== undefined) {
    c.policy_no_enc = await fc.encrypt(p.policy_no);
    c.policy_no_bidx = await fc.blindIndex('policy_no', p.policy_no);
  }
  if (p.vehicle) {
    if (p.vehicle.plate !== undefined) {
      c.plate_enc = await fc.encrypt(p.vehicle.plate ? p.vehicle.plate.toUpperCase() : null);
      c.plate_bidx = await fc.blindIndex('plate', p.vehicle.plate);
      c.group_key = c.plate_bidx;
    }
    if (p.vehicle.make !== undefined) c.vehicle_make = p.vehicle.make;
    if (p.vehicle.model !== undefined) c.vehicle_model = p.vehicle.model;
    if (p.vehicle.manufactured !== undefined) c.vehicle_manufactured = p.vehicle.manufactured;
  }
  if (p.previous_year) {
    if (p.previous_year.premium !== undefined) c.previous_year_premium = p.previous_year.premium;
    c.previous_year_claims = { count: p.previous_year.claim_count ?? 0, amount: p.previous_year.claim_amount ?? 0, note: p.previous_year.note ?? null };
  }
  if (p.beneficiaries !== undefined) c.beneficiaries_enc = await fc.encryptJson(p.beneficiaries);
  return c;
}

export interface PolicyRow {
  id: string;
  customer_id: string;
  insured_customer_id: string | null;
  insured_name: string | null;
  line_of_business: string;
  product_type: string | null;
  auto_kind: string | null;
  insurer: string | null;
  product_name: string | null;
  policy_no_enc: string | null;
  effective_date: string | null;
  expiry_date: string | null;
  premium_end_date: string | null;
  premium: number | null;
  payment_frequency: string | null;
  payment_method: string | null;
  status: string;
  plate_enc: string | null;
  vehicle_make: string | null;
  vehicle_model: string | null;
  vehicle_manufactured: string | null;
  previous_year_premium: number | null;
  previous_year_claims: string;
  beneficiaries_enc: string | null;
  group_key: string | null;
  note: string | null;
  created_at: string;
  updated_at: string;
}

export async function serializePolicy(fc: FieldCrypto, r: PolicyRow) {
  const claims = parseJson<{ count?: number; amount?: number; note?: string | null }>(r.previous_year_claims, {});
  return {
    id: r.id,
    customer_id: r.customer_id,
    insured_customer_id: r.insured_customer_id,
    insured_name: r.insured_name,
    line_of_business: r.line_of_business,
    product_type: r.product_type,
    auto_kind: r.auto_kind,
    insurer: r.insurer,
    product_name: r.product_name,
    policy_no: await fc.decrypt(r.policy_no_enc),
    effective_date: r.effective_date,
    expiry_date: r.expiry_date,
    premium_end_date: r.premium_end_date,
    premium: r.premium,
    payment_frequency: r.payment_frequency,
    payment_method: r.payment_method,
    status: r.status,
    vehicle: { plate: await fc.decrypt(r.plate_enc), make: r.vehicle_make, model: r.vehicle_model, manufactured: r.vehicle_manufactured },
    previous_year: { premium: r.previous_year_premium, claim_count: claims.count ?? 0, claim_amount: claims.amount ?? 0, note: claims.note ?? null },
    beneficiaries: await fc.decryptJson(r.beneficiaries_enc),
    group_key: r.group_key,
    note: r.note,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

const LOB_LABEL: Record<string, string> = { life: '壽險', health: '健康險', accident: '意外險', property: '產險', auto: '車險', travel: '旅平險', other: '保險' };

/** 建立保單；需要時同時建立續保案件與提醒（預設：產險／車險 30、15、10、5、3 天） */
export async function createPolicy(db: D1Database, fc: FieldCrypto, agentId: string, input: PolicyInput, now: Date, createdVia: 'admin' | 'import' | 'liff' = 'admin') {
  const customer = await getCustomerRow(db, agentId, input.customer_id);
  const id = uuidv7();
  const ts = now.toISOString();
  const stmts = [insertStmt(db, 'policy', { id, agent_id: agentId, ...(await policyColumns(fc, input)), created_at: ts, updated_at: ts })];
  for (const cv of input.coverages ?? []) {
    stmts.push(insertStmt(db, 'policy_coverage', { id: uuidv7(), policy_id: id, category: cv.category, item_name: cv.item_name, sum_insured: cv.sum_insured ?? null, unit: cv.unit ?? null, is_rider: cv.is_rider ? 1 : 0 }));
  }
  await db.batch(stmts);

  let renewalCaseId: string | null = null;
  let reminders: string[] = [];
  if (input.auto_create_renewal && input.expiry_date && input.expiry_date >= taipeiToday(now)) {
    const isPnC = input.line_of_business === 'auto' || input.line_of_business === 'property';
    const kind = input.auto_kind === 'compulsory' ? '強制險' : input.auto_kind === 'voluntary' ? '任意險' : '';
    const productLabel = input.product_type || `${LOB_LABEL[input.line_of_business]}${kind}`;
    const res = await createCase(db, fc, agentId, now, {
      case_type: 'renewal',
      customer_id: customer.id,
      policy_id: id,
      title: `${customer.name} ${productLabel} 續保 ${input.expiry_date.slice(0, 4)}`,
      detail: { expiry_date: input.expiry_date, product_type: productLabel },
      reminders: [{ template_code: input.renewal_template_code ?? (isPnC ? 'auto_renewal' : 'life_1y_renewal'), source_date: input.expiry_date }],
      created_via: createdVia,
    });
    renewalCaseId = res.id;
    reminders = res.reminderDates;
  }
  return { id, renewalCaseId, reminders };
}

export const policies = new Hono<AppEnv>();

policies.get('/', async (c) => {
  const { db, fc, agentId, now } = svc(c);
  const where = ['p.agent_id = ?', 'p.deleted_at IS NULL'];
  const params: unknown[] = [agentId];
  const within = c.req.query('expiring_within');
  if (within) {
    const today = taipeiToday(now);
    where.push('p.expiry_date >= ? AND p.expiry_date <= date(?, ?)');
    params.push(today, today, `+${Number(within)} days`);
  }
  const lob = c.req.query('line');
  if (lob) {
    where.push('p.line_of_business = ?');
    params.push(lob);
  }
  const plate = c.req.query('plate');
  if (plate) {
    where.push('p.plate_bidx = ?');
    params.push(await fc.blindIndex('plate', plate));
  }
  const customerId = c.req.query('customer_id');
  if (customerId) {
    where.push('p.customer_id = ?');
    params.push(customerId);
  }
  const rows = await all<PolicyRow & { customer_name: string }>(
    db,
    `SELECT p.*, cu.name AS customer_name FROM policy p JOIN customer cu ON cu.id = p.customer_id WHERE ${where.join(' AND ')} ORDER BY p.expiry_date LIMIT 500`,
    ...params,
  );
  const items = await Promise.all(rows.map(async (r) => ({ ...(await serializePolicy(fc, r)), customer_name: r.customer_name })));
  return c.json({ items });
});

policies.post('/', async (c) => {
  const { db, fc, agentId, now } = svc(c);
  const input = await body(c, policyInput);
  const res = await createPolicy(db, fc, agentId, input, now);
  return c.json({ id: res.id, renewal_case_id: res.renewalCaseId, reminders: res.reminders }, 201);
});

async function getPolicyRow(db: D1Database, agentId: string, id: string) {
  const r = await first<PolicyRow>(db, `SELECT * FROM policy WHERE id = ? AND agent_id = ? AND deleted_at IS NULL`, id, agentId);
  if (!r) throw notFound('保單');
  return r;
}

policies.get('/:id', async (c) => {
  const { db, fc, agentId } = svc(c);
  const r = await getPolicyRow(db, agentId, c.req.param('id'));
  const coverages = await all(db, `SELECT * FROM policy_coverage WHERE policy_id = ?`, r.id);
  const services = await all(db, `SELECT * FROM policy_service_record WHERE policy_id = ? ORDER BY service_date DESC`, r.id);
  const claims = await all(
    db,
    `SELECT c.id, c.title, c.status, c.detail, c.created_at FROM cases c WHERE c.policy_id = ? AND c.case_type = 'claim' ORDER BY c.created_at DESC`,
    r.id,
  );
  return c.json({ ...(await serializePolicy(fc, r)), coverages, service_records: services, claims });
});

policies.patch('/:id', async (c) => {
  const { db, fc, agentId, now } = svc(c);
  const r = await getPolicyRow(db, agentId, c.req.param('id'));
  const input = await body(c, policyInput.partial().omit({ coverages: true, auto_create_renewal: true, renewal_template_code: true }));
  const stmt = updateStmt(db, 'policy', r.id, { ...(await policyColumns(fc, input)), updated_at: now.toISOString() });
  if (stmt) await stmt.run();
  return c.json({ ok: true });
});

policies.delete('/:id', async (c) => {
  const { db, agentId, now } = svc(c);
  const r = await getPolicyRow(db, agentId, c.req.param('id'));
  await updateStmt(db, 'policy', r.id, { deleted_at: now.toISOString() })!.run();
  return c.json({ ok: true });
});

const serviceInput = z.object({
  service_date: dateStr,
  service_type: z.string().min(1).max(40),
  content: z.string().max(2000).optional().nullable(),
  status: z.enum(['pending', 'processing', 'done', 'cancelled']).optional(),
});

policies.get('/:id/service-records', async (c) => {
  const { db, agentId } = svc(c);
  const r = await getPolicyRow(db, agentId, c.req.param('id'));
  return c.json({ items: await all(db, `SELECT * FROM policy_service_record WHERE policy_id = ? ORDER BY service_date DESC`, r.id) });
});

policies.post('/:id/service-records', async (c) => {
  const { db, agentId, now } = svc(c);
  const r = await getPolicyRow(db, agentId, c.req.param('id'));
  const input = await body(c, serviceInput);
  const id = uuidv7();
  await insertStmt(db, 'policy_service_record', { id, policy_id: r.id, ...input, created_at: now.toISOString() }).run();
  return c.json({ id }, 201);
});
