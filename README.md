# tasks-gas

Google Tasks を Web アプリ（/exec）経由で読み書きするための小さな Google Apps Script プロジェクト。Tasks API（拡張サービス `Tasks`）の薄いラッパーで、他の GAS やクライアントはここを経由してタスクを扱う。

## 認証

- スクリプトプロパティ `API_TOKEN` に任意のトークンを設定する。
- リクエストごとに token を渡す。GET はクエリ `t`、POST は JSON ボディの `token`。
- `API_TOKEN` 未設定、または token が一致しない場合は `{ "ok": false, "error": "unauthorized" }` を返す（fail closed）。

## API

レスポンスは常に JSON。成功時は `ok: true`、失敗時は `{ ok: false, error: "..." }`。

| action |  method | パラメータ | 内容 |
| --- | --- | --- | --- |
| `list` | GET / POST | `listId`（省略時は `@default`） | リスト一覧と、対象リストの未完了タスク一覧を返す |
| `add` | POST | `title`（必須）、`notes`、`due`、`listId` | タスクを作成し、作られたタスクを返す |
| `delete` | POST | `taskId`（必須）、`listId` | タスクを削除する |
| `complete` | POST | `taskId`（必須）、`listId` | タスクを完了にする |

GET の例:

```
GET /exec?t=<API_TOKEN>&action=list
GET /exec?t=<API_TOKEN>&action=list&listId=<listId>
```

POST の例（ボディは JSON）:

```json
{ "token": "<API_TOKEN>", "action": "add", "title": "牛乳を買う", "notes": "メモ" }
{ "token": "<API_TOKEN>", "action": "delete", "taskId": "<taskId>" }
{ "token": "<API_TOKEN>", "action": "complete", "taskId": "<taskId>" }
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
3. スクリプトプロパティに `API_TOKEN` を設定する。
4. Web アプリとしてデプロイする（実行: デプロイしたユーザー、アクセス: 全員／匿名可）。コード側の token 照合で守る設計なので、/exec の URL と token はセットで管理する。
5. 以後の更新は CI（Node CI）が main へのマージで本番、他ブランチでステージングへ自動デプロイする。
