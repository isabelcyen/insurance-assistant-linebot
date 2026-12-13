/** 案件類型、狀態流程、顏色（規格 §2、§7） */

export const CASE_TYPES = ['new_business', 'renewal', 'claim', 'accident', 'prospect'] as const;
export type CaseType = (typeof CASE_TYPES)[number];

interface StatusDef {
  code: string;
  label: string;
  closed?: boolean; // 進入此狀態即結案
}

export const STATUS_FLOW: Record<CaseType, StatusDef[]> = {
  new_business: [
    { code: 'first_visit', label: '初訪' },
    { code: 'needs_analysis', label: '需求分析' },
    { code: 'proposal_sent', label: '建議書已提供' },
    { code: 'considering', label: '考慮中' },
    { code: 'application_signed', label: '要保書已簽' },
    { code: 'submitted', label: '送件' },
    { code: 'underwriting_inquiry', label: '照會中' },
    { code: 'underwriting_approved', label: '核保通過' },
    { code: 'issued', label: '契約成立', closed: true },
    { code: 'declined_by_customer', label: '客戶婉拒', closed: true },
  ],
  renewal: [
    { code: 'pending_contact', label: '待聯繫' },
    { code: 'contacted', label: '已聯繫' },
    { code: 'quoted', label: '已報價' },
    { code: 'renewed', label: '續保完成', closed: true },
    { code: 'not_renewed', label: '確定不續保', closed: true },
    { code: 'switched', label: '轉保他家', closed: true },
  ],
  claim: [
    { code: 'received', label: '受理' },
    { code: 'collecting_docs', label: '文件蒐集中' },
    { code: 'submitted', label: '已送件' },
    { code: 'reviewing', label: '保險公司審核中' },
    { code: 'supplement', label: '照會／補件' },
    { code: 'decided', label: '核定' },
    { code: 'paid', label: '已給付', closed: true },
    { code: 'rejected', label: '拒賠', closed: true },
  ],
  accident: [
    { code: 'received', label: '事故受理' },
    { code: 'collecting', label: '資料蒐集' },
    { code: 'negotiating', label: '協商／調解中' },
    { code: 'appraisal', label: '鑑定中' },
    { code: 'litigation', label: '訴訟中' },
    { code: 'settled', label: '和解／判決' },
    { code: 'closed', label: '結案', closed: true },
  ],
  prospect: [
    { code: 'potential', label: '潛在' },
    { code: 'contacted', label: '已接觸' },
    { code: 'interested', label: '有興趣' },
    { code: 'proposing', label: '提案' },
    { code: 'won', label: '成交（轉新件）', closed: true },
    { code: 'paused', label: '暫緩', closed: true },
    { code: 'lost', label: '放棄', closed: true },
  ],
};

export function initialStatus(t: CaseType): string {
  return STATUS_FLOW[t][0].code;
}

export function findStatus(t: CaseType, code: string): StatusDef | undefined {
  return STATUS_FLOW[t].find((s) => s.code === code);
}

export function statusLabel(t: CaseType, code: string): string {
  return findStatus(t, code)?.label ?? code;
}

export function isClosingStatus(t: CaseType, code: string): boolean {
  return !!findStatus(t, code)?.closed;
}

/** 每日總表分類：五種案件類型＋兩種跨案件標籤 */
export type DigestCategory = CaseType | 'doc_pending' | 'care';

export const CATEGORY_META: Record<DigestCategory, { label: string; color: string; icon: string }> = {
  new_business: { label: '新件', color: '#F28C28', icon: '🟠' },
  renewal: { label: '續保', color: '#2F80ED', icon: '🔵' },
  claim: { label: '理賠', color: '#E53935', icon: '🔴' },
  accident: { label: '車禍處理', color: '#8E1B2E', icon: '🚗💥' },
  prospect: { label: '開發', color: '#8E44AD', icon: '🟣' },
  doc_pending: { label: '文件待補齊', color: '#F2C94C', icon: '🟡' },
  care: { label: '客戶關懷', color: '#F48FB1', icon: '🩷' },
};

export const CATEGORY_ORDER: DigestCategory[] = ['new_business', 'renewal', 'claim', 'accident', 'prospect', 'doc_pending', 'care'];

export const CASE_TYPE_LABEL: Record<CaseType, string> = {
  new_business: '新件',
  renewal: '續保',
  claim: '理賠',
  accident: '車禍處理',
  prospect: '開發',
};
