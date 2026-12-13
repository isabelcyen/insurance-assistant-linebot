-- 保險小助理 第 1 期資料表（Cloudflare D1 / SQLite）
-- 慣例：
--   id 為 UUIDv7 字串；時間為 ISO 8601 UTC 字串；日期為 YYYY-MM-DD（台灣日期）；金額為 INTEGER（新台幣元）
--   *_enc 欄位為應用層 AES-256-GCM 密文（格式 v1:<iv>:<ciphertext>）
--   *_bidx 欄位為 HMAC-SHA256 盲索引，只用於等值比對搜尋
--   JSON 欄位以 TEXT 儲存

PRAGMA foreign_keys = ON;

CREATE TABLE agent (
  id              TEXT PRIMARY KEY,
  line_user_id    TEXT NOT NULL UNIQUE,          -- 「保險小助理」帳號下的 userId
  name            TEXT NOT NULL,
  role            TEXT NOT NULL DEFAULT 'owner' CHECK (role IN ('owner','member')),
  manager_id      TEXT REFERENCES agent(id),     -- 日後下屬使用
  company_name    TEXT,
  registration_no TEXT,
  settings        TEXT NOT NULL DEFAULT '{}',    -- JSON：見 src/domain/settings.ts
  totp_secret_enc TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);

CREATE TABLE customer (
  id              TEXT PRIMARY KEY,
  agent_id        TEXT NOT NULL REFERENCES agent(id),
  name            TEXT NOT NULL,                 -- 客戶姓名（不加密，供搜尋與每日總表）
  gender          TEXT CHECK (gender IN ('M','F','O')),
  birthday        TEXT,                          -- YYYY-MM-DD
  national_id_enc TEXT,
  mobile_enc      TEXT,
  mobile_bidx     TEXT,                          -- 完整手機號盲索引
  mobile_last4_bidx TEXT,                        -- 手機末 4 碼盲索引
  phone_enc       TEXT,
  email_enc       TEXT,
  address_enc     TEXT,
  source          TEXT,
  tags            TEXT NOT NULL DEFAULT '[]',
  note            TEXT,
  marketing_opt_out INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  deleted_at      TEXT
);
CREATE INDEX idx_customer_agent ON customer(agent_id, deleted_at);
CREATE INDEX idx_customer_name ON customer(agent_id, name);
CREATE INDEX idx_customer_mobile ON customer(mobile_bidx);
CREATE INDEX idx_customer_mobile4 ON customer(mobile_last4_bidx);
CREATE INDEX idx_customer_birthday ON customer(agent_id, substr(birthday, 6, 5));

CREATE TABLE policy (
  id                  TEXT PRIMARY KEY,
  agent_id            TEXT NOT NULL REFERENCES agent(id),
  customer_id         TEXT NOT NULL REFERENCES customer(id),   -- 要保人
  insured_customer_id TEXT REFERENCES customer(id),            -- 被保險人
  insured_name        TEXT,                                    -- 被保險人非客戶時直接填姓名
  line_of_business    TEXT NOT NULL CHECK (line_of_business IN ('life','health','accident','property','auto','travel','other')),
  product_type        TEXT,                                    -- 險種
  auto_kind           TEXT CHECK (auto_kind IN ('compulsory','voluntary')), -- 車險：強制險／任意險
  insurer             TEXT,
  product_name        TEXT,
  policy_no_enc       TEXT,
  policy_no_bidx      TEXT,
  effective_date      TEXT,
  expiry_date         TEXT,
  premium_end_date    TEXT,
  premium             INTEGER,
  payment_frequency   TEXT CHECK (payment_frequency IN ('annual','semiannual','quarterly','monthly','single')),
  payment_method      TEXT,
  status              TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','lapsed','terminated','matured','surrendered')),
  plate_enc           TEXT,                                    -- 車牌號碼
  plate_bidx          TEXT,
  vehicle_make        TEXT,                                    -- 廠牌
  vehicle_model       TEXT,                                    -- 車型
  vehicle_manufactured TEXT,                                   -- 出廠年月 YYYY-MM
  previous_year_premium INTEGER,
  previous_year_claims TEXT NOT NULL DEFAULT '{}',             -- JSON {count, amount, note}
  beneficiaries_enc   TEXT,
  group_key           TEXT,                                    -- 合併顯示用（車險＝plate_bidx）
  visible_to_customer INTEGER NOT NULL DEFAULT 0,
  note                TEXT,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  deleted_at          TEXT
);
CREATE INDEX idx_policy_customer ON policy(customer_id);
CREATE INDEX idx_policy_expiry ON policy(agent_id, expiry_date);
CREATE INDEX idx_policy_plate ON policy(plate_bidx);
CREATE INDEX idx_policy_no ON policy(policy_no_bidx);

CREATE TABLE policy_coverage (
  id            TEXT PRIMARY KEY,
  policy_id     TEXT NOT NULL REFERENCES policy(id) ON DELETE CASCADE,
  category      TEXT NOT NULL,   -- medical/accident/life/cancer/critical/disability/ltc/liability/property/other
  item_name     TEXT NOT NULL,
  sum_insured   INTEGER,
  unit          TEXT,            -- 元/日/次
  is_rider      INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE policy_service_record (
  id            TEXT PRIMARY KEY,
  policy_id     TEXT NOT NULL REFERENCES policy(id) ON DELETE CASCADE,
  service_date  TEXT NOT NULL,
  service_type  TEXT NOT NULL,   -- 變更受益人/地址/繳別/保單借款/減額繳清/復效…
  content       TEXT,
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','done','cancelled')),
  created_at    TEXT NOT NULL
);

-- 案件共通表。類型專屬的單值欄位放在 detail（JSON），敏感者放 detail_secure_enc（加密 JSON）。
CREATE TABLE cases (
  id                  TEXT PRIMARY KEY,
  agent_id            TEXT NOT NULL REFERENCES agent(id),
  customer_id         TEXT NOT NULL REFERENCES customer(id),
  case_type           TEXT NOT NULL CHECK (case_type IN ('new_business','renewal','claim','accident','prospect')),
  status              TEXT NOT NULL,
  is_closed           INTEGER NOT NULL DEFAULT 0,
  close_result        TEXT,
  close_reason        TEXT,
  closed_at           TEXT,
  title               TEXT NOT NULL,
  progress_summary    TEXT,
  next_appointment_at TEXT,
  priority            TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('high','normal','low')),
  policy_id           TEXT REFERENCES policy(id),     -- 續保、理賠關聯的保單
  detail              TEXT NOT NULL DEFAULT '{}',
  detail_secure_enc   TEXT,
  source_case_id      TEXT REFERENCES cases(id),      -- 開發轉新件、車禍產生理賠
  last_activity_at    TEXT NOT NULL,
  version             INTEGER NOT NULL DEFAULT 1,
  created_via         TEXT NOT NULL DEFAULT 'admin' CHECK (created_via IN ('line','liff','pwa','admin','import','system')),
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);
CREATE INDEX idx_cases_agent ON cases(agent_id, is_closed, case_type);
CREATE INDEX idx_cases_customer ON cases(customer_id);
CREATE INDEX idx_cases_activity ON cases(agent_id, is_closed, last_activity_at);
CREATE INDEX idx_cases_policy ON cases(policy_id);

CREATE TABLE case_status_history (
  id          TEXT PRIMARY KEY,
  case_id     TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
  from_status TEXT,
  to_status   TEXT NOT NULL,
  note        TEXT,
  at          TEXT NOT NULL
);

-- 新件／開發方案（每案最多 3 個）
CREATE TABLE proposal (
  id                  TEXT PRIMARY KEY,
  case_id             TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
  label               TEXT NOT NULL CHECK (label IN ('A','B','C')),
  insurer             TEXT,
  product_name        TEXT,
  annual_premium      INTEGER,
  payment_years       INTEGER,
  coverage_summary    TEXT,
  note                TEXT,
  proposal_pdf_attachment_id TEXT,
  is_selected         INTEGER NOT NULL DEFAULT 0,
  created_at          TEXT NOT NULL,
  UNIQUE (case_id, label)
);
CREATE TRIGGER trg_proposal_max3 BEFORE INSERT ON proposal
WHEN (SELECT COUNT(*) FROM proposal WHERE case_id = NEW.case_id) >= 3
BEGIN
  SELECT RAISE(ABORT, 'PROPOSAL_LIMIT');
END;

-- 照會
CREATE TABLE underwriting_inquiry (
  id              TEXT PRIMARY KEY,
  case_id         TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
  inquired_at     TEXT NOT NULL,
  content         TEXT NOT NULL,
  required_items  TEXT,
  reply_deadline  TEXT,          -- YYYY-MM-DD
  replied_at      TEXT,
  result          TEXT,
  created_at      TEXT NOT NULL
);

-- 續保報價（一家保險公司一次報價）與方案
CREATE TABLE renewal_quote (
  id                  TEXT PRIMARY KEY,
  case_id             TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
  insurer             TEXT NOT NULL,
  quoted_at           TEXT NOT NULL,
  valid_until         TEXT,
  quote_attachment_id TEXT,
  created_at          TEXT NOT NULL
);
CREATE TABLE renewal_quote_plan (
  id              TEXT PRIMARY KEY,
  quote_id        TEXT NOT NULL REFERENCES renewal_quote(id) ON DELETE CASCADE,
  name            TEXT NOT NULL,
  coverage_detail TEXT,
  sum_insured     TEXT NOT NULL DEFAULT '{}',
  premium         INTEGER,
  is_selected     INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL
);

-- 理賠核定明細
CREATE TABLE claim_item (
  id              TEXT PRIMARY KEY,
  case_id         TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
  item            TEXT NOT NULL,
  claimed_amount  INTEGER,
  approved_amount INTEGER,
  created_at      TEXT NOT NULL
);

-- 車禍：當事人、傷勢、協商、判決收藏
CREATE TABLE accident_party (
  id          TEXT PRIMARY KEY,
  case_id     TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
  role        TEXT NOT NULL DEFAULT 'counterparty' CHECK (role IN ('counterparty','witness','other')),
  name_enc    TEXT,
  plate_enc   TEXT,
  insurer     TEXT,
  contact_enc TEXT,
  note        TEXT,
  created_at  TEXT NOT NULL
);
CREATE TABLE accident_injury (
  id            TEXT PRIMARY KEY,
  case_id       TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
  body_part     TEXT,
  diagnosis_enc TEXT,
  hospital      TEXT,
  visit_date    TEXT,
  rest_days     INTEGER,
  created_at    TEXT NOT NULL
);
CREATE TABLE negotiation_record (
  id            TEXT PRIMARY KEY,
  case_id       TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
  occurred_at   TEXT NOT NULL,
  counterparty  TEXT,
  content       TEXT,
  result        TEXT,
  next_date     TEXT,
  created_at    TEXT NOT NULL
);
CREATE TABLE court_reference (
  id              TEXT PRIMARY KEY,
  case_id         TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
  court           TEXT,
  case_no         TEXT,
  judgment_date   TEXT,
  injury          TEXT,
  awarded_solatium INTEGER,      -- 判賠精神慰撫金
  url             TEXT,
  note            TEXT,
  created_at      TEXT NOT NULL
);

-- 訪談紀錄
CREATE TABLE interaction (
  id                 TEXT PRIMARY KEY,
  case_id            TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
  occurred_at        TEXT NOT NULL,
  location           TEXT,
  channel            TEXT NOT NULL DEFAULT 'meeting' CHECK (channel IN ('meeting','phone','line','other')),
  content_enc        TEXT,
  transcript_raw_enc TEXT,
  ai_summary         TEXT,
  input_mode         TEXT NOT NULL DEFAULT 'text' CHECK (input_mode IN ('voice','text','mixed')),
  client_uuid        TEXT UNIQUE,
  created_via        TEXT NOT NULL DEFAULT 'admin',
  created_at         TEXT NOT NULL
);
CREATE INDEX idx_interaction_case ON interaction(case_id, occurred_at);

CREATE TABLE attachment (
  id            TEXT PRIMARY KEY,
  agent_id      TEXT NOT NULL REFERENCES agent(id),
  owner_type    TEXT NOT NULL,   -- case/interaction/policy/customer/proposal/quote
  owner_id      TEXT NOT NULL,
  storage_key   TEXT NOT NULL,
  mime_type     TEXT NOT NULL,
  size          INTEGER NOT NULL,
  caption       TEXT,
  sha256        TEXT,
  is_encrypted  INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL
);
CREATE INDEX idx_attachment_owner ON attachment(owner_type, owner_id);

CREATE TABLE task (
  id                    TEXT PRIMARY KEY,
  agent_id              TEXT NOT NULL REFERENCES agent(id),
  case_id               TEXT REFERENCES cases(id) ON DELETE CASCADE,
  customer_id           TEXT REFERENCES customer(id),
  task_type             TEXT NOT NULL CHECK (task_type IN ('follow_up','appointment','document','care','other')),
  title                 TEXT NOT NULL,
  due_at                TEXT NOT NULL,   -- ISO 8601
  done_at               TEXT,
  source_interaction_id TEXT REFERENCES interaction(id),
  created_at            TEXT NOT NULL
);
CREATE INDEX idx_task_due ON task(agent_id, done_at, due_at);

CREATE TABLE required_document (
  id            TEXT PRIMARY KEY,
  case_id       TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  owner         TEXT NOT NULL DEFAULT 'customer' CHECK (owner IN ('customer','agent')),
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','received','not_applicable')),
  due_date      TEXT,
  attachment_id TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE INDEX idx_reqdoc_case ON required_document(case_id, status);

CREATE TABLE reminder_template (
  id                TEXT PRIMARY KEY,
  agent_id          TEXT REFERENCES agent(id),   -- NULL＝系統預設
  code              TEXT NOT NULL,
  name              TEXT NOT NULL,
  case_type         TEXT,
  anchor_type       TEXT NOT NULL,
  anchor_offset     TEXT,                         -- JSON，例如 {"months":6} 表示基準日＋6 個月
  offsets_days      TEXT NOT NULL,                -- JSON 陣列：基準日前 N 天（併入 08:00 總表）
  lead_minutes      TEXT NOT NULL DEFAULT '[]',   -- JSON 陣列：基準時刻前 N 分鐘（單獨推播），例 [60]
  deliver_mode      TEXT NOT NULL DEFAULT 'digest',
  message_template  TEXT,
  default_documents TEXT NOT NULL DEFAULT '[]',
  created_at        TEXT NOT NULL,
  UNIQUE (agent_id, code)
);

CREATE TABLE reminder_rule (
  id               TEXT PRIMARY KEY,
  agent_id         TEXT NOT NULL REFERENCES agent(id),
  case_id          TEXT REFERENCES cases(id) ON DELETE CASCADE,
  customer_id      TEXT REFERENCES customer(id),
  template_id      TEXT REFERENCES reminder_template(id),
  anchor_type      TEXT NOT NULL CHECK (anchor_type IN ('expiry_date','appointment','document_due','birthday','statute_deadline','inquiry_deadline','custom')),
  anchor_date      TEXT NOT NULL,                 -- 計算後的基準日期 YYYY-MM-DD（台灣日期）
  anchor_at        TEXT,                          -- 基準時刻 ISO（約訪、調解等有時間者；lead_minutes 需要）
  offsets_days     TEXT NOT NULL,                 -- JSON 陣列，例 [30,15,10,5,3]（0＝當天），併入 08:00 總表
  lead_minutes     TEXT NOT NULL DEFAULT '[]',    -- JSON 陣列，例 [60]＝前 1 小時單獨推播
  deliver_mode     TEXT NOT NULL DEFAULT 'digest' CHECK (deliver_mode IN ('digest','exact_time')),
  deliver_time     TEXT,                          -- HH:MM（台灣時間）
  message          TEXT,
  document_names   TEXT NOT NULL DEFAULT '[]',
  recurring_yearly INTEGER NOT NULL DEFAULT 0,
  active           INTEGER NOT NULL DEFAULT 1,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);
CREATE INDEX idx_rule_case ON reminder_rule(case_id);

CREATE TABLE reminder_occurrence (
  id         TEXT PRIMARY KEY,
  rule_id    TEXT NOT NULL REFERENCES reminder_rule(id) ON DELETE CASCADE,
  agent_id   TEXT NOT NULL,
  fire_date  TEXT NOT NULL,                       -- YYYY-MM-DD（台灣日期）
  kind       TEXT NOT NULL DEFAULT 'digest' CHECK (kind IN ('digest','exact')),
  fire_at    TEXT,                                -- kind=exact：單獨推播的時刻 ISO；kind=digest：NULL（併入當天 08:00 總表）
  offset_days INTEGER NOT NULL DEFAULT 0,
  offset_minutes INTEGER NOT NULL DEFAULT 0,
  status     TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled','sent','cancelled','skipped')),
  sent_at    TEXT,
  digest_id  TEXT,
  UNIQUE (rule_id, kind, offset_days, offset_minutes)
);
CREATE INDEX idx_occ_fire ON reminder_occurrence(agent_id, fire_date, status);
CREATE INDEX idx_occ_fire_at ON reminder_occurrence(kind, status, fire_at);

CREATE TABLE daily_digest (
  id          TEXT PRIMARY KEY,
  agent_id    TEXT NOT NULL REFERENCES agent(id),
  digest_date TEXT NOT NULL,
  payload     TEXT NOT NULL,                      -- JSON：分類計數與卡片
  status      TEXT NOT NULL DEFAULT 'computed' CHECK (status IN ('computed','sent','failed')),
  sent_at     TEXT,
  error       TEXT,
  created_at  TEXT NOT NULL,
  UNIQUE (agent_id, digest_date)
);

-- LINE 對話狀態（例如「正在更新某案件」）
CREATE TABLE line_session (
  line_user_id TEXT PRIMARY KEY,
  agent_id     TEXT NOT NULL REFERENCES agent(id),
  mode         TEXT NOT NULL DEFAULT 'idle' CHECK (mode IN ('idle','updating_case','confirming')),
  case_id      TEXT REFERENCES cases(id),
  draft        TEXT NOT NULL DEFAULT '{}',        -- JSON：累積的文字、語音逐字稿、附件 id
  expires_at   TEXT,
  updated_at   TEXT NOT NULL
);

CREATE TABLE webhook_event (
  event_id    TEXT PRIMARY KEY,                   -- LINE webhookEventId，用於去重
  received_at TEXT NOT NULL
);

CREATE TABLE consent_record (
  id           TEXT PRIMARY KEY,
  customer_id  TEXT NOT NULL REFERENCES customer(id),
  consent_type TEXT NOT NULL CHECK (consent_type IN ('basic','health','line_service','marketing')),
  version      TEXT NOT NULL,
  consented_at TEXT NOT NULL,
  method       TEXT NOT NULL,
  evidence_attachment_id TEXT,
  withdrawn_at TEXT
);

CREATE TABLE import_job (
  id            TEXT PRIMARY KEY,
  agent_id      TEXT NOT NULL REFERENCES agent(id),
  kind          TEXT NOT NULL DEFAULT 'auto_renewal',
  status        TEXT NOT NULL DEFAULT 'uploaded' CHECK (status IN ('uploaded','mapped','previewed','committed','failed')),
  mapping       TEXT NOT NULL DEFAULT '{}',
  date_format   TEXT NOT NULL DEFAULT 'ad' CHECK (date_format IN ('ad','roc')),
  rows_json     TEXT,                              -- 已解析的列（匯入後清除）
  counts        TEXT NOT NULL DEFAULT '{}',
  errors        TEXT NOT NULL DEFAULT '[]',
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

CREATE TABLE audit_log (
  id         TEXT PRIMARY KEY,
  agent_id   TEXT,
  actor      TEXT NOT NULL,                       -- agent:<id> / system / customer:<id>
  action     TEXT NOT NULL,                       -- read_sensitive / export / delete / login / ...
  entity     TEXT,
  entity_id  TEXT,
  detail     TEXT,
  ip         TEXT,
  at         TEXT NOT NULL
);
CREATE INDEX idx_audit_at ON audit_log(agent_id, at);
