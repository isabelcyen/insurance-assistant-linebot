/**
 * 保單 PDF 匯入：瀏覽器端解析後送到後端的統一格式。
 * PDF 只在瀏覽器內讀取，伺服器只收到這份整理好的欄位（不含原檔）。
 */

/** pdf.js 讀出的一段文字；座標單位為 pt，y 由頁面上緣往下算 */
export interface TextItem {
  page: number;
  x: number;
  y: number;
  w: number;
  h: number;
  str: string;
}

export type ImportSource = 'fubon_pc' | 'insure80' | 'fubon_life';

export type DocKind =
  | 'fubon_pc_overview' // 富邦產險 產險保單總覽查詢
  | 'fubon_pc_detail' // 富邦產險 產險保單查詢（明細）
  | 'insure80_people' // insure80 保單人員
  | 'insure80_policies' // insure80 主附約內容
  | 'insure80_index' // insure80 查詢目錄（不需要）
  | 'unknown';

export interface ImportPerson {
  /** 本批次內的參照代號 */
  ref: string;
  kind: 'person' | 'company';
  name: string;
  /** 身分證號或統一編號（只用來比對，後端加密存放） */
  national_id?: string | null;
  birthday?: string | null; // YYYY-MM-DD
  gender?: 'M' | 'F' | null;
  mobile?: string | null;
  phone?: string | null;
  email?: string | null;
  address?: string | null;
}

export interface ImportCoverage {
  code?: string | null;
  item_name: string;
  category: string;
  sum_insured?: number | null;
  unit?: string | null;
  deductible?: string | null;
  premium?: number | null;
  is_rider?: boolean;
  /** 壽險：這一列的被保險人（可能是親屬） */
  insured_ref?: string | null;
  effective_date?: string | null;
  /** 繳費年期原文，例如「20年」「至75歲」 */
  payment_term?: string | null;
  /** 保障／理財 */
  premium_type?: string | null;
}

export type LineOfBusiness = 'life' | 'health' | 'accident' | 'property' | 'auto' | 'travel' | 'other';

export interface ImportPolicy {
  ref: string;
  insurer: string;
  policy_no?: string | null;
  line_of_business: LineOfBusiness;
  /** 險種別（原文，例如「住宅火險」「汽車任意險」） */
  product_type: string;
  auto_kind?: 'compulsory' | 'voluntary' | null;
  product_name?: string | null;
  policyholder_ref: string;
  insured_ref: string;
  effective_date?: string | null;
  expiry_date?: string | null;
  premium?: number | null;
  /** 繳費期滿日（壽險；依繳費年期推算） */
  premium_end_date?: string | null;
  payment_frequency?: 'annual' | 'semiannual' | 'quarterly' | 'monthly' | 'single' | null;
  payer_name?: string | null;
  beneficiaries?: { name: string; relation?: string | null; share?: string | null }[] | null;
  payment_method?: string | null;
  /** 原文狀態，例如「生效」 */
  status_text?: string | null;
  plate?: string | null;
  property_address?: string | null;
  coverages: ImportCoverage[];
  /** 交易日／受理日（比對用） */
  transaction_date?: string | null;
  /** 解析時發現、需要人工確認的事項 */
  warnings: string[];
}

export interface ImportPayload {
  source: ImportSource;
  files: { name: string; kind: DocKind; count: number }[];
  people: ImportPerson[];
  policies: ImportPolicy[];
  /** 人員關係（insure80 的客戶與親屬；relation 由使用者在預覽時選） */
  relations?: { from_ref: string; to_ref: string; relation: string | null }[];
  /** 整批的提醒（例如有明細找不到總覽） */
  warnings: string[];
}
