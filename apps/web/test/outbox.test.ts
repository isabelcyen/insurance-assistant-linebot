import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import * as outbox from '../src/lib/outbox';

describe('離線暫存 outbox', () => {
  it('加密保存，上傳成功後移除；網路錯誤時保留', async () => {
    await outbox.clearAll();
    await outbox.enqueue({ id: crypto.randomUUID(), caseId: 'c1', caseTitle: '王小明 車險續保', createdAt: '2026-12-13T01:00:00Z', payload: { content: '客戶考慮 B 方案' } });
    await outbox.enqueue({ id: crypto.randomUUID(), caseId: 'c2', caseTitle: '李小華 理賠', createdAt: '2026-12-13T02:00:00Z', payload: { content: '收據待補' } });
    expect(await outbox.count()).toBe(2);

    // 儲存內容不可見明文
    const raw = await new Promise<any[]>((resolve) => {
      const req = indexedDB.open('ia-offline');
      req.onsuccess = () => {
        const g = req.result.transaction('outbox').objectStore('outbox').getAll();
        g.onsuccess = () => resolve(g.result);
      };
    });
    expect(JSON.stringify(raw)).not.toContain('B 方案');

    const items = await outbox.list();
    expect(items.map((i) => i.payload.content)).toEqual(['客戶考慮 B 方案', '收據待補']);

    // 第一筆成功、第二筆網路錯誤 → 停止，第二筆保留
    let n = 0;
    const r = await outbox.flush(
      async () => {
        if (n++ === 1) throw new TypeError('Failed to fetch');
      },
      (e) => e instanceof TypeError,
    );
    expect(r).toEqual({ sent: 1, failed: 0 });
    expect(await outbox.count()).toBe(1);

    await outbox.clearAll();
    expect(await outbox.count()).toBe(0);
  });
});
