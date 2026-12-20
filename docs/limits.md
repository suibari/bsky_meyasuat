# 無料枠の上限と、ルートごとの予算

サーバー側(Pages Functions)の変更が無料プランの上限に当たらないかを、変更の前に確かめるための一覧。2026-12-19、回答済み一覧の表示1回でサブリクエストが50回を超え、HTTP 200 のまま表示できなくなった不具合(#13)を受けて作成した(#25)。

**アプリ共通の要件(2026-12-19 決定)**: サーバー側で件数に比例する外部呼び出しをしない。する場合は上限を数えてテストする。fetch だけでなく、R2・KV・D1 へのアクセス、リダイレクトの各段、Cache API の照会も数える。

## 1. Cloudflare(Workers 無料プラン)

このアプリは Cloudflare Pages の Functions(`adapter-cloudflare`)で動き、リクエストは Workers 無料プランの枠で数えられる。

| 項目 | 値 | 根拠・確認状況 |
|---|---|---|
| サブリクエスト(1回の実行) | **50** | 公式文書の上限表で確認(2026-12-19 時点。文書の更新日 2026-12-17)。fetch に加え「R2・KV・D1 など Cloudflare のサービスへのリクエスト」もサブリクエストと定義されている |
| Cloudflare のサービス(internal services)へのサブリクエスト | 1,000 | 同じ上限表に別の行としてある。**R2 のバインディング呼び出しが 50 と 1,000 のどちらに数えられるかは未確認**(文書に書かれていない)。このアプリでは安全側に 50 に含めて数える |
| Cache API(1回の実行) | 50 | 公式文書で「サブリクエスト(fetch)と同じ枠を共有する」と確認 |
| リダイレクト | 1段ごとに1回 | 公式文書で確認。今の経路にリダイレクトを返す外部の宛先は無い |
| `waitUntil` の中の呼び出し | 同じ実行の枠に数える(とみなす) | **文書に明記なし・未確認**。安全側に同じ実行に数える |
| CPU 時間(1リクエスト) | 10ms | 公式文書で確認。fetch の待ち時間は含まない。OGP の描画が当たりうる([ogp-spec-check.md](ogp-spec-check.md) 2章) |
| リクエスト数 | 1日10万 | 公式文書で確認(UTC 0時に戻る)。Pages Functions へのリクエストもこの枠に数えると明記されている |
| 同時に応答を待つ接続(1回の実行) | 6 | 公式文書で確認。超えたときの挙動(待たされるか失敗するか)は未確認。一覧で `Promise.all` に多数の fetch を並べる経路が当たりうる |
| メモリ | 128MB(isolate ごと) | 公式文書で確認 |
| Pages Functions がサブリクエスト50の枠を Workers と共有するか | 共有するとみなす | **Pages の料金文書には明記なし・未確認**。本番が無料プランであること、#13 の失敗が本当にこの上限によるもの(Workers ログの `Too many subrequests by single Worker invocation.`)であることも未確認(#13 の調査は「推定・最有力」) |

参照: <https://developers.cloudflare.com/workers/platform/limits/>、<https://developers.cloudflare.com/pages/functions/pricing/>

## 2. 外部サービスの制限

いずれも**未確認**。値を確かめたら、確かめた日と出典を書き足す。

| 宛先 | 使う場面 | 制限 | 確認状況 |
|---|---|---|---|
| bsky.social(XRPC の読み取り: `getRecord`・`listRecords`・`resolveHandle`) | 一覧・回答ページ・OGP・hooks の config 読み取り | #13 の調査コメントでは「3,000回/5分/IP」とされている | 未確認。Workers は送信元 IP を他の利用者と共有しうる。5xx は1回だけやり直す(`fetchWithRetry`)。429 はやり直さない |
| bsky.social(bot の `createSession`) | 質問が届いたときの通知 DM。**送信のたびにログインする**(#22) | 制限値は未確認 | 未確認。ログインに失敗すると通知が届かない(`waitUntil` の中なので、送信自体は成功する) |
| PLC(plc.directory) | ハンドルの同期(hooks) | 未確認 | 未確認 |
| OpenAI Moderation API | 質問の送信(本文・画像) | 組織の利用枠による | 未確認。失敗したら通す(フェイルオープン) |
| Discord Webhook(discord.com) | 質問が届いたときの通知(箱主が設定した場合、#38)・設定画面のテスト送信 | Webhook ごと・チャンネルごとの制限がある(値は応答ヘッダーで返る) | 未確認。箱ごとに15分に1回までに間引き、テスト送信は30秒に1回まで。429・5xx はやり直さない。401/403/404 はその箱の通知を自動で止める |
| Turnstile siteverify | 質問の送信 | 未確認 | 未確認 |
| Bluesky CDN(cdn.bsky.app) | OGP の背景・アイコン、ブラウザ描画用の中継 | 未確認 | 未確認 |

## 3. 予算の考え方

1回の実行あたり 50 回を、次のように割り当てる。

| 内訳 | 回数 | 中身 |
|---|---:|---|
| 共通の分 | 7 以下 | adapter-cloudflare の Cache 照会 1 + hooks(セッション 1・ユーザー 1・公開 config 1)+ ハンドル同期(PLC 1・ハンドルの再解決 1・DB 更新 1)。未ログインなら Cache 照会 1 のみ。公開キャッシュできる応答なら、別に Cache 保存 1 |
| ルート本体 | **40 以下** | load / API の中身と、そこから `waitUntil` した処理 |
| 余裕 | 3 | 見積もりの誤差・ライブラリの内部の呼び出し |

予算テスト `tests/server/subrequestBudget.test.ts` が、本物のルートと hooks を動かして fetch・R2・Cache API を1回ずつ数え、この予算を assert する。数え方は `tests/server/helpers/subrequestBudget.ts`、偽の DB・PDS・R2 は `tests/server/helpers/subrequestWorld.ts`。回数の一覧は次で書き出せる。

```sh
BUDGET_REPORT=/tmp/budget.jsonl npx vitest run tests/server/subrequestBudget.test.ts
```

## 4. ルートごとの予算と実測(main `f4bbcc3` + Discord 通知 #38、予算テストでの値)

「ルート本体」は共通の分を除いた回数。「合計」は共通の分・Cache 保存を含む。

| ルート | 条件 | ルート本体 | 合計 | 予算 | 状態 |
|---|---|---:|---:|---:|---|
| `/u/[handle]`(箱のページ) | 回答100件・1000件、記名20件、未ログイン | 15 | 16 | 40 | 予算内(#13 で表示件数で頭打ち) |
| 同上 | 回答3件、ログイン中 | 6 | 10 | 40 | 予算内 |
| `/u/[handle]/m/[id]`(回答ページ) | 回答100件、記名、ログイン中 | 19 | 23 | 40 | 予算内(#13) |
| `/dashboard?tab=answered` | 回答100件、記名20件 | 23 | 27 | 40 | 予算内(#13) |
| `/dashboard?tab=unread` | 記名の未読100件 | 22 | 26 | 40 | 予算内(#13。未読件数は `/api/unread-count` に分離) |
| `/dashboard?tab=sent` | 送った質問100件 | 23 | 27 | 40 | 予算内(#13) |
| `/dashboard/settings` | - | 2 | 9 | 40 | 予算内(Discord の設定の読み取り 1。#38) |
| `GET /api/og/u/[handle]` | 保存済みの画像あり、裏で描き直す | 11 | 13 | 40 | 予算内 |
| `GET /api/og/u/[handle]/m/[id]` | DB に行が無く回答1000件から探す、PDS の読み取りが全て一度 5xx | 33 | 35 | 40 | 予算内(`listRecords` は最大10ページ × 再試行2回) |
| 同上 | 記名の回答を描く、全て一度 5xx | 18 | 20 | 40 | 予算内 |
| `GET /api/og/degraded` | 保存済みの画像1000件 | 5 | 9 | 40 | 予算内 |
| `GET /api/og/health` | 保存済みの画像5万件、ログイン中 | 42 | 47 | 42(例外) | 予算内だが余裕なし(下の 5章) |
| `POST /api/submit` | 匿名・画像4枚・DM 通知あり、Discord 未設定、R2 の画像3000件 | 22 | 23 | 40 | 予算内(容量の確認は list 1ページ。#20。Discord の設定の読み取り 1) |
| 同上 | 匿名・画像4枚・DM 通知と Discord 通知、Discord が 404 で自動で止める | 25 | 26 | 40 | 予算内(Discord の最悪の経路: 読み取り 1・送る権利の更新 1・POST 1・自動で止める更新 1。#38) |
| 同上 | 画像1枚、R2 の画像5万件 | 19 | 20 | 40 | 予算内(#20) |
| `GET /api/images/[...key]` | 画像キー100件の箱 | 2 | 6 | 40 | 予算内 |
| `GET /api/inbox/pending-anonymous` | 未読100件 | 1 | 5 | 40 | 予算内 |
| `DELETE /api/account` | 画像キー100件 | 8 | 12 | 40 | 予算内(R2 の削除は1000件ごとに1回。#20) |

送信の行は、予算テストが通知 bot のセッションをテストごとに消すようにした後の値(#38)。それまでは前のテストのセッションが残り、2件目以降の送信の DM が数えられていなかった(画像1枚・5万件の行が 13 → 18。Discord の読み取りを足して 19)。

#13(PR #16)・#20(PR #30)で、それまでの超過は全て予算内になった。予算を超える経路が新たに見つかったら、テストで「超えていること」を確かめる(`expectKnownOver`)。直す PR が入るとテストが落ちるので、そのとき予算内の確認(`expectWithinBudget`)に切り替え、この表を更新する。

## 5. 件数に比例する経路(既知)

| 経路 | 比例するもの | 状態 |
|---|---|---|
| 回答済み・未読・送った質問の一覧(`pdsSync.ts`、ダッシュボード、箱・回答ページ) | 一覧の件数・記名の未読の件数 | #13(PR #16)で表示件数で頭打ちにした |
| 箱の削除の R2 削除(`deleteR2Keys`) | 未回答の匿名画像の数 / 1000 | #20(PR #30)で一括削除にした |
| 送信時の容量の確認(`r2Usage.ts`) | 比例しない(集計値を読み、list は送信1回につき1ページ) | #20(PR #30) |
| 監視の集計(`collectOgHealth`) | 保存済みの OGP 画像の数 / 1000(最大41ページ) | 上限 `MAX_HEALTH_PAGES = 40` の判定が41ページ目を読んだ後なので、実際は41回。保存済みの画像が4万件を超えるまで当たらない。ログイン中のブラウザで開いても合計47(上限50) |
| 回答ページ・OGP の、DB に行が無い回答の探索(`getAnsweredMessageFromPdsById`) | 回答の数 / 100(最大10ページ、5xx の再試行で最大20回) | 予算内に収まる上限つき |
| 仮の画像の一覧(`findDegradedOgImages`) | 箱の保存済み画像の数 / 1000(仮の画像が10件見つかったら止める) | 予算内に収まる |
| 質問の送信の Discord 通知(`discordNotify.ts`) | 比例しない(1回の送信で最大4回: 読み取り・条件付き更新・POST・自動で止める更新) | #38 |
| 箱の削除の OGP 画像の削除(`deleteR2Prefix`) | 箱の保存済み画像の数 / 1000(list と delete で2回ずつ) | 予算内(画像1000件ごとに2回) |

## 6. 監視

| workflow | 頻度 | 見ているもの |
|---|---|---|
| `og-health.yml` | 毎日 9:17(JST) | `/api/og/health`。仮の OGP 画像が3日以上残っていないか([ogp-spec-check.md](ogp-spec-check.md)) |
| `site-health.yml` | 毎日 9:47・21:47(JST) | `/`・`/terms`・`/privacy` と、`SITE_HEALTH_HANDLE` の箱のページ・最新の回答ページ、それぞれの `__data.json`。HTTP 200 以外、`Internal Error`、`"type":"error"`(load の失敗)、ストリーミングのデータの `error`(一覧の promise の失敗)が無いこと |
| `ci.yml` | PR・main への push | `npm test`(予算テストを含む)・`npm run check`・Playwright |

- 監視は読み取り(GET)だけで、ログインしない。`site-health` は1回あたり最大8リクエスト(失敗したものだけ20秒後に1回やり直す)
- `SITE_HEALTH_HANDLE` はリポジトリの Variables に設定する。未設定の間は、箱のページと回答ページを確かめない(警告だけ出す)
- 公開リポジトリの定期実行(schedule)は、リポジトリに60日間動きが無いと GitHub が止める。止まったら Actions の画面から有効に戻す
- CI の E2E は、DB とレコードの読み取りをモックに向けている。外へ出るのは OpenAI Moderation への1件(キーが空なので 401 になり、送信はそのまま通る)だけ

### 監視が失敗したら

1. 失敗したパスを開き、画面にエラーが出ているかを見る
2. Cloudflare の Workers のログで、そのパスの `Too many subrequests`・`Exceeded CPU`・例外を探す
3. サブリクエスト上限なら、4章の表で該当するルートを探し、予算テストに同じ条件(件数)を足して再現させてから直す

## 7. 変更するとき

- サーバー側で外部呼び出し(fetch・R2・Cache API)を足すときは、件数に比例しないか確かめる。比例するなら上限を決め、`tests/server/subrequestBudget.test.ts` に件数の多い条件を足して予算内であることを assert する
- PR テンプレートの「件数に比例する外部呼び出し」の項目に答える
