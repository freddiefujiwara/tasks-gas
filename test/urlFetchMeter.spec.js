
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';

// UrlFetch meter: in-memory pending counts, batched flush to script
// properties, and urlfetch_stats reads (owner session or the
// dedicated URLFETCH_STATS_TOKEN).

let store;
let calls;
let pacificDate;
let nowMs;
let fetchImpl;
let sessionRows;
let lastSandbox;

// Throwaway RSA key standing in for Google's signing key, so the
// owner-session test mints a real RS256 ID token (verified locally,
// no tokeninfo fetch).
const { publicKey: testPublicKey, privateKey: testPrivateKey } =
  crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const TEST_JWKS = JSON.stringify({
  keys: [{
    ...testPublicKey.export({ format: 'jwk' }),
    kid: 'test-key-1', alg: 'RS256', use: 'sig',
  }],
});
function makeIdToken() {
  const now = Math.floor(nowMs / 1000);
  const encode = (value) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
  const signingInput = [
    encode({ alg: 'RS256', typ: 'JWT', kid: 'test-key-1' }),
    encode({
      iss: 'https://accounts.google.com',
      aud: '728154182351-5ribj1diqcp8jpfo3rnqk9rei1aka98t.apps.googleusercontent.com',
      email: 'zegenvs@gmail.com',
      email_verified: true,
      sub: 'owner-sub',
      iat: now,
      exp: now + 3600,
    }),
  ].join('.');
  const signature = crypto.sign(
    'sha256', Buffer.from(signingInput, 'utf8'), testPrivateKey,
  ).toString('base64url');
  return signingInput + '.' + signature;
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function makeSheet(rows) {
  return {
    rows,
    getLastRow: () => rows.length,
    appendRow: (row) => rows.push([...row]),
    getDataRange: () => ({ getValues: () => rows.map((r) => [...r]) }),
    getRange: (row, col) => ({
      getValue: () => rows[row - 1][col - 1],
      setValue: (value) => { rows[row - 1][col - 1] = value; },
    }),
  };
}

function installGlobals({ omitGetProperties = false, omitDeleteProperty = false } = {}) {
  const props = {
    getProperty: vi.fn((key) => {
      calls.get += 1;
      return store.has(key) ? store.get(key) : null;
    }),
    setProperty: vi.fn((key, value) => {
      calls.set += 1;
      store.set(key, String(value));
    }),
  };
  if (!omitGetProperties) {
    props.getProperties = vi.fn(() => {
      calls.getAll += 1;
      return Object.fromEntries(store);
    });
  }
  if (!omitDeleteProperty) {
    props.deleteProperty = vi.fn((key) => {
      calls.del += 1;
      store.delete(key);
    });
  }
  vi.stubGlobal('PropertiesService', { getScriptProperties: () => props });
  vi.stubGlobal('ContentService', {
    MimeType: { JSON: 'application/json', TEXT: 'text/plain', JAVASCRIPT: 'application/javascript', XML: 'application/xml' },
    createTextOutput: (text) => ({
      text,
      content: text,
      mimeType: null,
      setMimeType(mime) { this.mimeType = mime; return this; },
      setContent(content) { this.content = content; this.text = content; return this; },
    }),
  });
  vi.stubGlobal('UrlFetchApp', {
    fetch: vi.fn((...args) => fetchImpl(...args)),
    fetchAll: vi.fn((requests) => (requests || []).map(() => ({ getResponseCode: () => 200 }))),
  });
  vi.stubGlobal('Utilities', {
    DigestAlgorithm: { SHA_256: 'SHA_256' },
    Charset: { UTF_8: 'UTF_8' },
    MacAlgorithm: { HMAC_SHA_1: 'HMAC_SHA_1' },
    formatDate: vi.fn(() => pacificDate),
    computeDigest: (algorithm, value) => [...crypto.createHash('sha256').update(String(value), 'utf8').digest()],
    computeHmacSignature: (algorithm, value, key) => crypto.createHmac('sha1', key).update(value, 'utf8').digest(),
    base64Encode: (bytes) => Buffer.from(bytes).toString('base64'),
    getUuid: () => '00000000-0000-4000-8000-000000000001',
  });
  const sheet = makeSheet(sessionRows);
  const spreadsheet = { getSheetByName: () => sheet, insertSheet: () => sheet };
  vi.stubGlobal('SpreadsheetApp', {
    openById: () => spreadsheet,
    getActiveSpreadsheet: () => spreadsheet,
    create: vi.fn(),
  });
  vi.stubGlobal('Logger', { log: vi.fn() });
  vi.stubGlobal('LockService', {
    getScriptLock: () => ({ tryLock: () => true, waitLock: vi.fn(), releaseLock: vi.fn() }),
    getUserLock: () => ({ tryLock: () => true, waitLock: vi.fn(), releaseLock: vi.fn() }),
  });
  vi.stubGlobal('CacheService', {
    getScriptCache: () => ({ get: () => null, put: vi.fn(), remove: vi.fn() }),
  });
  const sandbox = {
    PropertiesService: globalThis.PropertiesService,
    ContentService: globalThis.ContentService,
    UrlFetchApp: globalThis.UrlFetchApp,
    Utilities: globalThis.Utilities,
    SpreadsheetApp: globalThis.SpreadsheetApp,
    Logger: globalThis.Logger,
    LockService: globalThis.LockService,
    CacheService: globalThis.CacheService,
    Date,
    Intl,
    console,
  };
  return { props, sandbox };
}

// tasks-gas src/Code.js is loaded by its existing tests through a vm
// context with export statements stripped (it declares doGet/doPost
// both as export functions and in an export list), so mirror that.
async function load(initial = {}, options = {}) {
  store = new Map(Object.entries(initial));
  calls = { get: 0, set: 0, getAll: 0, del: 0 };
  const { sandbox } = installGlobals(options);
  lastSandbox = sandbox;  const source = readFileSync(new URL('../src/Code.js', import.meta.url), 'utf8')
    .replace(/^export\s+/gm, '')
    .replace(/^export\s*\{[^}]*\};?\s*$/gm, '');
  const context = createContext(sandbox);
  runInContext(source, context);
  return context;
}

function ownerSessionRows(token) {
  return [
    ['token_hash', 'issued_at', 'expires_at', 'revoked_at', 'access_count', 'last_accessed_at'],
    [sha256Hex(token), '2026-12-01T00:00:00.000Z', '2999-01-01T00:00:00.000Z', '', 0, ''],
  ];
}

const parse = (output) => JSON.parse(output.text ?? output.content);
function setLockService(value) {
  vi.stubGlobal('LockService', value);
  if (lastSandbox) lastSandbox.LockService = value;
}


beforeEach(() => {
  pacificDate = '2026-12-22';
  nowMs = Date.parse('2026-12-22T12:00:00Z');
  vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
  fetchImpl = () => ({
    getResponseCode: () => 200,
    getContentText: () => '{}',
    getContent: () => [],
    getBlob: () => ({}),
  });
  sessionRows = [['token_hash', 'issued_at', 'expires_at', 'revoked_at', 'access_count', 'last_accessed_at']];
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('urlFetch meter pending/flush', () => {
  it('accumulates in memory and writes once on flush', async () => {
    const Code = await load();
    Code.recordUrlFetch_(1);
    Code.recordUrlFetch_(2);
    expect(calls.set).toBe(0);
    expect(store.has('urlfetch_count_2026-12-22')).toBe(false);
    Code.flushUrlFetchCount_();
    expect(calls.get).toBe(1);
    expect(calls.set).toBe(1);
    expect(store.get('urlfetch_count_2026-12-22')).toBe('3');
    // A second flush with nothing pending is a no-op.
    Code.flushUrlFetchCount_();
    expect(calls.get).toBe(1);
    expect(calls.set).toBe(1);
  });

  it('flushes when pending reaches 50', async () => {
    const Code = await load();
    Code.recordUrlFetch_(49);
    expect(calls.set).toBe(0);
    Code.recordUrlFetch_(1);
    expect(calls.set).toBe(1);
    expect(store.get('urlfetch_count_2026-12-22')).toBe('50');
  });

  it('flushes 10 seconds after the first pending count only once pending reaches 20', async () => {
    const Code = await load();
    Code.recordUrlFetch_(1);
    nowMs += 10000;
    Code.recordUrlFetch_(1);
    // 10 seconds elapsed but pending (2) is below 20: no flush, and
    // the pending count is kept for later accumulation, not dropped.
    expect(calls.set).toBe(0);
    Code.recordUrlFetch_(17);
    expect(calls.set).toBe(0);
    Code.recordUrlFetch_(1);
    expect(calls.set).toBe(1);
    expect(store.get('urlfetch_count_2026-12-22')).toBe('20');
  });

  it('does not flush at 20 pending before 10 seconds have elapsed', async () => {
    const Code = await load();
    Code.recordUrlFetch_(19);
    nowMs += 9999;
    Code.recordUrlFetch_(1);
    expect(calls.set).toBe(0);
    nowMs += 1;
    Code.recordUrlFetch_(1);
    expect(calls.set).toBe(1);
    expect(store.get('urlfetch_count_2026-12-22')).toBe('21');
  });

  it('drops fewer than 20 pending counts at entry exit and flushes 20', async () => {
    const Code = await load();
    Code.recordUrlFetch_(19);
    Code.flushUrlFetchCountAtExit_();
    // No property read or write at all for a small execution, and
    // the dropped count is not deferred to a later flush.
    expect(calls.get).toBe(0);
    expect(calls.set).toBe(0);
    expect(store.has('urlfetch_count_2026-12-22')).toBe(false);
    Code.flushUrlFetchCount_();
    expect(calls.set).toBe(0);
    Code.recordUrlFetch_(20);
    Code.flushUrlFetchCountAtExit_();
    expect(store.get('urlfetch_count_2026-12-22')).toBe('20');
  });

  it('flushes under the script lock and drops the count when the lock is held', async () => {
    const Code = await load();
    const tryLock = vi.fn(() => true);
    const releaseLock = vi.fn();
    setLockService({ getScriptLock: () => ({ tryLock, releaseLock }) });
    Code.recordUrlFetch_(3);
    Code.flushUrlFetchCount_();
    expect(tryLock).toHaveBeenCalledWith(1000);
    expect(releaseLock).toHaveBeenCalledTimes(1);
    expect(store.get('urlfetch_count_2026-12-22')).toBe('3');

    const releaseHeld = vi.fn();
    setLockService({
      getScriptLock: () => ({ tryLock: () => false, releaseLock: releaseHeld }),
    });
    const getBefore = calls.get;
    const setBefore = calls.set;
    Code.recordUrlFetch_(2);
    Code.flushUrlFetchCount_();
    // Lock unavailable: the count is dropped with no property
    // read/write and no release of a lock never taken.
    expect(calls.get).toBe(getBefore);
    expect(calls.set).toBe(setBefore);
    expect(releaseHeld).not.toHaveBeenCalled();
    expect(store.get('urlfetch_count_2026-12-22')).toBe('3');
    Code.flushUrlFetchCount_();
    expect(calls.set).toBe(setBefore);
  });

  it('still flushes when LockService is missing or null', async () => {
    let Code = await load();
    setLockService(undefined);
    Code.recordUrlFetch_(1);
    Code.flushUrlFetchCount_();
    expect(store.get('urlfetch_count_2026-12-22')).toBe('1');

    Code = await load();
    setLockService(null);
    Code.recordUrlFetch_(1);
    Code.flushUrlFetchCount_();
    expect(store.get('urlfetch_count_2026-12-22')).toBe('1');
  });

  it('swallows lock failures without blocking or double-counting', async () => {
    const Code = await load();
    setLockService({
      getScriptLock: () => { throw new Error('lock down'); },
    });
    Code.recordUrlFetch_(1);
    expect(() => Code.flushUrlFetchCount_()).not.toThrow();
    expect(calls.set).toBe(0);

    setLockService({
      getScriptLock: () => ({
        tryLock: () => { throw new Error('tryLock down'); },
        releaseLock: vi.fn(),
      }),
    });
    Code.recordUrlFetch_(1);
    expect(() => Code.flushUrlFetchCount_()).not.toThrow();
    expect(calls.set).toBe(0);

    // A release failure after the write is swallowed too; the
    // count that landed stays landed exactly once.
    setLockService({
      getScriptLock: () => ({
        tryLock: () => true,
        releaseLock: () => { throw new Error('release down'); },
      }),
    });
    Code.recordUrlFetch_(1);
    expect(() => Code.flushUrlFetchCount_()).not.toThrow();
    expect(store.get('urlfetch_count_2026-12-22')).toBe('1');
  });

  it('flushes before reading stats and prunes day keys older than 14 days', async () => {
    const Code = await load({
      'urlfetch_count_2026-12-08': '7',
      'urlfetch_count_2026-12-09': '8',
      'urlfetch_count_2026-12-21': 'not-a-number',
      OTHER_KEY: 'x',
    });
    Code.recordUrlFetch_(2);
    expect(Code.urlFetchStats_()).toEqual({
      '2026-12-09': 8,
      '2026-12-21': 0,
      '2026-12-22': 2,
    });
    expect(store.has('urlfetch_count_2026-12-08')).toBe(false);
    expect(store.get('OTHER_KEY')).toBe('x');
  });

  it('flushes the old day first when the Pacific date rolls over', async () => {
    const Code = await load();
    Code.recordUrlFetch_(2);
    pacificDate = '2026-12-23';
    Code.recordUrlFetch_(1);
    expect(store.get('urlfetch_count_2026-12-22')).toBe('2');
    expect(store.has('urlfetch_count_2026-12-23')).toBe(false);
    Code.flushUrlFetchCount_();
    expect(store.get('urlfetch_count_2026-12-23')).toBe('1');
  });

  it('ignores invalid counts and defaults a missing count to 1', async () => {
    const Code = await load();
    for (const bad of [0, -1, NaN, Infinity, 'x']) Code.recordUrlFetch_(bad);
    Code.flushUrlFetchCount_();
    expect(calls.set).toBe(0);
    Code.recordUrlFetch_();
    Code.recordUrlFetch_(null);
    Code.recordUrlFetch_(2.9);
    Code.flushUrlFetchCount_();
    expect(store.get('urlfetch_count_2026-12-22')).toBe('4');
  });

  it('adds to an existing day count, treating junk as zero', async () => {
    let Code = await load({ 'urlfetch_count_2026-12-22': '5' });
    Code.recordUrlFetch_(1);
    Code.flushUrlFetchCount_();
    expect(store.get('urlfetch_count_2026-12-22')).toBe('6');

    Code = await load({ 'urlfetch_count_2026-12-22': 'junk' });
    Code.recordUrlFetch_(1);
    Code.flushUrlFetchCount_();
    expect(store.get('urlfetch_count_2026-12-22')).toBe('1');

    Code = await load({ 'urlfetch_count_2026-12-22': '-3' });
    Code.recordUrlFetch_(1);
    Code.flushUrlFetchCount_();
    expect(store.get('urlfetch_count_2026-12-22')).toBe('1');
  });

  it('still flushes when getProperties or deleteProperty is unavailable', async () => {
    let Code = await load({}, { omitGetProperties: true });
    Code.recordUrlFetch_(1);
    Code.flushUrlFetchCount_();
    expect(store.get('urlfetch_count_2026-12-22')).toBe('1');
    // Stats read then fails soft to an empty object.
    expect(Code.urlFetchStats_()).toEqual({});

    Code = await load({}, { omitDeleteProperty: true });
    Code.recordUrlFetch_(1);
    Code.flushUrlFetchCount_();
    expect(store.get('urlfetch_count_2026-12-22')).toBe('1');
  });

  it('swallows metering failures and never blocks the real fetch', async () => {
    const Code = await load();
    Code.recordUrlFetch_(1);
    vi.stubGlobal('PropertiesService', {
      getScriptProperties: () => { throw new Error('props down'); },
    });
    if (lastSandbox) lastSandbox.PropertiesService = globalThis.PropertiesService;
    expect(() => Code.flushUrlFetchCount_()).not.toThrow();
    expect(Code.urlFetchStats_()).toEqual({});
    // The failed flush cleared pending, so restoring properties and
    // flushing again writes nothing (no double count).
    installGlobals();
    if (lastSandbox) lastSandbox.PropertiesService = globalThis.PropertiesService;
    Code.flushUrlFetchCount_();
    expect(calls.set).toBe(0);

    // A failure inside record itself is swallowed too.
    vi.spyOn(Date, 'now').mockImplementationOnce(() => { throw new Error('clock down'); });
    expect(() => Code.recordUrlFetch_(1)).not.toThrow();
    const response = Code.meteredFetch_('https://example.com/');
    expect(response.getResponseCode()).toBe(200);
    Code.flushUrlFetchCount_();
    expect(store.get('urlfetch_count_2026-12-22')).toBe('1');
  });

  it('meteredFetchAll counts one per request', async () => {
    const Code = await load();
    expect(Code.meteredFetchAll_([{ url: 'a' }, { url: 'b' }])).toHaveLength(2);
    Code.meteredFetchAll_([]);
    Code.meteredFetchAll_(null);
    expect(calls.set).toBe(0);
    Code.flushUrlFetchCount_();
    expect(store.get('urlfetch_count_2026-12-22')).toBe('2');
  });

  it('computes the Pacific date with and without Utilities.formatDate', async () => {
    const Code = await load();
    const date = new Date('2026-12-22T12:00:00Z');
    expect(Code.urlFetchPacificDate_(date)).toBe('2026-12-22');
    expect(Code.urlFetchPacificDate_()).toBe('2026-12-22');

    vi.stubGlobal('Utilities', {});
    if (lastSandbox) lastSandbox.Utilities = globalThis.Utilities;
    expect(Code.urlFetchPacificDate_(date)).toBe('2026-12-22');
    vi.stubGlobal('Utilities', { formatDate: () => { throw new Error('nope'); } });
    if (lastSandbox) lastSandbox.Utilities = globalThis.Utilities;
    expect(Code.urlFetchPacificDate_(date)).toBe('2026-12-22');
    vi.stubGlobal('Utilities', null);
    if (lastSandbox) lastSandbox.Utilities = null;
    expect(Code.urlFetchPacificDate_(date)).toBe('2026-12-22');
    delete globalThis.Utilities;
    if (lastSandbox) delete lastSandbox.Utilities;
    expect(Code.urlFetchPacificDate_(date)).toBe('2026-12-22');
  });
});

describe('urlfetch_stats auth (tasks-gas)', () => {
  const post = (Code, body) => parse(Code.doPost({
    postData: { contents: JSON.stringify(body) },
  }));

  it('rejects unauthenticated reads on GET and POST', async () => {
    const Code = await load({ API_TOKEN: 'api-token-fixture' });
    expect(parse(Code.doGet({ parameter: { action: 'urlfetch_stats' } })))
      .toEqual({ ok: false, error: 'unauthorized' });
    expect(parse(Code.doGet({ parameter: { action: 'urlfetch_stats', t: 'wrong' } })).ok).toBe(false);
    expect(post(Code, { action: 'urlfetch_stats' }).ok).toBe(false);
  });

  it('rejects the API token and a share-derived or legacy session', async () => {
    const Code = await load({
      API_TOKEN: 'api-token-fixture',
      'urlfetch_count_2026-12-22': '9',
      // A session record without the owner flag: the shape minted
      // from a share link (and issued before the flag existed).
      SESSION_sharederived: JSON.stringify({
        email: 'owner@example.com', exp: nowMs + 60000,
      }),
    });
    expect(parse(Code.doGet({
      parameter: { action: 'urlfetch_stats', t: 'api-token-fixture' },
    }))).toEqual({ ok: false, error: 'unauthorized' });
    expect(post(Code, { action: 'urlfetch_stats', token: 'api-token-fixture' }).ok).toBe(false);
    expect(post(Code, { action: 'urlfetch_stats', token: 'sharederived' }).ok).toBe(false);
    expect(parse(Code.doGet({
      parameter: { action: 'urlfetch_stats', t: 'sharederived' },
    })).ok).toBe(false);
  });

  it('allows an owner session on GET and POST', async () => {
    const Code = await load({
      API_TOKEN: 'api-token-fixture',
      'urlfetch_count_2026-12-22': '9',
      SESSION_ownerfixture: JSON.stringify({
        email: 'owner@example.com', exp: nowMs + 60000, owner: true,
      }),
    });
    expect(parse(Code.doGet({
      parameter: { action: 'urlfetch_stats', t: 'ownerfixture' },
    }))).toEqual({ ok: true, counts: { '2026-12-22': 9 } });
    expect(post(Code, { action: 'urlfetch_stats', token: 'ownerfixture' }))
      .toEqual({ ok: true, counts: { '2026-12-22': 9 } });
  });

  it('mints owner sessions from ID tokens and non-owner sessions from share links', async () => {
    const shareToken = 'a'.repeat(64);
    const Code = await load({
      'urlfetch_count_2026-12-22': '9',
      SHARE_TOKEN_HASH: sha256Hex(shareToken),
      SHARE_EXPIRES_AT: String(nowMs + 60000),
      SHARE_EMAIL: 'zegenvs@gmail.com',
      SHARE_SUB: 'owner-sub',
      GOOGLE_JWKS_JSON: TEST_JWKS,
    });
    const shareSession = post(Code, { action: 'validate_share', share_token: shareToken });
    expect(shareSession.ok).toBe(true);
    expect(post(Code, { action: 'urlfetch_stats', token: shareSession.sessionToken }))
      .toEqual({ ok: false, error: 'unauthorized' });

    const ownerSession = post(Code, { action: 'auth', idToken: makeIdToken() });
    expect(ownerSession.ok).toBe(true);
    // Local JWT verification spends no UrlFetch, so the stored
    // total is unchanged.
    expect(post(Code, { action: 'urlfetch_stats', token: ownerSession.sessionToken }))
      .toEqual({ ok: true, counts: { '2026-12-22': 9 } });
  });

  it('serves urlfetch_stats behind the dedicated URLFETCH_STATS_TOKEN only', async () => {
    const Code = await load({
      API_TOKEN: 'api-token-fixture',
      URLFETCH_STATS_TOKEN: 'dummy-stats-token',
      'urlfetch_count_2026-12-22': '9',
    });
    // GET takes the stats token as token= (collector style) or t=,
    // POST as the token field.
    expect(parse(Code.doGet({
      parameter: { action: 'urlfetch_stats', token: 'dummy-stats-token' },
    }))).toEqual({ ok: true, counts: { '2026-12-22': 9 } });
    expect(parse(Code.doGet({
      parameter: { action: 'urlfetch_stats', t: 'dummy-stats-token' },
    }))).toEqual({ ok: true, counts: { '2026-12-22': 9 } });
    expect(post(Code, { action: 'urlfetch_stats', token: 'dummy-stats-token' }))
      .toEqual({ ok: true, counts: { '2026-12-22': 9 } });
    // Wrong and non-string tokens are refused.
    expect(parse(Code.doGet({
      parameter: { action: 'urlfetch_stats', token: 'wrong-stats-token' },
    })).ok).toBe(false);
    expect(post(Code, { action: 'urlfetch_stats', token: 123 }).ok).toBe(false);
    // The stats token opens nothing else.
    expect(parse(Code.doGet({
      parameter: { action: 'list', token: 'dummy-stats-token' },
    })).ok).toBe(false);
    expect(post(Code, { action: 'list', token: 'dummy-stats-token' }).ok).toBe(false);
    // While the property is unset the token path fails closed.
    const unset = await load({ 'urlfetch_count_2026-12-22': '9' });
    expect(parse(unset.doGet({
      parameter: { action: 'urlfetch_stats', token: 'dummy-stats-token' },
    })).ok).toBe(false);
    expect(post(unset, { action: 'urlfetch_stats', token: 'dummy-stats-token' }).ok)
      .toBe(false);
    // An empty property fails closed too, even for an empty token.
    const empty = await load({
      URLFETCH_STATS_TOKEN: '',
      'urlfetch_count_2026-12-22': '9',
    });
    expect(post(empty, { action: 'urlfetch_stats', token: '' }).ok).toBe(false);
  });

  it('drops small pending counts at doGet/doPost exit and flushes 20', async () => {
    const Code = await load({ API_TOKEN: 'api-token-fixture' });
    Code.meteredFetch_('https://example.com/');
    expect(calls.set).toBe(0);
    Code.doGet({ parameter: { action: 'urlfetch_stats' } });
    expect(calls.set).toBe(0);
    expect(store.has('urlfetch_count_2026-12-22')).toBe(false);
    Code.recordUrlFetch_(20);
    post(Code, { action: 'urlfetch_stats' });
    expect(store.get('urlfetch_count_2026-12-22')).toBe('20');
  });
});
