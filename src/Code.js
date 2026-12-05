// tasks-gas: Google Tasks を /exec 経由で読み書きする小さな API。
// 認証は2通り:
// - GAS 間連携用: スクリプトプロパティ API_TOKEN とリクエスト token の一致。
//   API_TOKEN 未設定時はその経路は fail closed（常に unauthorized）。
// - フロント用: action=auth で Google Sign-In の ID トークンを検証し、
//   30日有効のセッショントークンを発行する。以後のリクエストは
//   セッショントークンを token として渡す。

const CLIENT_ID = '728154182351-5ribj1diqcp8jpfo3rnqk9rei1aka98t.apps.googleusercontent.com';
const DEFAULT_ALLOWED_EMAILS = ['zegenvs@gmail.com', 'fumikazu.fujiwara@rakuten.com'];
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function jsonOutput_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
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
  const res = UrlFetchApp.fetch(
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
  return email;
}

function createSession_(email) {
  const token = Utilities.getUuid().replace(/-/g, '')
    + Utilities.getUuid().replace(/-/g, '');
  const exp = Date.now() + SESSION_TTL_MS;
  PropertiesService.getScriptProperties().setProperty(
    'SESSION_' + token,
    JSON.stringify({ email, exp }),
  );
  return { sessionToken: token, expiresAt: new Date(exp).toISOString() };
}

function sessionEmail_(token) {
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
  return session.email || null;
}

function isAuthorized_(token) {
  const expected = PropertiesService.getScriptProperties().getProperty('API_TOKEN');
  if (Boolean(expected) && typeof token === 'string' && token === expected) return true;
  return sessionEmail_(token) !== null;
}

function auth_(params) {
  if (!params.idToken) return { ok: false, error: 'idToken is required' };
  const email = verifyIdToken_(params.idToken);
  if (!email) return { ok: false, error: 'unauthorized' };
  const session = createSession_(email);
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
  };
}

function listTasks_(listId) {
  const listsResult = Tasks.Tasklists.list();
  const lists = ((listsResult && listsResult.items) || []).map((list) => ({
    id: list.id,
    title: list.title,
  }));
  const result = Tasks.Tasks.list(listId, { showCompleted: false });
  const tasks = ((result && result.items) || []).map(taskView_);
  return { ok: true, lists, tasks };
}

function addTask_(listId, params) {
  if (!params.title) return { ok: false, error: 'title is required' };
  const resource = { title: params.title };
  if (params.notes) resource.notes = params.notes;
  if (params.due) resource.due = params.due;
  const created = Tasks.Tasks.insert(resource, listId);
  return { ok: true, task: taskView_(created) };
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

function handleRequest_(params) {
  try {
    if (params.action === 'auth') {
      return jsonOutput_(auth_(params));
    }
    if (!isAuthorized_(params.token)) {
      return jsonOutput_({ ok: false, error: 'unauthorized' });
    }
    const action = params.action || 'list';
    const listId = params.listId || '@default';
    switch (action) {
      case 'list':
        return jsonOutput_(listTasks_(listId));
      case 'add':
        return jsonOutput_(addTask_(listId, params));
      case 'delete':
        return jsonOutput_(deleteTask_(listId, params));
      case 'complete':
        return jsonOutput_(completeTask_(listId, params));
      default:
        return jsonOutput_({ ok: false, error: 'unknown action: ' + action });
    }
  } catch (err) {
    return jsonOutput_({ ok: false, error: String((err && err.message) || err) });
  }
}

export function doGet(e) {
  const p = (e && e.parameter) || {};
  return handleRequest_({
    token: p.t,
    action: p.action,
    listId: p.listId,
    title: p.title,
    notes: p.notes,
    due: p.due,
    taskId: p.taskId,
  });
}

export function doPost(e) {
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
    action: body.action,
    idToken: body.idToken,
    listId: body.listId,
    title: body.title,
    notes: body.notes,
    due: body.due,
    taskId: body.taskId,
  });
}

export { doGet, doPost };
