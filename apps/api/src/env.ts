export interface Env {
  DB: D1Database;
  FILES: R2Bucket;
  JOBS: Queue<JobMessage>;

  // LINE「保險小助理」（業務專用）
  LINE_ASSISTANT_CHANNEL_SECRET: string;
  LINE_ASSISTANT_ACCESS_TOKEN: string;
  /** LINE Login channel id（LIFF 所屬），用於驗證 ID Token 的 audience */
  LINE_LOGIN_CHANNEL_ID: string;
  LIFF_URL: string; // 例如 https://liff.line.me/xxxx

  // 加密金鑰（Workers Secrets）
  FIELD_KEYS: string;
  BLIND_INDEX_KEY: string;
  JWT_SECRET: string;

  // 語音轉文字（第 1 期使用 OpenAI 相容的轉錄 API；未設定時略過轉文字）
  STT_API_URL?: string;
  STT_API_KEY?: string;
  STT_MODEL?: string;

  /** 後台／LIFF 網頁的來源（逗號分隔），用於 CORS */
  ALLOWED_ORIGINS?: string;

  /** 第一次綁定業務員帳號用的一次性代碼（在 LINE 傳「綁定 <代碼>」） */
  BOOTSTRAP_CODE?: string;

  /** 測試或本機開發用，固定「現在時間」（ISO） */
  FAKE_NOW?: string;
}

export type JobMessage =
  | { kind: 'transcribe'; agentId: string; attachmentId: string; lineUserId: string; caseId: string | null }
  | { kind: 'send_digest'; agentId: string; date: string };

export type AppVars = {
  agentId: string;
  lineUserId: string;
};

export function now(env: Pick<Env, 'FAKE_NOW'>): Date {
  return env.FAKE_NOW ? new Date(env.FAKE_NOW) : new Date();
}
