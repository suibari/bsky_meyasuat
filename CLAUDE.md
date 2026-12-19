# めやすあっと

- 表示・設定・画像・通知に関わる変更では、完了報告とPR本文に「仕様と実装の照合」の結果を書く。項目は [docs/ogp-spec-check.md](docs/ogp-spec-check.md) にある。
- サーバー側で件数に比例する外部呼び出し(fetch・R2・Cache API)をしない。上限とルートごとの予算は [docs/limits.md](docs/limits.md)、予算テストは `tests/server/subrequestBudget.test.ts`。
- 確認コマンド: `npm test` / `CI=1 npx playwright test` / `PUBLIC_APP_URL=http://127.0.0.1 npm run check`
