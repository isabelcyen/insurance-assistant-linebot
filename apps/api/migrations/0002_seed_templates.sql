-- 系統預設提醒範本（agent_id 為 NULL）。業務員可在後台複製並修改。
-- offsets_days：基準日前 N 天，併入 08:00 總表；lead_minutes：基準時刻前 N 分鐘，單獨推播
-- anchor_offset：由原始日期推算基準日，例如事故日 + 7 天、+ 6 個月
INSERT INTO reminder_template (id, agent_id, code, name, case_type, anchor_type, anchor_offset, offsets_days, lead_minutes, deliver_mode, message_template, default_documents, created_at) VALUES
('tpl_auto_renewal',        NULL, 'auto_renewal',        '產險／車險續保',               'renewal',      'expiry_date',      NULL,            '[30,15,10,5,3]', '[]',   'digest', '{客戶姓名} 的 {險種} 將於 {基準日} 到期', '["行照影本","上年度保單"]', '2026-12-13T00:00:00Z'),
('tpl_life_1y_renewal',     NULL, 'life_1y_renewal',     '一年期商品續保',               'renewal',      'expiry_date',      NULL,            '[30,15,5]',      '[]',   'digest', '{客戶姓名} 的 {險種} 將於 {基準日} 到期', '[]', '2026-12-13T00:00:00Z'),
('tpl_appointment',         NULL, 'appointment',         '約訪',                         NULL,           'appointment',      NULL,            '[15,7,3,1]',     '[60]', 'digest', '與 {客戶姓名} 約訪 {基準時間}', '[]', '2026-12-13T00:00:00Z'),
('tpl_inquiry_deadline',    NULL, 'inquiry_deadline',    '照會回覆期限',                 'new_business', 'inquiry_deadline', NULL,            '[3,1,0]',        '[]',   'digest', '{客戶姓名} 照會回覆期限 {基準日}', '[]', '2026-12-13T00:00:00Z'),
('tpl_claim_docs',          NULL, 'claim_docs',          '理賠補件',                     'claim',        'document_due',     NULL,            '[3,1]',          '[]',   'digest', '{客戶姓名} 理賠文件請於 {基準日} 前補齊', '["診斷證明書","醫療收據","身分證影本","存摺封面影本"]', '2026-12-13T00:00:00Z'),
('tpl_claim_statute',       NULL, 'claim_statute',       '理賠請求權時效（2 年）',       'claim',        'statute_deadline', '{"years":2}',   '[90,30]',        '[]',   'digest', '{客戶姓名} 理賠請求權時效將於 {基準日} 屆滿', '[]', '2026-12-13T00:00:00Z'),
('tpl_birthday',            NULL, 'birthday',            '客戶生日',                     NULL,           'birthday',         NULL,            '[3,0]',          '[]',   'digest', '{客戶姓名} 生日 {基準日}', '[]', '2026-12-13T00:00:00Z'),
('tpl_accident_scene_docs', NULL, 'accident_scene_docs', '申請現場圖與現場照片（事故滿 7 天）', 'accident', 'custom',     '{"days":7}',    '[0]',            '[]',   'digest', '{客戶姓名} 車禍已滿 7 天，可申請事故現場圖與現場照片', '["事故現場圖","事故現場照片"]', '2026-12-13T00:00:00Z'),
('tpl_accident_analysis',   NULL, 'accident_analysis',   '申請初步分析研判表（事故滿 30 天）', 'accident', 'custom',     '{"days":30}',   '[0]',            '[]',   'digest', '{客戶姓名} 車禍已滿 30 天，可申請道路交通事故初步分析研判表', '["初步分析研判表"]', '2026-12-13T00:00:00Z'),
('tpl_accident_mediation',  NULL, 'accident_mediation',  '調解期日',                     'accident',     'custom',           NULL,            '[7,3,1]',        '[60]', 'digest', '{客戶姓名} 調解 {基準時間}', '[]', '2026-12-13T00:00:00Z'),
('tpl_accident_hearing',    NULL, 'accident_hearing',    '開庭期日',                     'accident',     'custom',           NULL,            '[7,3,1]',        '[60]', 'digest', '{客戶姓名} 開庭 {基準時間}', '[]', '2026-12-13T00:00:00Z'),
('tpl_accident_complaint',  NULL, 'accident_complaint',  '車禍刑事告訴期限（6 個月）',   'accident',     'statute_deadline', '{"months":6}',  '[30,7]',         '[]',   'digest', '{客戶姓名} 過失傷害告訴期限 {基準日}', '[]', '2026-12-13T00:00:00Z'),
('tpl_accident_appraisal',  NULL, 'accident_appraisal',  '車禍鑑定申請期限（6 個月）',   'accident',     'statute_deadline', '{"months":6}',  '[30,7]',         '[]',   'digest', '{客戶姓名} 行車事故鑑定申請期限 {基準日}', '[]', '2026-12-13T00:00:00Z'),
('tpl_compulsory_statute',  NULL, 'compulsory_statute',  '強制險請求時效（2 年）',       'accident',     'statute_deadline', '{"years":2}',   '[90,30]',        '[]',   'digest', '{客戶姓名} 強制險請求時效 {基準日}', '[]', '2026-12-13T00:00:00Z');
