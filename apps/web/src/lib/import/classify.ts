/** 依名稱關鍵字推斷險別與保障類別（預覽畫面可再修改） */
import type { LineOfBusiness } from './types';

const CATEGORY_RULES: [RegExp, string][] = [
  [/癌/, 'cancer'],
  [/重大傷病|重大疾病|特定傷病/, 'critical'],
  [/長期照顧|長照/, 'ltc'],
  [/失能|殘廢/, 'disability'],
  [/責任|律師費/, 'liability'],
  [/特定意外事故|意外事故增額|增額給付|增額保障/, 'accident'],
  [/車體|碰撞|竊盜|火災|地震|颱風|財物|貨物|營業生財|營業裝修|爆炸|煙燻|颱風|水災|行李|班機|旅程|票券|文件損失|行動電話|購物|盜用|延誤|住宿/, 'property'],
  [/醫療|住院|門診|手術|實支|病房|突發疾病/, 'medical'],
  [/傷害|意外|平安|燒燙傷|一氧化碳|電梯|大眾運輸|救護|救援|整型/, 'accident'],
  [/壽險|身故|終身保險|定期保險/, 'life'],
];

export function guessCategory(name: string): string {
  for (const [re, cat] of CATEGORY_RULES) if (re.test(name)) return cat;
  return 'other';
}

/** 富邦產險「險種別」→ 系統險別 */
export function fubonPcLine(productType: string, termDays: number | null): { line: LineOfBusiness; autoKind: 'compulsory' | 'voluntary' | null } {
  const t = productType.replace(/\s/g, '');
  if (/汽車|機車/.test(t)) return { line: 'auto', autoKind: t.includes('強制') ? 'compulsory' : t.includes('任意') ? 'voluntary' : null };
  if (/火險|工程|水險/.test(t)) return { line: 'property', autoKind: null };
  if (/健康傷害/.test(t)) return { line: 'accident', autoKind: null };
  if (/個人新種/.test(t)) return { line: termDays !== null && termDays < 300 ? 'travel' : 'other', autoKind: null };
  if (/企業新種/.test(t)) return { line: 'property', autoKind: null };
  return { line: 'other', autoKind: null };
}

/** 沒有總覽表時，依明細的險種名稱推測險種別 */
export function guessFubonPcType(itemNames: string[], hasPlate: boolean): string {
  const s = itemNames.join('|');
  if (hasPlate) return /強制/.test(s) ? '汽車強制險' : '汽車任意險';
  if (/家庭財物|住宅|地震基本/.test(s)) return '住宅火險';
  if (/旅行|旅遊|班機/.test(s)) return '個人新種險';
  if (/傷害/.test(s)) return '健康傷害險';
  if (/煙燻|營業生財|營業裝修|貨物|爆炸/.test(s)) return '企業火險';
  if (/公共意外責任/.test(s)) return '企業新種險';
  return '產險';
}
