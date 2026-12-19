import { describe, expect, it } from 'vitest';
import { buildFubonPcPayload, detectFubonPc, parseDetail, parseOverview } from '../src/lib/import/fubonPc';
import { mergeCells, norm } from '../src/lib/import/layout';
import type { TextItem } from '../src/lib/import/types';

// 版面座標仿照富邦產險菁英網列印的 PDF；姓名、身分證號、保單號碼、電話全部是虛構的
const t = (x: number, y: number, str: string, w = str.length * 9, page = 1): TextItem => ({ page, x, y, w, h: 9, str });

function header(y0: number, page = 1): TextItem[] {
  return [
    t(39, y0 + 6, '交易'), t(57, y0 + 6, '⽇'),
    t(79, y0, '被保'), t(97, y0, '⼈'), t(106, y0, '⾝'), t(115, y0, '分證'), t(102, y0 + 12, '號'),
    t(141, y0 - 6, '被保'), t(141, y0 + 6, '⼈'), t(150, y0 + 6, '姓'), t(145, y0 + 19, '名'),
    t(166, y0, '要保'), t(184, y0, '⼈'), t(193, y0, '⾝'), t(202, y0, '分證'), t(188, y0 + 12, '號'),
    t(227, y0 - 6, '要保'), t(227, y0 + 6, '⼈'), t(236, y0 + 6, '姓'), t(232, y0 + 19, '名'),
    t(252, y0, '險種'), t(256, y0 + 12, '別'),
    t(284, y0 + 6, '⾞'), t(293, y0 + 6, '牌'),
    t(318, y0 + 6, '保費'),
    t(380, y0 + 6, '保期'),
    t(441, y0 - 13, '續保'), t(441, y0, '及繳'), t(441, y0 + 12, '費約'), t(446, y0 + 25, '定'),
    t(472, y0 - 13, '電'), t(472, y0, '⼦'), t(472, y0 + 12, '保'), t(472, y0 + 25, '單'),
    t(494, y0 - 13, '保'), t(494, y0, '單'), t(494, y0 + 12, '狀'), t(494, y0 + 25, '態'),
    t(542, y0 + 6, '明細'),
  ].map((i) => ({ ...i, page }));
}

function row(y: number, o: { tdate: string; iid: string; iname: [string, string]; hid: string; hname: [string, string]; type: [string, string, string?]; plate?: [string, string]; premium: string; period: string }, page = 1): TextItem[] {
  return [
    t(31, y, o.tdate, 41),
    t(80, y, o.iid, 52),
    t(141, y - 6, o.iname[0]), t(o.iname[1].length > 2 ? 141 : 145, y + 7, o.iname[1]),
    t(167, y, o.hid, 52),
    t(227, y - 6, o.hname[0]), t(o.hname[1].length > 2 ? 227 : 232, y + 7, o.hname[1]),
    t(252, y - 13, o.type[0]), t(252, y, o.type[1]), ...(o.type[2] ? [t(256, y + 12, o.type[2])] : []),
    ...(o.plate ? [t(280, y - 6, o.plate[0], 25), t(283, y + 7, o.plate[1], 19)] : []),
    t(317, y, o.premium, 20),
    t(347, y, o.period, 84),
    t(448, y, '-', 5),
    t(494, y - 6, '⽣'), t(494, y + 7, '效'),
    t(542, y - 5, '【明'), t(542, y + 8, '細】'),
  ].map((i) => ({ ...i, page }));
}

const overview: TextItem[] = [
  t(24, 23, '2026/12/19', 36), t(62, 23, '下午'), t(289, 23, '【富邦⼈壽：菁英網SSO】USER', 100),
  t(30, 45, '產險保單總覽查詢', 96),
  ...header(79),
  ...row(139, { tdate: '115/09/18', iid: 'A223456789', iname: ['陳測', '試'], hid: 'A223456789', hname: ['陳測', '試'], type: ['機⾞', '強制', '險'], plate: ['TST-', '0001'], premium: '658', period: '115/12/16~116/12/16' }),
  ...row(190, { tdate: '115/12/02', iid: 'A123456789', iname: ['林甲', '乙'], hid: 'B123456789', hname: ['林丙', '丁'], type: ['汽⾞', '任意', '險'], plate: ['ABC-', '1234'], premium: '54,134', period: '115/12/26~116/12/26' }),
  // 跨頁時最後一個字被切掉：「汽車任意」少了「險」
  ...row(794, { tdate: '115/12/03', iid: 'A123456789', iname: ['林甲', '乙'], hid: 'A123456789', hname: ['林甲', '乙'], type: ['汽⾞', '任意'], plate: ['XYZ-', '9876'], premium: '12,233', period: '115/12/09~116/12/09' }),
  t(24, 830, 'https://b2b.example.com/ec/SSO.do?token=xxxx', 300), t(560, 830, '1/2', 12),
  // 第 2 頁重印表頭
  ...header(52, 2),
  ...row(149, { tdate: '115/12/03', iid: 'A123456789', iname: ['林甲', '乙'], hid: 'A123456789', hname: ['林甲', '乙'], type: ['汽⾞', '強制', '險'], plate: ['XYZ-', '9876'], premium: '1,019', period: '115/12/09~116/12/09' }, 2),
];

const detail: TextItem[] = [
  t(36, 51, '產險保單查詢', 72),
  t(143, 75, '保單號碼', 36), t(226, 75, '2526TST0000001', 74),
  t(147, 97, '受理'), t(165, 97, '⽇'), t(243, 97, '115/12/01', 40),
  t(445, 97, '被保險'), t(472, 97, '⼈'), t(481, 97, '姓名'), t(523, 97, '陳測試'),
  t(134, 165, '保險起訖時間', 54), t(219, 165, '115/12/16~116/12/16', 87),
  t(458, 165, '總保費', 27), t(525, 165, '658', 15),
  t(152, 210, '電話', 18),
  t(138, 232, '要保'), t(156, 232, '⼈'), t(165, 232, '⼿'), t(174, 232, '機'), t(236, 232, '0900000001', 54),
  t(366, 232, 'email', 23), t(449, 232, 'test@example.com', 91),
  t(134, 255, '被保險'), t(161, 255, '⼈'), t(170, 255, '⼿'), t(179, 255, '機'), t(236, 255, '0900000001', 54),
  t(69, 277, '住址', 18), t(160, 277, '100台北市中正區測試路1號', 126),
  t(355, 277, '出'), t(364, 277, '⽣'), t(373, 277, '年'), t(382, 277, '⽉'), t(391, 277, '⽇'), t(477, 277, '71/10/21', 36),
  t(60, 300, '繳費'), t(78, 300, '⽅'), t(87, 300, '式'), t(196, 300, '信用卡收費', 45),
  t(369, 300, '⾞'), t(378, 300, '牌'), t(472, 300, 'TST-0001', 45),
  t(58, 322, '卡號/帳號', 41), t(200, 322, '4000-****-****-0000', 80),
  t(60, 367, '保單狀態', 36), t(214, 367, '⽣'), t(223, 367, '效'),
  t(70, 420, '險種代號', 36), t(220, 420, '險種名稱', 36), t(380, 420, '⾃負額', 27), t(450, 420, '保費', 18), t(510, 420, '保額', 18),
  t(80, 440, '31', 10), t(180, 440, '第三⼈責任險-體傷', 80), t(388, 440, '無'), t(450, 440, '938.0', 22), t(500, 440, '4,000,000元', 50),
  t(78, 460, '0J', 10), t(200, 460, '⾞體免追償', 45), t(384, 460, '2,500', 22), t(452, 460, '85.0', 18), t(505, 460, '46,000元', 40),
  t(250, 480, '【回上一⾴】', 54),
];

describe('富邦產險 PDF 解析', () => {
  it('康熙部首與部首補充字元轉回一般中文字', () => {
    expect(norm('⼈⽇⾞⺠⻄')).toBe('人日車民西');
  });

  it('同一行相鄰片段合併成一格', () => {
    const cells = mergeCells([t(147, 97, '受理'), t(165, 97, '⽇'), t(243, 97, '115/12/01', 40)]);
    expect(cells.map((c) => norm(c.str))).toEqual(['受理日', '115/12/01']);
  });

  it('判斷報表種類', () => {
    expect(detectFubonPc(overview)).toBe('fubon_pc_overview');
    expect(detectFubonPc(detail)).toBe('fubon_pc_detail');
    expect(detectFubonPc([t(0, 0, '其他文件')])).toBe('unknown');
  });

  it('總覽：折行的姓名、險種別、車牌組回；跨頁被切掉的字補回；頁首頁尾不讀', () => {
    const rows = parseOverview(overview);
    expect(rows).toHaveLength(4);
    expect(rows[0]).toMatchObject({ transaction_date: '2026-09-18', insured_id: 'A223456789', insured_name: '陳測試', product_type: '機車強制險', plate: 'TST-0001', premium: 658, from: '2026-12-16', to: '2027-12-16', status: '生效' });
    expect(rows[1]).toMatchObject({ insured_name: '林甲乙', holder_id: 'B123456789', holder_name: '林丙丁', product_type: '汽車任意險', premium: 54134 });
    expect(rows[2].product_type).toBe('汽車任意險');
    expect(rows[3]).toMatchObject({ product_type: '汽車強制險', premium: 1019 });
  });

  it('明細：保單號碼、聯絡資料、險種明細；不讀卡號', () => {
    const d = parseDetail(detail);
    expect(d).toMatchObject({
      policy_no: '2526TST0000001',
      insured_name: '陳測試',
      from: '2026-12-16',
      to: '2027-12-16',
      total_premium: 658,
      holder_mobile: '0900000001',
      email: 'test@example.com',
      address: '100台北市中正區測試路1號',
      birthday: '1982-10-21',
      payment_method: '信用卡收費',
      plate: 'TST-0001',
      status: '生效',
      phone: null,
    });
    expect(JSON.stringify(d)).not.toContain('4000-');
    expect(d.coverages).toEqual([
      { code: '31', item_name: '第三人責任險-體傷', category: 'liability', sum_insured: 4000000, unit: '元', deductible: null, premium: 938, is_rider: false },
      { code: '0J', item_name: '車體免追償', category: 'property', sum_insured: 46000, unit: '元', deductible: '2,500', premium: 85, is_rider: false },
    ]);
  });

  it('合併：明細併回對應的總覽列；要保人與被保險人不同各自成為一個人；同車牌強制＋任意各自一張', () => {
    const p = buildFubonPcPayload([
      { name: '總覽.pdf', kind: 'fubon_pc_overview', items: overview },
      { name: '明細.pdf', kind: 'fubon_pc_detail', items: detail },
      { name: '總覽(重印).pdf', kind: 'fubon_pc_overview', items: overview },
    ]);
    expect(p.policies).toHaveLength(4); // 同一份總覽印兩次不會重複
    const moto = p.policies.find((x) => x.plate === 'TST-0001')!;
    expect(moto).toMatchObject({ policy_no: '2526TST0000001', line_of_business: 'auto', auto_kind: 'compulsory', insurer: '富邦產險' });
    expect(moto.coverages).toHaveLength(2);
    const chen = p.people.find((x) => x.ref === moto.insured_ref)!;
    expect(chen).toMatchObject({ name: '陳測試', national_id: 'A223456789', birthday: '1982-10-21', mobile: '0900000001' });
    const car = p.policies.find((x) => x.premium === 54134)!;
    expect(car.policyholder_ref).not.toBe(car.insured_ref);
    expect(p.people.map((x) => x.name).sort()).toEqual(['林丙丁', '林甲乙', '陳測試'].sort());
  });

  it('只有明細、沒有總覽：推測險種別並提醒確認', () => {
    const p = buildFubonPcPayload([{ name: '明細.pdf', kind: 'fubon_pc_detail', items: detail }]);
    expect(p.policies).toHaveLength(1);
    expect(p.policies[0].product_type).toBe('汽車任意險');
    expect(p.policies[0].warnings[0]).toContain('沒有對應的總覽資料');
  });

  it('統一編號（8 碼）視為法人', () => {
    const items = [
      t(30, 45, '產險保單總覽查詢', 96),
      ...header(79),
      ...row(139, { tdate: '115/11/17', iid: '12345678', iname: ['測試服飾', '有限公司'], hid: '12345678', hname: ['測試服飾', '有限公司'], type: ['企業', '火險'], premium: '19,392', period: '115/12/08~116/12/08' }),
    ];
    const p = buildFubonPcPayload([{ name: 'x', kind: 'fubon_pc_overview', items }]);
    expect(p.people[0]).toMatchObject({ kind: 'company', name: '測試服飾有限公司' });
    expect(p.policies[0]).toMatchObject({ line_of_business: 'property', product_type: '企業火險' });
  });
});
