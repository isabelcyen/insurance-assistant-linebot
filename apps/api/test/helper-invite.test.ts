import { describe, expect, it } from 'vitest';
import { handleAssistantEvents, type LineEvent } from '../src/line/assistant';
import { sendAllDigests } from '../src/jobs/scheduled';
import { createInvite, getTotpEnc, MAX_HELPERS, redeemInvite, resolveLineUser, setTotpEnc } from '../src/domain/helpers';
import { api, FakeLine, lastText, seedAgent, testEnv } from './helpers';

let seq = 0;
function ev(userId: string, t: string): LineEvent {
  return { type: 'message', webhookEventId: `hev-${Date.now()}-${seq++}`, replyToken: 'rt', source: { type: 'user', userId }, message: { id: `hm${seq}`, type: 'text', text: t } };
}
const uid = () => `Uhelper${crypto.randomUUID().replace(/-/g, '')}`;

describe('協助者', () => {
  it('業務員邀請 → 協助者加入 → 共用資料、同收總表 → 移除後失去權限', async () => {
    const e = testEnv({ FAKE_NOW: '2026-12-21T00:00:00.000Z' });
    const a = await seedAgent(e);
    const c = api(e, a.token);
    const cu = await c.post('/customers', { name: '陳協助', mobile: '0933000777' });
    await c.post('/cases', { case_type: 'prospect', customer_id: cu.json.id, title: '陳協助 醫療規劃' });
    await c.post('/policies', { customer_id: cu.json.id, line_of_business: 'auto', expiry_date: '2027-01-20', auto_create_renewal: true });
    const line = new FakeLine();
    const deps = { env: e, line, waitUntil: () => {} };

    await handleAssistantEvents([ev(a.lineUserId, '邀請協助者')], deps);
    const code = /\n([A-Z2-9]{8})\n/.exec(lastText(line.replies.at(-1)))?.[1];
    expect(code).toBeTruthy();

    const helper = uid();
    await handleAssistantEvents([ev(helper, `加入 ${code!.toLowerCase()}`)], deps);
    expect(lastText(line.replies.at(-1))).toContain('已加入成為協助者');

    // 同一碼不能再用
    await handleAssistantEvents([ev(uid(), `加入 ${code}`)], deps);
    expect(lastText(line.replies.at(-1))).toContain('無效或已過期');

    // 協助者查得到業務員的案件，但不能邀請別人
    await handleAssistantEvents([ev(helper, '0777')], deps);
    expect(JSON.stringify(line.replies.at(-1))).toContain('陳協助 醫療規劃');
    await handleAssistantEvents([ev(helper, '邀請協助者')], deps);
    expect(lastText(line.replies.at(-1))).toContain('只有業務員本人');

    // 每日總表：業務員與協助者各收一次，retry key 不同
    await sendAllDigests(e, '2026-12-21', line);
    const toOwner = line.pushes.filter((p) => p.to === a.lineUserId);
    const toHelper = line.pushes.filter((p) => p.to === helper);
    expect(toOwner).toHaveLength(1);
    expect(toHelper).toHaveLength(1);
    expect(toHelper[0].retryKey).not.toBe(toOwner[0].retryKey);
    expect(JSON.stringify(toHelper[0].messages)).toContain('陳協助');

    await handleAssistantEvents([ev(a.lineUserId, '移除協助者')], deps);
    expect(lastText(line.replies.at(-1))).toContain('已移除 1 位');
    await handleAssistantEvents([ev(helper, '0777')], deps);
    expect(lastText(line.replies.at(-1))).toContain('僅供授權');
    expect(await resolveLineUser(e.DB, helper)).toBeNull();
  });

  it('邀請碼過期、上限與舊碼作廢', async () => {
    const e = testEnv();
    const a = await seedAgent(e);
    const t0 = new Date('2026-12-13T02:00:00.000Z');
    const old = await createInvite(e.DB, a.id, t0);
    const fresh = await createInvite(e.DB, a.id, t0);
    expect(await redeemInvite(e.DB, old.code, uid(), t0)).toBe('invalid'); // 產生新碼後舊碼作廢
    expect(await redeemInvite(e.DB, fresh.code, uid(), new Date(t0.getTime() + 25 * 3600_000))).toBe('invalid'); // 過期

    for (let i = 0; i < MAX_HELPERS; i++) {
      const inv = await createInvite(e.DB, a.id, t0);
      expect(await redeemInvite(e.DB, inv.code, uid(), t0)).toBe('ok');
    }
    const extra = await createInvite(e.DB, a.id, t0);
    expect(await redeemInvite(e.DB, extra.code, uid(), t0)).toBe('full');
  });

  it('協助者的二階段驗證與業務員分開保存', async () => {
    const e = testEnv();
    const a = await seedAgent(e);
    const helper = uid();
    const inv = await createInvite(e.DB, a.id, new Date());
    expect(await redeemInvite(e.DB, inv.code, helper, new Date())).toBe('ok');
    await setTotpEnc(e.DB, a.id, helper, 'helper-secret');
    await setTotpEnc(e.DB, a.id, a.lineUserId, 'owner-secret');
    expect(await getTotpEnc(e.DB, a.id, helper)).toBe('helper-secret');
    expect(await getTotpEnc(e.DB, a.id, a.lineUserId)).toBe('owner-secret');
    expect((await resolveLineUser(e.DB, helper))?.isHelper).toBe(true);
    expect((await resolveLineUser(e.DB, a.lineUserId))?.isHelper).toBe(false);
  });
});
