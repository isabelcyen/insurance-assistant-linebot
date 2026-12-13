/**
 * 產險續保單批次匯入（規格 §17.8）：上傳 CSV → 欄位對應 → 預覽 → 匯入。
 * Excel（.xlsx）由後台網頁在瀏覽器端轉成 CSV 後上傳。
 */
import { Hono } from 'hono';
import { z } from 'zod';
import { svc, type AppEnv } from '../context';
import { parseCsv } from '../lib/csv';
import { first, insertStmt, parseJson, run } from '../lib/db';
import { ApiError, body, notFound } from '../lib/http';
import { uuidv7 } from '../lib/id';
import { adToDate, rocToDate } from '../lib/time';
import { createCustomer, searchCustomers } from './customers';
import { createPolicy } from './policies';

export const IMPORT_FIELDS = {
  customer_name: { label: '客戶姓名', required: true, aliases: ['客戶姓名', '要保人', '姓名', '客戶'] },
  mobile: { label: '手機', aliases: ['手機', '行動電話', '電話', '聯絡電話'] },
  insured_name: { label: '被保險人', aliases: ['被保險人', '被保人'] },
  plate: { label: '車牌號碼', aliases: ['車牌', '車牌號碼', '車號'] },
  vehicle_make: { label: '廠牌', aliases: ['廠牌', '品牌'] },
  vehicle_model: { label: '車型', aliases: ['車型', '型號'] },
  vehicle_manufactured: { label: '出廠年月', aliases: ['出廠年月', '出廠'] },
  product_type: { label: '險種', aliases: ['險種', '險別'] },
  auto_kind: { label: '強制／任意', aliases: ['強制任意', '類別', '強制/任意'] },
  insurer: { label: '保險公司', aliases: ['保險公司', '公司'] },
  policy_no: { label: '保單號碼', aliases: ['保單號碼', '保單號', '保單'] },
  effective_date: { label: '生效日', aliases: ['生效日', '起日', '保險起日'] },
  expiry_date: { label: '到期日', required: true, aliases: ['到期日', '迄日', '保險迄日', '到期'] },
  premium: { label: '保費', aliases: ['保費', '本年度保費'] },
  previous_year_premium: { label: '上年度保費', aliases: ['上年度保費', '去年保費'] },
  previous_year_claim_count: { label: '上年度理賠次數', aliases: ['上年度理賠次數', '理賠次數'] },
  previous_year_claim_amount: { label: '上年度理賠金額', aliases: ['上年度理賠金額', '理賠金額'] },
} as const;
type FieldKey = keyof typeof IMPORT_FIELDS;

export function guessMapping(headers: string[]): Record<string, FieldKey | null> {
  const out: Record<string, FieldKey | null> = {};
  const used = new Set<FieldKey>();
  for (const h of headers) {
    const norm = h.trim().replace(/\s/g, '');
    let hit: FieldKey | null = null;
    for (const [k, def] of Object.entries(IMPORT_FIELDS) as [FieldKey, (typeof IMPORT_FIELDS)[FieldKey]][]) {
      if (used.has(k)) continue;
      if ((def.aliases as readonly string[]).some((a) => norm === a.replace(/\s/g, ''))) {
        hit = k;
        break;
      }
    }
    if (hit) used.add(hit);
    out[h] = hit;
  }
  return out;
}

function toInt(v: string | undefined): number | null {
  if (!v) return null;
  const n = Number(v.replace(/[,\s元$NT]/g, ''));
  return Number.isFinite(n) ? Math.round(n) : null;
}

export interface ParsedRow {
  row: number;
  values: Partial<Record<FieldKey, string>>;
  expiry_date?: string;
  effective_date?: string | null;
  errors: string[];
  warnings: string[];
}

export function parseRows(rows: string[][], mapping: Record<string, FieldKey | null>, dateFormat: 'ad' | 'roc'): ParsedRow[] {
  const [headers, ...data] = rows;
  const parseDate = (s: string | undefined) => {
    if (!s) return null;
    return dateFormat === 'roc' ? (rocToDate(s) ?? adToDate(s)) : (adToDate(s) ?? rocToDate(s));
  };
  return data.map((cells, i) => {
    const values: Partial<Record<FieldKey, string>> = {};
    headers.forEach((h, idx) => {
      const k = mapping[h];
      if (k && cells[idx] !== undefined && cells[idx].trim() !== '') values[k] = cells[idx].trim();
    });
    const r: ParsedRow = { row: i + 2, values, errors: [], warnings: [] };
    if (!values.customer_name) r.errors.push('缺少客戶姓名');
    const exp = parseDate(values.expiry_date);
    if (!values.expiry_date) r.errors.push('缺少到期日');
    else if (!exp) r.errors.push(`到期日格式錯誤：${values.expiry_date}`);
    else r.expiry_date = exp;
    if (values.effective_date) {
      const eff = parseDate(values.effective_date);
      if (!eff) r.warnings.push(`生效日格式錯誤，將略過：${values.effective_date}`);
      r.effective_date = eff;
    }
    if (values.vehicle_manufactured && !/^\d{4}[\/\-.]\d{1,2}$/.test(values.vehicle_manufactured)) {
      const m = /^(\d{2,3})[\/\-.](\d{1,2})$/.exec(values.vehicle_manufactured);
      if (m) values.vehicle_manufactured = `${Number(m[1]) + 1911}-${m[2].padStart(2, '0')}`;
      else r.warnings.push('出廠年月格式無法辨識，將略過');
    } else if (values.vehicle_manufactured) {
      const [y, mo] = values.vehicle_manufactured.split(/[\/\-.]/);
      values.vehicle_manufactured = `${y}-${mo.padStart(2, '0')}`;
    }
    return r;
  });
}

export const imports = new Hono<AppEnv>();

imports.post('/', async (c) => {
  const { db, agentId, now } = svc(c);
  const text = await c.req.text();
  if (!text.trim()) throw new ApiError(422, 'VALIDATION_FAILED', '檔案是空的');
  if (text.length > 2_000_000) throw new ApiError(413, 'TOO_LARGE', '一次最多匯入約 2 MB 的 CSV');
  const rows = parseCsv(text);
  if (rows.length < 2) throw new ApiError(422, 'VALIDATION_FAILED', '至少需要標題列與一筆資料');
  const mapping = guessMapping(rows[0]);
  const id = uuidv7();
  await insertStmt(db, 'import_job', { id, agent_id: agentId, kind: 'auto_renewal', status: 'uploaded', mapping, rows_json: rows, created_at: now.toISOString(), updated_at: now.toISOString() }).run();
  return c.json({ id, headers: rows[0], mapping, row_count: rows.length - 1, fields: IMPORT_FIELDS }, 201);
});

async function getJob(db: D1Database, agentId: string, id: string) {
  const j = await first<{ id: string; status: string; mapping: string; date_format: 'ad' | 'roc'; rows_json: string | null }>(db, `SELECT * FROM import_job WHERE id = ? AND agent_id = ?`, id, agentId);
  if (!j) throw notFound('匯入工作');
  return j;
}

imports.put('/:id/mapping', async (c) => {
  const { db, agentId, now } = svc(c);
  const j = await getJob(db, agentId, c.req.param('id'));
  const input = await body(c, z.object({ mapping: z.record(z.string().nullable()), date_format: z.enum(['ad', 'roc']) }));
  for (const v of Object.values(input.mapping)) if (v && !(v in IMPORT_FIELDS)) throw new ApiError(422, 'VALIDATION_FAILED', `未知欄位 ${v}`);
  await run(db, `UPDATE import_job SET mapping = ?, date_format = ?, status = 'mapped', updated_at = ? WHERE id = ?`, JSON.stringify(input.mapping), input.date_format, now.toISOString(), j.id);
  return c.json({ ok: true });
});

imports.get('/:id/preview', async (c) => {
  const { db, fc, agentId, now } = svc(c);
  const j = await getJob(db, agentId, c.req.param('id'));
  const parsed = parseRows(parseJson<string[][]>(j.rows_json, []), parseJson(j.mapping, {}), j.date_format);
  // 同名客戶但手機不同 → 警告
  for (const r of parsed) {
    if (!r.values.customer_name) continue;
    const same = await searchCustomers(db, fc, agentId, r.values.customer_name, 5);
    const exact = same.filter((x) => x.name === r.values.customer_name);
    if (exact.length && r.values.mobile) {
      const bidx = await fc.blindIndex('mobile', r.values.mobile);
      const match = await first(db, `SELECT id FROM customer WHERE agent_id = ? AND mobile_bidx = ? AND deleted_at IS NULL`, agentId, bidx);
      if (!match) r.warnings.push('已有同名客戶但手機不同，將建立新客戶');
    }
  }
  const counts = { ok: parsed.filter((r) => !r.errors.length).length, warnings: parsed.filter((r) => r.warnings.length && !r.errors.length).length, errors: parsed.filter((r) => r.errors.length).length };
  await run(db, `UPDATE import_job SET status = 'previewed', counts = ?, errors = ?, updated_at = ? WHERE id = ?`, JSON.stringify(counts), JSON.stringify(parsed.filter((r) => r.errors.length).map((r) => ({ row: r.row, errors: r.errors }))), now.toISOString(), j.id);
  return c.json({ counts, rows: parsed.slice(0, 200) });
});

imports.post('/:id/commit', async (c) => {
  const { db, fc, agentId, now } = svc(c);
  const j = await getJob(db, agentId, c.req.param('id'));
  if (j.status === 'committed') throw new ApiError(409, 'ALREADY_COMMITTED', '此檔案已匯入');
  const parsed = parseRows(parseJson<string[][]>(j.rows_json, []), parseJson(j.mapping, {}), j.date_format).filter((r) => !r.errors.length);
  let created = 0;
  let skipped = 0;
  for (const r of parsed) {
    const v = r.values;
    // 重複判斷：保單號或（車牌＋到期日）
    if (v.policy_no) {
      const dup = await first(db, `SELECT id FROM policy WHERE agent_id = ? AND policy_no_bidx = ? AND deleted_at IS NULL`, agentId, await fc.blindIndex('policy_no', v.policy_no));
      if (dup) {
        skipped++;
        continue;
      }
    } else if (v.plate) {
      const dup = await first(db, `SELECT id FROM policy WHERE agent_id = ? AND plate_bidx = ? AND expiry_date = ? AND deleted_at IS NULL`, agentId, await fc.blindIndex('plate', v.plate), r.expiry_date);
      if (dup) {
        skipped++;
        continue;
      }
    }
    let customerId: string | null = null;
    if (v.mobile) {
      const m = await first<{ id: string }>(db, `SELECT id FROM customer WHERE agent_id = ? AND mobile_bidx = ? AND deleted_at IS NULL`, agentId, await fc.blindIndex('mobile', v.mobile));
      customerId = m?.id ?? null;
    }
    if (!customerId) customerId = await createCustomer(db, fc, agentId, { name: v.customer_name!, mobile: v.mobile ?? null, source: '批次匯入' }, now);
    const ak = v.auto_kind?.includes('強制') ? 'compulsory' : v.auto_kind?.includes('任意') ? 'voluntary' : v.product_type?.includes('強制') ? 'compulsory' : null;
    await createPolicy(
      db,
      fc,
      agentId,
      {
        customer_id: customerId,
        insured_name: v.insured_name ?? null,
        line_of_business: v.plate || ak ? 'auto' : 'property',
        product_type: v.product_type ?? null,
        auto_kind: ak,
        insurer: v.insurer ?? null,
        policy_no: v.policy_no ?? null,
        effective_date: r.effective_date ?? null,
        expiry_date: r.expiry_date!,
        premium: toInt(v.premium),
        vehicle: { plate: v.plate ?? null, make: v.vehicle_make ?? null, model: v.vehicle_model ?? null, manufactured: v.vehicle_manufactured ?? null },
        previous_year: { premium: toInt(v.previous_year_premium), claim_count: toInt(v.previous_year_claim_count), claim_amount: toInt(v.previous_year_claim_amount) },
        auto_create_renewal: true,
      },
      now,
      'import',
    );
    created++;
  }
  // 匯入完成後清除原始資料列（最小保存）
  await run(db, `UPDATE import_job SET status = 'committed', rows_json = NULL, counts = ?, updated_at = ? WHERE id = ?`, JSON.stringify({ created, skipped }), now.toISOString(), j.id);
  return c.json({ created, skipped });
});

imports.get('/:id/errors.csv', async (c) => {
  const { db, agentId } = svc(c);
  const j = await first<{ errors: string }>(db, `SELECT errors FROM import_job WHERE id = ? AND agent_id = ?`, c.req.param('id'), agentId);
  if (!j) throw notFound('匯入工作');
  const errs = parseJson<Array<{ row: number; errors: string[] }>>(j.errors, []);
  const csv = '﻿列號,錯誤\n' + errs.map((e) => `${e.row},"${e.errors.join('；').replace(/"/g, '""')}"`).join('\n');
  return new Response(csv, { headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="import-errors.csv"' } });
});
