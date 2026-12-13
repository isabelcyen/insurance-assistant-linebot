import { useEffect, useState } from 'react';
import { NavLink, Navigate, Route, Routes } from 'react-router-dom';
import { api, getToken, isNetworkError } from './lib/api';
import { ensureLogin } from './lib/auth';
import { MetaProvider } from './lib/meta';
import * as outbox from './lib/outbox';
import { TodayPage } from './pages/Today';
import { CasesPage } from './pages/Cases';
import { CaseNewPage } from './pages/CaseNew';
import { CaseDetailPage } from './pages/CaseDetail';
import { CustomersPage, CustomerDetailPage } from './pages/Customers';
import { PolicyNewPage, PoliciesPage } from './pages/Policies';
import { ImportPage } from './pages/Import';
import { MorePage, SettingsPage } from './pages/Settings';

const NAV = [
  { to: '/today', icon: '☀️', label: '今日待辦' },
  { to: '/cases', icon: '📂', label: '案件' },
  { to: '/cases/new', icon: '➕', label: '新增' },
  { to: '/customers', icon: '👥', label: '客戶' },
  { to: '/more', icon: '⚙️', label: '更多' },
];
const SIDE_EXTRA = [
  { to: '/policies', icon: '📄', label: '保單' },
  { to: '/imports', icon: '📥', label: '匯入中心' },
  { to: '/settings', icon: '⚙️', label: '設定' },
];

export function App() {
  const [ready, setReady] = useState(!!getToken());
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (ready) return;
    ensureLogin()
      .then((ok) => ok && setReady(true))
      .catch((e) => setErr(e instanceof Error ? e.message : String(e)));
  }, [ready]);

  if (err) return <div className="center">無法登入：{err}</div>;
  if (!ready) return <div className="center muted">正在以 LINE 登入…</div>;

  return (
    <MetaProvider>
      <div className="app">
        <nav className="side">
          <div className="brand">保險小助理</div>
          {[...NAV.filter((n) => n.to !== '/more'), ...SIDE_EXTRA].map((n) => (
            <NavLink key={n.to} to={n.to} end={n.to === '/cases'}>
              {n.icon} {n.label}
            </NavLink>
          ))}
        </nav>
        <main className="main">
          <OfflineBar />
          <Routes>
            <Route path="/" element={<Navigate to="/today" replace />} />
            <Route path="/today" element={<TodayPage />} />
            <Route path="/cases" element={<CasesPage />} />
            <Route path="/cases/new" element={<CaseNewPage />} />
            <Route path="/cases/:id" element={<CaseDetailPage />} />
            <Route path="/quick" element={<CasesPage quick />} />
            <Route path="/customers" element={<CustomersPage />} />
            <Route path="/customers/:id" element={<CustomerDetailPage />} />
            <Route path="/policies" element={<PoliciesPage />} />
            <Route path="/policies/new" element={<PolicyNewPage />} />
            <Route path="/imports" element={<ImportPage />} />
            <Route path="/settings" element={<SettingsPage />} />
            <Route path="/more" element={<MorePage />} />
            <Route path="*" element={<div className="center muted">找不到此頁</div>} />
          </Routes>
        </main>
        <nav className="bottom">
          {NAV.map((n) => (
            <NavLink key={n.to} to={n.to} end={n.to === '/cases'}>
              <span>{n.icon}</span>
              {n.label}
            </NavLink>
          ))}
        </nav>
      </div>
    </MetaProvider>
  );
}

/** 離線狀態與待上傳數量；恢復網路時自動上傳 */
function OfflineBar() {
  const [online, setOnline] = useState(navigator.onLine);
  const [pending, setPending] = useState(0);
  const [msg, setMsg] = useState<string | null>(null);

  useEffect(() => {
    const refresh = () => outbox.count().then(setPending);
    refresh();
    const unsub = outbox.subscribe(refresh);
    const sync = async () => {
      if (!navigator.onLine) return;
      const r = await outbox.flush((item) => api.post(`/cases/${item.caseId}/interactions`, { ...item.payload, client_uuid: item.id }), isNetworkError);
      if (r.sent) setMsg(`✅ 已上傳 ${r.sent} 筆離線紀錄`);
      if (r.failed) setMsg(`⚠️ 有 ${r.failed} 筆離線紀錄上傳失敗，請到「更多 → 離線暫存」查看`);
    };
    const on = () => {
      setOnline(true);
      sync();
    };
    const off = () => setOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    sync();
    const t = setInterval(sync, 60_000);
    return () => {
      unsub();
      window.removeEventListener('online', on);
      window.removeEventListener('offline', off);
      clearInterval(t);
    };
  }, []);

  return (
    <>
      {!online && <div className="banner warn">📴 目前沒有網路。新增的訪談紀錄會先加密存在手機，恢復網路後自動上傳{pending ? `（待上傳 ${pending} 筆）` : ''}。</div>}
      {online && pending > 0 && <div className="banner warn">⏳ 待上傳 {pending} 筆離線紀錄…</div>}
      {msg && (
        <div className="banner ok" onClick={() => setMsg(null)}>
          {msg}
        </div>
      )}
    </>
  );
}
