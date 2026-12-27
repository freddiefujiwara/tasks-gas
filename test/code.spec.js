import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { createContext, runInContext } from 'node:vm';

const source = readFileSync(new URL('../src/Code.js', import.meta.url), 'utf8')
  .replace(/^export\s+/gm, '')
  .replace(/^export\s*\{[^}]*\};?\s*$/gm, '');

const TOKEN = 'fixture-token';
const CLIENT_ID = '728154182351-5ribj1diqcp8jpfo3rnqk9rei1aka98t.apps.googleusercontent.com';

const RSS_TOKEN = 'fixture-rss-token';

// A throwaway RSA key stands in for Google's signing key: tests
// mint real RS256 ID tokens and seed the public half as the JWKS
// script property, exactly like production after a key fetch.
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const TEST_KID = 'test-key-1';
const TEST_JWK = {
  ...publicKey.export({ format: 'jwk' }),
  kid: TEST_KID,
  alg: 'RS256',
  use: 'sig',
};
const TEST_JWKS = JSON.stringify({ keys: [TEST_JWK] });

const base64Url = (value) => Buffer.from(
  typeof value === 'string' ? value : JSON.stringify(value),
  'utf8',
).toString('base64url');

function makeIdToken(claims = {}, header = {}) {
  const now = Math.floor(Date.now() / 1000);
  const signingInput = [
    base64Url({ alg: 'RS256', typ: 'JWT', kid: TEST_KID, ...header }),
    base64Url({
      iss: 'https://accounts.google.com',
      aud: CLIENT_ID,
      sub: 'user-sub-1',
      email: 'zegenvs@gmail.com',
      email_verified: true,
      iat: now,
      exp: now + 3600,
      ...claims,
    }),
  ].join('.');
  const signature = sign('sha256', Buffer.from(signingInput, 'utf8'), privateKey)
    .toString('base64url');
  return signingInput + '.' + signature;
}

function loadApp({
  apiToken = TOKEN,
  rssToken,
  properties = {},
  jwks = TEST_JWKS,
  jwksFetch,
  tasklists: tasklistsOption,
  tasksByList = {},
} = {}) {
  const tasklists = tasklistsOption || [{ id: 'list-1', title: 'My Tasks' }];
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
      get: vi.fn(() => tasklists[0]),
      insert: vi.fn(({ title }) => ({ id: 'fresh-list', title })),
    },
    Tasks: {
      list: vi.fn((listId) => ({ items: tasksByList[listId] || tasks })),
      get: vi.fn((_listId, taskId) => ({ ...tasks[0], id: taskId })),
      insert: vi.fn((resource, listId, placement = {}) => ({
        id: 'task-new',
        status: 'needsAction',
        updated: '2026-12-05T01:00:00.000Z',
        ...resource,
        parent: placement.parent,
        position: '00003',
      })),
      move: vi.fn((_listId, taskId, placement) => ({
        id: taskId, parent: placement.parent, position: '00004', status: 'needsAction',
      })),
      remove: vi.fn(),
      patch: vi.fn((resource, listId, taskId) => ({
        id: taskId,
        title: '牛乳を買う',
        status: 'needsAction',
        updated: '2026-12-05T02:00:00.000Z',
        ...resource,
      })),
    },
  };
  const store = new Map(Object.entries(properties));
  if (jwks !== null && jwks !== undefined && !store.has('GOOGLE_JWKS_JSON')) {
    store.set('GOOGLE_JWKS_JSON', jwks);
  }
  if (apiToken !== null && apiToken !== undefined) store.set('API_TOKEN', apiToken);
  if (rssToken !== null && rssToken !== undefined) store.set('RSS_TOKEN', rssToken);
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
      // Any UrlFetch in a test is a JWKS refresh; the default
      // handler refuses, so a sign-in that stays local is proven
      // by succeeding against it.
      fetch: vi.fn((url) => {
        const handler = jwksFetch || (() => {
          throw new Error('UrlFetch must not be called');
        });
        const { code, payload } = handler(url);
        return {
          getResponseCode: () => code,
          getContentText: () => (typeof payload === 'string' ? payload : JSON.stringify(payload)),
        };
      }),
    },
    Utilities: {
      getUuid: () => `00000000-0000-4000-8000-${String(++uuidSeq).padStart(12, '0')}`,
      DigestAlgorithm: { SHA_256: 'SHA_256' },
      Charset: { UTF_8: 'UTF_8' },
      // Apps Script returns signed bytes; mirror that shape.
      computeDigest: (algorithm, value) => {
        const digest = createHash('sha256').update(String(value), 'utf8').digest();
        return [...digest].map((byte) => (byte > 127 ? byte - 256 : byte));
      },
    },
    ContentService: {
      MimeType: { JSON: 'JSON', XML: 'XML' },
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
const getRaw = (app, parameter) => app.context.doGet({ parameter }).text;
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
  it('issues a session for an allowed email without any UrlFetch', () => {
    const app = loadApp();
    const res = post(app, { action: 'auth', idToken: makeIdToken() });
    expect(res.ok).toBe(true);
    expect(typeof res.sessionToken).toBe('string');
    expect(res.sessionToken.length).toBeGreaterThanOrEqual(32);
    expect(Date.parse(res.expiresAt)).toBeGreaterThan(Date.now());
    const stored = JSON.parse(app.store.get('SESSION_' + res.sessionToken));
    expect(stored.email).toBe('zegenvs@gmail.com');
    expect(stored.sub).toBe('user-sub-1');
    expect(stored.owner).toBe(true);
    expect(stored.exp).toBeGreaterThan(Date.now());
    expect(app.context.UrlFetchApp.fetch).not.toHaveBeenCalled();
    const list = post(app, { token: res.sessionToken, action: 'list' });
    expect(list.ok).toBe(true);
    expect(list.tasks).toHaveLength(1);
  });

  it('accepts the second default allowed email', () => {
    const app = loadApp();
    const idToken = makeIdToken({ email: 'fumikazu.fujiwara@rakuten.com' });
    expect(post(app, { action: 'auth', idToken }).ok).toBe(true);
  });

  it('rejects an id token issued for another client', () => {
    const app = loadApp();
    const idToken = makeIdToken({ aud: 'other-client' });
    expect(post(app, { action: 'auth', idToken })).toEqual({
      ok: false,
      error: 'unauthorized',
    });
  });

  it('rejects an email outside the allowlist', () => {
    const app = loadApp();
    const idToken = makeIdToken({ email: 'someone@example.com' });
    expect(post(app, { action: 'auth', idToken })).toEqual({
      ok: false,
      error: 'unauthorized',
    });
  });

  it('honors the ALLOWED_EMAILS property over the defaults', () => {
    const app = loadApp({ properties: { ALLOWED_EMAILS: 'only@example.com' } });
    expect(post(app, { action: 'auth', idToken: makeIdToken() })).toEqual({
      ok: false,
      error: 'unauthorized',
    });
    const app2 = loadApp({ properties: { ALLOWED_EMAILS: 'only@example.com' } });
    const idToken = makeIdToken({ email: 'only@example.com' });
    expect(post(app2, { action: 'auth', idToken }).ok).toBe(true);
  });

  it('rejects a tampered payload', () => {
    const app = loadApp();
    const [header, , signature] = makeIdToken().split('.');
    const forged = [header, base64Url({
      iss: 'https://accounts.google.com',
      aud: CLIENT_ID,
      email: 'zegenvs@gmail.com',
      email_verified: true,
      exp: Math.floor(Date.now() / 1000) + 3600,
    }), signature].join('.');
    expect(post(app, { action: 'auth', idToken: forged })).toEqual({
      ok: false,
      error: 'unauthorized',
    });
  });

  it('rejects a token signed by another key', () => {
    const app = loadApp();
    const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const [header, payload] = makeIdToken().split('.');
    const signature = sign(
      'sha256',
      Buffer.from(header + '.' + payload, 'utf8'),
      other.privateKey,
    ).toString('base64url');
    const idToken = [header, payload, signature].join('.');
    expect(post(app, { action: 'auth', idToken })).toEqual({
      ok: false,
      error: 'unauthorized',
    });
  });

  it('rejects expired, wrong-issuer and unverified-email tokens', () => {
    const app = loadApp();
    const now = Math.floor(Date.now() / 1000);
    for (const claims of [
      { exp: now - 3600 },
      { iss: 'https://example.com' },
      { email_verified: false },
    ]) {
      expect(post(app, { action: 'auth', idToken: makeIdToken(claims) })).toEqual({
        ok: false,
        error: 'unauthorized',
      });
    }
  });

  it('rejects non-RS256 and malformed tokens', () => {
    const app = loadApp();
    for (const idToken of [
      makeIdToken({}, { alg: 'none' }),
      makeIdToken({}, { alg: 'HS256' }),
      'not-a-jwt',
      'a.b',
      'a.b.c.d',
    ]) {
      expect(post(app, { action: 'auth', idToken })).toEqual({
        ok: false,
        error: 'unauthorized',
      });
    }
    expect(app.context.UrlFetchApp.fetch).not.toHaveBeenCalled();
  });

  it('fetches and caches the JWKS once for an unknown kid', () => {
    const app = loadApp({
      jwks: JSON.stringify({ keys: [] }),
      jwksFetch: (url) => {
        expect(url).toBe('https://www.googleapis.com/oauth2/v3/certs');
        return { code: 200, payload: TEST_JWKS };
      },
    });
    expect(post(app, { action: 'auth', idToken: makeIdToken() }).ok).toBe(true);
    expect(app.context.UrlFetchApp.fetch).toHaveBeenCalledTimes(1);
    expect(app.store.get('GOOGLE_JWKS_JSON')).toBe(TEST_JWKS);
    // The cached keys serve the next sign-in with no more UrlFetch.
    expect(post(app, { action: 'auth', idToken: makeIdToken() }).ok).toBe(true);
    expect(app.context.UrlFetchApp.fetch).toHaveBeenCalledTimes(1);
  });

  it('fails closed for an unknown kid when the JWKS fetch fails', () => {
    const quota = loadApp({
      jwks: null,
      jwksFetch: () => {
        throw new Error('Service invoked too many times for one day: urlfetch.');
      },
    });
    expect(post(quota, { action: 'auth', idToken: makeIdToken() })).toEqual({
      ok: false,
      error: 'unauthorized',
    });
    const httpError = loadApp({
      jwks: null,
      jwksFetch: () => ({ code: 500, payload: 'error' }),
    });
    expect(post(httpError, { action: 'auth', idToken: makeIdToken() })).toEqual({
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
        parent: null,
        position: null,
      },
    ]);
    expect(app.Tasks.Tasks.list).toHaveBeenCalledWith('@default', { showCompleted: false, showHidden: true });
  });

  it('uses the requested listId', () => {
    const app = loadApp();
    get(app, { t: TOKEN, action: 'list', listId: 'list-9' });
    expect(app.Tasks.Tasks.list).toHaveBeenCalledWith('list-9', { showCompleted: false, showHidden: true });
  });
});

describe('readable task URLs', () => {
  it('returns the real default list ID and follows continuations', () => {
    const app = loadApp();
    app.Tasks.Tasklists.list.mockReturnValueOnce({ items: [{ id: 'other', title: 'Other' }], nextPageToken: 'lists-2' });
    app.Tasks.Tasks.list.mockReturnValueOnce({ items: [], nextPageToken: 'tasks-2' });
    const res = post(app, { token: TOKEN, action: 'list' });
    expect(res.listId).toBe('list-1');
    expect(res.lists.map(list => list.id)).toEqual(['other', 'list-1']);
    expect(res.tasks[0].id).toBe('task-1');
    expect(app.Tasks.Tasklists.get).toHaveBeenCalledWith('@default');
    expect(app.Tasks.Tasklists.list).toHaveBeenLastCalledWith({ pageToken: 'lists-2' });
    expect(app.Tasks.Tasks.list).toHaveBeenLastCalledWith('@default', { showCompleted: false, showHidden: true, pageToken: 'tasks-2' });
  });

  it('requires authorization and matches the requested list and task', () => {
    const app = loadApp();
    expect(post(app, { token: 'bad', action: 'get', taskId: 'known' })).toEqual({ ok: false, error: 'unauthorized' });
    expect(app.Tasks.Tasks.get).not.toHaveBeenCalled();
    const res = post(app, { token: TOKEN, action: 'get', listId: 'list-9', taskId: 'known' });
    expect(res.ok).toBe(true);
    expect(res.task.id).toBe('known');
    expect(app.Tasks.Tasks.get).toHaveBeenCalledOnce();
    expect(app.Tasks.Tasks.get).toHaveBeenCalledWith('list-9', 'known');
  });

  it('does not return a deleted task', () => {
    const app = loadApp();
    app.Tasks.Tasks.get.mockReturnValueOnce({ id: 'gone', deleted: true });
    expect(post(app, { token: TOKEN, action: 'get', taskId: 'gone' })).toEqual({ ok: false, error: 'task not found' });
  });
});

describe('completed and reopen', () => {
  it('lists only nondeleted completed tasks, including tasks completed in Google clients', () => {
    const app = loadApp();
    app.Tasks.Tasks.list.mockReturnValueOnce({
      items: [
        { id: 'open', status: 'needsAction' },
        { id: 'done', title: '済', status: 'completed', hidden: true },
        { id: 'deleted', status: 'completed', deleted: true },
      ],
      nextPageToken: 'next',
    });
    const res = post(app, { token: TOKEN, action: 'completed', listId: 'list-9', pageToken: 'current' });
    expect(res.ok).toBe(true);
    expect(res.tasks.map(task => task.id)).toEqual(['done']);
    expect(res.nextPageToken).toBe('next');
    expect(app.Tasks.Tasks.list).toHaveBeenCalledWith('list-9', {
      showCompleted: true, showHidden: true, showDeleted: false, maxResults: 100, pageToken: 'current',
    });
  });

  it('guards both actions before accessing Google Tasks', () => {
    const app = loadApp();
    for (const action of ['completed', 'reopen']) {
      expect(post(app, { token: 'wrong', action, taskId: 'task-1' })).toEqual({ ok: false, error: 'unauthorized' });
    }
    expect(app.Tasks.Tasks.list).not.toHaveBeenCalled();
    expect(app.Tasks.Tasks.patch).not.toHaveBeenCalled();
  });

  it('reopens only the selected item and patches only its status', () => {
    const app = loadApp();
    expect(post(app, { token: TOKEN, action: 'reopen' })).toEqual({ ok: false, error: 'taskId is required' });
    const res = post(app, { token: TOKEN, action: 'reopen', listId: 'list-9', taskId: 'done' });
    expect(res.task.status).toBe('needsAction');
    expect(res.task.id).toBe('done');
    expect(app.Tasks.Tasks.patch).toHaveBeenCalledOnce();
    expect(app.Tasks.Tasks.patch).toHaveBeenCalledWith({ status: 'needsAction' }, 'list-9', 'done');
  });

  it('does not restore via GET or claim success without a confirmed status', () => {
    const app = loadApp();
    expect(get(app, { t: TOKEN, action: 'reopen', taskId: 'done' })).toEqual({ ok: false, error: 'POST is required' });
    expect(app.Tasks.Tasks.patch).not.toHaveBeenCalled();
    app.Tasks.Tasks.patch.mockReturnValueOnce({ id: 'done', status: 'completed' });
    expect(post(app, { token: TOKEN, action: 'reopen', taskId: 'done' })).toEqual({ ok: false, error: 'task not reopened' });
  });
});

describe('create_list', () => {
  it('creates the named list with a trimmed title and returns its ID', () => {
    const app = loadApp();
    const res = post(app, { action: 'create_list', token: TOKEN, title: '  記事のネタ / QA  ' });
    expect(res).toEqual({ ok: true, list: { id: 'fresh-list', title: '記事のネタ / QA' } });
    expect(app.Tasks.Tasklists.insert).toHaveBeenCalledExactlyOnceWith({ title: '記事のネタ / QA' });
    expect(app.Tasks.Tasks.insert).not.toHaveBeenCalled();
  });

  it('rejects invalid names, GET mutation and unauthorized calls before writing', () => {
    const app = loadApp();
    for (const title of ['', '　 ', 'a'.repeat(1025), 42]) {
      expect(post(app, { action: 'create_list', token: TOKEN, title })).toEqual({ ok: false, error: 'invalid list title' });
    }
    expect(get(app, { action: 'create_list', t: TOKEN, title: 'GET' })).toEqual({ ok: false, error: 'POST is required' });
    expect(post(app, { action: 'create_list', token: 'wrong', title: 'private' })).toEqual({ ok: false, error: 'unauthorized' });
    expect(app.Tasks.Tasklists.insert).not.toHaveBeenCalled();
  });

  it('does not claim creation without a confirmed list ID', () => {
    const app = loadApp();
    app.Tasks.Tasklists.insert.mockReturnValueOnce({});
    expect(post(app, { action: 'create_list', token: TOKEN, title: 'not confirmed' })).toEqual({ ok: false, error: 'list not created' });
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

describe('update', () => {
  it('patches only the fields that were sent', () => {
    const app = loadApp();
    const res = post(app, {
      token: TOKEN,
      action: 'update',
      taskId: 'task-1',
      title: '新しいタイトル',
      notes: '新しいメモ',
    });
    expect(res.ok).toBe(true);
    expect(res.task.title).toBe('新しいタイトル');
    expect(res.task.notes).toBe('新しいメモ');
    expect(app.Tasks.Tasks.patch).toHaveBeenCalledWith(
      { title: '新しいタイトル', notes: '新しいメモ' },
      '@default',
      'task-1',
    );
  });

  it('sets the due date when one is given', () => {
    const app = loadApp();
    const res = post(app, {
      token: TOKEN,
      action: 'update',
      taskId: 'task-1',
      listId: 'list-9',
      due: '2026-12-20T00:00:00.000Z',
    });
    expect(res.ok).toBe(true);
    expect(res.task.due).toBe('2026-12-20T00:00:00.000Z');
    expect(app.Tasks.Tasks.patch).toHaveBeenCalledWith(
      { due: '2026-12-20T00:00:00.000Z' },
      'list-9',
      'task-1',
    );
  });

  it('clears the due date when due is an empty string', () => {
    const app = loadApp();
    const res = post(app, { token: TOKEN, action: 'update', taskId: 'task-1', due: '' });
    expect(res.ok).toBe(true);
    expect(res.task.due).toBeNull();
    expect(app.Tasks.Tasks.patch).toHaveBeenCalledWith(
      { due: null },
      '@default',
      'task-1',
    );
  });

  it('accepts the same parameters over GET', () => {
    const app = loadApp();
    const res = get(app, { t: TOKEN, action: 'update', taskId: 'task-1', title: 'GET更新' });
    expect(res.ok).toBe(true);
    expect(app.Tasks.Tasks.patch).toHaveBeenCalledWith(
      { title: 'GET更新' },
      '@default',
      'task-1',
    );
  });

  it('requires a taskId and does not patch without one', () => {
    const app = loadApp();
    expect(post(app, { token: TOKEN, action: 'update', title: 'x' })).toEqual({
      ok: false,
      error: 'taskId is required',
    });
    expect(app.Tasks.Tasks.patch).not.toHaveBeenCalled();
  });
});

describe('rss', () => {
  it('rejects when RSS_TOKEN is not set (fail closed)', () => {
    const app = loadApp();
    expect(get(app, { action: 'rss', token: RSS_TOKEN })).toEqual({
      ok: false,
      error: 'unauthorized',
    });
    expect(app.Tasks.Tasklists.list).not.toHaveBeenCalled();
  });

  it('rejects when the token does not match, including the API_TOKEN', () => {
    const app = loadApp({ rssToken: RSS_TOKEN });
    expect(get(app, { action: 'rss', token: 'wrong' })).toEqual({
      ok: false,
      error: 'unauthorized',
    });
    expect(get(app, { action: 'rss', token: TOKEN })).toEqual({
      ok: false,
      error: 'unauthorized',
    });
    expect(get(app, { action: 'rss' })).toEqual({
      ok: false,
      error: 'unauthorized',
    });
    expect(app.Tasks.Tasklists.list).not.toHaveBeenCalled();
  });

  it('serves an RSS 2.0 feed for the right token', () => {
    const app = loadApp({ rssToken: RSS_TOKEN });
    const xml = getRaw(app, { action: 'rss', token: RSS_TOKEN });
    expect(xml).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(xml).toContain('<rss version="2.0">');
    expect(xml).toContain('<title>tasks-gas tasks</title>');
    expect(xml).toContain('<link>https://freddiefujiwara.com/tasks/</link>');
    expect(xml).toContain('<title>牛乳を買う</title>');
    expect(xml).toContain(
      '<guid isPermaLink="false">task-1@2026-12-05T00:00:00.000Z</guid>',
    );
    expect(xml).toContain(
      '<pubDate>' + new Date('2026-12-05T00:00:00.000Z').toUTCString() + '</pubDate>',
    );
    expect(xml).toContain('My Tasks');
    expect(xml).toContain('期限: 2026-12-10');
    expect(xml).toContain('メモ');
    expect(app.Tasks.Tasks.list).toHaveBeenCalledWith('list-1', { showCompleted: false });
  });

  it('collects open tasks across all lists, newest first', () => {
    const app = loadApp({
      rssToken: RSS_TOKEN,
      tasklists: [
        { id: 'list-1', title: 'My Tasks' },
        { id: 'list-2', title: '買い物' },
      ],
      tasksByList: {
        'list-1': [
          {
            id: 'task-old',
            title: '古いタスク',
            status: 'needsAction',
            updated: '2026-12-01T00:00:00.000Z',
          },
        ],
        'list-2': [
          {
            id: 'task-new',
            title: '新しいタスク',
            status: 'needsAction',
            updated: '2026-12-04T00:00:00.000Z',
          },
        ],
      },
    });
    const xml = getRaw(app, { action: 'rss', token: RSS_TOKEN });
    expect(xml).toContain('<title>古いタスク</title>');
    expect(xml).toContain('<title>新しいタスク</title>');
    expect(xml.indexOf('新しいタスク')).toBeLessThan(xml.indexOf('古いタスク'));
    expect(xml).toContain('task-new@2026-12-04T00:00:00.000Z');
    expect(xml).toContain('買い物');
    expect(app.Tasks.Tasks.list).toHaveBeenCalledWith('list-1', { showCompleted: false });
    expect(app.Tasks.Tasks.list).toHaveBeenCalledWith('list-2', { showCompleted: false });
  });

  it('escapes XML special characters in titles and notes', () => {
    const app = loadApp({
      rssToken: RSS_TOKEN,
      tasksByList: {
        'list-1': [
          {
            id: 'task-x',
            title: 'A & B <C> "D"',
            notes: "it's <here> & there",
            status: 'needsAction',
            updated: '2026-12-05T00:00:00.000Z',
          },
        ],
      },
    });
    const xml = getRaw(app, { action: 'rss', token: RSS_TOKEN });
    expect(xml).toContain('<title>A &amp; B &lt;C&gt; &quot;D&quot;</title>');
    expect(xml).toContain('it&apos;s &lt;here&gt; &amp; there');
    expect(xml).not.toContain('<title>A & B');
  });

  it('does not let the RSS token authorize the JSON API', () => {
    const app = loadApp({ rssToken: RSS_TOKEN });
    expect(get(app, { t: RSS_TOKEN })).toEqual({ ok: false, error: 'unauthorized' });
  });
});

describe('share links', () => {
  const sha256Hex = (value) => createHash('sha256').update(value, 'utf8').digest('hex');
  const signIn = (app) => post(app, { action: 'auth', idToken: makeIdToken() }).sessionToken;
  const issue = (app) => {
    const sessionToken = signIn(app);
    return post(app, { token: sessionToken, action: 'issue_share_link' });
  };

  it('issues a 64-hex token for a signed-in session and stores only its hash', () => {
    const app = loadApp();
    const res = issue(app);
    expect(res.ok).toBe(true);
    expect(res.token).toMatch(/^[0-9a-f]{64}$/);
    expect(Date.parse(res.expiresAt)).toBeGreaterThan(Date.now());
    expect(Date.parse(res.expiresAt)).toBeLessThanOrEqual(
      Date.now() + 30 * 24 * 60 * 60 * 1000 + 1000,
    );
    expect(app.store.get('SHARE_TOKEN_HASH')).toBe(sha256Hex(res.token));
    expect(app.store.get('SHARE_EMAIL')).toBe('zegenvs@gmail.com');
    expect(app.store.get('SHARE_SUB')).toBe('user-sub-1');
    expect(Number(app.store.get('SHARE_EXPIRES_AT'))).toBeGreaterThan(Date.now());
    // The raw token itself is never stored.
    for (const value of app.store.values()) {
      expect(String(value)).not.toContain(res.token);
    }
  });

  it('requires a session to issue: the API_TOKEN cannot issue', () => {
    const app = loadApp();
    expect(post(app, { token: TOKEN, action: 'issue_share_link' })).toEqual({
      ok: false,
      error: 'unauthorized',
    });
    expect(post(app, { action: 'issue_share_link' })).toEqual({
      ok: false,
      error: 'unauthorized',
    });
    expect(app.store.has('SHARE_TOKEN_HASH')).toBe(false);
  });

  it('exchanges a valid share token for a working session', () => {
    const app = loadApp();
    const { token } = issue(app);
    const res = post(app, { action: 'validate_share', share_token: token });
    expect(res.ok).toBe(true);
    expect(typeof res.sessionToken).toBe('string');
    const stored = JSON.parse(app.store.get('SESSION_' + res.sessionToken));
    expect(stored.email).toBe('zegenvs@gmail.com');
    const list = post(app, { token: res.sessionToken, action: 'list' });
    expect(list.ok).toBe(true);
    expect(list.tasks).toHaveLength(1);
  });

  it('rejects unknown, malformed or missing share tokens', () => {
    const app = loadApp();
    issue(app);
    expect(post(app, { action: 'validate_share', share_token: 'f'.repeat(64) })).toEqual({
      ok: false,
      error: 'unauthorized',
    });
    expect(post(app, { action: 'validate_share', share_token: 'not-a-token' })).toEqual({
      ok: false,
      error: 'unauthorized',
    });
    expect(post(app, { action: 'validate_share' })).toEqual({
      ok: false,
      error: 'unauthorized',
    });
  });

  it('fails closed when no link was ever issued', () => {
    const app = loadApp();
    expect(post(app, { action: 'validate_share', share_token: 'a'.repeat(64) })).toEqual({
      ok: false,
      error: 'unauthorized',
    });
  });

  it('rejects an expired share link', () => {
    const app = loadApp();
    const { token } = issue(app);
    app.store.set('SHARE_EXPIRES_AT', String(Date.now() - 1000));
    expect(post(app, { action: 'validate_share', share_token: token })).toEqual({
      ok: false,
      error: 'unauthorized',
    });
  });

  it('reissuing revokes the previous link', () => {
    const app = loadApp();
    const sessionToken = signIn(app);
    const first = post(app, { token: sessionToken, action: 'issue_share_link' });
    const second = post(app, { token: sessionToken, action: 'issue_share_link' });
    expect(second.token).not.toBe(first.token);
    expect(post(app, { action: 'validate_share', share_token: first.token })).toEqual({
      ok: false,
      error: 'unauthorized',
    });
    expect(post(app, { action: 'validate_share', share_token: second.token }).ok).toBe(true);
  });

  it('rejects the link once the issuer leaves the allowlist', () => {
    const app = loadApp();
    const { token } = issue(app);
    app.store.set('ALLOWED_EMAILS', 'only@example.com');
    expect(post(app, { action: 'validate_share', share_token: token })).toEqual({
      ok: false,
      error: 'unauthorized',
    });
  });

  it('does not let the share token authorize the JSON API directly', () => {
    const app = loadApp();
    const { token } = issue(app);
    expect(post(app, { token, action: 'list' })).toEqual({
      ok: false,
      error: 'unauthorized',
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


describe('subtasks', () => {
  const request = (app, data) => post(app, { token: TOKEN, listId: 'list-1', ...data });
  const child = { id: 'child', title: 'Child', parent: 'root', position: '00002', status: 'needsAction' };

  it('preserves hierarchy in active, completed and detail responses', () => {
    const app = loadApp({ tasksByList: { 'list-1': [child, { ...child, id: 'done', status: 'completed' }] } });
    expect(request(app, { action: 'list' })).toMatchObject({
      supportsSubtasks: true, tasks: [child, { id: 'done', parent: 'root', position: '00002' }],
    });
    expect(request(app, { action: 'completed' }).tasks).toMatchObject([{ id: 'done', parent: 'root', position: '00002' }]);
    app.Tasks.Tasks.get.mockReturnValueOnce(child);
    expect(request(app, { action: 'get', taskId: 'child' }).task).toMatchObject(child);
  });

  it('inserts under the parent atomically with optional sibling positioning', () => {
    const app = loadApp();
    expect(request(app, { action: 'add', title: 'Child', parent: 'root', previous: 'sibling' }))
      .toMatchObject({ ok: true, task: { parent: 'root', position: '00003' } });
    expect(app.Tasks.Tasks.insert).toHaveBeenCalledExactlyOnceWith(
      { title: 'Child' }, 'list-1', { parent: 'root', previous: 'sibling' },
    );
    expect(app.Tasks.Tasks.move).not.toHaveBeenCalled();
  });

  it('does not fall back to a root insert if Google rejects the parent', () => {
    const app = loadApp();
    app.Tasks.Tasks.insert.mockImplementationOnce(() => { throw new Error('parent not allowed'); });
    expect(request(app, { action: 'add', title: 'Child', parent: 'root' }))
      .toEqual({ ok: false, error: 'parent not allowed' });
    expect(app.Tasks.Tasks.insert).toHaveBeenCalledTimes(1);
  });

  it('moves beneath another parent, then promotes to top level', () => {
    const app = loadApp();
    expect(request(app, { action: 'move', taskId: 'child', parent: 'other', previous: 'sibling' }))
      .toMatchObject({ ok: true, task: { id: 'child', parent: 'other', position: '00004' } });
    expect(request(app, { action: 'move', taskId: 'child', parent: null }))
      .toMatchObject({ ok: true, task: { id: 'child', parent: null } });
    expect(app.Tasks.Tasks.move.mock.calls).toEqual([
      ['list-1', 'child', { parent: 'other', previous: 'sibling' }], ['list-1', 'child', {}],
    ]);
  });

  it('requires POST and existing authorization and rejects invalid placement without writing', () => {
    const app = loadApp();
    expect(get(app, { t: TOKEN, action: 'move' }).error).toBe('POST is required');
    expect(get(app, { t: TOKEN, action: 'add', parent: 'root' }).error).toBe('POST is required');
    expect(post(app, { action: 'move', taskId: 'child' }).error).toBe('unauthorized');
    expect(request(app, { action: 'move', taskId: 'child', parent: 'child' }).error).toBe('invalid task placement');
    expect(request(app, { action: 'move', taskId: 'child', parent: null, previous: 'child' }).error).toBe('invalid task placement');
    expect(request(app, { action: 'move', taskId: 'child' }).error).toBe('parent must be a task ID or null');
    expect(request(app, { action: 'move', taskId: 'child', parent: '' }).error).toBe('parent must be a task ID or null');
    expect(request(app, { action: 'add', title: 'Child', parent: [] }).error).toBe('invalid task placement');
    expect(app.Tasks.Tasks.insert).not.toHaveBeenCalled();
    expect(app.Tasks.Tasks.move).not.toHaveBeenCalled();
  });
});
