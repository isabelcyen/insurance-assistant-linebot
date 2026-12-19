import { describe, expect, it } from 'vitest';
import { api, seedAgent, testEnv } from './helpers';

// 全部是虛構資料（姓名、身分證號、保單號碼都是編的）
function payload(over: { withDetail?: boolean } = {}) {
  return {
    source: 'fubon_pc',
    files: [{ name: '總覽.pdf', kind: 'fubon_pc_overview', count: 4 }],
    people: [
      { ref: 'P1', kind: 'person', name: '王測試', national_id: 'A123456789', birthday: over.withDetail ? '1980-01-02' : null, mobile: over.withDetail ? '0912000111' : null },
      { ref: 'P2', kind: 'person', name: '王小測', national_id: 'A223456789' },
      { ref: 'P3', kind: 'company', name: '測試服飾有限公司', national_id: '12345678' },
    ],
    policies: [
      {
        ref: 'F1',
        insurer: '富邦產險',
        policy_no: over.withDetail ? '2526TEST000001' : null,
        line_of_business: 'auto',
        product_type: '汽車任意險',
        auto_kind: 'voluntary',
        policyholder_ref: 'P1',
        insured_ref: 'P1',
        effective_date: '2026-12-22',
        expiry_date: '2027-12-22',
        premium: 5979,
        status_text: '生效',
        plate: 'TST-0001',
        coverages: over.withDetail ? [{ code: '32', item_name: '第三人責任險-財損', category: 'liability', sum_insured: 300000, unit: '元', deductible: null, premium: 780 }] : [],
        warnings: [],
      },
      {
        ref: 'F2',
        insurer: '富邦產險',
        line_of_business: 'travel',
        product_type: '個人新種險',
        policyholder_ref: 'P1',
        insured_ref: 'P2',
        effective_date: '2026-12-05',
        expiry_date: '2026-12-10',
        premium: 2268,
        status_text: '生效',
        coverages: [],
        warnings: [],
      },
      {
        ref: 'F3',
        insurer: '富邦產險',
        line_of_business: 'property',
        product_type: '企業火險',
        policyholder_ref: 'P3',
        insured_ref: 'P3',
        effective_date: '2026-12-08',
        expiry_date: '2027-12-08',
        premium: 19392,
        status_text: '生效',
        coverages: [{ code: 'F002', item_name: '煙燻險', category: 'property', sum_insured: 20000000, unit: '元', deductible: '2,500' }],
        warnings: [],
      },
      {
        ref: 'F4',
        insurer: '富邦產險',
        line_of_business: 'property',
        product_type: '住宅火險',
        policyholder_ref: 'P2',
        insured_ref: 'P2',
        effective_date: '2025-09-07',
        expiry_date: '2026-09-07',
        premium: 2879,
        status_text: '生效',
        coverages: [],
        warnings: [],
      },
    ],
    warnings: [],
  };
}

describe('API：保單 PDF 匯入（富邦產險）', () => {
  it('預覽 → 匯入：建立客戶（含法人）、保單、險種明細、一年期才建續保案件', async () => {
    const e = testEnv();
    const a = await seedAgent(e);
    const c = api(e, a.token);

    const pv = await c.post('/imports/pdf/preview', payload());
    expect(pv.status).toBe(200);
    expect(pv.json.counts).toMatchObject({ people_new: 3, policies_create: 4, renewals: 2 });
    const f4 = pv.json.policies.find((p: any) => p.ref === 'F4');
    expect(f4.status).toBe('matured'); // 去年的住宅火險已到期：不建提醒

    const cm = await c.post('/imports/pdf/commit', { payload: payload() });
    expect(cm.status).toBe(200);
    expect(cm.json.counts).toMatchObject({ customers_created: 3, policies_created: 4, renewal_cases: 2, relations: 1 });

    const company = await e.DB.prepare(`SELECT kind, national_id_bidx, national_id_enc FROM customer WHERE name = '測試服飾有限公司' AND agent_id = ?`).bind(a.id).first<any>();
    expect(company.kind).toBe('company');
    expect(company.national_id_bidx).toBeTruthy();
    expect(company.national_id_enc).not.toContain('12345678'); // 加密存放

    const fire = await e.DB.prepare(`SELECT p.id, p.data_source FROM policy p WHERE p.product_type = '企業火險' AND p.agent_id = ?`).bind(a.id).first<any>();
    expect(fire.data_source).toBe('fubon_pc');
    const cov = await e.DB.prepare(`SELECT code, deductible, sum_insured FROM policy_coverage WHERE policy_id = ?`).bind(fire.id).first<any>();
    expect(cov).toMatchObject({ code: 'F002', deductible: '2,500', sum_insured: 20000000 });

    const renewals = await e.DB.prepare(`SELECT c.title FROM cases c WHERE c.agent_id = ? AND c.case_type = 'renewal' ORDER BY c.title`).bind(a.id).all<any>();
    expect(renewals.results.map((r: any) => r.title).sort()).toEqual(['測試服飾有限公司 企業火險 續保 2027', '王測試 汽車任意險 續保 2027'].sort());
    // 續保提醒依產險設定：30/15/10/5/3 天
    const rule = await e.DB.prepare(`SELECT offsets_days FROM reminder_rule WHERE agent_id = ? AND anchor_date = '2027-12-22'`).bind(a.id).first<any>();
    expect(JSON.parse(rule.offsets_days)).toEqual([30, 15, 10, 5, 3]);
    const travel = await e.DB.prepare(`SELECT status FROM policy WHERE product_type = '個人新種險' AND agent_id = ?`).bind(a.id).first<any>();
    expect(travel.status).toBe('matured');
  });

  it('再匯入（補了明細）：以身分證號對應客戶、更新同一張保單並補上保單號碼，不重複建立', async () => {
    const e = testEnv();
    const a = await seedAgent(e);
    const c = api(e, a.token);
    await c.post('/imports/pdf/commit', { payload: payload() });

    const pv = await c.post('/imports/pdf/preview', payload({ withDetail: true }));
    expect(pv.json.counts).toMatchObject({ people_matched: 3, people_new: 0, policies_create: 0, policies_update: 4, renewals: 0 });

    const cm = await c.post('/imports/pdf/commit', { payload: payload({ withDetail: true }) });
    expect(cm.json.counts).toMatchObject({ customers_created: 0, customers_updated: 1, policies_created: 0, policies_updated: 4 });
    const n = await e.DB.prepare(`SELECT COUNT(*) AS n FROM policy WHERE agent_id = ? AND deleted_at IS NULL`).bind(a.id).first<any>();
    expect(n.n).toBe(4);
    const car = await c.get(`/policies?plate=TST-0001`);
    expect(car.json.items[0].policy_no).toBe('2526TEST000001');
    const cust = await e.DB.prepare(`SELECT birthday FROM customer WHERE name = '王測試' AND agent_id = ?`).bind(a.id).first<any>();
    expect(cust.birthday).toBe('1980-01-02');
  });

  it('同名客戶無法確定時要先選擇；分批匯入沿用同一批次與人員對應', async () => {
    const e = testEnv();
    const a = await seedAgent(e);
    const c = api(e, a.token);
    const existing = await c.post('/customers', { name: '王小測', mobile: '0922333444' });
    const p = payload();
    p.people[1].national_id = null as any;

    const pv = await c.post('/imports/pdf/preview', p);
    const amb = pv.json.people.find((x: any) => x.ref === 'P2');
    expect(amb.status).toBe('ambiguous');
    expect(amb.candidates[0].id).toBe(existing.json.id);

    const bad = await c.post('/imports/pdf/commit', { payload: p });
    expect(bad.status).toBe(422);
    expect(bad.json.error.code).toBe('NEEDS_DECISION');

    // 第一批：只匯 F1、F2
    const first = await c.post('/imports/pdf/commit', { payload: { ...p, policies: p.policies.slice(0, 2) }, decisions: { P2: existing.json.id } });
    expect(first.status).toBe(200);
    expect(first.json.people_map.P2).toBe(existing.json.id);
    // 第二批：F3、F4，帶入同一批次與前一批的對應
    const second = await c.post('/imports/pdf/commit', { batch_id: first.json.batch_id, payload: { ...p, policies: p.policies.slice(2) }, decisions: first.json.people_map });
    expect(second.status).toBe(200);
    expect(second.json.batch_id).toBe(first.json.batch_id);
    const batches = await c.get('/imports/batches');
    expect(batches.json.items[0].summary.policies_created).toBe(4);
  });

  it('一鍵復原：刪除這批新增的保單、客戶與續保案件，更新過的資料改回原值', async () => {
    const e = testEnv();
    const a = await seedAgent(e);
    const c = api(e, a.token);
    const first = await c.post('/imports/pdf/commit', { payload: payload() });
    const second = await c.post('/imports/pdf/commit', { payload: payload({ withDetail: true }) });

    // 復原第二批：保單號碼與生日回到匯入前（空白）
    const u2 = await c.post(`/imports/batches/${second.json.batch_id}/undo`);
    expect(u2.status).toBe(200);
    const car = await c.get(`/policies?plate=TST-0001`);
    expect(car.json.items[0].policy_no).toBeNull();
    const cust = await e.DB.prepare(`SELECT birthday FROM customer WHERE name = '王測試' AND agent_id = ?`).bind(a.id).first<any>();
    expect(cust.birthday).toBeNull();
    const again = await c.post(`/imports/batches/${second.json.batch_id}/undo`);
    expect(again.status).toBe(409);

    // 復原第一批：全部移除
    const u1 = await c.post(`/imports/batches/${first.json.batch_id}/undo`);
    expect(u1.status).toBe(200);
    const left = await e.DB.prepare(`SELECT (SELECT COUNT(*) FROM policy WHERE agent_id = ?1 AND deleted_at IS NULL) AS p, (SELECT COUNT(*) FROM customer WHERE agent_id = ?1 AND deleted_at IS NULL) AS c, (SELECT COUNT(*) FROM cases WHERE agent_id = ?1) AS k, (SELECT COUNT(*) FROM reminder_rule WHERE agent_id = ?1) AS r`).bind(a.id).first<any>();
    expect(left).toEqual({ p: 0, c: 0, k: 0, r: 0 });
  });
});
