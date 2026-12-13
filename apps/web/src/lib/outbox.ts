/**
 * 離線暫存（規格 §5）：沒有網路時，訪談紀錄先加密存在手機的 IndexedDB，
 * 恢復網路後依序上傳（以 client_uuid 去重，重送不會重複）。
 *
 * - 加密：AES-GCM，金鑰為「不可匯出」的 CryptoKey，存在同一個 IndexedDB；登出時整個資料庫清除
 * - 只暫存使用者在離線時新增的內容，不把伺服器上的客戶資料整批下載到手機
 */
import { openDB, type IDBPDatabase } from 'idb';

export interface OutboxItem {
  id: string; // client_uuid
  caseId: string;
  caseTitle: string;
  createdAt: string;
  payload: Record<string, unknown>; // 解密後的 interaction 內容
}

interface StoredItem {
  id: string;
  caseId: string;
  caseTitle: string;
  createdAt: string;
  iv: Uint8Array<ArrayBuffer>;
  data: ArrayBuffer;
}

let dbp: Promise<IDBPDatabase> | null = null;
function db() {
  dbp ??= openDB('ia-offline', 1, {
    upgrade(d) {
      d.createObjectStore('outbox', { keyPath: 'id' });
      d.createObjectStore('keys');
    },
  });
  return dbp;
}

async function key(): Promise<CryptoKey> {
  const d = await db();
  let k = (await d.get('keys', 'outbox')) as CryptoKey | undefined;
  if (!k) {
    k = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    await d.put('keys', k, 'outbox');
  }
  return k;
}

export async function enqueue(item: OutboxItem): Promise<void> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await key(), new TextEncoder().encode(JSON.stringify(item.payload)));
  const stored: StoredItem = { id: item.id, caseId: item.caseId, caseTitle: item.caseTitle, createdAt: item.createdAt, iv, data };
  await (await db()).put('outbox', stored);
  notify();
}

export async function list(): Promise<OutboxItem[]> {
  const rows = (await (await db()).getAll('outbox')) as StoredItem[];
  const k = await key();
  const out: OutboxItem[] = [];
  for (const r of rows) {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: r.iv }, k, r.data);
    out.push({ id: r.id, caseId: r.caseId, caseTitle: r.caseTitle, createdAt: r.createdAt, payload: JSON.parse(new TextDecoder().decode(plain)) });
  }
  return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export async function remove(id: string) {
  await (await db()).delete('outbox', id);
  notify();
}

export async function count(): Promise<number> {
  return (await db()).count('outbox');
}

/** 依序上傳；成功或伺服器判定重複都會移除，網路錯誤則停止等待下次 */
export async function flush(send: (item: OutboxItem) => Promise<void>, isNetworkError: (e: unknown) => boolean): Promise<{ sent: number; failed: number }> {
  let sent = 0;
  let failed = 0;
  for (const item of await list()) {
    try {
      await send(item);
      await remove(item.id);
      sent++;
    } catch (e) {
      if (isNetworkError(e)) break;
      failed++; // 例如案件已刪除：保留讓使用者處理
    }
  }
  return { sent, failed };
}

export async function clearAll() {
  const d = await db();
  await d.clear('outbox');
  await d.clear('keys');
  notify();
}

const listeners = new Set<() => void>();
export function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
function notify() {
  for (const l of listeners) l();
}
