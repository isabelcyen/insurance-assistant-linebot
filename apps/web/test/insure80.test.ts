import { describe, expect, it } from 'vitest';
import { buildInsure80Payload, detectInsure80, insuranceAge, insurerName, lifeCategory, parsePeople, parsePolicies, premiumEndDate, sumInsured } from '../src/lib/import/insure80';
import type { TextItem } from '../src/lib/import/types';

// 版面座標仿照 insure80 列印的 PDF；姓名、保單號碼全部是虛構的
const t = (x: number, y: number, str: string, page = 1, w = str.length * 9): TextItem => ({ page, x, y, w, h: 9, str });

function title(name: string, page = 1) {
  return [t(12, 40, name, page), t(475, 40, '報表計算日期：', page), t(538, 40, '2026-12-19', page)];
}

const PEOPLE: TextItem[] = [
  ...title('保單人員'),
  t(10, 78, '客戶'),
  t(22, 110, '陳測試'),
  t(22, 140, '性別'),
  t(91, 140, '： 女'),
  t(300, 140, '生日'),
  t(369, 140, '： 79‧1990.03.05 (36歲) 雙魚座'),
  t(10, 198, '親屬'),
  t(22, 229, '1. 陳媽媽'),
  t(22, 259, '性別'),
  t(91, 259, '： 女'),
  t(300, 259, '生日'),
  t(369, 259, '： 50‧1961.10.20 (65歲) 天秤座'),
  t(165, 328, '服務人員：測試員 任職公司：測試人壽 行動電話：0900 000 000'),
];

function head(y: number, o: { no: number; company: string; freq: string; holder: string; status: string; policyNo: string; premium: string; payer: string }, page = 1) {
  return [
    t(14, y, `編號：${o.no}`, page),
    t(14, y + 25, '公司：', page), t(77, y + 25, o.company, page),
    t(162, y + 25, '繳別：', page), t(202, y + 25, o.freq, page),
    t(288, y + 25, '要保人：', page), t(357, y + 25, o.holder, page),
    t(437, y + 25, '保單狀況：', page), t(505, y + 25, o.status, page),
    t(14, y + 55, '保單號碼：', page), t(77, y + 55, o.policyNo, page),
    t(162, y + 55, '保費：', page), t(202, y + 55, o.premium, page),
    t(288, y + 55, '繳費人：', page), t(357, y + 55, o.payer, page),
    t(437, y + 55, '身故受益人：', page), t(505, y + 55, '-', page),
  ];
}
function tableHead(y: number, page = 1) {
  return [t(32, y, '被保人', page), t(110, y, '生效日', page), t(170, y, '主附約', page), t(266, y, '契約名稱', page), t(372, y, '繳費年期', page), t(437, y, '保額', page), t(497, y, '保費', page), t(542, y, '保費類型', page)];
}
function line(y: number, o: { who: string; date: string; kind: '主' | '附'; name: string | [string, string]; term: string; sum: string; premium: string; type: string }, page = 1) {
  const names = Array.isArray(o.name) ? [t(200, y - 6, o.name[0], page), t(200, y + 6, o.name[1], page)] : [t(200, y, o.name, page)];
  return [t(34, y, o.who, page), t(96, y, o.date, page, 60), t(180, y, o.kind, page), ...names, t(381, y, o.term, page), t(428, y, o.sum, page), t(499, y, o.premium, page), t(552, y, o.type, page)];
}

const POLICIES: TextItem[] = [
  ...title('主附約內容'),
  ...head(73, { no: 1, company: '國泰', freq: '年繳', holder: '陳媽媽', status: '正常', policyNo: 'T000000001', premium: '0元', payer: '陳測試' }),
  ...tableHead(163),
  ...line(193, { who: '陳測試', date: '81‧1992.01.13', kind: '主', name: 'QS.測試定期保險', term: '20年', sum: '100萬元', premium: '0元', type: '理財' }),
  ...head(231, { no: 2, company: '國泰', freq: '年繳', holder: '陳測試', status: '正常', policyNo: 'T000000002', premium: '10,900元', payer: '陳測試' }),
  ...tableHead(321),
  ...line(351, { who: '陳測試', date: '106‧2017.06.06', kind: '主', name: 'L61.測試手術醫療終身保險', term: '20年', sum: '1,000元', premium: '9,340元', type: '保障' }),
  // 跨頁：同一張保單的附約印在第 2 頁（表頭重印），名稱折成兩行
  ...title('主附約內容', 2),
  ...head(72, { no: 2, company: '國泰', freq: '年繳', holder: '陳測試', status: '正常', policyNo: 'T000000002', premium: '10,900元', payer: '陳測試' }, 2),
  ...tableHead(159, 2),
  ...line(195, { who: '陳媽媽', date: '106‧2017.06.06', kind: '附', name: ['XK1.測試傷害保險附約:身故', '及殘廢'], term: '75歲', sum: '100萬元', premium: '1,560元', type: '保障' }, 2),
];

describe('insure80 報表', () => {
  it('辨識報表種類', () => {
    expect(detectInsure80(PEOPLE)).toBe('insure80_people');
    expect(detectInsure80(POLICIES)).toBe('insure80_policies');
    expect(detectInsure80([...title('查詢目錄')])).toBe('insure80_index');
    expect(detectInsure80([t(0, 0, '產險保單總覽查詢')])).toBe('unknown');
  });

  it('保單人員：客戶與親屬的性別、生日（民國‧西元並列取西元）', () => {
    const r = parsePeople(PEOPLE);
    expect(r.reportDate).toBe('2026-12-19');
    expect(r.customer).toEqual({ name: '陳測試', gender: 'F', birthday: '1990-03-05' });
    expect(r.relatives).toEqual([{ name: '陳媽媽', gender: 'F', birthday: '1961-10-20' }]);
  });

  it('主附約內容：欄位、明細列、跨頁合併、折行名稱', () => {
    const r = parsePolicies(POLICIES);
    expect(r.policies).toHaveLength(2);
    const [a, b] = r.policies;
    expect(a).toMatchObject({ company: '國泰', frequency: '年繳', holder: '陳媽媽', payer: '陳測試', policy_no: 'T000000001', premium: 0 });
    expect(a.rows).toEqual([{ insured: '陳測試', effective_date: '1992-01-13', is_rider: false, code: 'QS', name: '測試定期保險', term: '20年', sum_text: '100萬元', premium: 0, premium_type: '理財' }]);
    expect(b.premium).toBe(10900);
    expect(b.rows.map((x) => [x.code, x.name, x.insured, x.is_rider, x.premium])).toEqual([
      ['L61', '測試手術醫療終身保險', '陳測試', false, 9340],
      ['XK1', '測試傷害保險附約:身故及殘廢', '陳媽媽', true, 1560],
    ]);
  });

  it('組成匯入資料：人員、關係、每列被保險人、繳費期滿日', () => {
    const p = buildInsure80Payload([
      { name: '主附約內容.pdf', kind: 'insure80_policies', items: POLICIES },
      { name: '保單人員.pdf', kind: 'insure80_people', items: PEOPLE },
    ]);
    expect(p.source).toBe('insure80');
    expect(p.people.map((x) => [x.name, x.birthday])).toEqual([
      ['陳測試', '1990-03-05'],
      ['陳媽媽', '1961-10-20'],
    ]);
    expect(p.relations).toEqual([{ from_ref: 'P1', to_ref: 'P2', relation: null }]);
    expect(p.warnings).toEqual([]);
    const [a, b] = p.policies;
    expect(a).toMatchObject({ insurer: '國泰人壽', policy_no: 'T000000001', line_of_business: 'life', policyholder_ref: 'P2', insured_ref: 'P1', payer_name: '陳測試', payment_frequency: 'annual', premium: 0, premium_end_date: '2012-01-13' });
    expect(b.line_of_business).toBe('health');
    expect(b.coverages.map((c) => [c.code, c.category, c.insured_ref, c.sum_insured, c.payment_term])).toEqual([
      ['L61', 'medical', 'P1', 1000, '20年'],
      ['XK1', 'accident', 'P2', 1000000, '至75歲'],
    ]);
    // 整張保單的繳費期滿＝最晚的一列：主約 20 年（2037-06-06）晚於附約至 75 歲（2036-06-06）
    expect(b.premium_end_date).toBe('2037-06-06');
  });

  it('小工具', () => {
    expect(insurerName('國泰')).toBe('國泰人壽');
    expect(insurerName('富邦產險')).toBe('富邦產險');
    expect(sumInsured('100萬元')).toEqual({ value: 1000000, unit: '元' });
    expect(sumInsured('2單位')).toEqual({ value: 2, unit: '單位' });
    expect(lifeCategory('平安保險附約:身故及殘廢')).toBe('accident');
    expect(lifeCategory('安適防癌終身健康保險附約')).toBe('cancer');
    expect(insuranceAge('1961-10-20', '2036-06-06')).toBe(75);
    expect(insuranceAge('1961-10-20', '2036-04-19')).toBe(74);
    expect(premiumEndDate('2017-06-06', '75歲', '1961-10-20')).toBe('2036-06-06');
    expect(premiumEndDate('2017-06-06', '20年', null)).toBe('2037-06-06');
  });
});
