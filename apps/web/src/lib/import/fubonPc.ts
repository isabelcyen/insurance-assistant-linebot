/**
 * 富邦產險（菁英網）報表解析：
 *  - 產險保單總覽查詢（各險種別格式相同）：一列一張保單，有身分證號、險種別、車牌、保費、保期，但沒有保單號碼
 *  - 產險保單查詢（明細）：單張保單的保單號碼、聯絡資料、險種明細
 * 兩者可以一起上傳，系統依「被保險人姓名＋保期＋保費（＋車牌）」把明細併回總覽。
 */
import { fubonPcLine, guessCategory, guessFubonPcType } from './classify';
import { assignToColumns, columnsFromHeader, daysBetween, mergeCells, money, norm, rocDate, rocRange, valueRightOf } from './layout';
import type { DocKind, ImportCoverage, ImportPayload, ImportPerson, ImportPolicy, TextItem } from './types';

const DATE_RE = /^\d{2,3}\/\d{2}\/\d{2}$/;

/** 頁首（列印時間、系統名稱）、頁尾（網址、頁碼）不是資料 */
function isChrome(it: TextItem): boolean {
  const s = it.str;
  return /菁英網|^https?:|SSO\.do|^\d+\/\d+$|^\d{4}\/\d{1,2}\/\d{1,2}\s*(上午|下午)/.test(s) || /^(上午|下午)\d/.test(s);
}

export function prepare(items: TextItem[]): TextItem[] {
  return items.map((i) => ({ ...i, str: norm(i.str) })).filter((i) => i.str.trim() && !isChrome(i));
}

export function detectFubonPc(items: TextItem[]): DocKind {
  const text = items.map((i) => norm(i.str)).join('');
  if (text.includes('產險保單總覽查詢')) return 'fubon_pc_overview';
  if (text.includes('產險保單查詢') && text.includes('保單號碼')) return 'fubon_pc_detail';
  return 'unknown';
}

export interface OverviewRow {
  transaction_date: string | null;
  insured_id: string;
  insured_name: string;
  holder_id: string;
  holder_name: string;
  product_type: string;
  plate: string | null;
  premium: number | null;
  from: string | null;
  to: string | null;
  status: string | null;
}

const FIELD_KEYS: [string, keyof OverviewRow | 'period' | 'tdate'][] = [
  ['交易', 'tdate'],
  ['被保人身分', 'insured_id'],
  ['被保人姓', 'insured_name'],
  ['要保人身分', 'holder_id'],
  ['要保人姓', 'holder_name'],
  ['險種', 'product_type'],
  ['車牌', 'plate'],
  ['保費', 'premium'],
  ['保期', 'period'],
  ['狀態', 'status'],
];

export function parseOverview(raw: TextItem[]): OverviewRow[] {
  const items = prepare(raw);
  const rows: OverviewRow[] = [];
  const pages = [...new Set(items.map((i) => i.page))];
  for (const p of pages) {
    const pageItems = items.filter((i) => i.page === p);
    const tx = pageItems.find((i) => i.str.startsWith('交易'));
    if (!tx) continue;
    const dateItems = pageItems.filter((i) => DATE_RE.test(i.str.trim()) && i.y > tx.y);
    // 交易日欄：與表頭「交易日」水平重疊的日期
    const anchors = dateItems.filter((d) => d.x < tx.x + 40 && d.x + d.w > tx.x - 20).sort((a, b) => a.y - b.y);
    if (!anchors.length) continue;
    const title = pageItems.find((i) => i.str.includes('產險保單總覽查詢'));
    const header = pageItems.filter((i) => i.y >= (title ? title.y + 6 : tx.y - 30) && i.y < anchors[0].y - 15 && i !== title);
    const cols = columnsFromHeader(header);
    const colField = cols.map((c) => FIELD_KEYS.find(([k]) => c.label.includes(k))?.[1] ?? null);
    anchors.forEach((a, idx) => {
      const prev = anchors[idx - 1];
      const next = anchors[idx + 1];
      const band = pageItems.filter((i) => {
        if (i.y < a.y - 20 || i.y > a.y + 20) return false;
        if (prev && Math.abs(i.y - prev.y) < Math.abs(i.y - a.y)) return false;
        if (next && Math.abs(i.y - next.y) < Math.abs(i.y - a.y)) return false;
        return !/^\d+\.\s/.test(i.str); // 表格下方的說明文字
      });
      const vals = assignToColumns(band, cols);
      const get = (f: string) => {
        const i = colField.indexOf(f as never);
        return i >= 0 ? vals[i].replace(/\s/g, '') : '';
      };
      const period = rocRange(get('period'));
      const insuredId = get('insured_id');
      if (!insuredId) return;
      rows.push({
        transaction_date: rocDate(get('tdate')),
        insured_id: insuredId.toUpperCase(),
        insured_name: get('insured_name'),
        holder_id: get('holder_id').toUpperCase(),
        holder_name: get('holder_name'),
        // 列印跨頁時最後一個字可能被切掉（例如「汽車任意」）
        product_type: get('product_type').replace(/(強制|任意)$/, '$1險'),
        plate: get('plate') ? get('plate').toUpperCase() : null,
        premium: money(get('premium')),
        from: period.from,
        to: period.to,
        status: get('status') || null,
      });
    });
  }
  return rows;
}

export interface DetailDoc {
  policy_no: string | null;
  accepted_date: string | null;
  insured_name: string | null;
  from: string | null;
  to: string | null;
  total_premium: number | null;
  holder_mobile: string | null;
  insured_mobile: string | null;
  phone: string | null;
  email: string | null;
  address: string | null;
  birthday: string | null;
  property_address: string | null;
  payment_method: string | null;
  plate: string | null;
  status: string | null;
  coverages: ImportCoverage[];
}

const DETAIL_LABELS = new Set([
  '保單號碼', '受理日', '入帳日', '繳費狀況', '保險起訖時間', '經辦代號', '電話', '要保人手機', '被保險人手機', '住址', '標的物地址', '繳費方式',
  '卡號/帳號', '電子保單', '保單狀態', '富壽同意註記', '被保險人', '資料', '被保險人資料', '被保險人姓名', '保費資料', '總保費', 'email', '出生年月日',
  '車牌', '信用卡有效期限', '營業機車附加條款', '贈送道路救援', '駕駛人傷害險名冊', '實支N/Y', '保單資料', '電話/手機資料', '險種代號', '險種名稱', '自負額', '保費', '保額',
]);

function detailValue(cells: TextItem[], label: string): string | null {
  const lab = cells.find((c) => c.str.trim() === label);
  if (!lab) return null;
  const right = cells
    .filter((c) => c.page === lab.page && c !== lab && Math.abs(c.y - lab.y) <= 3 && c.x >= lab.x + lab.w - 1 && c.x - (lab.x + lab.w) < 240)
    .sort((a, b) => a.x - b.x)[0];
  if (!right || DETAIL_LABELS.has(right.str.trim())) return null;
  return right.str.trim();
}

export function parseDetail(raw: TextItem[]): DetailDoc {
  const items = prepare(raw);
  const cells = mergeCells(items);
  const v = (l: string) => detailValue(cells, l);
  const period = rocRange(v('保險起訖時間')?.replace(/\s/g, ''));
  const plate = v('車牌');

  // 險種明細表
  const coverages: ImportCoverage[] = [];
  const head = cells.find((c) => c.str.trim() === '險種代號');
  if (head) {
    const headCells = cells.filter((c) => c.page === head.page && Math.abs(c.y - head.y) <= 3);
    const cols = columnsFromHeader(headCells, 0);
    const idx = (k: string) => cols.findIndex((c) => c.label === k);
    const [iCode, iName, iDed, iPrem, iAmt] = [idx('險種代號'), idx('險種名稱'), idx('自負額'), idx('保費'), idx('保額')];
    const body = cells.filter((c) => (c.page > head.page || (c.page === head.page && c.y > head.y + 3)) && !/回上一頁/.test(c.str));
    const lines: TextItem[][] = [];
    for (const c of body.sort((a, b) => a.page - b.page || a.y - b.y)) {
      const l = lines.find((x) => x[0].page === c.page && Math.abs(x[0].y - c.y) <= 3);
      if (l) l.push(c);
      else lines.push([c]);
    }
    for (const l of lines) {
      const vals = assignToColumns(l, cols);
      const code = iCode >= 0 ? vals[iCode] : '';
      const name = iName >= 0 ? vals[iName] : '';
      if (!name || !/^[A-Z0-9]{1,6}$/i.test(code)) continue;
      const amt = iAmt >= 0 ? vals[iAmt] : '';
      const ded = iDed >= 0 ? vals[iDed] : '';
      coverages.push({
        code: code.toUpperCase(),
        item_name: name,
        category: guessCategory(name),
        sum_insured: money(amt),
        unit: amt ? '元' : null,
        deductible: ded && ded !== '無' ? ded : null,
        premium: iPrem >= 0 ? money(vals[iPrem]) : null,
        is_rider: false,
      });
    }
  }

  return {
    policy_no: v('保單號碼')?.replace(/\s/g, '') ?? null,
    accepted_date: rocDate(v('受理日')),
    insured_name: v('被保險人姓名'),
    from: period.from,
    to: period.to,
    total_premium: money(v('總保費')),
    holder_mobile: v('要保人手機'),
    insured_mobile: v('被保險人手機'),
    phone: v('電話'),
    email: v('email'),
    address: v('住址'),
    birthday: rocDate(v('出生年月日')),
    property_address: v('標的物地址'),
    payment_method: v('繳費方式'),
    plate: plate ? plate.toUpperCase() : null,
    status: v('保單狀態'),
    coverages,
  };
}

const ID_RE = /^[A-Z][12]\d{8}$/;
const TAX_ID_RE = /^\d{8}$/;

/** 合併多份總覽與明細，產生匯入資料 */
export function buildFubonPcPayload(docs: { name: string; kind: DocKind; items: TextItem[] }[]): ImportPayload {
  const overviewByFile: OverviewRow[][] = [];
  const details: DetailDoc[] = [];
  const files: ImportPayload['files'] = [];
  const warnings: string[] = [];
  for (const d of docs) {
    if (d.kind === 'fubon_pc_overview') {
      const rows = parseOverview(d.items);
      overviewByFile.push(rows);
      files.push({ name: d.name, kind: d.kind, count: rows.length });
      if (!rows.length) warnings.push(`${d.name}：沒有讀到任何保單列`);
    } else if (d.kind === 'fubon_pc_detail') {
      const det = parseDetail(d.items);
      details.push(det);
      files.push({ name: d.name, kind: d.kind, count: 1 });
      if (!det.policy_no) warnings.push(`${d.name}：讀不到保單號碼`);
    }
  }

  const people: ImportPerson[] = [];
  const personRef = (name: string, id: string | null): ImportPerson => {
    const key = id || `name:${name}`;
    let p = people.find((x) => (x.national_id || `name:${x.name}`) === key);
    if (!p) {
      p = { ref: `P${people.length + 1}`, kind: id && TAX_ID_RE.test(id) ? 'company' : 'person', name, national_id: id };
      people.push(p);
    }
    return p;
  };

  // 同一份檔案內完全相同的兩列可能是兩張保單（例如同一人兩個住址），保留；
  // 不同檔案重複出現（同一份報表印兩次）則以出現最多次的檔案為準
  const maxCount = new Map<string, number>();
  for (const rows of overviewByFile) {
    const cnt = new Map<string, number>();
    for (const r of rows) {
      const k = JSON.stringify(r);
      cnt.set(k, (cnt.get(k) ?? 0) + 1);
    }
    for (const [k, n] of cnt) maxCount.set(k, Math.max(maxCount.get(k) ?? 0, n));
  }
  const uniqueRows: OverviewRow[] = [];
  for (const [k, n] of maxCount) for (let i = 0; i < n; i++) uniqueRows.push(JSON.parse(k));

  const usedDetail = new Set<number>();
  const policies: ImportPolicy[] = [];
  const findDetail = (r: OverviewRow) => {
    const i = details.findIndex(
      (d, k) =>
        !usedDetail.has(k) &&
        d.insured_name === r.insured_name &&
        d.from === r.from &&
        d.to === r.to &&
        (d.total_premium === null || r.premium === null || d.total_premium === r.premium) &&
        (!d.plate || !r.plate || d.plate.replace(/-/g, '') === r.plate.replace(/-/g, '')),
    );
    if (i >= 0) usedDetail.add(i);
    return i >= 0 ? details[i] : null;
  };

  const applyContact = (holder: ImportPerson, insured: ImportPerson, d: DetailDoc) => {
    if (d.birthday && !insured.birthday) insured.birthday = d.birthday;
    if (d.insured_mobile && !insured.mobile) insured.mobile = d.insured_mobile;
    if (d.holder_mobile && !holder.mobile) holder.mobile = d.holder_mobile;
    if (d.email && !holder.email) holder.email = d.email;
    if (d.address && !holder.address) holder.address = d.address;
    if (d.phone && !holder.phone) holder.phone = d.phone;
  };

  for (const r of uniqueRows) {
    const w: string[] = [];
    if (!ID_RE.test(r.insured_id) && !TAX_ID_RE.test(r.insured_id)) w.push(`被保險人身分證號格式看起來不對：${r.insured_id}`);
    const insured = personRef(r.insured_name, r.insured_id || null);
    const holder = r.holder_id ? personRef(r.holder_name, r.holder_id) : insured;
    const d = findDetail(r);
    if (d) applyContact(holder, insured, d);
    const term = r.from && r.to ? daysBetween(r.from, r.to) : null;
    const { line, autoKind } = fubonPcLine(r.product_type, term);
    if (d?.address && /^(\d{3})(.+?)\1/.test(d.address)) w.push('住址看起來有重複的片段，請確認');
    policies.push({
      ref: `F${policies.length + 1}`,
      insurer: '富邦產險',
      policy_no: d?.policy_no ?? null,
      line_of_business: line,
      product_type: r.product_type,
      auto_kind: autoKind,
      product_name: r.product_type,
      policyholder_ref: holder.ref,
      insured_ref: insured.ref,
      effective_date: r.from,
      expiry_date: r.to,
      premium: r.premium ?? d?.total_premium ?? null,
      payment_method: d?.payment_method ?? null,
      status_text: r.status ?? d?.status ?? null,
      plate: r.plate ?? d?.plate ?? null,
      property_address: d?.property_address ?? null,
      coverages: d?.coverages ?? [],
      transaction_date: r.transaction_date,
      warnings: w,
    });
  }

  // 找不到總覽的明細：要保人暫以被保險人代入
  details.forEach((d, k) => {
    if (usedDetail.has(k)) return;
    const insured = personRef(d.insured_name ?? '（未知）', null);
    if (d.birthday && !insured.birthday) insured.birthday = d.birthday;
    applyContact(insured, insured, d);
    const productType = guessFubonPcType(
      d.coverages.map((c) => c.item_name),
      !!d.plate,
    );
    const term = d.from && d.to ? daysBetween(d.from, d.to) : null;
    const { line, autoKind } = fubonPcLine(productType, term);
    policies.push({
      ref: `F${policies.length + 1}`,
      insurer: '富邦產險',
      policy_no: d.policy_no,
      line_of_business: line,
      product_type: productType,
      auto_kind: autoKind,
      product_name: productType,
      policyholder_ref: insured.ref,
      insured_ref: insured.ref,
      effective_date: d.from,
      expiry_date: d.to,
      premium: d.total_premium,
      payment_method: d.payment_method,
      status_text: d.status,
      plate: d.plate,
      property_address: d.property_address,
      coverages: d.coverages,
      transaction_date: d.accepted_date,
      warnings: ['沒有對應的總覽資料：險種別是推測的，要保人暫以被保險人代入，請確認'],
    });
  });

  return { source: 'fubon_pc', files, people, policies, warnings };
}
