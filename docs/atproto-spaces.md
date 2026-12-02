# めやすあっとの未回答データを ATproto Spaces へ移す設計

2026-12-02 作成。前提の調査と検証は 8章。

## 1. 目的

未回答の質問は箱主にしか見えるべきでないのに、今は次の場所にある。

| データ | 今の置き場所 | 問題 |
|---|---|---|
| 記名・未回答の質問 | 送信者の公開 repo（`com.suibari.meyasuat.question`） | 回答前から誰でも `listRecords` で読める |
| 匿名・未回答の質問と画像 | 中央DB（`messages.body` / `image_keys`）と R2 | 運営が保管している |
| 既読状態 | 中央DB（`messages.is_read`） | 同上 |

これらを **箱主を authority とする space** に移し、めやすあっとのサーバーが質問本文を持たない・見ない形にする。
回答は今と同じく箱主の公開 repo の `com.suibari.meyasuat.answer` に置く（回答した時点で公開される）。

## 2. 全体像

```
                     箱主の space  at:space/<箱主DID>/com.suibari.meyasuat.box/self
                     policy: memberspace { publicWrite: true, publicRead: false }

 記名送信者のブラウザ ──OAuth──▶ 送信者のPDS   送信者の space repo   question（記名）
 箱主のブラウザ     ──OAuth──▶ 箱主のPDS     箱主の space repo     question（匿名の取り込み分）、inboxState（既読など）

 箱主のブラウザ ── delegation token ──▶ 箱主のPDS authorizeSpaceSync ──▶ credential
               ── credential + HTTP署名 ──▶ 各書き手のPDS getRepo（MACをブラウザで検証）
```

- **読むのは箱主のブラウザだけ。** サーバーは space の credential を取らない。
  PDS は MAC を要求されたレスポンスに `Access-Control-Expose-Headers` を付けるので、ブラウザで検証できる（8章）。
- **書き込み禁止**は `com.atproto.memberspace.putMembers({ write: false })`。publicWrite でも個別に締め出せる。

## 3. データの流れ

### 3.1 箱の space を作る

- 箱主のブラウザが `com.atproto.space.createSpace`（`spaceType: com.suibari.meyasuat.box`, `skey: self`,
  memberspace publicWrite）を呼ぶ。設定画面での「非公開の受信箱を使う」オプトイン時（3.8）。
- space があること自体は箱主の公開 config（`com.suibari.meyasuat.config`）に `inbox: "space"` として書く。
  送信者のブラウザはこれを見て送信先を決める（space を持つかどうかは、credential 無しでは外から確かめられないため）。

### 3.2 記名で送る（送信者が Spaces 対応の PDS にいる場合）

1. 送信者のブラウザが `com.atproto.space.createRecord` で、**自分の PDS の、箱主の space** に `question` を書く。
   rkey は TID。`url` にはブラウザで作ったメッセージID（UUID）を入れる。画像は `uploadBlob` して参照する
   （space だけが参照する blob は公開の `sync.getBlob` では取れない）。
2. `/api/submit` に `mode: space` で通知だけを依頼する（本文は送らない）。サーバーは Turnstile・レート制限・
   DM 通知だけを行い、**DB に行を作らない**。
3. 送信者が取り下げるときは自分の PDS の `space.deleteRecord`。

送信者の PDS が Spaces 未対応なら、今の方式（公開 repo への記名質問）に落とす。その場合は送信前に
「この質問は回答前から公開されます」と表示する（今も同じ挙動だが明示していない）。

### 3.3 匿名で送る

今と同じく `/api/submit` が DB と R2 に保存する（送信者は DID を持たず space に書けない）。
**箱主のブラウザが取り込む**：ダッシュボードを開いたとき、未取り込みの匿名メッセージを
箱主自身の space repo に `question`（`anonymous: true`、`subject` なし）として書き写し、画像は blob として上げ直す。
書けたら `/api/messages/:id/import-ack` で DB の行と R2 の画像を消す。中央に残るのは取り込み待ちの間だけ。

### 3.4 受信箱を表示する

箱主のブラウザが credential を取り、`listWriters` で書き手を列挙し、各書き手の `getRepo` を MAC 検証付きで読む。
質問の一覧は「全書き手の `question`」から「箱主の `inboxState` で非表示にしたもの」を除いたもの。
未読・既読は `inboxState` に持つ。credential は最長60分、メモリにだけ持つ。

未回答の記名質問はサーバーが読めないので、未回答タブと `/u/<handle>/m/<id>`（未回答）は**クライアント側で描画する**。

### 3.5 回答する

今と同じく箱主の公開 repo に `answer` を書く。**質問本文と画像はスナップショットとして answer に写す**
（公開閲覧者は space の質問を読めないため。匿名質問で今やっていることを記名にも広げる）。
`questionRef` は `com.atproto.repo.strongRef`（at-uri）なので space のレコードを指せない。
answer の lexicon に `spaceQuestionRef`（space のレコード URI と cid）を追加する。

記名の送信者には、送信画面で「回答されると質問文が箱主の回答として公開されます」と明記する。

### 3.6 箱主が質問を消す・送信者を締め出す

他人の repo のレコードは消せないので、箱主は `inboxState` に「非表示」を書く。
悪質な送信者は `putMembers(write: false)`。書き手一覧から外れ、以後の書き込みは箱主の PDS が受け付けない。

### 3.7 送信済み一覧（送信者側）

送信者は自分の repo だけ読める（`read_self`）。自分が書いた space を `com.atproto.space.listSpaces` で列挙し、
各 space の自分の `question` を `listRecords` で読む。

### 3.8 OAuth スコープとオプトイン

| 誰 | スコープ |
|---|---|
| 箱主 | `space:com.suibari.meyasuat.box?manage=create&manage=update`（authority は self。read と自分の repo への書き込み、メンバー管理） |
| 送信者 | `space:com.suibari.meyasuat.box?authority=*&skey=self&action=read_self&action=create&action=delete&collection=com.suibari.meyasuat.question` |

全員の再同意を避けるため、Nagi と同じく **オプトインで追加スコープを求める**（箱主は設定画面、送信者は記名送信の初回）。
`space:` を含むトークンを発行したときに PDS が `#atproto_kem` を DID ドキュメントへ公開するので、取得の順序もこれで揃う。

### 3.9 lexicon の公開

space type の宣言 `com.suibari.meyasuat.box`（`"type": "space"`、`collections` と `title`）は、
**OAuth のトークン発行時に PDS が解決する**ので、オプトインを開く前に公開しておく。
`_lexicon.meyasuat.suibari.com` の TXT は設定済み（`did:plc:uixgxpiqf4i63p6rgpu7ytmx`）。
既存のレコード lexicon（question / answer / config）はまだ公開されていないので、あわせて公開する。
goat は 0.2.10 以上が要る（`"type": "space"` を読むため）。

## 4. サーバー側に残るもの

| データ | 理由 |
|---|---|
| `users`（handle・表示名・アバター） | 公開情報のキャッシュ |
| `sessions` | アプリのセッション |
| `rate_limit_log`（1時間で削除） | 匿名送信の乱用対策 |
| 匿名・未取り込みの `messages` と R2 画像 | 箱主が取り込むまでの受け皿 |
| 既存の公開 config / answer | 公開データ |

記名質問の DB 行（`question_record_uri` のみ）は、space 方式では作らない。

## 5. 移行

- 既存の未回答の記名質問（送信者の公開 repo）は動かせない（送信者の repo のため）。表示は今の経路のまま残し、自然に減るのを待つ。
- 既存の匿名・未回答メッセージは、箱主がオプトインした後の取り込み（3.3）で移る。
- オプトインしていない箱主には、今の方式を続ける。

## 6. 決めること

1. 記名送信の**モデレーション**：サーバーが本文を見ないので OpenAI Moderation をかけられない。
   (a) かけない（記名なので責任の所在があり、箱主は締め出せる） / (b) 本文をモデレーションのためだけに送り、保存しない
2. 送信者の PDS が未対応のとき：今の公開方式に落とす（3.2）か、記名送信を不可にするか
3. 回答時に記名の質問文を公開することへの送信者の同意の取り方（3.5 の文言で足りるか）

## 7. 実装の順番

1. lexicon（space type 宣言・`inboxState`・answer の `spaceQuestionRef`・question の `anonymous`）と公開
2. ブラウザ用の space クライアント（credential・HTTP 署名・MAC 検証、`@atproto/space` を使う）
3. 箱主のオプトインと space 作成、受信箱の表示（記名）
4. 記名送信の space 化と `/api/submit` の通知専用モード
5. 回答のスナップショットと `spaceQuestionRef`
6. 匿名の取り込み
7. 送信済み一覧
8. devnet での結合試験とブラウザでの通し確認

## 8. 調査と検証（2026-12-02）

- `@atproto/pds@0.6.0` を `scripts/spaces-devnet` で立て、`tests/spaces/inbox.pds.test.ts` で次を確認した：
  publicWrite の memberspace にメンバー登録なしで書ける／送信者・部外者は credential を取れない（`SpaceNotFound`）／
  送信者は自分のレコードを読める／箱主は書き手一覧から各 repo を MAC 検証付きで読める（`listWriters` の応答キーは `repos`）／
  space の blob は `space.getBlob`（引数は `repo`）でだけ取れる／`putMembers(write:false)` で書き手一覧から外れる
  （拒否は箱主の PDS の `notifyRepoUpdate` で行われ、送信者の PDS は書き込み自体は受理する）。書き手の登録は非同期。
- Bluesky の PDS（verpa.us-west.host.bsky.network）は Spaces のエンドポイントが動いていて、`#atproto_kem` も公開されている。
  CORS は `signature` / `signature-input` / `authorization` / `accept-signature` を許可している。
- PDS は MAC を要求された応答にだけ `Access-Control-Expose-Headers: atproto-space-commit, signature-input, signature` を付ける。
  credential での `getRepo` / `getRecord` は MAC の要求が必須。
