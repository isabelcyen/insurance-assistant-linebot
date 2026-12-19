-- insure80 客戶與保單搬家（匯入中心第 2 批）
-- 保單：繳費人（多數與要保人相同，不同時對續期繳費聯絡有用）
ALTER TABLE policy ADD COLUMN payer_name TEXT;

-- 主附約明細：每列的被保險人、生效日、繳費年期、保費類型、狀態
ALTER TABLE policy_coverage ADD COLUMN insured_customer_id TEXT REFERENCES customer(id);
ALTER TABLE policy_coverage ADD COLUMN effective_date TEXT;
ALTER TABLE policy_coverage ADD COLUMN payment_term TEXT;      -- 「20年」「至75歲」
ALTER TABLE policy_coverage ADD COLUMN premium_type TEXT;      -- 保障／理財
-- 重新匯入時報表上消失的附約標為已終止（不刪除）
ALTER TABLE policy_coverage ADD COLUMN status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','terminated'));

-- 續期保費提醒查詢用（依生效日的月日比對）
CREATE INDEX idx_policy_anniv ON policy(agent_id, substr(effective_date, 6, 5));
