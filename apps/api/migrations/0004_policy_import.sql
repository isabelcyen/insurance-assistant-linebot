-- 保單 PDF 匯入（富邦產險／insure80／富邦人壽）：規格「匯入中心討論稿 v0.3」
-- 客戶：個人／法人、身分證號（或統一編號）盲索引，只用來比對同一人，不顯示全碼
ALTER TABLE customer ADD COLUMN kind TEXT NOT NULL DEFAULT 'person' CHECK (kind IN ('person','company'));
ALTER TABLE customer ADD COLUMN national_id_bidx TEXT;
CREATE INDEX idx_customer_nid ON customer(agent_id, national_id_bidx);

-- 客戶之間的關係（家庭成員、要保人與被保險人）
CREATE TABLE customer_relation (
  id                  TEXT PRIMARY KEY,
  agent_id            TEXT NOT NULL REFERENCES agent(id),
  customer_id         TEXT NOT NULL REFERENCES customer(id),
  related_customer_id TEXT NOT NULL REFERENCES customer(id),
  relation            TEXT,                         -- 配偶／父母／子女／兄弟姊妹／其他；NULL＝尚未填
  created_at          TEXT NOT NULL,
  UNIQUE (customer_id, related_customer_id)
);
CREATE INDEX idx_relation_related ON customer_relation(related_customer_id);

-- 保單：標的物地址、資料來源與最後匯入時間
ALTER TABLE policy ADD COLUMN property_address_enc TEXT;
ALTER TABLE policy ADD COLUMN data_source TEXT;       -- manual / csv / fubon_pc / insure80 / fubon_life
ALTER TABLE policy ADD COLUMN last_imported_at TEXT;
ALTER TABLE policy ADD COLUMN insured_id_bidx TEXT;   -- 被保險人身分證盲索引（比對同一張保單用）
CREATE INDEX idx_policy_match ON policy(agent_id, insured_id_bidx, effective_date, expiry_date);

-- 險種明細：代碼、自負額、各險種保費
ALTER TABLE policy_coverage ADD COLUMN code TEXT;
ALTER TABLE policy_coverage ADD COLUMN deductible TEXT;
ALTER TABLE policy_coverage ADD COLUMN premium INTEGER;

-- 匯入批次：可在 7 天內整批復原
CREATE TABLE import_batch (
  id          TEXT PRIMARY KEY,
  agent_id    TEXT NOT NULL REFERENCES agent(id),
  source      TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'committed' CHECK (status IN ('committed','undone')),
  summary     TEXT NOT NULL DEFAULT '{}',
  files       TEXT NOT NULL DEFAULT '[]',            -- 檔名與種類（不含內容）
  created_at  TEXT NOT NULL,
  undone_at   TEXT
);
CREATE INDEX idx_import_batch_agent ON import_batch(agent_id, created_at);

CREATE TABLE import_batch_item (
  id          TEXT PRIMARY KEY,
  batch_id    TEXT NOT NULL REFERENCES import_batch(id) ON DELETE CASCADE,
  seq         INTEGER NOT NULL,
  entity      TEXT NOT NULL CHECK (entity IN ('customer','policy','case','relation')),
  entity_id   TEXT NOT NULL,
  action      TEXT NOT NULL CHECK (action IN ('create','update')),
  before_json TEXT                                   -- 更新前的欄位（敏感欄位仍是密文）
);
CREATE INDEX idx_import_item_batch ON import_batch_item(batch_id, seq);
