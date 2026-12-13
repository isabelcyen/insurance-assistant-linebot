import { describe, expect, it } from 'vitest';
import { addMonths, adToDate, ageOn, insuranceAgeOn, rocToDate, taipeiToday, taipeiToIso, displayDate } from '../src/lib/time';
import { applyAnchorOffset, planExactOccurrences, planOccurrences } from '../src/domain/reminders';
import { FieldCrypto, maskName, normalizeForIndex } from '../src/lib/crypto';
import { parseCsv } from '../src/lib/csv';
import { guessMapping, parseRows } from '../src/routes/imports';
import { signJwt, verifyJwt } from '../src/lib/jwt';
import { totpAt, verifyTotp } from '../src/lib/totp';
import { isClosingStatus, STATUS_FLOW } from '../src/domain/cases';

describe('台灣時間', () => {
  it('UTC 16:00 已經是台灣隔天', () => {
    expect(taipeiToday(new Date('2026-12-13T15:59:59Z'))).toBe('2026-12-13');
    expect(taipeiToday(new Date('2026-12-13T16:00:00Z'))).toBe('2026-12-14');
  });
  it('台灣日期時間轉 ISO', () => {
    expect(taipeiToIso('2026-12-14', '08:00')).toBe('2026-12-14T00:00:00.000Z');
  });
  it('民國年與西元年解析', () => {
    expect(rocToDate('113/12/31')).toBe('2024-12-31');
    expect(rocToDate('1150105')).toBe('2026-01-05');
    expect(rocToDate('113/02/30')).toBeNull();
    expect(adToDate('2026/1/5')).toBe('2026-01-05');
  });
  it('加月份遇月底取當月最後一天', () => {
    expect(addMonths('2026-08-31', 6)).toBe('2027-02-28');
    expect(addMonths('2027-08-31', 6)).toBe('2028-02-29');
  });
  it('實歲與保險年齡', () => {
    expect(ageOn('1981-06-02', '2026-06-01')).toBe(44);
    expect(ageOn('1981-06-02', '2026-06-02')).toBe(45);
    expect(insuranceAgeOn('1981-06-02', '2026-12-01')).toBe(45);
    expect(insuranceAgeOn('1981-06-02', '2026-12-03')).toBe(46);
  });
  it('顯示格式', () => {
    expect(displayDate('2026-12-14')).toBe('12/14（一）');
  });
});

describe('提醒計算', () => {
  it('產險續保：前 30、15、10、5、3 天', () => {
    const r = planOccurrences({ anchorDate: '2027-01-20', offsets: [30, 15, 10, 5, 3], today: '2026-12-13' });
    expect(r.map((x) => x.fireDate)).toEqual(['2026-12-21', '2027-01-05', '2027-01-10', '2027-01-15', '2027-01-17']);
    expect(r.every((x) => x.kind === 'digest')).toBe(true);
  });
  it('已過去的提前提醒不補發', () => {
    const r = planOccurrences({ anchorDate: '2026-12-20', offsets: [30, 15, 10, 5, 3], today: '2026-12-13' });
    expect(r.map((x) => x.offsetDays)).toEqual([5, 3]);
  });
  it('約訪前 1 小時（小時級）', () => {
    const r = planExactOccurrences({ anchorAt: '2026-12-20T06:00:00.000Z', leadMinutes: [60], now: new Date('2026-12-13T00:00:00Z') });
    expect(r).toEqual([{ kind: 'exact', fireDate: '2026-12-20', fireAt: '2026-12-20T05:00:00.000Z', offsetDays: 0, offsetMinutes: 60 }]);
  });
  it('約訪時間已過，小時級提醒不產生', () => {
    expect(planExactOccurrences({ anchorAt: '2026-12-13T06:00:00Z', leadMinutes: [60], now: new Date('2026-12-13T05:30:00Z') })).toEqual([]);
  });
  it('事故日滿 7 天、滿 30 天（事件後偏移）', () => {
    expect(applyAnchorOffset('2026-12-01', { days: 7 })).toBe('2026-12-08');
    expect(applyAnchorOffset('2026-12-01', { days: 30 })).toBe('2026-12-31');
    expect(applyAnchorOffset('2026-12-01', { months: 6 })).toBe('2027-06-01');
  });
  it('生日每年重複', () => {
    const r = planOccurrences({ anchorDate: '1981-12-15', offsets: [3, 0], today: '2026-12-13', recurringYearly: true });
    expect(r.map((x) => x.fireDate)).toEqual(['2026-12-15']);
    const r2 = planOccurrences({ anchorDate: '1981-01-02', offsets: [3, 0], today: '2026-12-13', recurringYearly: true });
    expect(r2.map((x) => x.fireDate)).toEqual(['2026-12-30', '2027-01-02']);
  });
  it('不合法的偏移會被拒絕', () => {
    expect(() => planOccurrences({ anchorDate: '2027-01-20', offsets: [-1], today: '2026-12-13' })).toThrow();
  });
});

describe('欄位加密', () => {
  const fc = new FieldCrypto({ FIELD_KEYS: JSON.stringify({ '1': 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=' }), BLIND_INDEX_KEY: 'AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI=' });
  it('加解密往返，且每次密文不同', async () => {
    const a = await fc.encrypt('0912345678');
    const b = await fc.encrypt('0912345678');
    expect(a).not.toBe(b);
    expect(a!.startsWith('v1:')).toBe(true);
    expect(await fc.decrypt(a)).toBe('0912345678');
  });
  it('竄改密文會解密失敗', async () => {
    const a = (await fc.encrypt('秘密'))!;
    const parts = a.split(':');
    const tampered = `${parts[0]}:${parts[1]}:${parts[2].slice(0, -4)}AAA=`;
    await expect(fc.decrypt(tampered)).rejects.toThrow();
  });
  it('盲索引正規化：不同寫法的手機與車牌得到相同索引', async () => {
    expect(await fc.blindIndex('mobile', '0912-345-678')).toBe(await fc.blindIndex('mobile', '+886 912 345 678'));
    expect(await fc.blindIndex('plate', 'abc-1234')).toBe(await fc.blindIndex('plate', 'ABC 1234'));
    expect(await fc.blindIndex('mobile4', '0912345678')).toBe(await fc.blindIndex('mobile4', '5678'));
    expect(await fc.blindIndex('plate', '5678')).not.toBe(await fc.blindIndex('mobile4', '5678'));
    expect(normalizeForIndex('mobile', '+886-912-345-678')).toBe('0912345678');
  });
  it('姓名遮蔽', () => {
    expect(maskName('王小明')).toBe('王○明');
    expect(maskName('李四')).toBe('李○');
    expect(maskName('歐陽小明')).toBe('歐○○明');
  });
});

describe('CSV 與匯入解析', () => {
  it('支援引號、逗號、換行與 BOM', () => {
    expect(parseCsv('﻿a,b\n"x,1","y""z"\r\n')).toEqual([['a', 'b'], ['x,1', 'y"z']]);
  });
  it('自動對應欄位並轉換民國年', () => {
    const rows = parseCsv('客戶姓名,手機,車號,迄日,險種,保費\n王小明,0912345678,ABC-1234,116/01/20,汽車任意險,"23,400"\n,0900000000,XYZ-1,116/13/01,強制險,1000');
    const mapping = guessMapping(rows[0]);
    expect(mapping['車號']).toBe('plate');
    expect(mapping['迄日']).toBe('expiry_date');
    const parsed = parseRows(rows, mapping, 'roc');
    expect(parsed[0].errors).toEqual([]);
    expect(parsed[0].expiry_date).toBe('2027-01-20');
    expect(parsed[1].errors).toContain('缺少客戶姓名');
    expect(parsed[1].errors.some((e) => e.includes('到期日格式錯誤'))).toBe(true);
  });
});

describe('JWT 與 TOTP', () => {
  it('簽發、驗證、過期', async () => {
    const t = await signJwt({ sub: 'a1', luid: 'U1', mfa: false }, 's', 60, 1_000_000);
    expect((await verifyJwt(t, 's', 1_000_000))?.sub).toBe('a1');
    expect(await verifyJwt(t, 'other', 1_000_000)).toBeNull();
    expect(await verifyJwt(t, 's', 1_000_000 + 61_000)).toBeNull();
  });
  it('RFC 6238 測試向量（SHA-1）', async () => {
    // RFC 6238 附錄 B：secret = "12345678901234567890"，T = 59 秒 → 94287082（取後 6 位 287082）
    const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
    expect(await totpAt(secret, 1)).toBe('287082');
    expect(await verifyTotp(secret, '287082', 59_000)).toBe(true);
    expect(await verifyTotp(secret, '000000', 59_000)).toBe(false);
  });
});

describe('狀態流程', () => {
  it('新件流程符合 isabel 確認的順序', () => {
    expect(STATUS_FLOW.new_business.map((s) => s.label)).toEqual(['初訪', '需求分析', '建議書已提供', '考慮中', '要保書已簽', '送件', '照會中', '核保通過', '契約成立', '客戶婉拒']);
    expect(isClosingStatus('renewal', 'not_renewed')).toBe(true);
    expect(isClosingStatus('renewal', 'quoted')).toBe(false);
  });
});
