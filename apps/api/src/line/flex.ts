/** 每日總表與案件卡片的 Flex Message（規格 §4.4） */
import { CATEGORY_META, CATEGORY_ORDER, type DigestCategory } from '../domain/cases';
import type { DigestCard, DigestPayload } from '../domain/digest';
import { displayDate } from '../lib/time';
import type { LineMessage } from './client';

const MAX_BUBBLES = 12; // LINE carousel 上限

function tx(text: string, extra: Record<string, unknown> = {}) {
  return { type: 'text', text: text || ' ', wrap: true, size: 'sm', ...extra };
}

export function digestSummaryBubble(p: DigestPayload, liffUrl: string) {
  const parts = CATEGORY_ORDER.filter((k) => p.counts[k] > 0).map((k) => `${CATEGORY_META[k].icon}${CATEGORY_META[k].label}${p.counts[k]}`);
  return {
    type: 'bubble',
    size: 'kilo',
    body: {
      type: 'box',
      layout: 'vertical',
      spacing: 'md',
      contents: [
        tx(`☀️ ${displayDate(p.date)} 今日小助理待辦 ${p.total} 件`, { weight: 'bold', size: 'md' }),
        tx(parts.length ? parts.join('  ') : '今天沒有待辦，好好休息 🙌', { color: '#555555' }),
        ...(p.counts.doc_pending || p.counts.care ? [tx('※ 黃色、粉色為附加標籤，分類加總可能大於總件數', { size: 'xxs', color: '#999999' })] : []),
      ],
    },
    footer: {
      type: 'box',
      layout: 'vertical',
      contents: [{ type: 'button', style: 'primary', height: 'sm', action: { type: 'uri', label: '開啟今日待辦清單', uri: `${liffUrl}/today` } }],
    },
  };
}

export function caseBubble(c: DigestCard, liffUrl: string) {
  const meta = CATEGORY_META[c.category];
  const tagText = c.tags.map((t: DigestCategory) => `${CATEGORY_META[t].icon}${CATEGORY_META[t].label}`).join(' ');
  const header = [
    tx(`${meta.icon} ${meta.label}｜${c.customerName}`, { weight: 'bold', color: '#FFFFFF', size: 'md' }),
    tx([c.status, tagText].filter(Boolean).join('  ') || ' ', { color: '#FFFFFFCC', size: 'xs' }),
  ];
  const body: unknown[] = [tx(c.title, { weight: 'bold' })];
  for (const l of c.lines.slice(0, 6)) body.push(tx(l, { color: '#333333' }));
  if (c.documents.length) body.push(tx(`📄 預備：${c.documents.slice(0, 6).join('、')}`, { color: '#8A6D00' }));

  const buttons: unknown[] = [];
  if (c.mobile) buttons.push({ type: 'button', height: 'sm', style: 'link', action: { type: 'uri', label: '📞 撥打', uri: `tel:${c.mobile.replace(/[^\d+]/g, '')}` } });
  if (c.caseId) {
    buttons.push({ type: 'button', height: 'sm', style: 'link', action: { type: 'postback', label: '🎤 口述／文字更新', data: `a=update&case=${c.caseId}`, displayText: `更新 ${c.title}` } });
    buttons.push({ type: 'button', height: 'sm', style: 'link', action: { type: 'uri', label: '✏️ 開啟案件', uri: `${liffUrl}/cases/${c.caseId}` } });
    buttons.push({ type: 'button', height: 'sm', style: 'link', action: { type: 'postback', label: '✓ 今日已處理', data: `a=ack&case=${c.caseId}`, displayText: `${c.title} 今日已處理` } });
  } else {
    buttons.push({ type: 'button', height: 'sm', style: 'link', action: { type: 'uri', label: '👤 客戶資料', uri: `${liffUrl}/customers/${c.customerId}` } });
  }
  // 文字對比：黃色背景用深色字
  const headerTextDark = c.category === 'doc_pending';
  if (headerTextDark) for (const h of header as Array<Record<string, unknown>>) h.color = '#333333';

  return {
    type: 'bubble',
    size: 'kilo',
    header: { type: 'box', layout: 'vertical', backgroundColor: meta.color, paddingAll: '12px', contents: header },
    body: { type: 'box', layout: 'vertical', spacing: 'sm', contents: body },
    footer: { type: 'box', layout: 'vertical', spacing: 'none', contents: buttons },
  };
}

function moreBubble(remaining: number, liffUrl: string) {
  return {
    type: 'bubble',
    size: 'kilo',
    body: {
      type: 'box',
      layout: 'vertical',
      justifyContent: 'center',
      contents: [tx(`還有 ${remaining} 件`, { weight: 'bold', align: 'center', size: 'md' })],
    },
    footer: { type: 'box', layout: 'vertical', contents: [{ type: 'button', style: 'primary', action: { type: 'uri', label: '查看全部', uri: `${liffUrl}/today` } }] },
  };
}

/** 產生推播訊息：1 則摘要＋1 則 carousel（最多 12 張，超過時最後一張為「查看全部」） */
export function digestMessages(p: DigestPayload, liffUrl: string): LineMessage[] {
  const summary = digestSummaryBubble(p, liffUrl);
  const msgs: LineMessage[] = [{ type: 'flex', altText: `今日小助理待辦 ${p.total} 件`, contents: summary }];
  if (p.cards.length === 0) return msgs;
  let bubbles: unknown[];
  if (p.cards.length <= MAX_BUBBLES) {
    bubbles = p.cards.map((c) => caseBubble(c, liffUrl));
  } else {
    bubbles = p.cards.slice(0, MAX_BUBBLES - 1).map((c) => caseBubble(c, liffUrl));
    bubbles.push(moreBubble(p.cards.length - (MAX_BUBBLES - 1), liffUrl));
  }
  msgs.push({ type: 'flex', altText: '今日待辦明細', contents: { type: 'carousel', contents: bubbles } });
  return msgs;
}

/** 案件清單（例如搜尋客戶姓名時） */
export function caseListCarousel(cards: DigestCard[], liffUrl: string, altText: string): LineMessage {
  return { type: 'flex', altText, contents: { type: 'carousel', contents: cards.slice(0, MAX_BUBBLES).map((c) => caseBubble(c, liffUrl)) } };
}

/** 語音／文字更新後的確認卡 */
export function confirmBubble(opts: { caseTitle: string; text: string; attachments: number; liffUrl: string; caseId: string }): LineMessage {
  return {
    type: 'flex',
    altText: `確認更新：${opts.caseTitle}`,
    contents: {
      type: 'bubble',
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        contents: [
          tx(`📝 確認更新：${opts.caseTitle}`, { weight: 'bold' }),
          tx(opts.text.slice(0, 1500) || '（無文字內容）'),
          ...(opts.attachments ? [tx(`📎 附件 ${opts.attachments} 個`, { color: '#666666' })] : []),
        ],
      },
      footer: {
        type: 'box',
        layout: 'horizontal',
        spacing: 'sm',
        contents: [
          { type: 'button', style: 'primary', height: 'sm', action: { type: 'postback', label: '儲存', data: `a=save&case=${opts.caseId}`, displayText: '儲存' } },
          { type: 'button', style: 'secondary', height: 'sm', action: { type: 'uri', label: '修改', uri: `${opts.liffUrl}/cases/${opts.caseId}?draft=1` } },
          { type: 'button', style: 'secondary', height: 'sm', action: { type: 'postback', label: '取消', data: `a=cancel&case=${opts.caseId}`, displayText: '取消' } },
        ],
      },
    },
  };
}
