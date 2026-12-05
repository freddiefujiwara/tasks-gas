// tasks-gas: Google Tasks を /exec 経由で読み書きする小さな API。
// 認証はスクリプトプロパティ API_TOKEN とリクエスト token の一致のみ。
// API_TOKEN 未設定時は fail closed（常に unauthorized）。

function jsonOutput_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function isAuthorized_(token) {
  const expected = PropertiesService.getScriptProperties().getProperty('API_TOKEN');
  return Boolean(expected) && typeof token === 'string' && token === expected;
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
    listId: body.listId,
    title: body.title,
    notes: body.notes,
    due: body.due,
    taskId: body.taskId,
  });
}

export { doGet, doPost };
