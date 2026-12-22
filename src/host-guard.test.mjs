import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import test from 'node:test';
import { createHostGuard, parseAllowedHosts } from './host-guard.mjs';
import { createApiServer } from './server.mjs';

async function startServer(t, options = {}) {
  const api = createApiServer({ databasePath: ':memory:', profile: 'demo', ...options });
  api.server.listen(0, '127.0.0.1');
  await once(api.server, 'listening');
  t.after(() => api.close());
  return api.server.address().port;
}

function get({ port, path, host }) {
  return new Promise((resolve, reject) => {
    const outgoing = request(
      { host: '127.0.0.1', port, path, headers: host === undefined ? {} : { Host: host } },
      (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () =>
          resolve({
            status: response.statusCode,
            headers: response.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    outgoing.on('error', reject);
    outgoing.end();
  });
}

async function withEnvironment(values, work) {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  try {
    return await work();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('a foreign Host header is refused with 421 before routing on every route', async (t) => {
  const port = await startServer(t);

  for (const path of ['/api/v1/health', '/api/v1/dashboard', '/api/v1/reports/export', '/api/v1/unknown']) {
    const response = await get({ port, path, host: 'evil.example' });
    assert.equal(response.status, 421, path);
    assert.equal(JSON.parse(response.body).error.code, 'HOST_NOT_ALLOWED', path);
    assert.equal(response.headers['cache-control'], 'no-store', path);
    assert.ok(response.headers['x-request-id'], path);
  }
});

test('a foreign Host header with an allowed port or a lookalike name is still refused', async (t) => {
  const port = await startServer(t);

  for (const host of [`evil.example:${port}`, 'localhost.evil.example', '127.0.0.1.evil.example', 'user@127.0.0.1']) {
    const response = await get({ port, path: '/api/v1/health', host });
    assert.equal(response.status, 421, JSON.stringify(host));
  }
});

test('loopback Host headers pass on any port', async (t) => {
  const port = await startServer(t);

  for (const host of [
    '127.0.0.1',
    `127.0.0.1:${port}`,
    'localhost',
    `localhost:${port}`,
    `LOCALHOST:${port}`,
    '[::1]',
    `[::1]:${port}`,
  ]) {
    const response = await get({ port, path: '/api/v1/health', host });
    assert.equal(response.status, 200, host);
  }
});

test('RETAILPULSE_ALLOWED_HOSTS adds named hosts and nothing else', async (t) => {
  const port = await withEnvironment({ RETAILPULSE_ALLOWED_HOSTS: 'retailpulse.test, Second.Test' }, () =>
    startServer(t),
  );

  for (const host of ['retailpulse.test', `retailpulse.test:${port}`, 'second.test']) {
    assert.equal((await get({ port, path: '/api/v1/health', host })).status, 200, host);
  }
  assert.equal((await get({ port, path: '/api/v1/health', host: 'evil.example' })).status, 421);
});

test('an invalid RETAILPULSE_ALLOWED_HOSTS value fails startup', async () => {
  for (const value of [
    '*',
    'good.test,*',
    '*.example.test',
    'host:5702',
    'https://host.test',
    'a b',
    'host.test/path',
    ',',
    'user@host',
  ]) {
    await withEnvironment({ RETAILPULSE_ALLOWED_HOSTS: value }, () => {
      assert.throws(
        () => createApiServer({ databasePath: ':memory:', profile: 'demo' }),
        /RETAILPULSE_ALLOWED_HOSTS/,
        JSON.stringify(value),
      );
    });
  }
});

test('the guard refuses a missing or empty Host header and accepts an unset allow-list', () => {
  const isAllowed = createHostGuard(parseAllowedHosts(undefined));

  assert.equal(isAllowed(undefined), false);
  assert.equal(isAllowed(''), false);
  assert.equal(isAllowed('127.0.0.1:5702'), true);
  assert.deepEqual(parseAllowedHosts('  '), []);
});
