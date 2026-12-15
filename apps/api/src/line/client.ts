/** LINE Messaging API 最小客戶端 */
export type LineMessage = Record<string, unknown>;

const API = 'https://api.line.me/v2/bot';
const DATA_API = 'https://api-data.line.me/v2/bot';

export class LineClient {
  private token: string;
  private fetcher: typeof fetch;
  constructor(token: string, fetcher?: typeof fetch) {
    // 從網頁複製貼上時常帶到前後空白或換行，會讓 Authorization 標頭失效
    this.token = (token ?? '').trim();
    // 不能直接存 fetch 再用 this.fetcher() 呼叫：Workers 的 fetch 被當成物件方法呼叫時會丟 "Illegal invocation"
    this.fetcher = fetcher ?? ((input, init) => fetch(input, init));
  }

  /** 檢查 access token 是否有效（GET /v2/bot/info），回傳 HTTP 狀態碼 */
  async checkToken(): Promise<number> {
    const res = await this.fetcher(`${API}/info`, { headers: { authorization: `Bearer ${this.token}` } });
    return res.status;
  }

  private async call(url: string, body: unknown, retryKey?: string): Promise<void> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      authorization: `Bearer ${this.token}`,
    };
    if (retryKey) headers['X-Line-Retry-Key'] = retryKey;
    const res = await this.fetcher(url, { method: 'POST', headers, body: JSON.stringify(body) });
    // 409 表示同一 retry key 已成功送出過，視為成功
    if (!res.ok && res.status !== 409) {
      throw new LineApiError(res.status, await res.text());
    }
  }

  /** 回覆（不計入推播額度）；一次最多 5 則 */
  reply(replyToken: string, messages: LineMessage[]): Promise<void> {
    return this.call(`${API}/message/reply`, { replyToken, messages: messages.slice(0, 5) });
  }

  /** 推播（計入額度）。retryKey 須為 UUID，用來避免重試時重複推播 */
  push(to: string, messages: LineMessage[], retryKey?: string): Promise<void> {
    return this.call(`${API}/message/push`, { to, messages: messages.slice(0, 5) }, retryKey);
  }

  /** 下載使用者傳來的圖片／語音／檔案內容（LINE 只保存一段時間，需立即下載） */
  async getContent(messageId: string): Promise<{ body: ArrayBuffer; contentType: string }> {
    const res = await this.fetcher(`${DATA_API}/message/${encodeURIComponent(messageId)}/content`, {
      headers: { authorization: `Bearer ${this.token}` },
    });
    if (!res.ok) throw new LineApiError(res.status, await res.text());
    return { body: await res.arrayBuffer(), contentType: res.headers.get('content-type') ?? 'application/octet-stream' };
  }
}

export class LineApiError extends Error {
  constructor(
    public status: number,
    public body: string,
  ) {
    super(`LINE API ${status}: ${body}`);
  }
}

export function text(t: string, quickReply?: QuickReplyItem[]): LineMessage {
  const m: LineMessage = { type: 'text', text: t.slice(0, 5000) };
  if (quickReply?.length) m.quickReply = { items: quickReply.slice(0, 13) };
  return m;
}

export type QuickReplyItem = { type: 'action'; action: Record<string, unknown> };

export function qrPostback(label: string, data: string, displayText?: string): QuickReplyItem {
  return { type: 'action', action: { type: 'postback', label: label.slice(0, 20), data, displayText: displayText ?? label } };
}

export function qrMessage(label: string, textToSend: string): QuickReplyItem {
  return { type: 'action', action: { type: 'message', label: label.slice(0, 20), text: textToSend } };
}
