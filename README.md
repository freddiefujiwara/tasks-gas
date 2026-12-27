# tasks-gas

This small Google Apps Script project reads and writes Google Tasks through a web app at /exec. It wraps the Tasks API (the `Tasks` advanced service). Other Apps Script projects and clients use this app to work with tasks.

## Sign in and API tokens

There are two ways to prove who you are. Send the token with each request: use the `t` query parameter for GET, or the `token` field in the JSON body for POST.

- **Between Apps Script projects:** Set `API_TOKEN` in the script properties and send that value as the token. The API rejects the request if this property is missing or the token does not match.
- **From the web app:** Send a POST with `action: "auth"` and the Google Sign-In `idToken`. The server verifies the ID token locally as a JWT: RS256 signature against Google's published keys, plus issuer, audience, expiry, verified email, and the allowed email list. It does not call tokeninfo, so a normal sign-in spends no UrlFetch quota and keeps working while that quota is exhausted. The keys come from the `GOOGLE_JWKS_JSON` script property (about 1 KB), then from a snapshot embedded in the code; only a token with an unknown `kid` (key rotation) makes the server fetch `https://www.googleapis.com/oauth2/v3/certs` once and cache the result in that property, and if the fetch fails the sign-in is refused. It gives a 30-day session token only to accounts on the allowed email list. Set the comma-separated list in the `ALLOWED_EMAILS` script property. If you do not set it, the app uses its two default addresses. Send the session token with later requests. The server stores sessions in script properties named `SESSION_<token>` and deletes them when they expire.

If neither token works, the server returns `{ "ok": false, "error": "unauthorized" }`.

### Share links

Share links work the same way as in /gmail. Call `action: "issue_share_link"` with a signed-in session to get a token that lasts for one month, just like the session. The server keeps only the token's SHA-256 hash (`SHARE_TOKEN_HASH`), the creator's `SHARE_EMAIL` and `SHARE_SUB`, and the expiry time (`SHARE_EXPIRES_AT`). Creating a new link turns off the old one.

When someone opens the link, the client passes `share_token` to `action: "validate_share"` to get a normal session as the creator. This fails if the creator is no longer on the allowed list. A shared session gets the creator's full read and write access. You cannot use API_TOKEN to create a share link. Unlike /gmail, this app saves `SHARE_SUB` but does not require it when checking a link, because older tasks sessions did not store the Google `sub` value.

### UrlFetch stats token

The UrlFetch daily consumption counts (`action=urlfetch_stats`) can be read with a dedicated stats-only token, so a collector can poll them without a live owner session. Set the `URLFETCH_STATS_TOKEN` script property and send it as `token` (GET `?action=urlfetch_stats&token=<URLFETCH_STATS_TOKEN>`, or the `token` field in a POST body; GET also accepts it as `t`). An owner session works as before. The stats token opens nothing else, the `API_TOKEN` does not open the counts, and while the property is unset the token path fails closed. Set the property per project (staging and production) after deploy; its value is never committed.

### RSS token

RSS uses a separate token. Set the `RSS_TOKEN` script property and use `GET ?action=rss&token=<RSS_TOKEN>`. If the property is missing or the token does not match, the server returns `{ "ok": false, "error": "unauthorized" }` instead of a feed. You cannot use `RSS_TOKEN` to call the JSON API.

## API

The API returns JSON, except for a valid RSS response. On success it returns `ok: true`. On failure it returns `{ ok: false, error: "..." }`.

| Action | Method | Parameters | What it does |
| --- | --- | --- | --- |
| `auth` | POST | `idToken` (required) | Checks a Google Sign-In ID token and returns a session token and its expiry time. |
| `issue_share_link` | POST | `token` (required session token) | Creates a share link token and returns the `token` and expiry time. Any old link stops working. |
| `validate_share` | POST | `share_token` (required) | Checks a share link token and returns a session token for its creator and the expiry time. |
| `list` | GET / POST | `listId` (default: `@default`) | Returns the task lists and the incomplete tasks in the selected list. |
| `add` | POST | `title` (required), `notes`, `due`, `listId` | Creates a task and returns it. |
| `delete` | POST | `taskId` (required), `listId` | Deletes a task. |
| `complete` | POST | `taskId` (required), `listId` | Marks a task complete. |
| `update` | GET / POST | `taskId` (required), `title`, `notes`, `due`, `listId` | Updates only the fields you send. To clear the due date, send an empty string for `due`. |
| `rss` | GET | `token` (required, the `RSS_TOKEN` value) | Returns incomplete tasks from all lists as RSS 2.0. |
| `urlfetch_stats` | GET / POST | `token` (the `URLFETCH_STATS_TOKEN` value, or an owner session token; GET also accepts `t`) | Returns the UrlFetch daily consumption counts as `{ ok, counts }`. The stats token opens nothing else and fails closed while unset. |

GET examples:

```
GET /exec?t=<API_TOKEN>&action=list
GET /exec?t=<API_TOKEN>&action=list&listId=<listId>
GET /exec?action=rss&token=<RSS_TOKEN>
GET /exec?action=urlfetch_stats&token=<URLFETCH_STATS_TOKEN>
```

### RSS

A valid `action=rss` response is RSS 2.0 (XML), not JSON. It has one item for each incomplete task from all task lists.

- Channel: the title is `tasks-gas tasks` and the link is `https://freddiefujiwara.com/tasks/`.
- Item: the title is the task title. The GUID is `<taskId>@<updated>`, so an updated task shows up as a new item. The publication date (pubDate) is the task's `updated` time. The description includes the list name, the due date (if any), and the notes.
- The feed shows at most 100 tasks, newest `updated` time first.

POST examples (JSON body):

```json
{ "token": "<API_TOKEN>", "action": "add", "title": "牛乳を買う", "notes": "メモ" }
{ "token": "<API_TOKEN>", "action": "delete", "taskId": "<taskId>" }
{ "token": "<API_TOKEN>", "action": "complete", "taskId": "<taskId>" }
{ "token": "<API_TOKEN>", "action": "update", "taskId": "<taskId>", "title": "新しいタイトル", "due": "" }
{ "token": "<セッショントークン>", "action": "issue_share_link" }
{ "action": "validate_share", "share_token": "<共有リンク用トークン>" }
```

The `list` response:

```json
{
  "ok": true,
  "lists": [{ "id": "...", "title": "My Tasks" }],
  "tasks": [
    { "id": "...", "title": "...", "notes": "...", "status": "needsAction", "due": null, "updated": "..." }
  ]
}
```

## Development

```sh
npm install
npm test        # Run unit tests with Vitest
npm run build   # Remove exports from src/Code.js and write dist/Code.gs
```

## Deploy

1. Create an Apps Script project. Make sure `appsscript.json` enables the `Tasks` advanced service (Tasks API v1). Push the contents of `dist/` with clasp.
2. The first time, run a function in the editor and grant OAuth access to the Tasks API.
3. Set `API_TOKEN` in the script properties. Set `ALLOWED_EMAILS` if needed. If you use RSS, also set `RSS_TOKEN`. If a collector reads the UrlFetch counts, also set `URLFETCH_STATS_TOKEN`.
4. Deploy it as a web app. Run as the user who deployed it, and allow access to anyone, including anonymous users. The app checks tokens before granting access, so manage the /exec URL and its token together. Sign-in verification is local; UrlFetch is used only to refresh Google's signing keys after a key rotation, so `appsscript.json` still needs the `script.external_request` scope. Optionally seed the `GOOGLE_JWKS_JSON` script property with the current JWKS; without it the embedded snapshot serves until the first unknown `kid` triggers a fetch.
5. After that, Node CI deploys to production on merges to main and to staging on other branches.

### Subtasks

Task objects include `parent` (parent task ID, or `null`) and `position` (Google Tasks sibling order). The list response includes `supportsSubtasks: true`.

- Authenticated POST `add`: optionally pass `parent` and/or `previous` (the preceding sibling ID). The backend inserts into that placement in a single Google Tasks operation.
- Authenticated POST `move`: pass `listId`, `taskId` and the new `parent` (or `null` to promote to the list root), and optionally `previous`. Google Tasks enforces task eligibility and valid sibling placement.
- Existing readers, standard task creation, and the RSS format are unchanged.
