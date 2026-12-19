/**
 * 保單 PDF 匯入（規格：匯入中心討論稿 v0.3）
 * PDF 在瀏覽器內解析，這裡只收整理好的欄位：
 *   POST /imports/pdf/preview  比對既有客戶與保單，回傳每筆會「新增／更新」
 *   POST /imports/pdf/commit   寫入（前端分批呼叫，同一個 batch_id）
 *   GET  /imports/batches      最近的匯入批次
 *   POST /imports/batches/:id/undo  7 天內整批復原
 */
import { Hono } from 'hono';
import { z } from 'zod';
import { audit, svc, type AppEnv } from '../context';
import type { FieldCrypto } from '../lib/crypto';
import { maskMobile } from '../lib/crypto';
import { all, first, insertStmt, parseJson, run, updateStmt } from '../lib/db';
import { ApiError, body, notFound } from '../lib/http';
import { uuidv7 } from '../lib/id';
import { diffDays, isDateStr, taipeiToday } from '../lib/time';
import { createPolicy } from './policies';

const dateStr = z.string().refine(isDateStr, '日期格式需為 YYYY-MM-DD');
const opt = <T extends z.ZodTypeAny>(t: T) => t.optional().nullable();

const personSchema = z.object({
  ref: z.string().max(20),
  kind: z.enum(['person', 'company']),
  name: z.string().trim().min(1).max(80),
  national_id: opt(z.string().trim().max(20)),
  birthday: opt(dateStr),
  gender: opt(z.enum(['M', 'F'])),
  mobile: opt(z.string().trim().max(20)),
  phone: opt(z.string().trim().max(30)),
  email: opt(z.string().trim().max(120)),
  address: opt(z.string().trim().max(200)),
});

const coverageSchema = z.object({
  code: opt(z.string().max(20)),
  item_name: z.string().min(1).max(200),
  category: z.string().max(20),
  sum_insured: opt(z.number().int()),
  unit: opt(z.string().max(10)),
  deductible: opt(z.string().max(30)),
  premium: opt(z.number().int()),
  is_rider: z.boolean().optional(),
  insured_ref: opt(z.string().max(20)),
  effective_date: opt(dateStr),
  payment_term: opt(z.string().max(20)),
  premium_type: opt(z.string().max(10)),
});

const policySchema = z.object({
  ref: z.string().max(20),
  insurer: z.string().max(60),
  policy_no: opt(z.string().trim().max(60)),
  line_of_business: z.enum(['life', 'health', 'accident', 'property', 'auto', 'travel', 'other']),
  product_type: z.string().max(60),
  auto_kind: opt(z.enum(['compulsory', 'voluntary'])),
  product_name: opt(z.string().max(120)),
  policyholder_ref: z.string().max(20),
  insured_ref: z.string().max(20),
  effective_date: opt(dateStr),
  expiry_date: opt(dateStr),
  premium: opt(z.number().int().nonnegative()),
  premium_end_date: opt(dateStr),
  payment_frequency: opt(z.enum(['annual', 'semiannual', 'quarterly', 'monthly', 'single'])),
  payer_name: opt(z.string().trim().max(80)),
  beneficiaries: opt(z.array(z.object({ name: z.string().max(80), relation: opt(z.string().max(20)), share: opt(z.string().max(20)) })).max(20)),
  payment_method: opt(z.string().max(30)),
  status_text: opt(z.string().max(20)),
  plate: opt(z.string().max(12)),
  property_address: opt(z.string().max(200)),
  coverages: z.array(coverageSchema).max(100),
  transaction_date: opt(dateStr),
  warnings: z.array(z.string().max(200)).max(20),
});

const payloadSchema = z.object({
  source: z.enum(['fubon_pc', 'insure80', 'fubon_life']),
  files: z.array(z.object({ name: z.string().max(200), kind: z.string().max(40), count: z.number().int() })).max(2000),
  people: z.array(personSchema).max(3000),
  policies: z.array(policySchema).max(3000),
  /** 人員關係：to 是 from 的「relation」（例如：父親） */
  relations: z.array(z.object({ from_ref: z.string().max(20), to_ref: z.string().max(20), relation: opt(z.string().trim().max(20)) })).max(3000).default([]),
  warnings: z.array(z.string().max(300)).max(500),
});
type Payload = z.infer<typeof payloadSchema>;
type Person = z.infer<typeof personSchema>;
type Pol = z.infer<typeof policySchema>;

const INSURER_LABEL: Record<Payload['source'], string> = { fubon_pc: '富邦產險', insure80: 'insure80', fubon_life: '富邦人壽' };

// ---------- 比對 ----------

interface CustRow {
  id: string;
  name: string;
  kind: string | null;
  birthday: string | null;
  gender: string | null;
  national_id_bidx: string | null;
  mobile_bidx: string | null;
  mobile_enc: string | null;
  phone_enc: string | null;
  email_enc: string | null;
  address_enc: string | null;
  national_id_enc: string | null;
}
interface PolRow {
  id: string;
  customer_id: string;
  insured_customer_id: string | null;
  policy_no_bidx: string | null;
  insured_id_bidx: string | null;
  insurer: string | null;
  product_type: string | null;
  effective_date: string | null;
  expiry_date: string | null;
  premium: number | null;
  plate_bidx: string | null;
}

interface Index {
  customers: CustRow[];
  policies: PolRow[];
}

async function loadIndex(db: D1Database, agentId: string): Promise<Index> {
  const [customers, policies] = await Promise.all([
    all<CustRow>(
      db,
      `SELECT id, name, kind, birthday, gender, national_id_bidx, mobile_bidx, mobile_enc, phone_enc, email_enc, address_enc, national_id_enc
         FROM customer WHERE agent_id = ? AND deleted_at IS NULL`,
      agentId,
    ),
    all<PolRow>(
      db,
      `SELECT id, customer_id, insured_customer_id, policy_no_bidx, insured_id_bidx, insurer, product_type, effective_date, expiry_date, premium, plate_bidx
         FROM policy WHERE agent_id = ? AND deleted_at IS NULL`,
      agentId,
    ),
  ]);
  return { customers, policies };
}

export interface PersonMatch {
  ref: string;
  status: 'matched' | 'new' | 'ambiguous';
  customer_id: string | null;
  customer_name: string | null;
  by: 'national_id' | 'name_birthday' | 'name_mobile' | 'decision' | null;
  candidates: { id: string; name: string; birthday: string | null; mobile_masked: string | null }[];
}

async function matchPerson(fc: FieldCrypto, idx: Index, p: Person): Promise<PersonMatch> {
  const base = { ref: p.ref, candidates: [] as PersonMatch['candidates'] };
  const nidBidx = await fc.blindIndex('national_id', p.national_id ?? null);
  if (nidBidx) {
    const hit = idx.customers.find((c) => c.national_id_bidx === nidBidx);
    if (hit) return { ...base, status: 'matched', customer_id: hit.id, customer_name: hit.name, by: 'national_id' };
  }
  const same = idx.customers.filter((c) => c.name === p.name);
  if (!same.length) return { ...base, status: 'new', customer_id: null, customer_name: null, by: null };
  if (p.birthday) {
    const hit = same.filter((c) => c.birthday === p.birthday);
    if (hit.length === 1) return { ...base, status: 'matched', customer_id: hit[0].id, customer_name: hit[0].name, by: 'name_birthday' };
  }
  const mBidx = await fc.blindIndex('mobile', p.mobile ?? null);
  if (mBidx) {
    const hit = same.filter((c) => c.mobile_bidx === mBidx);
    if (hit.length === 1) return { ...base, status: 'matched', customer_id: hit[0].id, customer_name: hit[0].name, by: 'name_mobile' };
  }
  // 同名者若都已有別的身分證號，或生日明確不同，就是不同人
  const possible = same.filter((c) => !(nidBidx && c.national_id_bidx && c.national_id_bidx !== nidBidx) && !(p.birthday && c.birthday && c.birthday !== p.birthday));
  if (!possible.length) return { ...base, status: 'new', customer_id: null, customer_name: null, by: null };
  const candidates = await Promise.all(
    possible.slice(0, 5).map(async (c) => ({ id: c.id, name: c.name, birthday: c.birthday, mobile_masked: maskMobile(await fc.decrypt(c.mobile_enc)) })),
  );
  return { ref: p.ref, status: 'ambiguous', customer_id: null, customer_name: null, by: null, candidates };
}

function statusOf(p: Pol, today: string): 'active' | 'terminated' | 'matured' | 'lapsed' {
  if (p.status_text && /停效/.test(p.status_text)) return 'lapsed';
  if (p.status_text && /失效|終止|註銷|解約|退保|取消|停效/.test(p.status_text)) return 'terminated';
  if (p.expiry_date && p.expiry_date < today) return 'matured';
  return 'active';
}

function termDays(p: Pol): number | null {
  return p.effective_date && p.expiry_date ? diffDays(p.effective_date, p.expiry_date) : null;
}

/** 是否建立續保案件：生效中、未到期、保期約一年以上（旅平險等短期不建） */
function needsRenewal(p: Pol, today: string): boolean {
  const t = termDays(p);
  return statusOf(p, today) === 'active' && p.line_of_business !== 'travel' && !!p.expiry_date && p.expiry_date >= today && t !== null && t >= 300;
}

async function matchPolicy(fc: FieldCrypto, idx: Index, p: Pol, insuredIdBidx: string | null, used: Set<string>): Promise<PolRow | null> {
  const noBidx = await fc.blindIndex('policy_no', p.policy_no ?? null);
  if (noBidx) {
    const hit = idx.policies.find((x) => x.policy_no_bidx === noBidx && !used.has(x.id));
    if (hit) return hit;
  }
  if (!insuredIdBidx) return null;
  const plateBidx = await fc.blindIndex('plate', p.plate ?? null);
  return (
    idx.policies.find(
      (x) =>
        !used.has(x.id) &&
        x.insured_id_bidx === insuredIdBidx &&
        x.insurer === p.insurer &&
        x.effective_date === (p.effective_date ?? null) &&
        x.expiry_date === (p.expiry_date ?? null) &&
        (x.premium ?? null) === (p.premium ?? null) &&
        (!x.plate_bidx || !plateBidx || x.plate_bidx === plateBidx) &&
        // 已有保單號碼的舊資料，必須號碼相同才算同一張
        (!x.policy_no_bidx || !noBidx || x.policy_no_bidx === noBidx) &&
        (x.product_type === p.product_type || !!noBidx),
    ) ?? null
  );
}

// ---------- 預覽 ----------

export const policyImport = new Hono<AppEnv>();

policyImport.post('/pdf/preview', async (c) => {
  const { db, fc, agentId, now } = svc(c);
  const payload = await body(c, payloadSchema);
  const today = taipeiToday(now);
  const idx = await loadIndex(db, agentId);
  const people = await Promise.all(payload.people.map((p) => matchPerson(fc, idx, p)));
  const byRef = new Map(payload.people.map((p) => [p.ref, p]));
  const used = new Set<string>();
  const policies = [];
  for (const p of payload.policies) {
    const insured = byRef.get(p.insured_ref);
    const hit = await matchPolicy(fc, idx, p, await fc.blindIndex('national_id', insured?.national_id ?? null), used);
    if (hit) used.add(hit.id);
    const st = statusOf(p, today);
    const w = [...p.warnings];
    if (st === 'matured' && p.expiry_date && diffDays(p.expiry_date, today) <= 30) w.push(`已於 ${p.expiry_date} 到期，請確認是否已續保`);
    policies.push({ ref: p.ref, action: hit ? 'update' : 'create', policy_id: hit?.id ?? null, status: st, renewal: !hit && needsRenewal(p, today), warnings: w });
  }
  const counts = {
    people_new: people.filter((x) => x.status === 'new').length,
    people_matched: people.filter((x) => x.status === 'matched').length,
    people_ambiguous: people.filter((x) => x.status === 'ambiguous').length,
    policies_create: policies.filter((x) => x.action === 'create').length,
    policies_update: policies.filter((x) => x.action === 'update').length,
    renewals: policies.filter((x) => x.renewal).length,
    warnings: policies.filter((x) => x.warnings.length).length,
  };
  return c.json({ counts, people, policies });
});

// ---------- 寫入 ----------

const commitSchema = z.object({
  batch_id: z.string().max(40).optional().nullable(),
  payload: payloadSchema,
  /** 人員對應：customer id 或 'new'；分批時前一批回傳的對應也放這裡 */
  decisions: z.record(z.string().max(40)).default({}),
  skip: z.array(z.string().max(20)).max(3000).default([]),
});

interface ItemRec {
  entity: 'customer' | 'policy' | 'case' | 'relation';
  entity_id: string;
  action: 'create' | 'update';
  before?: unknown;
}

policyImport.post('/pdf/commit', async (c) => {
  const { db, fc, agentId, now } = svc(c);
  const input = await body(c, commitSchema);
  const { payload } = input;
  const ts = now.toISOString();
  const today = taipeiToday(now);

  let batchId = input.batch_id ?? null;
  let seqStart = 0;
  if (batchId) {
    const b = await first<{ status: string }>(db, `SELECT status FROM import_batch WHERE id = ? AND agent_id = ?`, batchId, agentId);
    if (!b) throw notFound('匯入批次');
    if (b.status !== 'committed') throw new ApiError(409, 'BATCH_UNDONE', '此批次已復原，請重新匯入');
    seqStart = (await first<{ n: number }>(db, `SELECT COALESCE(MAX(seq), 0) AS n FROM import_batch_item WHERE batch_id = ?`, batchId))?.n ?? 0;
  } else {
    batchId = uuidv7();
    await insertStmt(db, 'import_batch', {
      id: batchId,
      agent_id: agentId,
      source: payload.source,
      status: 'committed',
      summary: {},
      files: payload.files.map((f) => ({ name: f.name, kind: f.kind, count: f.count })),
      created_at: ts,
    }).run();
  }

  const items: ItemRec[] = [];
  const idx = await loadIndex(db, agentId);
  const skip = new Set(input.skip ?? []);
  const policies = payload.policies.filter((p) => !skip.has(p.ref));
  const neededRefs = new Set([
    ...policies.flatMap((p) => [p.policyholder_ref, p.insured_ref, ...p.coverages.map((cv) => cv.insured_ref).filter((r): r is string => !!r)]),
    ...(payload.relations ?? []).flatMap((r) => [r.from_ref, r.to_ref]),
  ]);
  const counts = { customers_created: 0, customers_updated: 0, policies_created: 0, policies_updated: 0, renewal_cases: 0, relations: 0, skipped: payload.policies.length - policies.length };

  // 1) 人員 → 客戶
  const peopleMap: Record<string, string> = {};
  const nidOf = new Map<string, string | null>();
  for (const p of payload.people) {
    if (!neededRefs.has(p.ref)) continue;
    const nid = p.national_id ? p.national_id.toUpperCase() : null;
    nidOf.set(p.ref, nid);
    const decision = (input.decisions ?? {})[p.ref];
    let customerId: string | null = null;
    if (decision && decision !== 'new') {
      if (!idx.customers.some((x) => x.id === decision)) throw new ApiError(422, 'VALIDATION_FAILED', `找不到指定的客戶（${p.name}）`);
      customerId = decision;
    } else if (!decision) {
      const m = await matchPerson(fc, idx, p);
      if (m.status === 'ambiguous') throw new ApiError(422, 'NEEDS_DECISION', `「${p.name}」有同名客戶，請先選擇要對應哪一位`);
      customerId = m.customer_id;
    }
    if (customerId) {
      const row = idx.customers.find((x) => x.id === customerId)!;
      const patch: Record<string, unknown> = {};
      const before: Record<string, unknown> = {};
      const fill = async (col: keyof CustRow, value: unknown, enc?: () => Promise<Record<string, unknown>>) => {
        if (value === null || value === undefined || value === '' || row[col]) return;
        if (enc) {
          const cols = await enc();
          for (const k of Object.keys(cols)) before[k] = (row as unknown as Record<string, unknown>)[k] ?? null;
          Object.assign(patch, cols);
        } else {
          before[col] = row[col] ?? null;
          patch[col] = value;
        }
      };
      await fill('birthday', p.birthday);
      await fill('gender', p.gender);
      await fill('mobile_enc', p.mobile, async () => ({ mobile_enc: await fc.encrypt(p.mobile!), mobile_bidx: await fc.blindIndex('mobile', p.mobile!), mobile_last4_bidx: await fc.blindIndex('mobile4', p.mobile!) }));
      await fill('phone_enc', p.phone, async () => ({ phone_enc: await fc.encrypt(p.phone!) }));
      await fill('email_enc', p.email, async () => ({ email_enc: await fc.encrypt(p.email!) }));
      await fill('address_enc', p.address, async () => ({ address_enc: await fc.encrypt(p.address!) }));
      await fill('national_id_enc', nid, async () => ({ national_id_enc: await fc.encrypt(nid), national_id_bidx: await fc.blindIndex('national_id', nid) }));
      if (p.kind === 'company' && row.kind !== 'company') {
        before.kind = row.kind ?? 'person';
        patch.kind = 'company';
      }
      if (Object.keys(patch).length) {
        patch.updated_at = ts;
        before.updated_at = null;
        await updateStmt(db, 'customer', customerId, patch, 'AND agent_id = ?', [agentId])!.run();
        Object.assign(row, patch);
        items.push({ entity: 'customer', entity_id: customerId, action: 'update', before });
        counts.customers_updated++;
      }
    } else {
      customerId = uuidv7();
      const row = {
        id: customerId,
        agent_id: agentId,
        name: p.name,
        kind: p.kind,
        gender: p.gender ?? null,
        birthday: p.birthday ?? null,
        national_id_enc: await fc.encrypt(nid),
        national_id_bidx: await fc.blindIndex('national_id', nid),
        mobile_enc: await fc.encrypt(p.mobile ?? null),
        mobile_bidx: await fc.blindIndex('mobile', p.mobile ?? null),
        mobile_last4_bidx: await fc.blindIndex('mobile4', p.mobile ?? null),
        phone_enc: await fc.encrypt(p.phone ?? null),
        email_enc: await fc.encrypt(p.email ?? null),
        address_enc: await fc.encrypt(p.address ?? null),
        source: `${INSURER_LABEL[payload.source]}匯入`,
        created_at: ts,
        updated_at: ts,
      };
      await insertStmt(db, 'customer', row).run();
      idx.customers.push({ ...row, kind: p.kind } as CustRow);
      items.push({ entity: 'customer', entity_id: customerId, action: 'create' });
      counts.customers_created++;
    }
    peopleMap[p.ref] = customerId;
  }

  // 2) 要保人與被保險人不同 → 建立關係（關係種類之後在客戶頁補）
  const relRows = await all<{ id: string; customer_id: string; related_customer_id: string; relation: string | null }>(
    db,
    `SELECT id, customer_id, related_customer_id, relation FROM customer_relation WHERE agent_id = ?`,
    agentId,
  );
  const existingRel = new Set(relRows.map((r) => `${r.customer_id}|${r.related_customer_id}`));
  // 2a) 報表上的客戶與親屬（insure80）：可帶關係種類
  for (const r of payload.relations ?? []) {
    const a = peopleMap[r.from_ref];
    const b = peopleMap[r.to_ref];
    if (!a || !b || a === b) continue;
    const label = r.relation || null;
    const cur = relRows.find((x) => x.customer_id === a && x.related_customer_id === b) ?? relRows.find((x) => x.customer_id === b && x.related_customer_id === a);
    if (cur) {
      // 已存在：只在原本沒填關係、而且方向相同時補上
      if (label && !cur.relation && cur.customer_id === a) {
        await run(db, `UPDATE customer_relation SET relation = ? WHERE id = ?`, label, cur.id);
        items.push({ entity: 'relation', entity_id: cur.id, action: 'update', before: { relation: null } });
        cur.relation = label;
      }
      continue;
    }
    const id = uuidv7();
    await insertStmt(db, 'customer_relation', { id, agent_id: agentId, customer_id: a, related_customer_id: b, relation: label, created_at: ts }).run();
    relRows.push({ id, customer_id: a, related_customer_id: b, relation: label });
    existingRel.add(`${a}|${b}`);
    items.push({ entity: 'relation', entity_id: id, action: 'create' });
    counts.relations++;
  }
  // 2b) 要保人與被保險人不同
  for (const p of policies) {
    const a = peopleMap[p.policyholder_ref];
    const b = peopleMap[p.insured_ref];
    if (!a || !b || a === b || existingRel.has(`${a}|${b}`) || existingRel.has(`${b}|${a}`)) continue;
    const id = uuidv7();
    await insertStmt(db, 'customer_relation', { id, agent_id: agentId, customer_id: a, related_customer_id: b, relation: null, created_at: ts }).run();
    existingRel.add(`${a}|${b}`);
    items.push({ entity: 'relation', entity_id: id, action: 'create' });
    counts.relations++;
  }

  // 3) 保單
  const used = new Set<string>();
  for (const p of policies) {
    const holderId = peopleMap[p.policyholder_ref];
    const insuredId = peopleMap[p.insured_ref];
    if (!holderId || !insuredId) throw new ApiError(422, 'VALIDATION_FAILED', `保單 ${p.ref} 的要保人或被保險人資料不完整`);
    const insuredIdBidx = await fc.blindIndex('national_id', nidOf.get(p.insured_ref) ?? null);
    const hit = await matchPolicy(fc, idx, p, insuredIdBidx, used);
    const status = statusOf(p, today);
    const extra = {
      property_address_enc: p.property_address ? await fc.encrypt(p.property_address) : undefined,
      data_source: payload.source,
      last_imported_at: ts,
      insured_id_bidx: insuredIdBidx ?? undefined,
      payer_name: p.payer_name ?? undefined,
    };
    const covCtx = { peopleMap, source: payload.source };
    if (hit) {
      used.add(hit.id);
      const cur = await first<Record<string, unknown>>(db, `SELECT * FROM policy WHERE id = ?`, hit.id);
      const oldCov = await all<Record<string, unknown>>(db, `SELECT * FROM policy_coverage WHERE policy_id = ?`, hit.id);
      const patch: Record<string, unknown> = { premium: p.premium ?? undefined, status, last_imported_at: ts, updated_at: ts };
      if (p.payment_method) patch.payment_method = p.payment_method;
      if (p.payment_frequency) patch.payment_frequency = p.payment_frequency;
      if (p.premium_end_date) patch.premium_end_date = p.premium_end_date;
      if (p.payer_name) patch.payer_name = p.payer_name;
      if (p.beneficiaries?.length) patch.beneficiaries_enc = await fc.encryptJson(p.beneficiaries);
      if (!cur!.policy_no_bidx && p.policy_no) {
        patch.policy_no_enc = await fc.encrypt(p.policy_no);
        patch.policy_no_bidx = await fc.blindIndex('policy_no', p.policy_no);
      }
      if (!cur!.plate_bidx && p.plate) {
        patch.plate_enc = await fc.encrypt(p.plate.toUpperCase());
        patch.plate_bidx = await fc.blindIndex('plate', p.plate);
        patch.group_key = patch.plate_bidx;
      }
      if (extra.property_address_enc) patch.property_address_enc = extra.property_address_enc;
      if (!cur!.data_source) patch.data_source = payload.source;
      if (!cur!.insured_id_bidx && insuredIdBidx) patch.insured_id_bidx = insuredIdBidx;
      if (!cur!.insured_customer_id) patch.insured_customer_id = insuredId;
      const before: Record<string, unknown> = {};
      for (const k of Object.keys(patch)) if (patch[k] !== undefined) before[k] = cur![k] ?? null;
      const replaceCov = p.coverages.length > 0;
      if (replaceCov) before.__coverages = oldCov;
      const stmts = [updateStmt(db, 'policy', hit.id, patch, 'AND agent_id = ?', [agentId])!];
      if (replaceCov && LIFE_SOURCES.has(payload.source)) {
        // 壽險：依代號＋被保險人更新；報表上不見的附約標為已終止（保留紀錄）
        stmts.push(...lifeCoverageStmts(db, hit.id, p, oldCov, covCtx));
      } else if (replaceCov) {
        stmts.push(db.prepare(`DELETE FROM policy_coverage WHERE policy_id = ?`).bind(hit.id));
        stmts.push(...coverageStmts(db, hit.id, p, covCtx));
      }
      await db.batch(stmts);
      items.push({ entity: 'policy', entity_id: hit.id, action: 'update', before });
      counts.policies_updated++;
      continue;
    }
    const renew = needsRenewal(p, today);
    const res = await createPolicy(
      db,
      fc,
      agentId,
      {
        customer_id: holderId,
        insured_customer_id: insuredId,
        insured_name: null,
        line_of_business: p.line_of_business,
        product_type: p.product_type,
        auto_kind: p.auto_kind ?? null,
        insurer: p.insurer,
        product_name: p.product_name ?? p.product_type,
        policy_no: p.policy_no ?? null,
        effective_date: p.effective_date ?? null,
        expiry_date: p.expiry_date ?? null,
        premium: p.premium ?? null,
        premium_end_date: p.premium_end_date ?? null,
        payment_frequency: p.payment_frequency ?? null,
        beneficiaries: p.beneficiaries?.length ? p.beneficiaries.map((b) => ({ name: b.name, relation: b.relation ?? undefined })) : undefined,
        payment_method: p.payment_method ?? null,
        status,
        vehicle: p.plate ? { plate: p.plate } : undefined,
        coverages: [],
        auto_create_renewal: renew,
        renewal_template_code: 'auto_renewal',
      },
      now,
      'import',
    );
    const stmts = [updateStmt(db, 'policy', res.id, extra)!, ...coverageStmts(db, res.id, p, covCtx)];
    await db.batch(stmts);
    idx.policies.push({
      id: res.id,
      customer_id: holderId,
      insured_customer_id: insuredId,
      policy_no_bidx: await fc.blindIndex('policy_no', p.policy_no ?? null),
      insured_id_bidx: insuredIdBidx,
      insurer: p.insurer,
      product_type: p.product_type,
      effective_date: p.effective_date ?? null,
      expiry_date: p.expiry_date ?? null,
      premium: p.premium ?? null,
      plate_bidx: await fc.blindIndex('plate', p.plate ?? null),
    });
    used.add(res.id);
    items.push({ entity: 'policy', entity_id: res.id, action: 'create' });
    counts.policies_created++;
    if (res.renewalCaseId) {
      items.push({ entity: 'case', entity_id: res.renewalCaseId, action: 'create' });
      counts.renewal_cases++;
    }
  }

  // 4) 紀錄批次（供復原）
  const itemStmts = items.map((it, i) =>
    insertStmt(db, 'import_batch_item', { id: uuidv7(), batch_id: batchId, seq: seqStart + i + 1, entity: it.entity, entity_id: it.entity_id, action: it.action, before_json: it.before === undefined ? null : JSON.stringify(it.before) }),
  );
  const prev = parseJson<Record<string, number>>((await first<{ summary: string }>(db, `SELECT summary FROM import_batch WHERE id = ?`, batchId))?.summary, {});
  const summary = { ...prev };
  for (const [k, v] of Object.entries(counts)) summary[k] = (summary[k] ?? 0) + v;
  itemStmts.push(db.prepare(`UPDATE import_batch SET summary = ? WHERE id = ?`).bind(JSON.stringify(summary), batchId));
  for (let i = 0; i < itemStmts.length; i += 50) await db.batch(itemStmts.slice(i, i + 50));
  await audit(db, { agentId, actor: `agent:${agentId}`, action: 'import', entity: 'import_batch', entityId: batchId, detail: { source: payload.source, ...counts }, now });

  return c.json({ batch_id: batchId, counts, people_map: peopleMap });
});

const LIFE_SOURCES = new Set<Payload['source']>(['insure80', 'fubon_life']);
type Cov = Pol['coverages'][number];
interface CovCtx {
  peopleMap: Record<string, string>;
  source: Payload['source'];
}

function coverageCols(cv: Cov, ctx: CovCtx) {
  return {
    category: cv.category,
    item_name: cv.item_name,
    sum_insured: cv.sum_insured ?? null,
    unit: cv.unit ?? null,
    is_rider: cv.is_rider ? 1 : 0,
    code: cv.code ?? null,
    deductible: cv.deductible ?? null,
    premium: cv.premium ?? null,
    insured_customer_id: cv.insured_ref ? (ctx.peopleMap[cv.insured_ref] ?? null) : null,
    effective_date: cv.effective_date ?? null,
    payment_term: cv.payment_term ?? null,
    premium_type: cv.premium_type ?? null,
    status: 'active',
  };
}

function coverageStmts(db: D1Database, policyId: string, p: Pol, ctx: CovCtx): D1PreparedStatement[] {
  return p.coverages.map((cv) => insertStmt(db, 'policy_coverage', { id: uuidv7(), policy_id: policyId, ...coverageCols(cv, ctx) }));
}

function lifeCoverageStmts(db: D1Database, policyId: string, p: Pol, old: Record<string, unknown>[], ctx: CovCtx): D1PreparedStatement[] {
  const stmts: D1PreparedStatement[] = [];
  const left = [...old];
  for (const cv of p.coverages) {
    const cols = coverageCols(cv, ctx);
    const i = left.findIndex(
      (o) => (cv.code ? o.code === cv.code : o.item_name === cv.item_name) && (!o.insured_customer_id || !cols.insured_customer_id || o.insured_customer_id === cols.insured_customer_id),
    );
    if (i >= 0) {
      stmts.push(updateStmt(db, 'policy_coverage', left[i].id as string, cols)!);
      left.splice(i, 1);
    } else stmts.push(insertStmt(db, 'policy_coverage', { id: uuidv7(), policy_id: policyId, ...cols }));
  }
  for (const o of left) if (o.status !== 'terminated') stmts.push(db.prepare(`UPDATE policy_coverage SET status = 'terminated' WHERE id = ?`).bind(o.id));
  return stmts;
}

// ---------- 批次與復原 ----------

policyImport.get('/batches', async (c) => {
  const { db, agentId } = svc(c);
  const rows = await all<{ id: string; source: string; status: string; summary: string; files: string; created_at: string; undone_at: string | null }>(
    db,
    `SELECT id, source, status, summary, files, created_at, undone_at FROM import_batch WHERE agent_id = ? ORDER BY created_at DESC LIMIT 20`,
    agentId,
  );
  return c.json({ items: rows.map((r) => ({ ...r, summary: parseJson(r.summary, {}), files: parseJson(r.files, []) })) });
});

const UNDO_DAYS = 7;

policyImport.post('/batches/:id/undo', async (c) => {
  const { db, agentId, now } = svc(c);
  const id = c.req.param('id');
  const b = await first<{ id: string; status: string; created_at: string }>(db, `SELECT id, status, created_at FROM import_batch WHERE id = ? AND agent_id = ?`, id, agentId);
  if (!b) throw notFound('匯入批次');
  if (b.status === 'undone') throw new ApiError(409, 'ALREADY_UNDONE', '此批次已經復原過了');
  if (now.getTime() - Date.parse(b.created_at) > UNDO_DAYS * 86_400_000) throw new ApiError(409, 'TOO_OLD', `只能復原 ${UNDO_DAYS} 天內的匯入`);
  const ts = now.toISOString();
  const items = await all<{ entity: string; entity_id: string; action: string; before_json: string | null }>(
    db,
    `SELECT entity, entity_id, action, before_json FROM import_batch_item WHERE batch_id = ? ORDER BY seq DESC`,
    id,
  );
  const res = { removed: 0, restored: 0, kept: 0 };
  const keptPolicies = new Set<string>();
  // 先處理案件、再保單、關係、客戶（建立順序的反向）
  const order = ['case', 'policy', 'relation', 'customer'];
  for (const entity of order) {
    for (const it of items.filter((x) => x.entity === entity)) {
      if (it.action === 'update') {
        const before = parseJson<Record<string, unknown>>(it.before_json, {});
        const cov = before.__coverages as Record<string, unknown>[] | undefined;
        delete before.__coverages;
        const table = entity === 'customer' ? 'customer' : entity === 'relation' ? 'customer_relation' : 'policy';
        if (Object.keys(before).length) {
          if (before.updated_at === null) before.updated_at = ts;
          await updateStmt(db, table, it.entity_id, before, table === 'customer_relation' ? '' : 'AND agent_id = ?', table === 'customer_relation' ? [] : [agentId])?.run();
        }
        if (cov && table === 'policy') {
          await db.batch([db.prepare(`DELETE FROM policy_coverage WHERE policy_id = ?`).bind(it.entity_id), ...cov.map((r) => insertStmt(db, 'policy_coverage', r))]);
        }
        res.restored++;
        continue;
      }
      if (entity === 'case') {
        const cs = await first<{ policy_id: string | null; n: number }>(
          db,
          `SELECT policy_id, (SELECT COUNT(*) FROM interaction i WHERE i.case_id = cases.id) AS n FROM cases WHERE id = ? AND agent_id = ?`,
          it.entity_id,
          agentId,
        );
        if (!cs) continue;
        if (cs.n > 0) {
          // 已經有後續紀錄的案件保留，連同保單
          if (cs.policy_id) keptPolicies.add(cs.policy_id);
          res.kept++;
          continue;
        }
        await db.batch([
          db.prepare(`UPDATE line_session SET case_id = NULL, mode = 'idle' WHERE case_id = ?`).bind(it.entity_id),
          db.prepare(`UPDATE cases SET source_case_id = NULL WHERE source_case_id = ?`).bind(it.entity_id),
          db.prepare(`DELETE FROM cases WHERE id = ? AND agent_id = ?`).bind(it.entity_id, agentId),
        ]);
        res.removed++;
      } else if (entity === 'policy') {
        if (keptPolicies.has(it.entity_id)) {
          res.kept++;
          continue;
        }
        const other = await first<{ n: number }>(db, `SELECT COUNT(*) AS n FROM cases WHERE policy_id = ?`, it.entity_id);
        if (other && other.n > 0) {
          res.kept++;
          continue;
        }
        await run(db, `UPDATE policy SET deleted_at = ?, updated_at = ? WHERE id = ? AND agent_id = ?`, ts, ts, it.entity_id, agentId);
        res.removed++;
      } else if (entity === 'relation') {
        await run(db, `DELETE FROM customer_relation WHERE id = ? AND agent_id = ?`, it.entity_id, agentId);
        res.removed++;
      } else if (entity === 'customer') {
        const refs = await first<{ n: number }>(
          db,
          `SELECT (SELECT COUNT(*) FROM policy WHERE deleted_at IS NULL AND (customer_id = ?1 OR insured_customer_id = ?1))
                + (SELECT COUNT(*) FROM cases WHERE customer_id = ?1) AS n`,
          it.entity_id,
        );
        if (refs && refs.n > 0) {
          res.kept++;
          continue;
        }
        await run(db, `DELETE FROM customer_relation WHERE customer_id = ?1 OR related_customer_id = ?1`, it.entity_id);
        await run(db, `UPDATE customer SET deleted_at = ?, updated_at = ? WHERE id = ? AND agent_id = ?`, ts, ts, it.entity_id, agentId);
        res.removed++;
      }
    }
  }
  await run(db, `UPDATE import_batch SET status = 'undone', undone_at = ? WHERE id = ?`, ts, id);
  await audit(db, { agentId, actor: `agent:${agentId}`, action: 'import_undo', entity: 'import_batch', entityId: id, detail: res, now });
  return c.json(res);
});
