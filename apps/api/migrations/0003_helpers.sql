-- 協助者：家人或助理以自己的 LINE 共用同一位業務員的資料（每位業務員最多 3 位）
CREATE TABLE agent_helper (
  line_user_id    TEXT PRIMARY KEY,               -- 「保險小助理」帳號下的 userId
  agent_id        TEXT NOT NULL REFERENCES agent(id),
  name            TEXT NOT NULL DEFAULT '協助者',
  receive_push    INTEGER NOT NULL DEFAULT 1,     -- 是否也收每日總表與即時提醒
  totp_secret_enc TEXT,                           -- 協助者自己的後台二階段驗證
  created_at      TEXT NOT NULL
);
CREATE INDEX idx_agent_helper_agent ON agent_helper(agent_id);

-- 邀請碼（只存 SHA-256，24 小時有效、用一次即刪）
CREATE TABLE helper_invite (
  code_hash  TEXT PRIMARY KEY,
  agent_id   TEXT NOT NULL REFERENCES agent(id),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
