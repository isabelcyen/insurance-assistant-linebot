import liff from '@line/liff';
import { api, getToken, setToken } from './api';

const LIFF_ID = import.meta.env.VITE_LIFF_ID as string | undefined;

/**
 * 登入流程：
 *  - 在 LINE 內開啟（LIFF）：自動取得 ID Token
 *  - 在瀏覽器／PWA：導向 LINE Login，回來後取得 ID Token
 * 取得 ID Token 後交給後端換成本系統的存取權杖。
 */
export async function ensureLogin(): Promise<boolean> {
  if (getToken()) return true;
  if (!LIFF_ID) throw new Error('尚未設定 VITE_LIFF_ID');
  await liff.init({ liffId: LIFF_ID });
  if (!liff.isLoggedIn()) {
    liff.login({ redirectUri: location.href });
    return false;
  }
  const idToken = liff.getIDToken();
  if (!idToken) throw new Error('無法取得 LINE 登入資訊');
  const r = await api.post<{ access_token: string }>('/auth/line', { id_token: idToken });
  setToken(r.access_token);
  return true;
}

export async function verifyTotp(code: string) {
  const r = await api.post<{ access_token: string }>('/auth/totp/verify', { code });
  setToken(r.access_token);
}

export function logout() {
  setToken(null);
  try {
    if (liff.isLoggedIn()) liff.logout();
  } catch {
    /* LIFF 未初始化 */
  }
}
