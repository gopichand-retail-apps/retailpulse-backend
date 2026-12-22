import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApiServer } from './server.mjs';
import { createProfile } from './profile-admin.mjs';

export const DEMO_PROFILES = Object.freeze({
  owner: 'owner-demo',
  harbor: 'manager-harbor',
  marketRiver: 'manager-market-river',
});

/** Passphrases exist only for the life of the test process; nothing secret is committed. */
export function randomPassphrase() {
  return randomBytes(18).toString('base64url');
}

const processPassphrase = process.env.RETAILPULSE_DEMO_PASSPHRASE ?? randomPassphrase();
export const DEMO_PASSPHRASE = processPassphrase.length >= 12 ? processPassphrase : randomPassphrase();

const temporaryDirectories = [];
process.once('exit', () => {
  for (const directory of temporaryDirectories) rmSync(directory, { recursive: true, force: true });
});

/** A database path in a private temporary folder, removed when the test process exits (after files close). */
export function createTempDatabase() {
  const directory = mkdtempSync(join(tmpdir(), 'retailpulse-test-'));
  temporaryDirectories.push(directory);
  return join(directory, 'retailpulse.sqlite');
}

export function createClock(start = '2026-12-06T10:00:00.000Z') {
  let current = Date.parse(start);
  return {
    now: () => new Date(current),
    advance(milliseconds) {
      current += milliseconds;
    },
  };
}

/**
 * Starts the API on a free loopback port. The result signs profiles in over real HTTP and returns a `call`
 * helper that attaches the bearer token, so tests exercise the same path a browser takes.
 */
export async function startTestServer(t, options = {}) {
  const { clock, ensureOwner = false, ...serverOptions } = options;
  const api = createApiServer({
    databasePath: ':memory:',
    profile: 'demo',
    demoPassphrase: DEMO_PASSPHRASE,
    ...(clock ? { clock: clock.now } : {}),
    ...serverOptions,
  });
  if (ensureOwner && !api.repository.access.getProfile(DEMO_PROFILES.owner)) {
    createProfile({
      access: api.repository.access,
      knownStoreIds: api.repository.getStoreIds(),
      profile: { id: DEMO_PROFILES.owner, displayName: 'Test owner', role: 'owner' },
      passphrase: DEMO_PASSPHRASE,
    });
  }
  api.server.listen(0, '127.0.0.1');
  await once(api.server, 'listening');
  t.after(() => api.close());
  const baseUrl = `http://127.0.0.1:${api.server.address().port}`;

  async function signIn(profileId, passphrase = DEMO_PASSPHRASE) {
    const response = await fetch(`${baseUrl}/api/v1/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileId, passphrase }),
    });
    const body = await response.json();
    return { response, body, token: body.data?.accessToken };
  }

  function call(path, { token, headers = {}, ...init } = {}) {
    return fetch(`${baseUrl}${path}`, {
      ...init,
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    });
  }

  async function signedIn(profileId) {
    const { token } = await signIn(profileId);
    return {
      token,
      get: (path, init) => call(path, { ...init, token }),
      send: (path, init) => call(path, { ...init, token }),
    };
  }

  return { api, baseUrl, clock, signIn, call, signedIn };
}
