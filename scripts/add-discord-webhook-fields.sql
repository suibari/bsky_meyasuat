-- Discord Webhook 通知(issue #38)の列を users に足す。
--
-- 適用: アプリをデプロイする前に、本番の DB で1回実行する(psql・SQL エディタなど)。何度実行しても同じ結果になる。
-- 先にデプロイしても既存の機能は壊れない(通知は読み取りに失敗してスキップし、設定画面の Discord 欄は「準備中」になる)。
--
-- Webhook URL は秘密なので平文では持たない。アプリが SESSION_SECRET から導いた鍵で AES-GCM 暗号化した値を入れる。
-- 箱の削除(DELETE /api/account)は users の行ごと消すので、これらの列も一緒に消える。
ALTER TABLE meyasuat.users
  -- 暗号化した Webhook URL(base64)と、その IV(base64)
  ADD COLUMN IF NOT EXISTS discord_webhook_ciphertext text,
  ADD COLUMN IF NOT EXISTS discord_webhook_iv text,
  ADD COLUMN IF NOT EXISTS discord_webhook_enabled boolean NOT NULL DEFAULT false,
  -- Discord に断られて(401/403/404)自動で止めたときの理由。'webhook_invalid'
  ADD COLUMN IF NOT EXISTS discord_webhook_disabled_reason text,
  -- 通知文の言語('ja' / 'en')。保存したときと、表示言語を切り替えたときの言語
  ADD COLUMN IF NOT EXISTS discord_webhook_lang text,
  -- 間引き: 最後に通知した時刻と、その後に送らずに数えた件数
  ADD COLUMN IF NOT EXISTS discord_last_notified_at timestamptz,
  ADD COLUMN IF NOT EXISTS discord_pending_count integer NOT NULL DEFAULT 0,
  -- テスト送信の連打を防ぐための、最後のテスト送信の時刻
  ADD COLUMN IF NOT EXISTS discord_test_sent_at timestamptz;

-- PostgREST に新しい列を知らせる(スキーマのキャッシュを読み直す)
NOTIFY pgrst, 'reload schema';
