/**
 * insure80 報表解析：
 *  - 保單人員：客戶本人＋親屬的姓名、性別、生日
 *  - 主附約內容：每個「編號」一張保單，含主約與附約明細；一張保單可能跨頁（表頭重印）
 *  - 查詢目錄：內容已包含在主附約內容，不需要
 * 一位客戶 2 份 PDF，可一次全選上傳，依姓名自動分組。
 */
import { guessCategory } from './classify';
import { assignToColumns, columnsFromHeader, money, norm } from './layout';
import type { DocKind, ImportCoverage, ImportPayload, ImportPerson, ImportPolicy, LineOfBusiness, TextItem } from './types';

function prep(items: TextItem[]): TextItem[] {
  return items.map((i) => ({ ...i, str: norm(i.str).trim() })).filter((i) => i.str && !/服務人員|本資料僅供參考/.test(i.str));
}

export function detectInsure80(items: TextItem[]): DocKind {
  const text = items.map((i) => norm(i.str)).join('');
  if (!text.includes('報表計算日期')) return 'unknown';
  if (text.includes('主附約內容')) return 'insure80_policies';
  if (text.includes('保單人員')) return 'insure80_people';
  if (text.includes('查詢目錄')) return 'insure80_index';
  return 'unknown';
}

/** 「88‧1999.07.12」「106·2017.06.06」→ 西元日期 */
export function insure80Date(s: string): string | null {
  const m = /(\d{4})\.(\d{1,2})\.(\d{1,2})/.exec(s);
  return m ? `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}` : null;
}

function lines(items: TextItem[]): string[][] {
  const out: TextItem[][] = [];
  for (const it of [...items].sort((a, b) => a.page - b.page || a.y - b.y || a.x - b.x)) {
    const l = out.find((x) => x[0].page === it.page && Math.abs(x[0].y - it.y) <= 3);
    if (l) l.push(it);
    else out.push([it]);
  }
  return out.map((l) => l.sort((a, b) => a.x - b.x).map((i) => i.str));
}

export interface Insure80Person {
  name: string;
  gender: 'M' | 'F' | null;
  birthday: string | null;
}

export function parsePeople(raw: TextItem[]): { reportDate: string | null; customer: Insure80Person | null; relatives: Insure80Person[] } {
  const ls = lines(prep(raw)).map((l) => l.join(' '));
  let section: 'none' | 'customer' | 'relatives' = 'none';
  let reportDate: string | null = null;
  let customer: Insure80Person | null = null;
  const relatives: Insure80Person[] = [];
  let cur: Insure80Person | null = null;
  for (const l of ls) {
    const rd = /報表計算日期:?\s*(\d{4}-\d{2}-\d{2})/.exec(l);
    if (rd) {
      reportDate = rd[1];
      continue;
    }
    if (/^客戶$/.test(l)) {
      section = 'customer';
      continue;
    }
    if (/^親屬$/.test(l)) {
      section = 'relatives';
      continue;
    }
    if (section === 'none') continue;
    if (/性別|生日/.test(l)) {
      if (!cur) continue;
      const g = /性別\s*:?\s*([男女])/.exec(l);
      if (g) cur.gender = g[1] === '男' ? 'M' : 'F';
      const b = /生日\s*:?\s*([\d‧·.\s]+)/.exec(l);
      if (b) cur.birthday = insure80Date(b[1]);
      continue;
    }
    const name = section === 'relatives' ? /^\d+\.\s*(.+)$/.exec(l)?.[1] : l;
    if (!name) continue;
    cur = { name: name.replace(/\s/g, ''), gender: null, birthday: null };
    if (section === 'customer' && !customer) customer = cur;
    else if (section === 'relatives') relatives.push(cur);
  }
  return { reportDate, customer, relatives };
}

export interface Insure80Row {
  insured: string;
  effective_date: string | null;
  is_rider: boolean;
  code: string | null;
  name: string;
  term: string;
  sum_text: string;
  premium: number | null;
  premium_type: string;
}

export interface Insure80Policy {
  no: string;
  company: string;
  frequency: string;
  holder: string;
  payer: string;
  status: string;
  beneficiary: string;
  policy_no: string;
  premium: number | null;
  rows: Insure80Row[];
}

const LABELS = ['公司:', '繳別:', '要保人:', '保單狀況:', '保單號碼:', '保費:', '繳費人:', '身故受益人:'];

function kv(block: TextItem[], label: string): string {
  const lab = block.find((i) => i.str === label || i.str.startsWith(label));
  if (!lab) return '';
  if (lab.str.length > label.length) return lab.str.slice(label.length).trim();
  const right = block
    .filter((i) => i !== lab && Math.abs(i.y - lab.y) <= 3 && i.x > lab.x && !LABELS.includes(i.str))
    .sort((a, b) => a.x - b.x)[0];
  return right && right.x - (lab.x + lab.w) < 120 ? right.str.trim() : '';
}

export function parsePolicies(raw: TextItem[]): { reportDate: string | null; policies: Insure80Policy[] } {
  const items = prep(raw);
  const rd = items.find((i) => /^\d{4}-\d{2}-\d{2}$/.test(i.str));
  const out: Insure80Policy[] = [];
  const pages = [...new Set(items.map((i) => i.page))];
  for (const p of pages) {
    const pageItems = items.filter((i) => i.page === p);
    const anchors = pageItems.filter((i) => /^編號:?\s*\d+/.test(i.str)).sort((a, b) => a.y - b.y);
    anchors.forEach((a, k) => {
      const next = anchors[k + 1];
      const block = pageItems.filter((i) => i.y >= a.y - 2 && (!next || i.y < next.y - 2));
      const no = /\d+/.exec(a.str)![0];
      const policyNo = kv(block, '保單號碼:').replace(/\s/g, '');
      const head = block.find((i) => i.str === '被保人');
      const rows: Insure80Row[] = [];
      if (head) {
        const headCells = block.filter((i) => Math.abs(i.y - head.y) <= 3);
        const cols = columnsFromHeader(headCells, 0);
        const ci = (l: string) => cols.findIndex((c) => c.label === l);
        const body = block.filter((i) => i.y > head.y + 3);
        const dateIdx = ci('生效日');
        const rowAnchors = body.filter((i) => /\d{4}\.\d{1,2}\.\d{1,2}/.test(i.str) && Math.abs(i.x + i.w / 2 - cols[dateIdx].center) < 60).sort((x, y) => x.y - y.y);
        for (const ra of rowAnchors) {
          const band = body.filter((i) => rowAnchors.every((o) => Math.abs(i.y - ra.y) <= Math.abs(i.y - o.y)) && Math.abs(i.y - ra.y) < 25);
          const v = assignToColumns(band, cols);
          const g = (l: string) => (ci(l) >= 0 ? v[ci(l)] : '');
          // 契約名稱常折成兩行、第二行較短，依起始 x 落在「主附約」與「繳費年期」表頭之間來取，不靠中心點
          const kindHead = headCells.find((i) => i.str === '主附約');
          const termHead = headCells.find((i) => i.str === '繳費年期');
          const contract =
            kindHead && termHead
              ? band
                  .filter((i) => i.x > kindHead.x + kindHead.w + 2 && i.x < termHead.x - 2)
                  .sort((x, y) => x.y - y.y || x.x - y.x)
                  .map((i) => i.str)
                  .join('')
              : g('契約名稱');
          const kindCell = kindHead ? band.filter((i) => i.x >= kindHead.x - 15 && i.x <= kindHead.x + kindHead.w + 2).map((i) => i.str).join('') : g('主附約');
          const m = /^([A-Za-z0-9]{1,6})\s*[.．·・]\s*(.+)$/.exec(contract);
          rows.push({
            insured: g('被保人').replace(/\s/g, ''),
            effective_date: insure80Date(g('生效日')),
            is_rider: kindCell.trim() === '附',
            code: m ? m[1].toUpperCase() : null,
            name: m ? m[2] : contract,
            term: g('繳費年期'),
            sum_text: g('保額'),
            premium: money(g('保費')),
            premium_type: g('保費類型'),
          });
        }
      }
      const existing = out.find((x) => x.no === no && x.policy_no === policyNo);
      if (existing) {
        existing.rows.push(...rows); // 跨頁：同一張保單的後續明細
        return;
      }
      out.push({
        no,
        company: kv(block, '公司:'),
        frequency: kv(block, '繳別:'),
        holder: kv(block, '要保人:').replace(/\s/g, ''),
        payer: kv(block, '繳費人:').replace(/\s/g, ''),
        status: kv(block, '保單狀況:'),
        beneficiary: kv(block, '身故受益人:'),
        policy_no: policyNo,
        premium: money(kv(block, '保費:')),
        rows,
      });
    });
  }
  return { reportDate: rd?.str ?? null, policies: out };
}

// ---------- 轉換 ----------

/** 壽險公司的「傷害保險附約：身故及殘廢」是傷害險，不是失能險 */
export function lifeCategory(name: string): string {
  if (/(傷害|平安|意外)(保險|險)/.test(name) && !/醫療/.test(name)) return 'accident';
  return guessCategory(name);
}

const LIFE_INSURERS = ['國泰', '富邦', '南山', '新光', '台灣', '全球', '遠雄', '安聯', '保誠', '中國', '宏泰', '三商美邦', '凱基', '友邦', '元大', '第一金', '合作金庫', '台銀', '保德信', '法國巴黎', '安達', '國寶', '幸福', '朝陽'];

/** 「國泰」→「國泰人壽」；已含人壽／產險／產物者不變 */
export function insurerName(s: string): string {
  const t = s.trim();
  if (!t || /人壽|產險|產物|保險/.test(t)) return t;
  return LIFE_INSURERS.includes(t) ? `${t}人壽` : t;
}

const FREQ: Record<string, ImportPolicy['payment_frequency']> = { 年繳: 'annual', 半年繳: 'semiannual', 季繳: 'quarterly', 月繳: 'monthly', 躉繳: 'single' };

export function lineFromName(name: string): LineOfBusiness {
  if (/醫療|健康|防癌|癌|長期照顧|長照|重大疾病|手術/.test(name)) return 'health';
  if (/傷害|意外|平安/.test(name)) return 'accident';
  return 'life';
}

/** 「100萬元」「1,000元」「2單位」 */
export function sumInsured(s: string): { value: number | null; unit: string | null } {
  const t = s.replace(/[,\s]/g, '');
  let m = /^([\d.]+)萬元?$/.exec(t);
  if (m) return { value: Math.round(Number(m[1]) * 10000), unit: '元' };
  m = /^([\d.]+)元$/.exec(t);
  if (m) return { value: Math.round(Number(m[1])), unit: '元' };
  m = /^([\d.]+)(單位|計劃|計畫|口)$/.exec(t);
  if (m) return { value: Math.round(Number(m[1])), unit: m[2] };
  return { value: null, unit: null };
}

function addYears(d: string, n: number): string {
  const [y, m, dd] = d.split('-').map(Number);
  const last = new Date(Date.UTC(y + n, m, 0)).getUTCDate();
  return `${y + n}-${String(m).padStart(2, '0')}-${String(Math.min(dd, last)).padStart(2, '0')}`;
}

/** 保險年齡：足歲＋超過半年進一歲 */
export function insuranceAge(birthday: string, on: string): number {
  let age = Number(on.slice(0, 4)) - Number(birthday.slice(0, 4));
  if (on.slice(5) < birthday.slice(5)) age--;
  const half = addYears(birthday, age).replace(/^(\d{4})-(\d{2})/, (_, y, m) => {
    const mm = Number(m) + 6;
    return mm > 12 ? `${Number(y) + 1}-${String(mm - 12).padStart(2, '0')}` : `${y}-${String(mm).padStart(2, '0')}`;
  });
  return on > half ? age + 1 : age;
}

/** 繳費期滿日：「20年」＝生效日＋20 年；「75歲」＝被保險人保險年齡達 75 歲的保單週年日 */
export function premiumEndDate(effective: string | null, term: string, birthday: string | null): string | null {
  if (!effective) return null;
  const y = /^(\d+)年$/.exec(term.replace(/\s/g, ''));
  if (y) return addYears(effective, Number(y[1]));
  const a = /^(?:至)?(\d+)歲$/.exec(term.replace(/\s/g, ''));
  if (a && birthday) {
    for (let k = 0; k <= 110; k++) {
      const anniv = addYears(effective, k);
      if (insuranceAge(birthday, anniv) >= Number(a[1])) return anniv;
    }
  }
  return null;
}

/** 整張保單的繳費期滿日＝各主附約期滿日中最晚者（有任何一列推算不出就留空） */
function policyPremiumEnd(rows: Insure80Row[], birthdayOf: (name: string) => string | null): string | null {
  let max: string | null = null;
  for (const r of rows) {
    const d = premiumEndDate(r.effective_date, r.term, birthdayOf(r.insured));
    if (!d) return null;
    if (!max || d > max) max = d;
  }
  return max;
}

export function buildInsure80Payload(docs: { name: string; kind: DocKind; items: TextItem[] }[]): ImportPayload {
  const files: ImportPayload['files'] = [];
  const warnings: string[] = [];
  const people: ImportPerson[] = [];
  const relations: NonNullable<ImportPayload['relations']> = [];
  const groups: { file: string; refs: string[] }[] = [];

  const personFor = (p: { name: string; birthday: string | null; gender?: 'M' | 'F' | null }, scope: string[] | null): ImportPerson => {
    // 先在同一位客戶的人員中找同名者，再以姓名＋生日找全部
    let hit = scope ? people.find((x) => scope.includes(x.ref) && x.name === p.name) : undefined;
    hit ??= p.birthday ? people.find((x) => x.name === p.name && x.birthday === p.birthday) : undefined;
    if (hit) {
      if (p.birthday && !hit.birthday) hit.birthday = p.birthday;
      if (p.gender && !hit.gender) hit.gender = p.gender;
      return hit;
    }
    const np: ImportPerson = { ref: `P${people.length + 1}`, kind: 'person', name: p.name, birthday: p.birthday, gender: p.gender ?? null };
    people.push(np);
    return np;
  };

  // 1) 保單人員
  for (const d of docs.filter((x) => x.kind === 'insure80_people')) {
    const r = parsePeople(d.items);
    if (!r.customer) {
      warnings.push(`${d.name}：讀不到客戶姓名`);
      files.push({ name: d.name, kind: d.kind, count: 0 });
      continue;
    }
    const c = personFor(r.customer, null);
    const refs = [c.ref];
    for (const rel of r.relatives) {
      const p = personFor(rel, null);
      refs.push(p.ref);
      if (!relations.some((x) => (x.from_ref === c.ref && x.to_ref === p.ref) || (x.from_ref === p.ref && x.to_ref === c.ref))) relations.push({ from_ref: c.ref, to_ref: p.ref, relation: null });
    }
    groups.push({ file: d.name, refs });
    files.push({ name: d.name, kind: d.kind, count: refs.length });
  }

  // 2) 主附約內容：依姓名找出屬於哪一位客戶
  const policies: ImportPolicy[] = [];
  for (const d of docs.filter((x) => x.kind === 'insure80_policies')) {
    const r = parsePolicies(d.items);
    files.push({ name: d.name, kind: d.kind, count: r.policies.length });
    const names = new Set(r.policies.flatMap((p) => [p.holder, p.payer, ...p.rows.map((x) => x.insured)]).filter(Boolean));
    let best: { refs: string[]; score: number } | null = null;
    for (const g of groups) {
      const score = [...names].filter((n) => g.refs.some((ref) => people.find((x) => x.ref === ref)!.name === n)).length;
      if (score > 0 && (!best || score > best.score)) best = { refs: g.refs, score };
    }
    if (!best) warnings.push(`${d.name}：找不到對應的「保單人員」報表，客戶生日將空白`);
    const scope = best?.refs ?? [];
    for (const p of r.policies) {
      const w: string[] = [];
      const main = p.rows.find((x) => !x.is_rider) ?? p.rows[0];
      if (!main) {
        warnings.push(`${d.name} 編號 ${p.no}：沒有讀到主附約明細`);
        continue;
      }
      const holder = personFor({ name: p.holder || main.insured, birthday: null }, scope);
      const insured = personFor({ name: main.insured, birthday: null }, scope);
      if (best) for (const ref of [holder.ref, insured.ref]) if (!scope.includes(ref)) scope.push(ref);
      const rowSum = p.rows.reduce((s, x) => s + (x.premium ?? 0), 0);
      if (p.premium !== null && rowSum !== p.premium) w.push(`保單保費 ${p.premium.toLocaleString()} 元與主附約合計 ${rowSum.toLocaleString()} 元不同，請核對`);
      const coverages: ImportCoverage[] = p.rows.map((x) => {
        const ins = personFor({ name: x.insured, birthday: null }, scope);
        const si = sumInsured(x.sum_text);
        return {
          code: x.code,
          item_name: x.name,
          category: lifeCategory(x.name),
          sum_insured: si.value,
          unit: si.unit,
          premium: x.premium,
          is_rider: x.is_rider,
          insured_ref: ins.ref,
          effective_date: x.effective_date,
          payment_term: /^\d+歲$/.test(x.term) ? `至${x.term}` : x.term,
          premium_type: x.premium_type || null,
        };
      });
      const freq = FREQ[p.frequency.replace(/\s/g, '')] ?? null;
      if (p.frequency && !freq) w.push(`繳別「${p.frequency}」無法辨識`);
      policies.push({
        ref: `L${policies.length + 1}`,
        insurer: insurerName(p.company),
        policy_no: p.policy_no || null,
        line_of_business: lineFromName(main.name),
        product_type: main.code ?? '',
        product_name: main.name,
        policyholder_ref: holder.ref,
        insured_ref: insured.ref,
        effective_date: main.effective_date,
        expiry_date: null,
        premium_end_date: policyPremiumEnd(p.rows, (n) => personFor({ name: n, birthday: null }, scope).birthday ?? null),
        premium: p.premium,
        payment_frequency: freq,
        payer_name: p.payer || null,
        beneficiaries: p.beneficiary && p.beneficiary !== '-' ? p.beneficiary.split(/[、,，]/).map((n) => ({ name: n.trim() })) : null,
        status_text: p.status || null,
        coverages,
        warnings: w,
      });
    }
  }

  for (const d of docs.filter((x) => x.kind === 'insure80_index')) files.push({ name: d.name, kind: d.kind, count: 0 });
  return { source: 'insure80', files, people, policies, relations, warnings };
}
