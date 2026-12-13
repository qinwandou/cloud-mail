-- Cloud Mail 增加 Brevo 发信支持：按域名保存 Brevo API Key
-- D1 控制台（或 wrangler d1 execute）执行

ALTER TABLE setting ADD COLUMN brevo_tokens TEXT NOT NULL DEFAULT '{}';

-- 校验
-- SELECT brevo_tokens FROM setting;
