# tasks-gas

Google Tasks を Web アプリ（/exec）経由で読み書きするための小さな Google Apps Script プロジェクト。Tasks API（拡張サービス `Tasks`）の薄いラッパーで、他の GAS やクライアントはここを経由してタスクを扱う。

## 認証

2通りある。どちらの token もリクエストごとに渡す（GET はクエリ `t`、POST は JSON ボディの `token`）。

- GAS 間連携用: スクリプトプロパティ `API_TOKEN` に任意のトークンを設定し、その値を token として渡す。`API_TOKEN` 未設定、または token が一致しない場合はその経路では通らない（fail closed）。
- フロント用（Google ログイン）: POST `action: "auth"` に Google Sign-In の `idToken` を渡す。ID トークンを tokeninfo で検証し、許可メール（スクリプトプロパティ `ALLOWED_EMAILS`、カンマ区切り。未設定時は既定の2件）の場合のみ、30日有効のセッショントークンを発行して返す。以後のリクエストはセッショントークンを token として渡す。セッションはスクリプトプロパティ `SESSION_<token>` に保存され、期限切れは無効として削除される。

どちらの token でも通らない場合は `{ "ok": false, "error": "unauthorized" }` を返す。

RSS 配信は別の token を使う。スクリプトプロパティ `RSS_TOKEN` を設定し、`GET ?action=rss&token=<RSS_TOKEN>` でアクセスする。`RSS_TOKEN` 未設定、または token が一致しない場合はフィードを出さず `{ "ok": false, "error": "unauthorized" }` を返す（fail closed）。`RSS_TOKEN` で JSON API は通らない。

## API

レスポンスは常に JSON。成功時は `ok: true`、失敗時は `{ ok: false, error: "..." }`。

| action |  method | パラメータ | 内容 |
| --- | --- | --- | --- |
| `auth` | POST | `idToken`（必須） | Google Sign-In の ID トークンを検証し、セッショントークンと有効期限を返す |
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
