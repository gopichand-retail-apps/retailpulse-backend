import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { digestToken } from './identity.mjs';
import { createApiServer } from './server.mjs';
import {
  DEMO_PASSPHRASE,
  DEMO_PROFILES,
  createClock,
  createTempDatabase,
  randomPassphrase,
  startTestServer,
} from './testkit.mjs';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function captureLogs() {
  const lines = [];
  const original = process.stdout.write;
  process.stdout.write = (chunk, ...rest) => {
    lines.push(String(chunk));
    return original.call(process.stdout, chunk, ...rest);
  };
  return { text: () => lines.join(''), stop: () => (process.stdout.write = original) };
}

const businessRoutes = [
  ['GET', '/api/v1/dashboard'],
  ['GET', '/api/v1/stores'],
  ['GET', '/api/v1/stores/store-harbor'],
  ['GET', '/api/v1/products'],
  ['GET', '/api/v1/products/sku-synthetic'],
  ['GET', '/api/v1/alerts'],
  ['PATCH', '/api/v1/alerts/alert-revenue-drop'],
  ['GET', '/api/v1/activity'],
  ['POST', '/api/v1/sales/ingest'],
  ['GET', '/api/v1/reports/export'],
  ['GET', '/api/v1/me'],
  ['DELETE', '/api/v1/session'],
];

test('every business route refuses an anonymous caller with 401 and no data', async (t) => {
  const { call } = await startTestServer(t);

  for (const [method, path] of businessRoutes) {
    const response = await call(path, { method });
    const body = await response.json();

    assert.equal(response.status, 401, `${method} ${path}`);
    assert.equal(body.error.code, 'AUTH_REQUIRED', `${method} ${path}`);
    assert.equal(body.data, undefined, `${method} ${path}`);
    assert.equal(response.headers.get('www-authenticate'), 'Bearer', `${method} ${path}`);
    assert.equal(response.headers.get('cache-control'), 'no-store', `${method} ${path}`);
  }
});

test('health and version stay public and health says whether sign-in is possible', async (t) => {
  const { call } = await startTestServer(t);

  assert.equal((await call('/api/v1/version')).status, 200);
  const health = await (await call('/api/v1/health')).json();
  assert.equal(health.data.status, 'ok');
  assert.equal(health.data.profilesConfigured, true);
});

test('malformed, unknown and wrong-scheme credentials are all plain 401s', async (t) => {
  const { call } = await startTestServer(t);

  for (const authorization of [
    'Bearer',
    'Bearer short',
    `Bearer ${'A'.repeat(43)}`,
    `Basic ${'A'.repeat(43)}`,
    `Bearer ${'A'.repeat(44)}`,
    '',
  ]) {
    const response = await call('/api/v1/me', { headers: { Authorization: authorization } });
    const body = await response.json();
    assert.equal(response.status, 401, authorization);
    assert.equal(body.error.code, 'AUTH_REQUIRED', authorization);
  }
});

test('signing in returns a bearer token, the subject and both expiry times', async (t) => {
  const clock = createClock();
  const { signIn, call } = await startTestServer(t, { clock });
  const { response, body, token } = await signIn(DEMO_PROFILES.marketRiver);

  assert.equal(response.status, 201);
  assert.match(token, /^[\w-]{43}$/);
  assert.deepEqual(body.data.subject, {
    id: 'manager-market-river',
    name: body.data.subject.name,
    role: 'manager',
    storeIds: ['store-market', 'store-river'],
    capabilities: { stock: false, alertEdit: false, ingest: false },
  });
  assert.equal(body.data.expiresAt, new Date(clock.now().getTime() + 8 * HOUR).toISOString());
  assert.equal(body.data.idleExpiresAt, new Date(clock.now().getTime() + 30 * MINUTE).toISOString());
  assert.equal(JSON.stringify(body).includes('passphrase'), false);

  const me = await (await call('/api/v1/me', { token })).json();
  assert.deepEqual(me.data.subject, body.data.subject);
  assert.equal(me.data.expiresAt, body.data.expiresAt);
});

test('an owner is granted every store and every capability', async (t) => {
  const { signIn } = await startTestServer(t);
  const { body } = await signIn(DEMO_PROFILES.owner);

  assert.equal(body.data.subject.role, 'owner');
  assert.deepEqual(body.data.subject.storeIds, ['store-harbor', 'store-market', 'store-cedar', 'store-river']);
  assert.deepEqual(body.data.subject.capabilities, { stock: true, alertEdit: true, ingest: true });
});

test('a wrong passphrase and an unknown profile get the same answer', async (t) => {
  const { signIn } = await startTestServer(t);
  const wrong = await signIn(DEMO_PROFILES.owner, randomPassphrase());
  const unknown = await signIn('nobody-here', randomPassphrase());

  for (const attempt of [wrong, unknown]) {
    assert.equal(attempt.response.status, 401);
    assert.equal(attempt.body.error.code, 'SIGN_IN_FAILED');
  }
  assert.equal(wrong.body.error.message, unknown.body.error.message);
});

test('malformed sign-in bodies are rejected before any hashing', async (t) => {
  const { call } = await startTestServer(t);
  const bodies = [
    '{}',
    '[]',
    'not json',
    JSON.stringify({ profileId: 'owner-demo' }),
    JSON.stringify({ passphrase: DEMO_PASSPHRASE }),
    JSON.stringify({ profileId: 'Has Spaces', passphrase: DEMO_PASSPHRASE }),
    JSON.stringify({ profileId: 'owner-demo', passphrase: 12 }),
    JSON.stringify({ profileId: 'owner-demo', passphrase: 'x'.repeat(129) }),
    JSON.stringify({ profileId: 'owner-demo', passphrase: DEMO_PASSPHRASE, extra: true }),
  ];

  for (const body of bodies) {
    const response = await call('/api/v1/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    });
    assert.equal(response.status, 400, body);
  }
});

test('the sixth attempt in a window gets 429 with Retry-After, even with the right passphrase', async (t) => {
  const clock = createClock();
  const { signIn } = await startTestServer(t, { clock });
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const failed = await signIn(DEMO_PROFILES.harbor, randomPassphrase());
    assert.equal(failed.response.status, 401);
  }

  clock.advance(10_000);
  const blocked = await signIn(DEMO_PROFILES.harbor);
  assert.equal(blocked.response.status, 429);
  assert.equal(blocked.body.error.code, 'SIGN_IN_THROTTLED');
  assert.equal(blocked.response.headers.get('retry-after'), '50');
  assert.equal(blocked.response.headers.get('cache-control'), 'no-store');
  assert.equal((await signIn(DEMO_PROFILES.owner)).response.status, 201);

  clock.advance(60 * 1000);
  assert.equal((await signIn(DEMO_PROFILES.harbor)).response.status, 201);
});

test('signing out revokes the session at once and a second sign-out is refused', async (t) => {
  const { signIn, call } = await startTestServer(t);
  const { token } = await signIn(DEMO_PROFILES.owner);

  assert.equal((await call('/api/v1/session', { method: 'DELETE', token })).status, 204);
  const afterwards = await call('/api/v1/me', { token });
  assert.equal(afterwards.status, 401);
  assert.equal((await afterwards.json()).error.code, 'SESSION_EXPIRED');
  assert.equal((await call('/api/v1/session', { method: 'DELETE', token })).status, 401);
});

test('signing out one session leaves the same profile signed in elsewhere', async (t) => {
  const { signIn, call } = await startTestServer(t);
  const first = await signIn(DEMO_PROFILES.owner);
  const second = await signIn(DEMO_PROFILES.owner);

  await call('/api/v1/session', { method: 'DELETE', token: first.token });

  assert.equal((await call('/api/v1/me', { token: first.token })).status, 401);
  assert.equal((await call('/api/v1/me', { token: second.token })).status, 200);
});

test('a session idle for 30 minutes expires, and activity keeps it alive until the 8 hour limit', async (t) => {
  const clock = createClock();
  const { signIn, call } = await startTestServer(t, { clock });
  const idle = await signIn(DEMO_PROFILES.owner);
  const active = await signIn(DEMO_PROFILES.harbor);

  clock.advance(29 * MINUTE);
  assert.equal((await call('/api/v1/me', { token: active.token })).status, 200);
  clock.advance(29 * MINUTE);
  assert.equal((await call('/api/v1/me', { token: active.token })).status, 200);
  clock.advance(MINUTE + 1);
  const idleResponse = await call('/api/v1/me', { token: idle.token });
  assert.equal(idleResponse.status, 401);
  assert.equal((await idleResponse.json()).error.code, 'SESSION_EXPIRED');

  let signedInFor = 59 * MINUTE;
  while (signedInFor < 8 * HOUR - 20 * MINUTE) {
    clock.advance(20 * MINUTE);
    signedInFor += 20 * MINUTE;
    assert.equal((await call('/api/v1/me', { token: active.token })).status, 200, `at ${signedInFor}`);
  }
  clock.advance(8 * HOUR - signedInFor);
  const expired = await call('/api/v1/me', { token: active.token });
  assert.equal(expired.status, 401);
  assert.equal((await expired.json()).error.code, 'SESSION_EXPIRED');
});

test('idle time never extends a session beyond its absolute expiry', async (t) => {
  const clock = createClock();
  const { signIn, call } = await startTestServer(t, { clock });
  const { token } = await signIn(DEMO_PROFILES.owner);

  for (let step = 0; step < 23; step += 1) {
    clock.advance(20 * MINUTE);
    assert.equal((await call('/api/v1/me', { token })).status, 200);
  }
  clock.advance(19 * MINUTE);
  const me = await (await call('/api/v1/me', { token })).json();

  assert.equal(me.data.idleExpiresAt, me.data.expiresAt);
});

test('only a SHA-256 digest of the token reaches the database, and hashes are per-profile salted', async (t) => {
  const databasePath = createTempDatabase();
  const { signIn } = await startTestServer(t, { databasePath });
  const { token } = await signIn(DEMO_PROFILES.owner);

  const inspector = new DatabaseSync(databasePath);
  t.after(() => inspector.close());
  const sessions = inspector.prepare('SELECT * FROM sessions').all();
  const profiles = inspector.prepare('SELECT id, passphrase_hash AS hash FROM profiles').all();

  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].token_digest, digestToken(token));
  assert.equal(JSON.stringify(sessions).includes(token), false);
  assert.equal(new Set(profiles.map((profile) => profile.hash)).size, profiles.length);
  assert.equal(JSON.stringify(profiles).includes(DEMO_PASSPHRASE), false);
  for (const profile of profiles) assert.match(profile.hash, /^scrypt\$32768\$8\$1\$/);
});

test('request logs carry the subject but never a passphrase, token or hash', async (t) => {
  const { signIn, call } = await startTestServer(t);
  const logs = captureLogs();
  t.after(() => logs.stop());
  const wrong = randomPassphrase();
  await signIn(DEMO_PROFILES.owner, wrong);
  const { token } = await signIn(DEMO_PROFILES.owner);
  await call('/api/v1/dashboard', { token });
  await call('/api/v1/me', { headers: { Authorization: 'Bearer wrong-token-value' } });
  logs.stop();

  const text = logs.text();
  assert.match(text, /"subjectId":"owner-demo"/);
  for (const secret of [DEMO_PASSPHRASE, wrong, token, 'scrypt$', 'wrong-token-value']) {
    assert.equal(text.includes(secret), false, secret);
  }
});

test('profiles follow the install profile: none without a passphrase, none when empty', async (t) => {
  const withoutPassphrase = await startTestServer(t, { demoPassphrase: undefined });
  const health = await (await withoutPassphrase.call('/api/v1/health')).json();
  assert.equal(health.data.profilesConfigured, false);
  const attempt = await withoutPassphrase.signIn(DEMO_PROFILES.owner);
  assert.equal(attempt.response.status, 503);
  assert.equal(attempt.body.error.code, 'NO_PROFILES_CONFIGURED');

  const empty = await startTestServer(t, { profile: 'empty' });
  assert.equal((await (await empty.call('/api/v1/health')).json()).data.profilesConfigured, false);
  assert.equal((await empty.signIn(DEMO_PROFILES.owner)).response.status, 503);
  assert.equal((await empty.call('/api/v1/dashboard')).status, 401);
});

test('a demo passphrase that is too short stops startup', () => {
  assert.throws(
    () => createApiServer({ databasePath: ':memory:', profile: 'demo', demoPassphrase: 'short' }),
    /passphrase must be 12 to 128 characters/i,
  );
});

test('restarting with a new demo passphrase replaces the hash and signs out old sessions', async (t) => {
  const databasePath = createTempDatabase();
  const first = await startTestServer(t, { databasePath });
  const { token } = await first.signIn(DEMO_PROFILES.owner);
  await first.api.close();

  const replacement = randomPassphrase();
  const second = await startTestServer(t, { databasePath, demoPassphrase: replacement });

  assert.equal((await second.call('/api/v1/me', { token })).status, 401);
  assert.equal((await second.signIn(DEMO_PROFILES.owner, DEMO_PASSPHRASE)).response.status, 401);
  assert.equal((await second.signIn(DEMO_PROFILES.owner, replacement)).response.status, 201);
});

test('restarting with the same demo passphrase keeps sessions and hashes', async (t) => {
  const databasePath = createTempDatabase();
  const first = await startTestServer(t, { databasePath });
  const { token } = await first.signIn(DEMO_PROFILES.owner);
  await first.api.close();

  const second = await startTestServer(t, { databasePath });

  assert.equal((await second.call('/api/v1/me', { token })).status, 200);
});

test('an existing file without audit columns is upgraded in place and its old events stay owner-only', async (t) => {
  const databasePath = createTempDatabase();
  const legacy = new DatabaseSync(databasePath);
  legacy.exec(`
    CREATE TABLE activity_events (id TEXT PRIMARY KEY, event_name TEXT NOT NULL, occurred_at TEXT NOT NULL);
    INSERT INTO activity_events VALUES ('legacy-1', 'alert.updated', '2026-11-01T09:00:00.000Z');
  `);
  legacy.close();

  const server = await startTestServer(t, { databasePath });
  const owner = await server.signedIn(DEMO_PROFILES.owner);
  const manager = await server.signedIn(DEMO_PROFILES.harbor);

  assert.deepEqual((await (await owner.get('/api/v1/activity')).json()).data, [
    { eventName: 'alert.updated', occurredAt: '2026-11-01T09:00:00.000Z' },
  ]);
  assert.deepEqual((await (await manager.get('/api/v1/activity')).json()).data, []);

  const inspector = new DatabaseSync(databasePath);
  t.after(() => inspector.close());
  const columns = inspector
    .prepare('PRAGMA table_info(activity_events)')
    .all()
    .map((column) => column.name);
  for (const name of ['subject_id', 'scope', 'reporting_cutoff', 'request_id']) assert.ok(columns.includes(name), name);
});

test('browser preflights allow the Authorization header and the DELETE method', async (t) => {
  const { call } = await startTestServer(t);
  const response = await call('/api/v1/session', {
    method: 'OPTIONS',
    headers: {
      Origin: 'http://127.0.0.1:5701',
      'Access-Control-Request-Method': 'DELETE',
      'Access-Control-Request-Headers': 'authorization,content-type',
    },
  });

  assert.equal(response.status, 204);
  assert.match(response.headers.get('access-control-allow-methods') ?? '', /DELETE/);
  assert.match(response.headers.get('access-control-allow-headers') ?? '', /Authorization/i);
});
