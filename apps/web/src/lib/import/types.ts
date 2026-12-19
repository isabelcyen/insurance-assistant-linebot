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
  /** 整批的提醒（例如有明細找不到總覽） */
  warnings: string[];
}
