import { describe, expect, it } from 'vitest';
import { app } from '../src/index';
import { api, NOW, seedAgent, testEnv } from './helpers';

describe('API：客戶、保單、續保', () => {
  it('未登入回 401', async () => {
    const res = await app.request('/api/v1/customers', {}, testEnv());
    expect(res.status).toBe(401);
  });

  it('/meta 提供前端的案件類型、狀態流程與顏色', async () => {
    const e = testEnv();
    const a = await seedAgent(e);
    const m = await api(e, a.token).get('/meta');
    expect(m.status).toBe(200);
    expect(m.json.case_types.accident).toBe('車禍處理');
    expect(m.json.categories.accident.icon).toContain('🚗');
    expect(m.json.status_flow.new_business.find((s: any) => s.code === 'issued').closed).toBe(true);
  });

  it('新增客戶：敏感欄位加密存放，可用手機末 4 碼搜尋', async () => {
    const e = testEnv();
    const a = await seedAgent(e);
    const c = api(e, a.token);
    const r = await c.post('/customers', { name: '王小明', mobile: '0912-345-678', national_id: 'A123456789', address: '台北市信義區市府路1號', birthday: '1981-06-02' });
    expect(r.status).toBe(201);
    const row = await e.DB.prepare(`SELECT * FROM customer WHERE id = ?`).bind(r.json.id).first<any>();
    expect(row.mobile_enc).toMatch(/^v1:/);
    expect(row.national_id_enc).not.toContain('A123456789');
    expect(row.address_enc).not.toContain('信義');
    const s = await c.get('/customers?q=5678');
    expect(s.json.items.map((x: any) => x.name)).toEqual(['王小明']);
    const d = await c.get(`/customers/${r.json.id}`);
    expect(d.json.national_id).toBe('A1******89');
    expect(d.json.age).toBe(45);
    // 檢視完整身分證號需要二階段驗證
    expect((await c.get(`/customers/${r.json.id}?reveal=national_id`)).status).toBe(403);
    const m = await api(e, a.mfaToken).get(`/customers/${r.json.id}?reveal=national_id`);
    expect(m.json.national_id).toBe('A123456789');
    const log = await e.DB.prepare(`SELECT action FROM audit_log WHERE entity_id = ?`).bind(r.json.id).first<any>();
    expect(log.action).toBe('read_sensitive');
  });

  it('其他業務員看不到別人的客戶', async () => {
    const e = testEnv();
    const a = await seedAgent(e);
    const b = await seedAgent(e);
    const r = await api(e, a.token).post('/customers', { name: '陳大文' });
    expect((await api(e, b.token).get(`/customers/${r.json.id}`)).status).toBe(404);
  });

  it('新增車險保單自動建立續保案件與 30/15/10/5/3 天提醒', async () => {
    const e = testEnv();
    const a = await seedAgent(e);
    const c = api(e, a.token);
    const cu = await c.post('/customers', { name: '林美麗', mobile: '0922000111' });
    const p = await c.post('/policies', {
      customer_id: cu.json.id,
      line_of_business: 'auto',
      auto_kind: 'voluntary',
      product_type: '汽車任意險',
      insurer: '富邦產險',
      policy_no: 'FB-0001',
      expiry_date: '2027-01-20',
      premium: 24800,
      vehicle: { plate: 'abc-1234', make: 'TOYOTA', model: 'Corolla', manufactured: '2019-05' },
      previous_year: { premium: 23900, claim_count: 1, claim_amount: 18000 },
      auto_create_renewal: true,
    });
    expect(p.status).toBe(201);
    expect(p.json.reminders).toEqual(['2026-12-21', '2027-01-05', '2027-01-10', '2027-01-15', '2027-01-17']);
    const pol = await c.get(`/policies/${p.json.id}`);
    expect(pol.json.vehicle.plate).toBe('ABC-1234');
    expect(pol.json.previous_year).toMatchObject({ premium: 23900, claim_count: 1, claim_amount: 18000 });
    // 車牌搜尋
    expect((await c.get('/policies?plate=ABC1234')).json.items).toHaveLength(1);
    expect((await c.get('/customers?q=ABC-1234')).json.items[0].name).toBe('林美麗');
    // 續保報價：同一家保險公司多方案，客戶挑選
    const caseId = p.json.renewal_case_id;
    const q = await c.post(`/cases/${caseId}/quotes`, { insurer: '富邦產險', quoted_at: '2026-12-10', valid_until: '2026-12-31' });
    const pa = await c.post(`/cases/${caseId}/quotes/${q.json.id}/plans`, { name: 'A 基本', premium: 9800 });
    const pb = await c.post(`/cases/${caseId}/quotes/${q.json.id}/plans`, { name: 'B 標準', premium: 23400 });
    expect(pa.status).toBe(201);
    await c.post(`/cases/${caseId}/quotes/${q.json.id}/plans/${pb.json.id}/select`);
    const cs = await c.get(`/cases/${caseId}`);
    expect(cs.json.status).toBe('quoted');
    expect(cs.json.quotes[0].plans.find((x: any) => x.is_selected === 1).name).toBe('B 標準');
    // 結案需填原因，結案後提醒取消
    expect((await c.post(`/cases/${caseId}/close`, { status: 'renewed', reason: '' })).status).toBe(422);
    expect((await c.post(`/cases/${caseId}/close`, { status: 'renewed', reason: '客戶選 B 方案' })).status).toBe(200);
    const left = await e.DB.prepare(`SELECT COUNT(*) AS n FROM reminder_occurrence o JOIN reminder_rule r ON r.id = o.rule_id WHERE r.case_id = ? AND o.status = 'scheduled'`).bind(caseId).first<any>();
    expect(left.n).toBe(0);
    // 重新開啟後提醒恢復
    await c.post(`/cases/${caseId}/reopen`, { status: 'quoted' });
    const back = await e.DB.prepare(`SELECT COUNT(*) AS n FROM reminder_occurrence o JOIN reminder_rule r ON r.id = o.rule_id WHERE r.case_id = ? AND o.status = 'scheduled'`).bind(caseId).first<any>();
    expect(back.n).toBe(5);
  });
});

describe('API：新件、車禍、約訪', () => {
  it('新件最多 3 個方案、照會回覆期限自動提醒', async () => {
    const e = testEnv();
    const a = await seedAgent(e);
    const c = api(e, a.token);
    const cu = await c.post('/customers', { name: '張三' });
    const k = await c.post('/cases', { case_type: 'new_business', customer_id: cu.json.id, detail: { original_needs: '補足醫療實支' } });
    for (const label of ['A', 'B', 'C']) expect((await c.post(`/cases/${k.json.id}/proposals`, { label, insurer: '國泰人壽', annual_premium: 30000 })).status).toBe(201);
    const fourth = await c.post(`/cases/${k.json.id}/proposals`, { label: 'A', insurer: 'X' });
    expect(fourth.status).toBe(422);
    const inq = await c.post(`/cases/${k.json.id}/underwriting-inquiries`, { inquired_at: '2026-12-13', content: '請補體檢報告', reply_deadline: '2026-12-20' });
    expect(inq.status).toBe(201);
    const cs = await c.get(`/cases/${k.json.id}`);
    expect(cs.json.status).toBe('underwriting_inquiry');
    const rule = cs.json.reminder_rules.find((r: any) => r.anchor_type === 'inquiry_deadline');
    expect(rule.occurrences.map((o: any) => o.fire_date).sort()).toEqual(['2026-12-17', '2026-12-19', '2026-12-20']);
    // 明細欄位驗證
    expect((await c.patch(`/cases/${k.json.id}`, { detail: { first_premium_status: 'paid', first_premium_method: 'card' } })).status).toBe(200);
    expect((await c.patch(`/cases/${k.json.id}`, { detail: { unknown_field: 1 } })).status).toBe(422);
  });

  it('約訪：前 15、7、3、1 天併入總表，前 1 小時單獨推播；改期後重算', async () => {
    const e = testEnv();
    const a = await seedAgent(e);
    const c = api(e, a.token);
    const cu = await c.post('/customers', { name: '李四' });
    // 台灣 2027-01-10 14:00 = UTC 06:00
    const k = await c.post('/cases', { case_type: 'prospect', customer_id: cu.json.id, next_appointment_at: '2027-01-10T06:00:00.000Z' });
    const cs = await c.get(`/cases/${k.json.id}`);
    const rule = cs.json.reminder_rules[0];
    const occ = rule.occurrences.sort((x: any, y: any) => (x.fire_at ?? x.fire_date).localeCompare(y.fire_at ?? y.fire_date));
    expect(occ.filter((o: any) => o.kind === 'digest').map((o: any) => o.fire_date)).toEqual(['2026-12-26', '2027-01-03', '2027-01-07', '2027-01-09']);
    expect(occ.filter((o: any) => o.kind === 'exact').map((o: any) => o.fire_at)).toEqual(['2027-01-10T05:00:00.000Z']);
    expect(cs.json.tasks.filter((t: any) => t.task_type === 'appointment')).toHaveLength(1);
    // 改期
    await c.patch(`/cases/${k.json.id}`, { next_appointment_at: '2027-01-20T02:00:00.000Z' });
    const cs2 = await c.get(`/cases/${k.json.id}`);
    const occ2 = cs2.json.reminder_rules[0].occurrences;
    expect(occ2.filter((o: any) => o.kind === 'exact').map((o: any) => o.fire_at)).toEqual(['2027-01-20T01:00:00.000Z']);
    expect(occ2.filter((o: any) => o.kind === 'digest').map((o: any) => o.fire_date).sort()).toEqual(['2027-01-05', '2027-01-13', '2027-01-17', '2027-01-19']);
    expect(cs2.json.tasks.filter((t: any) => t.task_type === 'appointment' && !t.done_at)).toHaveLength(1);
  });

  it('車禍：事故滿 7 天申請現場圖、滿 30 天申請初判表；調解前 7/3/1 天＋1 小時', async () => {
    const e = testEnv();
    const a = await seedAgent(e);
    const c = api(e, a.token);
    const cu = await c.post('/customers', { name: '趙六' });
    // 事故：台灣 2026-12-12 18:30
    const k = await c.post('/cases', { case_type: 'accident', customer_id: cu.json.id, detail: { occurred_at: '2026-12-12T10:30:00.000Z', location: '台北市忠孝東路' }, secure: { description: '路口左轉被直行機車撞' } });
    expect(k.status).toBe(201);
    expect(k.json.reminders).toEqual(expect.arrayContaining(['2026-12-19', '2027-01-11']));
    const cs = await c.get(`/cases/${k.json.id}`);
    expect(cs.json.secure.description).toBe('路口左轉被直行機車撞');
    const raw = await e.DB.prepare(`SELECT detail_secure_enc FROM cases WHERE id = ?`).bind(k.json.id).first<any>();
    expect(raw.detail_secure_enc).not.toContain('機車');
    // 設定調解期日：台灣 2027-01-08 10:00
    await c.patch(`/cases/${k.json.id}`, { detail: { mediation_at: '2027-01-08T02:00:00.000Z' } });
    const cs2 = await c.get(`/cases/${k.json.id}`);
    const tpl = await e.DB.prepare(`SELECT id FROM reminder_template WHERE code = 'accident_mediation'`).first<any>();
    const rule = cs2.json.reminder_rules.find((r: any) => r.template_id === tpl.id);
    expect(rule.occurrences.filter((o: any) => o.kind === 'digest').map((o: any) => o.fire_date).sort()).toEqual(['2027-01-01', '2027-01-05', '2027-01-07']);
    expect(rule.occurrences.filter((o: any) => o.kind === 'exact').map((o: any) => o.fire_at)).toEqual(['2027-01-08T01:00:00.000Z']);
    // 當事人與傷勢加密
    await c.post(`/cases/${k.json.id}/parties`, { name: '對方', plate: 'xyz-999', insurer: '新光產險', contact: '0933111222' });
    await c.post(`/cases/${k.json.id}/injuries`, { body_part: '左手', diagnosis: '橈骨骨折', hospital: '台大醫院', visit_date: '2026-12-12', rest_days: 30 });
    const party = await e.DB.prepare(`SELECT name_enc, contact_enc FROM accident_party WHERE case_id = ?`).bind(k.json.id).first<any>();
    expect(party.contact_enc).not.toContain('0933');
    const cs3 = await c.get(`/cases/${k.json.id}`);
    expect(cs3.json.injuries[0].diagnosis).toBe('橈骨骨折');
    expect(cs3.json.parties[0].plate).toBe('XYZ-999');
    // 產生理賠案件
    const cl = await c.post(`/cases/${k.json.id}/spawn-claim`, { claim_needs: ['車損'] });
    const claim = await c.get(`/cases/${cl.json.id}`);
    expect(claim.json.case_type).toBe('claim');
    expect(claim.json.detail.incident_date).toBe('2026-12-12');
  });

  it('訪談紀錄：建立待辦、預備文件、再約，client_uuid 去重', async () => {
    const e = testEnv();
    const a = await seedAgent(e);
    const c = api(e, a.token);
    const cu = await c.post('/customers', { name: '周七' });
    const k = await c.post('/cases', { case_type: 'claim', customer_id: cu.json.id, detail: { cause_category: 'illness', incident_date: '2026-12-01' } });
    const body = {
      client_uuid: '0193b2a0-0000-7000-8000-000000000001',
      content: '客戶住院三天，已交代準備診斷證明',
      progress_summary: '文件蒐集中',
      documents: [{ name: '診斷證明書', due_date: '2026-12-18' }],
      tasks: [{ title: '電話確認文件', due_at: '2026-12-15T02:00:00.000Z' }],
    };
    expect((await c.post(`/cases/${k.json.id}/interactions`, body)).status).toBe(201);
    expect((await c.post(`/cases/${k.json.id}/interactions`, body)).status).toBe(200);
    const cs = await c.get(`/cases/${k.json.id}`);
    expect(cs.json.interactions).toHaveLength(1);
    expect(cs.json.interactions[0].content).toContain('住院');
    expect(cs.json.progress_summary).toBe('文件蒐集中');
    expect(cs.json.documents).toHaveLength(1);
    expect(cs.json.tasks).toHaveLength(1);
    // 理賠請求權時效（事故日 + 2 年）提醒
    const tpl = await e.DB.prepare(`SELECT id FROM reminder_template WHERE code = 'claim_statute'`).first<any>();
    const rule = cs.json.reminder_rules.find((r: any) => r.template_id === tpl.id);
    expect(rule.anchor_date).toBe('2028-12-01');
  });
});

describe('API：今日總表', () => {
  it('依顏色分類並標示文件待補齊、生日關懷、停滯案件', async () => {
    const e = testEnv({ FAKE_NOW: '2026-12-21T00:00:00.000Z' }); // 台灣 12/21 08:00
    const a = await seedAgent(e);
    const c = api(e, a.token);
    const cu = await c.post('/customers', { name: '王小明', mobile: '0912345678', birthday: '1980-12-24' });
    // 續保：到期 2027-01-20，前 30 天＝12/21
    await c.post('/policies', { customer_id: cu.json.id, line_of_business: 'auto', auto_kind: 'voluntary', expiry_date: '2027-01-20', auto_create_renewal: true });
    // 理賠：文件 3 天內到期
    const k = await c.post('/cases', { case_type: 'claim', customer_id: cu.json.id });
    await c.post(`/cases/${k.json.id}/documents`, { name: '醫療收據', due_date: '2026-12-23' });
    // 停滯案件：上次更新 3 天前
    const s = await c.post('/cases', { case_type: 'new_business', customer_id: cu.json.id, title: '王小明 醫療險' });
    await e.DB.prepare(`UPDATE cases SET last_activity_at = '2026-12-17T08:00:00.000Z' WHERE id = ?`).bind(s.json.id).run();

    const d = await c.get('/digest/today');
    expect(d.status).toBe(200);
    expect(d.json.date).toBe('2026-12-21');
    expect(d.json.counts.renewal).toBe(1);
    expect(d.json.counts.claim).toBe(1);
    expect(d.json.counts.doc_pending).toBe(1);
    expect(d.json.counts.care).toBe(1); // 生日前 3 天
    const stale = d.json.cards.find((x: any) => x.caseId === s.json.id);
    expect(stale.stale).toBe(true);
    const renewal = d.json.cards.find((x: any) => x.category === 'renewal');
    expect(renewal.lines.join()).toContain('剩 30 天');
    expect(renewal.documents).toContain('行照影本');

    // 隱私模式：姓名遮蔽
    await c.patch('/settings', { privacyMode: true });
    const d2 = await c.get('/digest/today');
    expect(d2.json.cards.every((x: any) => x.customerName === '王○明')).toBe(true);
  });
});

describe('API：產險續保單批次匯入', () => {
  it('CSV（民國年）→ 預覽 → 匯入 → 重複略過', async () => {
    const e = testEnv();
    const a = await seedAgent(e);
    const c = api(e, a.token);
    const csv = '客戶姓名,手機,車牌,廠牌,迄日,險種,保費,上年度保費\n王小明,0912345678,ABC-1234,TOYOTA,116/01/20,汽車任意險,"23,400",22000\n林美麗,0922111222,DEF-5678,HONDA,116/02/01,強制險,1398,1398\n,0900,BAD,X,abc,強制險,1,1\n';
    const up = await c.post('/imports', csv, { 'content-type': 'text/csv' });
    expect(up.status).toBe(201);
    expect(up.json.mapping['車牌']).toBe('plate');
    await c.put(`/imports/${up.json.id}/mapping`, { mapping: up.json.mapping, date_format: 'roc' });
    const pv = await c.get(`/imports/${up.json.id}/preview`);
    expect(pv.json.counts).toMatchObject({ ok: 2, errors: 1 });
    const cm = await c.post(`/imports/${up.json.id}/commit`);
    expect(cm.json).toEqual({ created: 2, skipped: 0 });
    const pol = await c.get('/policies?line=auto');
    expect(pol.json.items.map((p: any) => p.expiry_date).sort()).toEqual(['2027-01-20', '2027-02-01']);
    expect(pol.json.items.find((p: any) => p.vehicle.plate === 'DEF-5678').auto_kind).toBe('compulsory');
    const renewals = await c.get('/cases?type=renewal');
    expect(renewals.json.items).toHaveLength(2);
    // 再匯入一次：同車牌同到期日略過
    const up2 = await c.post('/imports', csv, { 'content-type': 'text/csv' });
    await c.put(`/imports/${up2.json.id}/mapping`, { mapping: up2.json.mapping, date_format: 'roc' });
    expect((await c.post(`/imports/${up2.json.id}/commit`)).json).toEqual({ created: 0, skipped: 2 });
    // 匯入後原始資料列已清除
    const job = await e.DB.prepare(`SELECT rows_json FROM import_job WHERE id = ?`).bind(up.json.id).first<any>();
    expect(job.rows_json).toBeNull();
  });
});

void NOW;
