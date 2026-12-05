# tasks-gas

Google Tasks を Web アプリ（/exec）経由で読み書きするための小さな Google Apps Script プロジェクト。Tasks API（拡張サービス `Tasks`）の薄いラッパーで、他の GAS やクライアントはここを経由してタスクを扱う。

## 認証

2通りある。どちらの token もリクエストごとに渡す（GET はクエリ `t`、POST は JSON ボディの `token`）。

- GAS 間連携用: スクリプトプロパティ `API_TOKEN` に任意のトークンを設定し、その値を token として渡す。`API_TOKEN` 未設定、または token が一致しない場合はその経路では通らない（fail closed）。
- フロント用（Google ログイン）: POST `action: "auth"` に Google Sign-In の `idToken` を渡す。ID トークンを tokeninfo で検証し、許可メール（スクリプトプロパティ `ALLOWED_EMAILS`、カンマ区切り。未設定時は既定の2件）の場合のみ、30日有効のセッショントークンを発行して返す。以後のリクエストはセッショントークンを token として渡す。セッションはスクリプトプロパティ `SESSION_<token>` に保存され、期限切れは無効として削除される。

どちらの token でも通らない場合は `{ "ok": false, "error": "unauthorized" }` を返す。

共有リンク（マジックリンク）もあり、方式は /gmail の共有リンクと統一している。サインイン中のセッションで `action: "issue_share_link"` を呼ぶと、1か月（セッションと同じ TTL）有効のトークンを発行する。保存するのは SHA-256 ハッシュ（スクリプトプロパティ `SHARE_TOKEN_HASH`）と発行者の `SHARE_EMAIL` / `SHARE_SUB` / `SHARE_EXPIRES_AT` だけで、再発行すると前のリンクは失効する。リンクを開いた側は `action: "validate_share"` に `share_token` を渡し、発行者の通常セッションと交換する（発行者が許可リストから外れている場合は通らない）。共有セッションは発行者本人と同じ権限（読み書き可）で、API_TOKEN では発行できない。tasks のセッションは従来 sub を保持していなかったため、`SHARE_SUB` は保存のみで検証時の必須にはしていない（/gmail との差分）。

RSS 配信は別の token を使う。スクリプトプロパティ `RSS_TOKEN` を設定し、`GET ?action=rss&token=<RSS_TOKEN>` でアクセスする。`RSS_TOKEN` 未設定、または token が一致しない場合はフィードを出さず `{ "ok": false, "error": "unauthorized" }` を返す（fail closed）。`RSS_TOKEN` で JSON API は通らない。

## API

レスポンスは常に JSON。成功時は `ok: true`、失敗時は `{ ok: false, error: "..." }`。

| action |  method | パラメータ | 内容 |
| --- | --- | --- | --- |
| `auth` | POST | `idToken`（必須） | Google Sign-In の ID トークンを検証し、セッショントークンと有効期限を返す |
| `issue_share_link` | POST | `token`（必須、セッション） | 共有リンク用トークンを発行し、`token` と有効期限を返す。再発行で旧リンクは失効 |
| `validate_share` | POST | `share_token`（必須） | 共有リンク用トークンを検証し、発行者のセッショントークンと有効期限を返す |
| `list` | GET / POST | `listId`（省略時は `@default`） | リスト一覧と、対象リストの未完了タスク一覧を返す |
| `add` | POST | `title`（必須）、`notes`、`due`、`listId` | タスクを作成し、作られたタスクを返す |
| `delete` | POST | `taskId`（必須）、`listId` | タスクを削除する |
| `complete` | POST | `taskId`（必須）、`listId` | タスクを完了にする |
| `update` | GET / POST | `taskId`（必須）、`title`、`notes`、`due`、`listId` | 渡されたフィールドだけを更新する。`due` に空文字を渡すと期限をクリアする |
| `rss` | GET | `token`（必須、`RSS_TOKEN` の値） | 全リストの未完了タスクを RSS 2.0 で返す（下記） |

GET の例:

```
GET /exec?t=<API_TOKEN>&action=list
GET /exec?t=<API_TOKEN>&action=list&listId=<listId>
GET /exec?action=rss&token=<RSS_TOKEN>
```

### RSS

`action=rss` のレスポンスだけは JSON ではなく RSS 2.0（XML）。全タスクリストの未完了タスクをタスクごとに1アイテムとして流す。

- チャンネル: title は `tasks-gas tasks`、link は `https://freddiefujiwara.com/tasks/`
- アイテム: title はタスクのタイトル、guid は `<taskId>@<updated>`（更新されると別記事として再表示される）、pubDate はタスクの `updated`、description にはリスト名・期限（あれば）・メモを含む
- 並びは `updated` の新しい順、上限100件

POST の例（ボディは JSON）:

```json
{ "token": "<API_TOKEN>", "action": "add", "title": "牛乳を買う", "notes": "メモ" }
{ "token": "<API_TOKEN>", "action": "delete", "taskId": "<taskId>" }
{ "token": "<API_TOKEN>", "action": "complete", "taskId": "<taskId>" }
{ "token": "<API_TOKEN>", "action": "update", "taskId": "<taskId>", "title": "新しいタイトル", "due": "" }
{ "token": "<セッショントークン>", "action": "issue_share_link" }
{ "action": "validate_share", "share_token": "<共有リンク用トークン>" }
```

`list` のレスポンス:

```json
{
  "ok": true,
  "lists": [{ "id": "...", "title": "My Tasks" }],
  "tasks": [
    { "id": "...", "title": "...", "notes": "...", "status": "needsAction", "due": null, "updated": "..." }
  ]
}
```

## 開発

```sh
npm install
npm test        # vitest で単体テスト
npm run build   # src/Code.js の export を除去して dist/Code.gs を生成
```

## デプロイ手順（概要）

1. Apps Script プロジェクトを作成し、`appsscript.json` の拡張サービス `Tasks`（Tasks API v1）が有効な状態で `dist/` の内容を clasp で push する。
2. 初回はエディタで関数を実行し、Tasks API への OAuth 同意を済ませる。
3. スクリプトプロパティに `API_TOKEN` を設定する（必要なら `ALLOWED_EMAILS` も）。RSS を使う場合は `RSS_TOKEN` も設定する。
4. Web アプリとしてデプロイする（実行: デプロイしたユーザー、アクセス: 全員／匿名可）。コード側の token 照合で守る設計なので、/exec の URL と token はセットで管理する。auth の検証では UrlFetch で tokeninfo を呼ぶため、`appsscript.json` の `script.external_request` スコープが必要。
5. 以後の更新は CI（Node CI）が main へのマージで本番、他ブランチでステージングへ自動デプロイする。

### Subtasks

Task objects include `parent` (parent task ID, or `null`) and `position` (Google Tasks sibling order). The list response includes `supportsSubtasks: true`.

- Authenticated POST `add`: optionally pass `parent` and/or `previous` (the preceding sibling ID). The backend inserts into that placement in a single Google Tasks operation.
- Authenticated POST `move`: pass `listId`, `taskId` and the new `parent` (or `null` to promote to the list root), and optionally `previous`. Google Tasks enforces task eligibility and valid sibling placement.
- Existing readers, standard task creation, and the RSS format are unchanged.
