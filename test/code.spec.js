import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';

const source = readFileSync(new URL('../src/Code.js', import.meta.url), 'utf8')
  .replace(/^export\s+/gm, '')
  .replace(/^export\s*\{[^}]*\};?\s*$/gm, '');

const TOKEN = 'fixture-token';

function loadApp({ apiToken = TOKEN } = {}) {
  const tasklists = [{ id: 'list-1', title: 'My Tasks' }];
  const tasks = [
    {
      id: 'task-1',
      title: '牛乳を買う',
      notes: 'メモ',
      status: 'needsAction',
      due: '2026-12-10T00:00:00.000Z',
      updated: '2026-12-05T00:00:00.000Z',
    },
  ];
  const Tasks = {
    Tasklists: {
      list: vi.fn(() => ({ items: tasklists })),
    },
    Tasks: {
      list: vi.fn(() => ({ items: tasks })),
      insert: vi.fn((resource, listId) => ({
        id: 'task-new',
        status: 'needsAction',
        updated: '2026-12-05T01:00:00.000Z',
        ...resource,
      })),
      remove: vi.fn(),
      patch: vi.fn((resource, listId, taskId) => ({
        id: taskId,
        title: '牛乳を買う',
        status: resource.status,
        updated: '2026-12-05T02:00:00.000Z',
      })),
    },
  };
  const context = createContext({
    Tasks,
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (key) => (key === 'API_TOKEN' ? apiToken : null),
      }),
    },
    ContentService: {
      MimeType: { JSON: 'JSON' },
      createTextOutput: (text) => ({
        text,
        setMimeType() {
          return this;
        },
      }),
    },
  });
  runInContext(source, context);
  const parse = (output) => JSON.parse(output.text);
  return { context, Tasks, parse };
}

const get = (app, parameter) => app.parse(app.context.doGet({ parameter }));
const post = (app, body) =>
  app.parse(app.context.doPost({ postData: { contents: JSON.stringify(body) } }));

describe('auth', () => {
  it('rejects when API_TOKEN is not set (fail closed)', () => {
    const app = loadApp({ apiToken: null });
    expect(get(app, { t: TOKEN })).toEqual({ ok: false, error: 'unauthorized' });
  });

  it('rejects when the token does not match', () => {
    const app = loadApp();
    expect(get(app, { t: 'wrong' })).toEqual({ ok: false, error: 'unauthorized' });
    expect(get(app, {})).toEqual({ ok: false, error: 'unauthorized' });
    expect(post(app, { token: 'wrong', action: 'list' })).toEqual({
      ok: false,
      error: 'unauthorized',
    });
  });
});

describe('list', () => {
  it('returns lists and open tasks of the default list', () => {
    const app = loadApp();
    const res = get(app, { t: TOKEN });
    expect(res.ok).toBe(true);
    expect(res.lists).toEqual([{ id: 'list-1', title: 'My Tasks' }]);
    expect(res.tasks).toEqual([
      {
        id: 'task-1',
        title: '牛乳を買う',
        notes: 'メモ',
        status: 'needsAction',
        due: '2026-12-10T00:00:00.000Z',
        updated: '2026-12-05T00:00:00.000Z',
      },
    ]);
    expect(app.Tasks.Tasks.list).toHaveBeenCalledWith('@default', { showCompleted: false });
  });

  it('uses the requested listId', () => {
    const app = loadApp();
    get(app, { t: TOKEN, action: 'list', listId: 'list-9' });
    expect(app.Tasks.Tasks.list).toHaveBeenCalledWith('list-9', { showCompleted: false });
  });
});

describe('add', () => {
  it('inserts a task and returns it', () => {
    const app = loadApp();
    const res = post(app, { token: TOKEN, action: 'add', title: '新しいタスク', notes: 'n' });
    expect(res.ok).toBe(true);
    expect(res.task.id).toBe('task-new');
    expect(res.task.title).toBe('新しいタスク');
    expect(app.Tasks.Tasks.insert).toHaveBeenCalledWith(
      { title: '新しいタスク', notes: 'n' },
      '@default',
    );
  });

  it('requires a title', () => {
    const app = loadApp();
    const res = post(app, { token: TOKEN, action: 'add' });
    expect(res).toEqual({ ok: false, error: 'title is required' });
    expect(app.Tasks.Tasks.insert).not.toHaveBeenCalled();
  });
});

describe('delete', () => {
  it('removes the task', () => {
    const app = loadApp();
    const res = post(app, { token: TOKEN, action: 'delete', taskId: 'task-1' });
    expect(res).toEqual({ ok: true });
    expect(app.Tasks.Tasks.remove).toHaveBeenCalledWith('@default', 'task-1');
  });

  it('requires a taskId', () => {
    const app = loadApp();
    expect(post(app, { token: TOKEN, action: 'delete' })).toEqual({
      ok: false,
      error: 'taskId is required',
    });
  });
});

describe('complete', () => {
  it('patches the task to completed', () => {
    const app = loadApp();
    const res = post(app, { token: TOKEN, action: 'complete', taskId: 'task-1' });
    expect(res.ok).toBe(true);
    expect(res.task.status).toBe('completed');
    expect(app.Tasks.Tasks.patch).toHaveBeenCalledWith(
      { status: 'completed' },
      '@default',
      'task-1',
    );
  });

  it('requires a taskId', () => {
    const app = loadApp();
    expect(post(app, { token: TOKEN, action: 'complete' })).toEqual({
      ok: false,
      error: 'taskId is required',
    });
  });
});

describe('errors', () => {
  it('returns an error object for an unknown action', () => {
    const app = loadApp();
    const res = get(app, { t: TOKEN, action: 'nope' });
    expect(res.ok).toBe(false);
    expect(res.error).toContain('unknown action');
  });

  it('wraps upstream exceptions as { ok: false, error }', () => {
    const app = loadApp();
    app.Tasks.Tasks.list.mockImplementation(() => {
      throw new Error('boom');
    });
    expect(get(app, { t: TOKEN })).toEqual({ ok: false, error: 'boom' });
  });
});
