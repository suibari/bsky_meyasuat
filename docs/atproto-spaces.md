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

## 2.5 処理シーケンス

### 登場人物

| 名前 | 何か |
|---|---|
| 送信者ブラウザ | 目安箱ページ `/u/<handle>` を開いている人。記名なら本人の OAuth セッションを持つ |
| 送信者PDS | 記名送信者のアカウントがある PDS。送信者の space repo（箱主の space の中の、送信者の分）を持つ |
| めやすあっとサーバー | Cloudflare 上のアプリ。Turnstile・レート制限・DM 通知・匿名の受け皿（DB と R2）。**space は読まない** |
| DB / R2 | 中央 DB と画像ストレージ。匿名・未取り込みの質問だけを置く |
| 通知Bot | DM で箱主に新着を知らせる Bluesky アカウント（本文は送らない） |
| 箱主ブラウザ | ダッシュボードを開いている箱主。本人の OAuth セッションを持つ |
| 箱主PDS | 箱主のアカウントがある PDS。**space の authority（space host）**。書き手一覧・メンバー（締め出し）を管理し、箱主の space repo も持つ |
| 公開閲覧者 | 回答ページを見る人。公開 repo の answer しか読めない |

### 2.5.1 箱主が非公開の受信箱を始める（初回だけ）

```mermaid
sequenceDiagram
    autonumber
    participant OB as 箱主ブラウザ
    participant OP as 箱主PDS
    OB->>OP: OAuth 再認可（space:com.suibari.meyasuat.box?manage=create&manage=update を追加）
    Note over OP: space: スコープのトークン発行時に<br/>#atproto_kem を DID ドキュメントへ公開
    OB->>OP: space.createSpace（box / self / memberspace publicWrite・非publicRead）
    OB->>OP: repo.putRecord（公開 config に inbox: "space"）
```

### 2.5.2 記名で送る（送信者のPDSが Spaces 対応）

```mermaid
sequenceDiagram
    autonumber
    participant SB as 送信者ブラウザ
    participant SP as 送信者PDS
    participant OP as 箱主PDS（space host）
    participant SV as めやすあっとサーバー
    participant BOT as 通知Bot
    SB->>OP: repo.getRecord（箱主の公開 config）→ inbox: "space" を確認
    SB->>SP: repo.uploadBlob（画像があれば）
    SB->>SP: space.createRecord（箱主の space に question。url に UUID）
    SP-->>OP: space.notifyRepoUpdate（PDS 同士、非同期）
    Note over OP: publicWrite かつ締め出されていなければ<br/>書き手一覧に送信者を登録
    SB->>SV: POST /api/submit（mode: space。本文なし、Turnstile トークン）
    Note over SV: Turnstile・レート制限だけ。DB に保存しない
    SV->>BOT: 新着通知を依頼
    BOT-->>OP: DM（「○○さんからメッセージが届きました」＋箱主のダッシュボード URL）
```

箱主が space を持たないとき、または送信者の PDS が未対応のときは、今と同じく送信者の公開 repo に question を書き、送信前に次の文言を表示する（3.2）。
「この質問は、あなたの公開データとして記録されます（画像を含む）。回答の有無にかかわらず誰でも見られます。あとから自分で削除できます。」

### 2.5.3 匿名で送る

```mermaid
sequenceDiagram
    autonumber
    participant SB as 送信者ブラウザ
    participant SV as めやすあっとサーバー
    participant DB as DB / R2
    participant BOT as 通知Bot
    SB->>SV: POST /api/submit（本文・画像、Turnstile トークン）
    Note over SV: Turnstile・レート制限・OpenAI Moderation
    SV->>DB: messages に本文、R2 に画像（取り込み待ち）
    SV->>BOT: 新着通知を依頼
    BOT-->>BOT: 箱主へ DM（本文は送らない）
```

### 2.5.4 箱主が受信箱を開く（匿名の取り込みと記名の読み取り）

```mermaid
sequenceDiagram
    autonumber
    participant OB as 箱主ブラウザ
    participant SV as めやすあっとサーバー
    participant DB as DB / R2
    participant OP as 箱主PDS（space host）
    participant SP as 各送信者PDS
    Note over OB,DB: (A) 匿名の取り込み
    OB->>SV: GET 未取り込みの匿名メッセージ（セッション Cookie）
    SV->>DB: 箱主宛ての messages と R2 画像
    SV-->>OB: 本文・画像
    OB->>OP: repo.uploadBlob（画像）
    OB->>OP: space.createRecord（箱主自身の space repo に question、anonymous: true）
    OB->>SV: POST /api/messages/:id/import-ack
    SV->>DB: messages の行と R2 画像を削除
    Note over OB,SP: (B) space を読む（サーバーを通らない）
    OB->>OP: space.getDelegationToken（OAuth、60秒・1回限り）
    OB->>OP: space.authorizeSpaceSync（delegation token＋ブラウザで作った P-256 鍵）→ credential（最長60分）
    OB->>OP: space.listWriters（credential＋HTTP 署名）→ 書き手の DID 一覧
    loop 書き手ごと（箱主自身も含む）
        OB->>SP: space.getRepo（credential＋HTTP 署名＋MAC 要求）
        SP-->>OB: STAR ＋ MAC（Access-Control-Expose-Headers 付き）
        Note over OB: verifyRepoStarFull で MAC と集合ハッシュを検証
    end
    Note over OB: 箱主の inboxState（既読・非表示）を重ねて一覧を描画
```

### 2.5.5 回答する

```mermaid
sequenceDiagram
    autonumber
    participant OB as 箱主ブラウザ
    participant OP as 箱主PDS
    participant SP as 送信者PDS
    participant PV as 公開閲覧者
    OB->>SP: space.getBlob（credential。質問の画像があれば）
    OB->>OP: repo.uploadBlob（画像を公開 repo 用に上げ直す）
    OB->>OP: repo.createRecord（公開 answer：回答文＋質問文のスナップショット＋画像＋spaceQuestionRef）
    OB->>OP: space.putRecord（inboxState に回答済み）
    PV->>OP: repo.getRecord（answer）→ 回答ページ・OGP
```

### 2.5.6 送信者を締め出す・質問を消す

```mermaid
sequenceDiagram
    autonumber
    participant OB as 箱主ブラウザ
    participant OP as 箱主PDS（space host）
    participant SB as 送信者ブラウザ
    participant SP as 送信者PDS
    OB->>OP: memberspace.putMembers（送信者を write: false）
    Note over OP: 書き手一覧から外す
    OB->>OP: space.putRecord（inboxState に非表示）
    SB->>SP: space.createRecord（さらに送る）
    SP-->>OP: notifyRepoUpdate → 拒否（Forbidden）
    Note over SB,SP: 送信者の取り下げは SP の space.deleteRecord
```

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

記名の送り先は次のとおり。公開 repo になるときは、送信前に次の文言を表示する（今も同じ挙動だが明示していない）。

「この質問は、あなたの公開データとして記録されます（画像を含む）。回答の有無にかかわらず誰でも見られます。あとから自分で削除できます。」

| 箱主 | 送信者の PDS | 記名の送り先 |
|---|---|---|
| space あり（config に `inbox: "space"`） | Spaces 対応 | 箱主の space（非公開） |
| space あり | 未対応 | 送信者の公開 repo（文言を表示） |
| space なし | どちらでも | 送信者の公開 repo（文言を表示） |

送信者の PDS が対応しているかは、`space.createRecord` が `MethodNotImplemented` / 404 / 501 を返すかで判断する
（ガイドに検出方法が無いため。Nagi と同じ）。判断は送信前に済ませ、文言を出してから公開 repo に書く。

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
| 送信者 | `space:com.suibari.meyasuat.box?authority=*&collection=com.suibari.meyasuat.question&action=read_self&action=create&action=delete`（listSpaces が skey=* を求めるので skey は絞らない） |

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

## 6. 決めたこと・決めること

1. 記名送信の**モデレーション**はかけない（2026-12-02 決定）。記名なので送信者が分かり、箱主は締め出せる。
   サーバーは記名の本文を一切受け取らない。匿名送信は今どおり OpenAI Moderation をかける。
2. 送信者の PDS が未対応のとき、または箱主が space を持たないときは、今の公開方式に落とす（2026-12-02 決定）。送信前に3.2の文言を表示する。
3. （未決）回答時に記名の質問文を公開することへの送信者の同意の取り方（3.5 の文言で足りるか）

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

### 8.1 ブラウザでの通し確認（2026-12-02）

`scripts/spaces-devnet/browser-check.mjs` で、devnet（PDS 0.6.0）・メモリ上の DB モック・開発サーバーを相手に、
本物の OAuth を通して 15 項目を確認した（箱主のオプトイン、送信者の追加許可、記名の非公開送信と匿名送信、
受信箱での表示・画像・既読・回答・非表示、回答済みタブ、送信済みタブ、第三者への回答の公開）。
立て方はスクリプト冒頭のコメントにある。このとき分かったこと:

- **付与されたスコープは書き換わって返る。** PDS は `authority=self` を本人の DID に置き換え、space type が宣言する
  collection を展開する（例: `space:com.suibari.meyasuat.box?authority=did:plc:…&collection=…inboxState&collection=…question&manage=create&manage=update`）。
  付与の判定は文字列一致ではなく、求めたパラメータが付与側にすべてあるかで行う（`grantsSpaceScope`）。
- **`listSpaces` は `skey: '*'` の許可を求める。** 送信者のスコープは skey を絞らない。また `spaceType` を付けずに呼ぶと
  space 種別のワイルドカード許可が要るので、必ず `spaceType` を付ける。
- **atproto の did:web は IP アドレスもポートも認めない**（localhost だけはポートを許す）。開発時のサービス DID は
  `did:web:localhost%3A<port>` にする。本番の `did:web:meyasuat.suibari.com` は問題ない。
- devnet の PDS の lexicon 解決先は、起動後に `network.pds.ctx.cfg.lexicon.didAuthority` を差し替えて
  ローカルの lexicon 用アカウントへ向けられる（`PDS_LEXICON_AUTHORITY_DID` 相当）。同意画面には space type の
  `title`（「めやすあっとの受信箱」）が表示された。
- 開発サーバーでは、`@atproto/crypto` の `static async import(...)` を Vite が動的 import と誤認して書き換えるため、
  事前バンドルの段階でメソッド名を計算プロパティに変えている（vite.config.ts）。本番ビルドには影響しない。
