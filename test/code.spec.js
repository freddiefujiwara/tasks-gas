import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';

const source = readFileSync(new URL('../src/Code.js', import.meta.url), 'utf8')
  .replace(/^export\s+/gm, '')
  .replace(/^export\s*\{[^}]*\};?\s*$/gm, '');

const TOKEN = 'fixture-token';
const CLIENT_ID = '728154182351-5ribj1diqcp8jpfo3rnqk9rei1aka98t.apps.googleusercontent.com';

function loadApp({ apiToken = TOKEN, properties = {}, tokeninfo } = {}) {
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
  const store = new Map(Object.entries(properties));
  if (apiToken !== null && apiToken !== undefined) store.set('API_TOKEN', apiToken);
  const scriptProperties = {
    getProperty: (key) => (store.has(key) ? store.get(key) : null),
    setProperty: (key, value) => store.set(key, String(value)),
    deleteProperty: (key) => store.delete(key),
  };
  let uuidSeq = 0;
  const context = createContext({
    Tasks,
    PropertiesService: {
      getScriptProperties: () => scriptProperties,
    },
    UrlFetchApp: {
      fetch: vi.fn((url) => {
        const handler = tokeninfo || (() => ({
          code: 200,
          payload: { aud: CLIENT_ID, email: 'zegenvs@gmail.com' },
        }));
        const { code, payload } = handler(url);
        return {
          getResponseCode: () => code,
          getContentText: () => (typeof payload === 'string' ? payload : JSON.stringify(payload)),
        };
      }),
    },
    Utilities: {
      getUuid: () => `00000000-0000-4000-8000-${String(++uuidSeq).padStart(12, '0')}`,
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
  return { context, Tasks, store, parse };
}

const get = (app, parameter) => app.parse(app.context.doGet({ parameter }));
const post = (app, body) =>
  app.parse(app.context.doPost({ postData: { contents: JSON.stringify(body) } }));

describe('auth (API_TOKEN)', () => {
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

describe('auth action (Google Sign-In)', () => {
  it('issues a session for an allowed email and the session authorizes list', () => {
    const app = loadApp();
    const res = post(app, { action: 'auth', idToken: 'id-token-1' });
    expect(res.ok).toBe(true);
    expect(typeof res.sessionToken).toBe('string');
    expect(res.sessionToken.length).toBeGreaterThanOrEqual(32);
    expect(Date.parse(res.expiresAt)).toBeGreaterThan(Date.now());
    const stored = JSON.parse(app.store.get('SESSION_' + res.sessionToken));
    expect(stored.email).toBe('zegenvs@gmail.com');
    expect(stored.exp).toBeGreaterThan(Date.now());
    const list = post(app, { token: res.sessionToken, action: 'list' });
    expect(list.ok).toBe(true);
    expect(list.tasks).toHaveLength(1);
  });

  it('accepts the second default allowed email', () => {
    const app = loadApp({
      tokeninfo: () => ({
        code: 200,
        payload: { aud: CLIENT_ID, email: 'fumikazu.fujiwara@rakuten.com' },
      }),
    });
    expect(post(app, { action: 'auth', idToken: 'x' }).ok).toBe(true);
  });

  it('rejects an id token issued for another client', () => {
    const app = loadApp({
      tokeninfo: () => ({
        code: 200,
        payload: { aud: 'other-client', email: 'zegenvs@gmail.com' },
      }),
    });
    expect(post(app, { action: 'auth', idToken: 'x' })).toEqual({
      ok: false,
      error: 'unauthorized',
    });
  });

  it('rejects an email outside the allowlist', () => {
    const app = loadApp({
      tokeninfo: () => ({
        code: 200,
        payload: { aud: CLIENT_ID, email: 'someone@example.com' },
      }),
    });
    expect(post(app, { action: 'auth', idToken: 'x' })).toEqual({
      ok: false,
      error: 'unauthorized',
    });
  });

  it('honors the ALLOWED_EMAILS property over the defaults', () => {
    const app = loadApp({
      properties: { ALLOWED_EMAILS: 'only@example.com' },
      tokeninfo: () => ({
        code: 200,
        payload: { aud: CLIENT_ID, email: 'zegenvs@gmail.com' },
      }),
    });
    expect(post(app, { action: 'auth', idToken: 'x' })).toEqual({
      ok: false,
      error: 'unauthorized',
    });
    const app2 = loadApp({
      properties: { ALLOWED_EMAILS: 'only@example.com' },
      tokeninfo: () => ({
        code: 200,
        payload: { aud: CLIENT_ID, email: 'only@example.com' },
      }),
    });
    expect(post(app2, { action: 'auth', idToken: 'x' }).ok).toBe(true);
  });

  it('rejects when tokeninfo does not return 200', () => {
    const app = loadApp({
      tokeninfo: () => ({ code: 400, payload: { error: 'invalid_token' } }),
    });
    expect(post(app, { action: 'auth', idToken: 'x' })).toEqual({
      ok: false,
      error: 'unauthorized',
    });
  });

  it('requires an idToken', () => {
    const app = loadApp();
    expect(post(app, { action: 'auth' })).toEqual({
      ok: false,
      error: 'idToken is required',
    });
  });

  it('rejects an expired session token and deletes its key', () => {
    const expired = 'expired-session-token';
    const app = loadApp({
      properties: {
        ['SESSION_' + expired]: JSON.stringify({
          email: 'zegenvs@gmail.com',
          exp: Date.now() - 1000,
        }),
      },
    });
    expect(post(app, { token: expired, action: 'list' })).toEqual({
      ok: false,
      error: 'unauthorized',
    });
    expect(app.store.has('SESSION_' + expired)).toBe(false);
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
