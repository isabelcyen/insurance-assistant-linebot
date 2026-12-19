import { describe, expect, it } from 'vitest';
import { isPremiumDue } from '../src/domain/digest';
import { api, seedAgent, testEnv } from './helpers';

// 全部是虛構資料。測試時間：台灣 2026-12-13
function payload(over: { dropRider?: boolean } = {}) {
  return {
    source: 'insure80',
    files: [
      { name: '保單人員.pdf', kind: 'insure80_people', count: 2 },
      { name: '主附約內容.pdf', kind: 'insure80_policies', count: 2 },
    ],
    people: [
      { ref: 'P1', kind: 'person', name: '林測試', birthday: '1999-07-12', gender: 'M' },
      { ref: 'P2', kind: 'person', name: '林爸爸', birthday: '1960-01-01', gender: 'M' },
    ],
    relations: [{ from_ref: 'P1', to_ref: 'P2', relation: '父親' }],
    policies: [
      {
        ref: 'L1',
        insurer: '國泰人壽',
        policy_no: 'TEST0000001',
        line_of_business: 'life',
        product_type: 'MF',
        product_name: '測試終身壽險',
        policyholder_ref: 'P2',
        insured_ref: 'P1',
        effective_date: '2010-01-12',
        premium_end_date: '2030-01-12',
        premium: 12000,
        payment_frequency: 'annual',
        payer_name: '林爸爸',
        status_text: '正常',
        coverages: [
          { code: 'MF', item_name: '測試終身壽險', category: 'life', sum_insured: 500000, unit: '元', premium: 9000, is_rider: false, insured_ref: 'P1', effective_date: '2010-01-12', payment_term: '20年', premium_type: '保障' },
          ...(over.dropRider
            ? []
            : [{ code: 'B5', item_name: '測試住院日額醫療附約', category: 'medical', sum_insured: 1000, unit: '元', premium: 3000, is_rider: true, insured_ref: 'P1', effective_date: '2010-01-12', payment_term: '至75歲', premium_type: '保障' }]),
        ],
        warnings: [],
      },
      {
        ref: 'L2',
        insurer: '國泰人壽',
        policy_no: 'TEST0000002',
        line_of_business: 'life',
        product_type: 'QS',
        product_name: '測試定期保險',
        policyholder_ref: 'P2',
        insured_ref: 'P1',
        effective_date: '2003-01-13',
        premium_end_date: '2023-01-13',
        premium: 0,
        payment_frequency: 'annual',
        payer_name: '林測試',
        status_text: '正常',
        coverages: [{ code: 'QS', item_name: '測試定期保險', category: 'life', sum_insured: 1000000, unit: '元', premium: 0, is_rider: false, insured_ref: 'P1', effective_date: '2003-01-13', payment_term: '20年', premium_type: '理財' }],
        warnings: [],
      },
    ],
    warnings: [],
  };
}

describe('API：insure80 客戶與保單搬家', () => {
  it('匯入客戶、親屬關係、保單與主附約明細（每列被保險人、繳費年期）', async () => {
    const e = testEnv();
    const a = await seedAgent(e);
    const c = api(e, a.token);
    const pv = await c.post('/imports/pdf/preview', payload());
    expect(pv.json.counts).toMatchObject({ people_new: 2, policies_create: 2, renewals: 0 });

    const cm = await c.post('/imports/pdf/commit', { payload: payload() });
    expect(cm.status).toBe(200);
    expect(cm.json.counts).toMatchObject({ customers_created: 2, policies_created: 2, relations: 1, renewal_cases: 0 });
    const son = cm.json.people_map.P1;
    const dad = cm.json.people_map.P2;

    const rel = await e.DB.prepare(`SELECT customer_id, related_customer_id, relation FROM customer_relation WHERE agent_id = ?`).bind(a.id).all<any>();
    expect(rel.results).toEqual([{ customer_id: son, related_customer_id: dad, relation: '父親' }]);

    const pol = await e.DB.prepare(`SELECT id, customer_id, insured_customer_id, payer_name, payment_frequency, premium_end_date, status FROM policy WHERE agent_id = ? AND product_type = 'MF'`)
      .bind(a.id)
      .first<any>();
    expect(pol).toMatchObject({ customer_id: dad, insured_customer_id: son, payer_name: '林爸爸', payment_frequency: 'annual', premium_end_date: '2030-01-12', status: 'active' });
    const cov = await e.DB.prepare(`SELECT code, insured_customer_id, payment_term, premium_type, status FROM policy_coverage WHERE policy_id = ? ORDER BY code`).bind(pol.id).all<any>();
    expect(cov.results).toEqual([
      { code: 'B5', insured_customer_id: son, payment_term: '至75歲', premium_type: '保障', status: 'active' },
      { code: 'MF', insured_customer_id: son, payment_term: '20年', premium_type: '保障', status: 'active' },
    ]);

    // 客戶頁：兒子看得到父親（關係）與自己當被保險人的保單；保障總覽只算被保險人本人
    const d = await c.get(`/customers/${son}`);
    expect(d.json.relations).toMatchObject([{ customer_id: dad, name: '林爸爸', relation: '父親', direction: 'to' }]);
    expect(d.json.policies.map((p: any) => p.role)).toEqual(['insured', 'insured']);
    const sumSon = await c.get(`/customers/${son}/coverage-summary`);
    expect(sumSon.json.items.find((x: any) => x.category === 'life').total).toBe(1500000);
    const sumDad = await c.get(`/customers/${dad}/coverage-summary`);
    expect(sumDad.json.items).toEqual([]);
  });

  it('重新匯入：以保單號碼更新，報表上不見的附約標為已終止；復原可改回', async () => {
    const e = testEnv();
    const a = await seedAgent(e);
    const c = api(e, a.token);
    await c.post('/imports/pdf/commit', { payload: payload() });

    const pv = await c.post('/imports/pdf/preview', payload({ dropRider: true }));
    expect(pv.json.counts).toMatchObject({ people_matched: 2, policies_update: 2, policies_create: 0 });
    const cm = await c.post('/imports/pdf/commit', { payload: payload({ dropRider: true }) });
    expect(cm.json.counts).toMatchObject({ policies_updated: 2, relations: 0 });

    const pol = await e.DB.prepare(`SELECT id FROM policy WHERE agent_id = ? AND product_type = 'MF'`).bind(a.id).first<any>();
    const cov = await e.DB.prepare(`SELECT code, status FROM policy_coverage WHERE policy_id = ? ORDER BY code`).bind(pol.id).all<any>();
    expect(cov.results).toEqual([
      { code: 'B5', status: 'terminated' },
      { code: 'MF', status: 'active' },
    ]);

    const u = await c.post(`/imports/batches/${cm.json.batch_id}/undo`, {});
    expect(u.status).toBe(200);
    const cov2 = await e.DB.prepare(`SELECT code, status FROM policy_coverage WHERE policy_id = ? ORDER BY code`).bind(pol.id).all<any>();
    expect(cov2.results).toEqual([
      { code: 'B5', status: 'active' },
      { code: 'MF', status: 'active' },
    ]);
  });

  it('每日待辦：續期保費（週年日前 30 天）與已繳清保單不提醒', async () => {
    const e = testEnv();
    const a = await seedAgent(e);
    const c = api(e, a.token);
    await c.post('/imports/pdf/commit', { payload: payload() });
    // 2026-12-13 + 30 天 = 2027-01-12：L1 的週年日；L2（已繳清）2027-01-13 不提醒
    const d = await c.get('/digest/today');
    const due = d.json.cards.filter((x: any) => x.title.includes('續期保費'));
    expect(due).toHaveLength(1);
    expect(due[0].customerName).toBe('林爸爸');
    expect(due[0].lines.join(' ')).toContain('NT$12,000（年繳），30 天後（1/12）應繳');
  });

  it('週年日判斷：年繳、半年繳、季繳', () => {
    expect(isPremiumDue('2010-01-12', 'annual', '2027-01-12')).toBe(true);
    expect(isPremiumDue('2010-01-12', 'annual', '2027-07-12')).toBe(false);
    expect(isPremiumDue('2010-01-12', 'semiannual', '2027-07-12')).toBe(true);
    expect(isPremiumDue('2010-01-12', 'quarterly', '2027-04-12')).toBe(true);
    expect(isPremiumDue('2027-01-12', 'annual', '2027-01-12')).toBe(false); // 首期不算續期
  });
});
