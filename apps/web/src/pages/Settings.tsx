import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../lib/api';
import { logout, verifyTotp } from '../lib/auth';
import { fmtDateTime } from '../lib/meta';
import { useData } from '../lib/useData';
import { Field } from '../lib/forms';
import * as outbox from '../lib/outbox';
import { ErrorBox, OffsetChips } from '../components';

export function MorePage() {
  return (
    <>
      <h1>⚙️ 更多</h1>
      {[
        ['/cases?closed=true', '✅ 已結案'],
        ['/policies', '📄 保單'],
        ['/imports', '📥 匯入中心'],
        ['/settings', '⚙️ 設定（提醒、二階段驗證、離線暫存）'],
      ].map(([to, l]) => (
        <Link key={to} to={to} className="card" style={{ display: 'block', color: 'inherit' }}>
          <div className="body">{l}</div>
        </Link>
      ))}
    </>
  );
}

interface Settings {
  name: string;
  skipWeekends: boolean;
  staleDays: number;
  appointmentLeadMinutes: number;
  privacyMode: boolean;
  birthdayOffsets: number[];
  premiumDueOffsets: number[];
  premiumEndOffsets: number[];
}
interface Template {
  id: string;
  agent_id: string | null;
  code: string;
  name: string;
  offsets_days: string;
  lead_minutes: string;
}

export function SettingsPage() {
  const { data, error, reload } = useData(() => api.get<Settings>('/settings'), []);
  const [err, setErr] = useState<unknown>(null);
  const [saved, setSaved] = useState(false);
  const patch = (p: Partial<Settings>) =>
    api
      .patch('/settings', p)
      .then(() => (reload(), setSaved(true), setTimeout(() => setSaved(false), 1500)))
      .catch(setErr);

  return (
    <>
      <h1>⚙️ 設定 {saved && <span className="chip">✅ 已儲存</span>}</h1>
      <ErrorBox error={error ?? err} />
      {data && (
        <div className="card">
          <div className="body">
            <div className="title">每日 08:00 總表</div>
            <label className="row">
              <input type="checkbox" checked={data.skipWeekends} onChange={(e) => patch({ skipWeekends: e.target.checked })} />
              週六、週日不推播
            </label>
            <label className="row">
              <input type="checkbox" checked={data.privacyMode} onChange={(e) => patch({ privacyMode: e.target.checked })} />
              隱私模式（推播遮蔽姓名、不顯示金額）
            </label>
            <Field label="停滯案件：幾天沒更新就列入">
              <input type="number" min={1} max={60} defaultValue={data.staleDays} onBlur={(e) => patch({ staleDays: Number(e.target.value) })} />
            </Field>
            <Field label="生日提醒">
              <OffsetChips value={data.birthdayOffsets} options={[7, 3, 1, 0]} onChange={(v) => patch({ birthdayOffsets: v })} />
            </Field>
            <Field label="續期保費提醒（保單週年日前）">
              <OffsetChips value={data.premiumDueOffsets ?? []} options={[30, 14, 7, 3, 0]} onChange={(v) => patch({ premiumDueOffsets: v })} />
            </Field>
            <Field label="繳費期滿提醒">
              <OffsetChips value={data.premiumEndOffsets ?? []} options={[60, 30, 7]} onChange={(v) => patch({ premiumEndOffsets: v })} />
            </Field>
          </div>
        </div>
      )}
      <Templates />
      <Totp />
      <Outbox />
      <button
        className="btn danger"
        onClick={async () => {
          await outbox.clearAll();
          logout();
          location.reload();
        }}
      >
        登出（同時清除手機上的離線暫存）
      </button>
    </>
  );
}

/** 提醒範本：自訂後只影響之後新建的提醒 */
function Templates() {
  const { data, reload } = useData(() => api.get<{ items: Template[] }>('/reminder-templates'), []);
  const [err, setErr] = useState<unknown>(null);
  // 同 code 以自訂版優先
  const map = new Map<string, Template>();
  for (const t of data?.items ?? []) if (!map.has(t.code) || t.agent_id) map.set(t.code, t);
  return (
    <div className="card">
      <div className="body">
        <div className="title">提醒範本（預設前 N 天）</div>
        <p className="muted">修改後套用到之後新建的案件；既有案件可在案件的「提醒」分頁個別調整。</p>
        <ErrorBox error={err} />
        {[...map.values()].map((t) => {
          const offsets = JSON.parse(t.offsets_days) as number[];
          const lead = JSON.parse(t.lead_minutes ?? '[]') as number[];
          return (
            <div key={t.code} style={{ borderBottom: '1px solid #eee', padding: '6px 0' }}>
              <div>
                {t.name} {t.agent_id && <span className="chip">已自訂</span>}
                {lead.length > 0 && <span className="muted">｜另加 {lead.map((m) => `前 ${m / 60} 小時`).join('、')}</span>}
              </div>
              <OffsetChips
                value={offsets}
                options={[...new Set([30, 15, 10, 7, 5, 3, 1, 0, ...offsets])].sort((a, b) => b - a)}
                onChange={(v) => api.put(`/reminder-templates/${t.code}`, { offsets_days: v, lead_minutes: lead }).then(reload).catch(setErr)}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}

function Totp() {
  const [enroll, setEnroll] = useState<{ secret: string; otpauth_url: string } | null>(null);
  const [code, setCode] = useState('');
  const [err, setErr] = useState<unknown>(null);
  const [ok, setOk] = useState(false);
  return (
    <div className="card">
      <div className="body">
        <div className="title">🔐 二階段驗證（檢視完整地址／身分證、匯出個資時需要）</div>
        <ErrorBox error={err} />
        {ok && <div className="banner ok">✅ 驗證成功，12 小時內可檢視完整個資</div>}
        {enroll && (
          <div>
            <p>
              用 Google Authenticator 等 App 新增帳號：<a href={enroll.otpauth_url}>點此加入（手機）</a>，或手動輸入金鑰：
            </p>
            <code style={{ wordBreak: 'break-all' }}>{enroll.secret}</code>
          </div>
        )}
        <div className="row" style={{ marginTop: 8 }}>
          <input inputMode="numeric" maxLength={6} placeholder="6 位數驗證碼" value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} />
          <button
            className="btn primary sm"
            disabled={code.length !== 6}
            onClick={() =>
              verifyTotp(code)
                .then(() => (setOk(true), setErr(null), setCode(''), setEnroll(null)))
                .catch(setErr)
            }
          >
            驗證
          </button>
          <button className="btn sm" onClick={() => api.post('/auth/totp/enroll', {}).then(setEnroll).catch(setErr)}>
            首次設定
          </button>
        </div>
      </div>
    </div>
  );
}

function Outbox() {
  const [items, setItems] = useState<outbox.OutboxItem[]>([]);
  useEffect(() => {
    const load = () => outbox.list().then(setItems);
    load();
    return outbox.subscribe(load);
  }, []);
  return (
    <div className="card">
      <div className="body">
        <div className="title">📴 離線暫存（{items.length} 筆待上傳）</div>
        {items.map((i) => (
          <div key={i.id} className="row" style={{ borderBottom: '1px solid #eee', padding: '4px 0' }}>
            <div className="grow">
              <Link to={`/cases/${i.caseId}`}>{i.caseTitle}</Link>
              <div className="muted">
                {fmtDateTime(i.createdAt)}｜{String(i.payload.content ?? '').slice(0, 40)}
              </div>
            </div>
            <button className="btn sm danger" onClick={() => outbox.remove(i.id)}>
              刪除
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}
