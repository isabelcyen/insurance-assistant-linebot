/**
 * 台灣時間（Asia/Taipei，固定 UTC+8，無夏令時間）的日期工具。
 * 日期一律以 'YYYY-MM-DD' 字串表示，避免 Date 物件的時區陷阱。
 */
const TAIPEI_OFFSET_MS = 8 * 60 * 60 * 1000;

export type DateStr = string; // YYYY-MM-DD

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isDateStr(s: unknown): s is DateStr {
  if (typeof s !== 'string') return false;
  const m = DATE_RE.exec(s);
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}

function parse(d: DateStr): Date {
  if (!isDateStr(d)) throw new Error(`Invalid date: ${d}`);
  const [y, m, day] = d.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, day));
}

function fmt(d: Date): DateStr {
  return d.toISOString().slice(0, 10);
}

/** 目前時刻在台灣是哪一天 */
export function taipeiToday(now: Date = new Date()): DateStr {
  return fmt(new Date(now.getTime() + TAIPEI_OFFSET_MS));
}

/** 台灣時間的 HH:MM */
export function taipeiTime(now: Date = new Date()): string {
  return new Date(now.getTime() + TAIPEI_OFFSET_MS).toISOString().slice(11, 16);
}

/** ISO 時刻 → 台灣日期 */
export function isoToTaipeiDate(iso: string): DateStr {
  return taipeiToday(new Date(iso));
}

/** 台灣日期＋時間 → UTC ISO 字串 */
export function taipeiToIso(date: DateStr, time = '00:00'): string {
  const [h, mi] = time.split(':').map(Number);
  const base = parse(date).getTime() + (h * 60 + mi) * 60_000 - TAIPEI_OFFSET_MS;
  return new Date(base).toISOString();
}

export function addDays(d: DateStr, n: number): DateStr {
  const x = parse(d);
  x.setUTCDate(x.getUTCDate() + n);
  return fmt(x);
}

/** 加月份；月底溢位時取該月最後一天（例：8/31 + 6 個月 = 2/28 或 2/29） */
export function addMonths(d: DateStr, n: number): DateStr {
  const x = parse(d);
  const day = x.getUTCDate();
  x.setUTCDate(1);
  x.setUTCMonth(x.getUTCMonth() + n);
  const last = new Date(Date.UTC(x.getUTCFullYear(), x.getUTCMonth() + 1, 0)).getUTCDate();
  x.setUTCDate(Math.min(day, last));
  return fmt(x);
}

export function addYears(d: DateStr, n: number): DateStr {
  return addMonths(d, n * 12);
}

/** b - a 的天數 */
export function diffDays(a: DateStr, b: DateStr): number {
  return Math.round((parse(b).getTime() - parse(a).getTime()) / 86_400_000);
}

/** 星期幾（0=日） */
export function weekday(d: DateStr): number {
  return parse(d).getUTCDay();
}

const WD = ['日', '一', '二', '三', '四', '五', '六'];
/** 顯示格式：12/14（一） */
export function displayDate(d: DateStr): string {
  const [, m, day] = d.split('-');
  return `${Number(m)}/${Number(day)}（${WD[weekday(d)]}）`;
}

/** 民國年日期（113/12/31、113.12.31、1131231）→ 西元 YYYY-MM-DD；無法解析回傳 null */
export function rocToDate(s: string): DateStr | null {
  const t = s.trim();
  let m = /^(\d{2,3})[\/.\-](\d{1,2})[\/.\-](\d{1,2})$/.exec(t);
  if (!m) m = /^(\d{3})(\d{2})(\d{2})$/.exec(t);
  if (!m) return null;
  const y = Number(m[1]) + 1911;
  const out = `${y}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  return isDateStr(out) ? out : null;
}

/** 西元日期（2026/12/31、2026-12-31、2026.12.31、20261231）→ YYYY-MM-DD */
export function adToDate(s: string): DateStr | null {
  const t = s.trim();
  let m = /^(\d{4})[\/.\-](\d{1,2})[\/.\-](\d{1,2})$/.exec(t);
  if (!m) m = /^(\d{4})(\d{2})(\d{2})$/.exec(t);
  if (!m) return null;
  const out = `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  return isDateStr(out) ? out : null;
}

/** 實歲 */
export function ageOn(birthday: DateStr, on: DateStr): number {
  const [by, bm, bd] = birthday.split('-').map(Number);
  const [y, m, d] = on.split('-').map(Number);
  let age = y - by;
  if (m < bm || (m === bm && d < bd)) age--;
  return age;
}

/**
 * 保險年齡（常見規則：足歲，超過 6 個月加 1 歲）。各公司規則可能不同，僅供參考。
 */
export function insuranceAgeOn(birthday: DateStr, on: DateStr): number {
  const age = ageOn(birthday, on);
  const lastBirthday = addYears(birthday, age);
  const sixMonthsAfter = addMonths(lastBirthday, 6);
  return diffDays(sixMonthsAfter, on) > 0 ? age + 1 : age;
}
