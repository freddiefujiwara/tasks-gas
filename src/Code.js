// tasks-gas: Google Tasks を /exec 経由で読み書きする小さな API。
// 認証は2通り:
// - GAS 間連携用: スクリプトプロパティ API_TOKEN とリクエスト token の一致。
//   API_TOKEN 未設定時はその経路は fail closed（常に unauthorized）。
// - フロント用: action=auth で Google Sign-In の ID トークンを検証し、
//   30日有効のセッショントークンを発行する。以後のリクエストは
//   セッショントークンを token として渡す。
// - RSS 用: GET action=rss&token=<RSS_TOKEN> で全リストの未完了タスクを
//   RSS 2.0 で返す。RSS_TOKEN は上記とは別のスクリプトプロパティで、
//   未設定・不一致ならフィードを出さない（fail closed）。
// - UrlFetch 集計用: action=urlfetch_stats だけは、専用の
//   URLFETCH_STATS_TOKEN（スクリプトプロパティ）でも読める。未設定時は
//   その経路は fail closed で、他のアクションは開けない。
// - 共有リンク: /gmail と同じ方式。ログイン中のセッションで
//   action=issue_share_link を呼ぶと、セッションと同じ1か月有効の
//   マジックリンク用トークンを発行する。保存するのは SHA-256 ハッシュ
//   （SHARE_TOKEN_HASH）と発行者の identity・有効期限だけで、再発行すると
//   旧リンクは失効する。リンクの #share=<token> を開いた側は
//   action=validate_share に share_token を渡し、発行者の通常セッション
//   と交換する。

const CLIENT_ID = '728154182351-5ribj1diqcp8jpfo3rnqk9rei1aka98t.apps.googleusercontent.com';
const DEFAULT_ALLOWED_EMAILS = ['zegenvs@gmail.com', 'fumikazu.fujiwara@rakuten.com'];
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const RSS_CHANNEL_ = {
  title: 'tasks-gas tasks',
  link: 'https://freddiefujiwara.com/tasks/',
  description: 'Open tasks from all Google Tasks lists, newest first.',
};
const RSS_LIMIT_ = 100;

function jsonOutput_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function xmlOutput_(xml) {
  return ContentService
    .createTextOutput(xml)
    .setMimeType(ContentService.MimeType.XML);
}

function escapeXml_(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function allowedEmails_() {
  const raw = PropertiesService.getScriptProperties().getProperty('ALLOWED_EMAILS');
  const list = (raw ? raw.split(',') : DEFAULT_ALLOWED_EMAILS)
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);
  return list.length ? list : DEFAULT_ALLOWED_EMAILS;
}

function verifyIdToken_(idToken) {
  if (typeof idToken !== 'string' || !idToken) return null;
  const res = meteredFetch_(
    'https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(idToken),
    { muteHttpExceptions: true },
  );
  if (res.getResponseCode() !== 200) return null;
  let payload;
  try {
    payload = JSON.parse(res.getContentText());
  } catch (err) {
    return null;
  }
  if (!payload || payload.aud !== CLIENT_ID) return null;
  const email = String(payload.email || '').toLowerCase();
  if (!email || !allowedEmails_().includes(email)) return null;
  return { email, sub: typeof payload.sub === 'string' ? payload.sub : '' };
}

// `owner` marks a session minted from a verified Google ID token
// (action=auth). Sessions minted from a share link, and sessions
// issued before this flag existed, do not carry it; they keep
// working for the task actions but cannot read urlfetch_stats.
function createSession_(email, sub, owner) {
  const token = Utilities.getUuid().replace(/-/g, '')
    + Utilities.getUuid().replace(/-/g, '');
  const exp = Date.now() + SESSION_TTL_MS;
  const record = { email, exp };
  if (sub) record.sub = sub;
  if (owner) record.owner = true;
  PropertiesService.getScriptProperties().setProperty(
    'SESSION_' + token,
    JSON.stringify(record),
  );
  return { sessionToken: token, expiresAt: new Date(exp).toISOString() };
}

function sessionIdentity_(token) {
  if (typeof token !== 'string' || !token) return null;
  const props = PropertiesService.getScriptProperties();
  const raw = props.getProperty('SESSION_' + token);
  if (!raw) return null;
  let session;
  try {
    session = JSON.parse(raw);
  } catch (err) {
    return null;
  }
  if (!session || typeof session.exp !== 'number' || session.exp <= Date.now()) {
    props.deleteProperty('SESSION_' + token);
    return null;
  }
  if (!session.email) return null;
  return { email: session.email, sub: session.sub || '', owner: session.owner === true };
}

function sessionEmail_(token) {
  const identity = sessionIdentity_(token);
  return identity ? identity.email : null;
}

function isAuthorized_(token) {
  const expected = PropertiesService.getScriptProperties().getProperty('API_TOKEN');
  if (Boolean(expected) && typeof token === 'string' && token === expected) return true;
  return sessionEmail_(token) !== null;
}

// The UrlFetch counts also have a dedicated stats-only token
// (URLFETCH_STATS_TOKEN script property, same pattern as
// statusboard-gas / ai-gas): a collector holding only that token
// can read action=urlfetch_stats without a live owner session,
// and the token opens nothing else. It fails closed while the
// property is unset or empty; an owner session (minted from a
// verified Google ID token) keeps working as before. The
// GAS-to-GAS API_TOKEN and share-link-derived sessions still do
// not unlock the counts.
function isUrlFetchStatsAuthorized_(params) {
  const expected = PropertiesService.getScriptProperties()
    .getProperty('URLFETCH_STATS_TOKEN');
  if (expected && equalSignature_(expected, params.statsToken)) return true;
  const session = sessionIdentity_(params.token);
  return Boolean(session && session.owner);
}

function auth_(params) {
  if (!params.idToken) return { ok: false, error: 'idToken is required' };
  const identity = verifyIdToken_(params.idToken);
  if (!identity) return { ok: false, error: 'unauthorized' };
  const session = createSession_(identity.email, identity.sub, true);
  return { ok: true, sessionToken: session.sessionToken, expiresAt: session.expiresAt };
}

// Share link sign-in, in the same shape as /gmail (and the other
// apps' temporary share links): the token travels in the link's
// #share= fragment and reaches this backend as the share_token
// field. A signed-in user issues a link that stays valid for one
// month (the session TTL); only the SHA-256 hash of the token is
// stored, in the script properties together with the issuer's
// identity and the expiry. Reissuing replaces the stored hash,
// which revokes the previous link. validate_share exchanges a
// valid token for a normal session for the issuer's identity.
// One deviation from /gmail: its sessions always carry a sub, so
// it can require SHARE_SUB; tasks sessions only gained a sub with
// this change, so SHARE_SUB is stored when known but is not
// required at validation time (older sessions must still be able
// to issue working links).
function equalSignature_(expected, actual) {
  if (typeof expected !== 'string' || typeof actual !== 'string') return false;
  if (actual.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

function shareTokenHash_(token) {
  const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, token, Utilities.Charset.UTF_8);
  return digest.map((byte) => ('0' + (byte & 0xff).toString(16)).slice(-2)).join('');
}

function issueShareLink_(session) {
  const token = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '');
  const expiresAt = Date.now() + SESSION_TTL_MS;
  const props = PropertiesService.getScriptProperties();
  props.setProperty('SHARE_TOKEN_HASH', shareTokenHash_(token));
  props.setProperty('SHARE_EXPIRES_AT', String(expiresAt));
  props.setProperty('SHARE_EMAIL', session.email);
  props.setProperty('SHARE_SUB', session.sub || '');
  return { ok: true, token, expiresAt: new Date(expiresAt).toISOString() };
}

function validateShareIdentity_(token) {
  if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) return null;
  const properties = PropertiesService.getScriptProperties();
  const hash = properties.getProperty('SHARE_TOKEN_HASH');
  const expiresAt = Number(properties.getProperty('SHARE_EXPIRES_AT'));
  const email = properties.getProperty('SHARE_EMAIL');
  const sub = properties.getProperty('SHARE_SUB');
  if (!hash || !email || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) return null;
  if (!equalSignature_(hash, shareTokenHash_(token))) return null;
  return { email, sub: sub || '' };
}

function issueShare_(params) {
  // Issuing needs an identity, so a session is required — the
  // API_TOKEN (GAS-to-GAS) cannot issue share links.
  const session = sessionIdentity_(params.token);
  if (!session) return { ok: false, error: 'unauthorized' };
  return issueShareLink_(session);
}

function validateShare_(params) {
  const identity = validateShareIdentity_(params.shareToken);
  if (!identity) return { ok: false, error: 'unauthorized' };
  // The issuer must still be on the allowlist when the link is
  // used (same as /gmail, where session validation re-checks it).
  if (!allowedEmails_().includes(identity.email)) {
    return { ok: false, error: 'unauthorized' };
  }
  const session = createSession_(identity.email, identity.sub);
  return { ok: true, sessionToken: session.sessionToken, expiresAt: session.expiresAt };
}

function taskView_(task) {
  return {
    id: task.id,
    title: task.title,
    notes: task.notes || '',
    status: task.status,
    due: task.due || null,
    updated: task.updated || null,
    parent: task.parent || null,
    position: task.position || null,
    ...(task.assignmentInfo ? { assigned: true } : {}),
  };
}

function readPages_(fetchPage) {
  const items = [];
  let pageToken;
  do {
    const page = fetchPage(pageToken);
    items.push(...((page && page.items) || []));
    pageToken = page && page.nextPageToken;
  } while (pageToken);
  return items;
}

function listTasks_(listId) {
  const lists = readPages_((pageToken) => pageToken
    ? Tasks.Tasklists.list({ pageToken })
    : Tasks.Tasklists.list()).map(({ id, title }) => ({ id, title }));
  const tasks = readPages_((pageToken) => Tasks.Tasks.list(listId, {
    showCompleted: false, showHidden: true, ...(pageToken ? { pageToken } : {}),
  })).map(taskView_);
  const resolvedListId = listId === '@default' ? Tasks.Tasklists.get('@default').id : listId;
  return { ok: true, listId: resolvedListId, lists, tasks, supportsSubtasks: true };
}

function createList_(params) {
  const title = typeof params.title === 'string' ? params.title.trim() : '';
  if (!title || title.length > 1024) return { ok: false, error: 'invalid list title' };
  const list = Tasks.Tasklists.insert({ title });
  if (!list || typeof list.id !== 'string' || !list.id) return { ok: false, error: 'list not created' };
  return { ok: true, list: { id: list.id, title: list.title || title } };
}

function listCompletedTasks_(listId, params) {
  const pageToken = typeof params.pageToken === 'string' ? params.pageToken : '';
  // Google clients may hide completed tasks; they still belong in Completed.
  const page = Tasks.Tasks.list(listId, {
    showCompleted: true,
    showHidden: true,
    showDeleted: false,
    maxResults: 100,
    ...(pageToken ? { pageToken } : {}),
  }) || {};
  const tasks = (page.items || [])
    .filter((task) => task.status === 'completed' && !task.deleted)
    .map(taskView_);
  return { ok: true, tasks, nextPageToken: page.nextPageToken || '' };
}

function reopenTask_(listId, params) {
  if (typeof params.taskId !== 'string' || !params.taskId) return { ok: false, error: 'taskId is required' };
  const updated = Tasks.Tasks.patch({ status: 'needsAction' }, listId, params.taskId);
  if (!updated || updated.id !== params.taskId || updated.status !== 'needsAction') {
    return { ok: false, error: 'task not reopened' };
  }
  return { ok: true, task: taskView_(updated) };
}

function getTask_(listId, params) {
  if (typeof params.taskId !== 'string' || !params.taskId) return { ok: false, error: 'taskId is required' };
  const task = Tasks.Tasks.get(listId, params.taskId);
  if (!task || task.deleted || task.id !== params.taskId) return { ok: false, error: 'task not found' };
  return { ok: true, task: taskView_(task) };
}

// Google Tasks takes hierarchy as query parameters, not writable Task fields.
// Insert directly under the parent so a rejected parent cannot leave a new root task.
function taskPlacement_(params) {
  const options = {};
  for (const key of ['parent', 'previous']) {
    const value = params[key];
    if (value === undefined || value === null || value === '') continue;
    if (typeof value !== 'string' || !value.trim() || value !== value.trim()) return null;
    options[key] = value;
  }
  return options;
}

function addTask_(listId, params) {
  if (!params.title) return { ok: false, error: 'title is required' };
  const placement = taskPlacement_(params);
  if (!placement) return { ok: false, error: 'invalid task placement' };
  const resource = { title: params.title };
  if (params.notes) resource.notes = params.notes;
  if (params.due) resource.due = params.due;
  const created = Object.keys(placement).length
    ? Tasks.Tasks.insert(resource, listId, placement)
    : Tasks.Tasks.insert(resource, listId);
  if (!created?.id || (placement.parent && created.parent !== placement.parent)) {
    return { ok: false, error: 'task placement not confirmed' };
  }
  return { ok: true, task: taskView_(created) };
}

function moveTask_(listId, params) {
  if (typeof params.taskId !== 'string' || !params.taskId.trim()) {
    return { ok: false, error: 'taskId is required' };
  }
  // Require an explicit null for promotion; a missing field must not move a task.
  if (params.parent !== null && (typeof params.parent !== 'string' || !params.parent)) {
    return { ok: false, error: 'parent must be a task ID or null' };
  }
  const placement = taskPlacement_(params);
  if (!placement || placement.parent === params.taskId || placement.previous === params.taskId) {
    return { ok: false, error: 'invalid task placement' };
  }
  const moved = Tasks.Tasks.move(listId, params.taskId, placement);
  if (moved?.id !== params.taskId || (moved.parent || '') !== (placement.parent || '')) {
    return { ok: false, error: 'task placement not confirmed' };
  }
  return { ok: true, task: taskView_(moved) };
}

function deleteTask_(listId, params) {
  if (!params.taskId) return { ok: false, error: 'taskId is required' };
  Tasks.Tasks.remove(listId, params.taskId);
  return { ok: true };
}

function completeTask_(listId, params) {
  if (!params.taskId) return { ok: false, error: 'taskId is required' };
  const updated = Tasks.Tasks.patch({ status: 'completed' }, listId, params.taskId);
  return { ok: true, task: taskView_(updated) };
}

// Patches only the fields the caller actually sent: a field that is
// absent from params is left untouched. `due` is the exception — an
// empty string means "clear the due date", expressed as due: null.
function updateTask_(listId, params) {
  if (!params.taskId) return { ok: false, error: 'taskId is required' };
  const resource = {};
  if (params.title !== undefined) resource.title = params.title;
  if (params.notes !== undefined) resource.notes = params.notes;
  if (params.due !== undefined) resource.due = params.due === '' ? null : params.due;
  const updated = Tasks.Tasks.patch(resource, listId, params.taskId);
  return { ok: true, task: taskView_(updated) };
}

// Serves action=rss. The RSS_TOKEN check comes first and fails closed:
// an unset RSS_TOKEN refuses every request, and a mismatch answers
// a JSON refusal — never the feed. This path is separate from the
// API_TOKEN / session auth used by the other actions.
function serveRss_(params) {
  const expected = PropertiesService.getScriptProperties().getProperty('RSS_TOKEN');
  if (!expected || typeof params.rssToken !== 'string' || params.rssToken !== expected) {
    return jsonOutput_({ ok: false, error: 'unauthorized' });
  }
  return xmlOutput_(buildRss_(collectRssItems_()));
}

function collectRssItems_() {
  const listsResult = Tasks.Tasklists.list();
  const lists = (listsResult && listsResult.items) || [];
  const items = [];
  for (const list of lists) {
    const result = Tasks.Tasks.list(list.id, { showCompleted: false });
    for (const task of (result && result.items) || []) {
      const view = taskView_(task);
      items.push({ ...view, listTitle: list.title || '' });
    }
  }
  return items
    .sort((a, b) => new Date(b.updated || 0) - new Date(a.updated || 0))
    .slice(0, RSS_LIMIT_);
}

function describeRssTask_(item) {
  const parts = [];
  if (item.listTitle) parts.push(item.listTitle);
  if (item.due) parts.push('期限: ' + String(item.due).slice(0, 10));
  if (item.notes) parts.push(item.notes);
  return parts.join(' / ');
}

function buildRss_(items) {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0">',
    '<channel>',
    '<title>' + escapeXml_(RSS_CHANNEL_.title) + '</title>',
    '<link>' + escapeXml_(RSS_CHANNEL_.link) + '</link>',
    '<description>' + escapeXml_(RSS_CHANNEL_.description) + '</description>',
  ];
  for (const item of items) {
    // The guid pairs the task id with its updated stamp, so an edited
    // task reappears as a new article while an untouched one does not.
    const guid = item.id + '@' + (item.updated || '');
    lines.push(
      '<item>',
      '<title>' + escapeXml_(item.title || '(no title)') + '</title>',
      '<link>' + escapeXml_(RSS_CHANNEL_.link) + '</link>',
      '<guid isPermaLink="false">' + escapeXml_(guid) + '</guid>',
      '<pubDate>' + new Date(item.updated || 0).toUTCString() + '</pubDate>',
      '<description>' + escapeXml_(describeRssTask_(item)) + '</description>',
      '</item>',
    );
  }
  lines.push('</channel>', '</rss>');
  return lines.join('\n');
}

function handleRequest_(params) {
  try {
    if (params.action === 'rss') {
      return serveRss_(params);
    }
    if (params.action === 'auth') {
      return jsonOutput_(auth_(params));
    }
    if (params.action === 'validate_share') {
      return jsonOutput_(validateShare_(params));
    }
    if (params.action === 'issue_share_link') {
      return jsonOutput_(issueShare_(params));
    }
    // UrlFetch counts: the dedicated URLFETCH_STATS_TOKEN, or an
    // owner session minted from a verified Google ID token. This
    // is checked before (and separately from) isAuthorized_, so
    // the stats token cannot reach any other action.
    if (params.action === 'urlfetch_stats') {
      if (!isUrlFetchStatsAuthorized_(params)) {
        return jsonOutput_({ ok: false, error: 'unauthorized' });
      }
      return jsonOutput_({ ok: true, counts: urlFetchStats_() });
    }
    if (!isAuthorized_(params.token)) {
      return jsonOutput_({ ok: false, error: 'unauthorized' });
    }
    const action = params.action || 'list';
    const listId = params.listId || '@default';
    switch (action) {
      case 'list':
        return jsonOutput_(listTasks_(listId));
      case 'create_list':
        return jsonOutput_(createList_(params));
      case 'completed':
        return jsonOutput_(listCompletedTasks_(listId, params));
      case 'reopen':
        return jsonOutput_(reopenTask_(listId, params));
      case 'get':
        return jsonOutput_(getTask_(listId, params));
      case 'add':
        return jsonOutput_(addTask_(listId, params));
      case 'move':
        return jsonOutput_(moveTask_(listId, params));
      case 'delete':
        return jsonOutput_(deleteTask_(listId, params));
      case 'complete':
        return jsonOutput_(completeTask_(listId, params));
      case 'update':
        return jsonOutput_(updateTask_(listId, params));
      default:
        return jsonOutput_({ ok: false, error: 'unknown action: ' + action });
    }
  } catch (err) {
    return jsonOutput_({ ok: false, error: String((err && err.message) || err) });
  }
}

export function doGet(e) {
  try {
    return doGetInner_(e);
  } finally {
    flushUrlFetchCountAtExit_();
  }
}

function doGetInner_(e) {
  const p = (e && e.parameter) || {};
  if (p.action === 'reopen' || p.action === 'create_list' || p.action === 'move'
      || (p.action === 'add' && (p.parent !== undefined || p.previous !== undefined))) {
    return jsonOutput_({ ok: false, error: 'POST is required' });
  }
  return handleRequest_({
    token: p.t,
    rssToken: p.token,
    statsToken: p.token || p.t,
    action: p.action,
    listId: p.listId,
    title: p.title,
    notes: p.notes,
    due: p.due,
    taskId: p.taskId,
    pageToken: p.pageToken,
  });
}

export function doPost(e) {
  try {
    return doPostInner_(e);
  } finally {
    flushUrlFetchCountAtExit_();
  }
}

function doPostInner_(e) {
  let body = {};
  try {
    if (e && e.postData && e.postData.contents) {
      body = JSON.parse(e.postData.contents);
    }
  } catch (err) {
    return jsonOutput_({ ok: false, error: 'invalid JSON body' });
  }
  return handleRequest_({
    token: body.token,
    rssToken: body.token,
    statsToken: body.token,
    action: body.action,
    idToken: body.idToken,
    shareToken: body.share_token,
    listId: body.listId,
    title: body.title,
    notes: body.notes,
    due: body.due,
    taskId: body.taskId,
    pageToken: body.pageToken,
    parent: body.parent,
    previous: body.previous,
  });
}

export { doGet, doPost };

// --- UrlFetch usage meter ---
// Counts UrlFetchApp.fetch/fetchAll per Pacific-time day in script
// properties (urlfetch_count_YYYY-MM-DD, 14 days kept). Counts are
// accumulated in execution memory (pending) and flushed to script
// properties only when pending reaches 50, when a fetch happens at
// least 10 seconds after the first pending count and pending is at
// least 20, before the stats are read (regardless of the pending
// count), or at the exit of a main entry point when pending is at
// least 20 (flushUrlFetchCountAtExit_ in a finally block).
// Best-effort, deliberately under-counting: an execution that ends
// with fewer than 20 pending fetches drops them instead of writing
// script properties, so a single-fetch execution never pays a
// property read/write for metering, and a flush that cannot take
// the script lock promptly drops its count too. The totals are
// therefore a lower bound, most visibly for apps made of many small
// executions; they exist to find the heavy UrlFetch consumers, not
// as exact accounting. One flush is one getProperty + one
// setProperty for the day key (plus pruning of day keys older than
// 14 days), taken under LockService.getScriptLock() so concurrent
// executions cannot overwrite each other's increment. Metering
// failures are swallowed and never block the real request. Reading
// the counts (action=urlfetch_stats) is wired inside each app's
// owner authentication, or behind the dedicated
// URLFETCH_STATS_TOKEN where the app has one; there is no
// unauthenticated stats response here.
var urlFetchPending_ = 0;
var urlFetchPendingSince_ = 0;
var urlFetchPendingDate_ = '';
export function urlFetchPacificDate_(date) {
  date = date || new Date();
  try {
    if (typeof Utilities !== 'undefined' && Utilities && Utilities.formatDate) {
      return Utilities.formatDate(date, 'America/Los_Angeles', 'yyyy-MM-dd');
    }
  } catch (e) { /* fall through */ }
  var parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
  var part = function (t) { return parts.find(function (p) { return p.type === t; }).value; };
  return part('year') + '-' + part('month') + '-' + part('day');
}
export function flushUrlFetchCount_() {
  var lock = null;
  try {
    if (!urlFetchPending_) return;
    var n = urlFetchPending_;
    var date = urlFetchPendingDate_;
    urlFetchPending_ = 0;
    urlFetchPendingSince_ = 0;
    urlFetchPendingDate_ = '';
    if (typeof LockService !== 'undefined' && LockService) {
      lock = LockService.getScriptLock();
      // Short wait only: metering must not stall the real work, and
      // a count dropped here is part of the best-effort under-count
      // described above.
      if (!lock.tryLock(1000)) return;
    }
    try {
      var props = PropertiesService.getScriptProperties();
      var key = 'urlfetch_count_' + date;
      var current = parseInt(props.getProperty(key), 10);
      props.setProperty(key, String((isFinite(current) && current > 0 ? current : 0) + n));
      if (props.getProperties && props.deleteProperty) {
        var cutoffDate = new Date(date + 'T00:00:00Z');
        cutoffDate.setUTCDate(cutoffDate.getUTCDate() - 13);
        var cutoff = cutoffDate.toISOString().slice(0, 10);
        Object.keys(props.getProperties()).forEach(function (k) {
          var m = k.match(/^urlfetch_count_(\d{4}-\d{2}-\d{2})$/);
          if (m && m[1] < cutoff) props.deleteProperty(k);
        });
      }
    } finally {
      if (lock) lock.releaseLock();
    }
  } catch (e) { /* metering only */ }
}
export function flushUrlFetchCountAtExit_() {
  if (urlFetchPending_ < 20) {
    // Drop small executions: no property read/write at exit (see
    // the under-counting note above).
    urlFetchPending_ = 0;
    urlFetchPendingSince_ = 0;
    urlFetchPendingDate_ = '';
    return;
  }
  flushUrlFetchCount_();
}
export function recordUrlFetch_(count) {
  try {
    var n = Math.floor(Number(count == null ? 1 : count));
    if (!isFinite(n) || n <= 0) return;
    var now = Date.now();
    var today = urlFetchPacificDate_();
    if (urlFetchPending_ > 0 && urlFetchPendingDate_ !== today) {
      flushUrlFetchCount_();
    }
    if (urlFetchPending_ === 0) {
      urlFetchPendingSince_ = now;
      urlFetchPendingDate_ = today;
    }
    urlFetchPending_ += n;
    if (urlFetchPending_ >= 50 ||
        (urlFetchPending_ >= 20 && now - urlFetchPendingSince_ >= 10000)) {
      flushUrlFetchCount_();
    }
  } catch (e) { /* metering only */ }
}
export function meteredFetch_() {
  recordUrlFetch_(1);
  return UrlFetchApp.fetch.apply(UrlFetchApp, arguments);
}
export function meteredFetchAll_(requests) {
  recordUrlFetch_(requests && requests.length ? requests.length : 0);
  return UrlFetchApp.fetchAll(requests);
}
export function urlFetchStats_() {
  flushUrlFetchCount_();
  var counts = {};
  try {
    var all = PropertiesService.getScriptProperties().getProperties();
    Object.keys(all).forEach(function (k) {
      var m = k.match(/^urlfetch_count_(\d{4}-\d{2}-\d{2})$/);
      if (m) counts[m[1]] = parseInt(all[k], 10) || 0;
    });
  } catch (e) { /* empty */ }
  return counts;
}
