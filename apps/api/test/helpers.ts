import { env } from 'cloudflare:test';
import { app } from '../src/index';
import type { Env } from '../src/env';
import { signJwt } from '../src/lib/jwt';
import { uuidv7 } from '../src/lib/id';
import { LineClient, type LineMessage } from '../src/line/client';

export const NOW = '2026-12-13T02:00:00.000Z'; // 台灣 2026-12-13 10:00

export function testEnv(overrides: Partial<Env> = {}): Env {
  return { ...(env as unknown as Env), FAKE_NOW: NOW, ...overrides };
}

export async function seedAgent(e: Env = testEnv(), lineUserId = `U${uuidv7().replace(/-/g, '')}`) {
  const id = uuidv7();
  await e.DB.prepare(`INSERT INTO agent (id, line_user_id, name, role, settings, created_at, updated_at) VALUES (?, ?, 'isabel', 'owner', '{}', ?, ?)`).bind(id, lineUserId, NOW, NOW).run();
  const token = await signJwt({ sub: id, luid: lineUserId, mfa: false }, e.JWT_SECRET, 3600, Date.parse(e.FAKE_NOW ?? NOW));
  const mfaToken = await signJwt({ sub: id, luid: lineUserId, mfa: true }, e.JWT_SECRET, 3600, Date.parse(e.FAKE_NOW ?? NOW));
  return { id, lineUserId, token, mfaToken };
}

export function api(e: Env, token: string) {
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await app.request(
      `/api/v1${path}`,
      { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) },
      e,
    );
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, json };
  };
  return {
    get: (p: string) => call('GET', p),
    post: (p: string, b?: unknown, h?: Record<string, string>) => call('POST', p, b, h),
    patch: (p: string, b?: unknown, h?: Record<string, string>) => call('PATCH', p, b, h),
    put: (p: string, b?: unknown) => call('PUT', p, b),
    del: (p: string) => call('DELETE', p),
  };
}

/** 記錄送出內容的假 LINE 客戶端 */
export class FakeLine extends LineClient {
  replies: LineMessage[][] = [];
  pushes: { to: string; messages: LineMessage[]; retryKey?: string }[] = [];
  content = new Map<string, { body: ArrayBuffer; contentType: string }>();
  constructor() {
    super('fake');
  }
  override async reply(_t: string, messages: LineMessage[]) {
    this.replies.push(messages);
  }
  override async push(to: string, messages: LineMessage[], retryKey?: string) {
    this.pushes.push({ to, messages, retryKey });
  }
  override async getContent(id: string) {
    return this.content.get(id) ?? { body: new TextEncoder().encode('fake').buffer as ArrayBuffer, contentType: 'image/jpeg' };
  }
}

export function lastText(msgs: LineMessage[] | undefined): string {
  if (!msgs) return '';
  return msgs.map((m) => (m.type === 'text' ? (m.text as string) : JSON.stringify(m))).join('\n');
}
