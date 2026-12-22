import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SCRYPT_PARAMETERS,
  assertPassphraseAcceptable,
  digestToken,
  hashPassphrase,
  hashPassphraseSync,
  isTokenShaped,
  newAccessToken,
  verifyPassphrase,
  verifyPassphraseSync,
} from './identity.mjs';
import { randomPassphrase } from './testkit.mjs';

const PASSPHRASE = randomPassphrase();
const OTHER_PASSPHRASE = randomPassphrase();

test('scrypt parameters are recorded and start at N=2^15, r=8, p=1', () => {
  assert.deepEqual(
    { N: SCRYPT_PARAMETERS.N, r: SCRYPT_PARAMETERS.r, p: SCRYPT_PARAMETERS.p },
    { N: 32768, r: 8, p: 1 },
  );
});

test('a passphrase hashes with its own salt and verifies only against itself', async () => {
  const first = await hashPassphrase(PASSPHRASE);
  const second = await hashPassphrase(PASSPHRASE);

  assert.match(first, /^scrypt\$32768\$8\$1\$[\w-]{22}\$[\w-]{43}$/);
  assert.notEqual(first, second);
  assert.equal(first.includes(PASSPHRASE), false);
  assert.equal(await verifyPassphrase(PASSPHRASE, first), true);
  assert.equal(await verifyPassphrase(PASSPHRASE, second), true);
  assert.equal(await verifyPassphrase(OTHER_PASSPHRASE, first), false);
});

test('the synchronous hash used for seeding verifies through the asynchronous path', async () => {
  const seeded = hashPassphraseSync(PASSPHRASE);

  assert.equal(await verifyPassphrase(PASSPHRASE, seeded), true);
  assert.equal(verifyPassphraseSync(PASSPHRASE, seeded), true);
  assert.equal(verifyPassphraseSync(OTHER_PASSPHRASE, seeded), false);
  assert.equal(verifyPassphraseSync(PASSPHRASE, 'plaintext'), false);
});

test('equivalent Unicode forms of one passphrase match', async () => {
  const composed = `${PASSPHRASE}\u00e9`;
  const decomposed = `${PASSPHRASE}e\u0301`;

  assert.equal(await verifyPassphrase(decomposed, await hashPassphrase(composed)), true);
});

test('malformed, foreign or out-of-bounds stored hashes never verify', async () => {
  const valid = await hashPassphrase(PASSPHRASE);
  const [, , , , salt, key] = valid.split('$');
  const stored = [
    undefined,
    null,
    '',
    'plaintext',
    'bcrypt$32768$8$1$AAAA$BBBB',
    `scrypt$32768$8$1$${salt}`,
    `scrypt$32768$8$1$${salt}$${key}$extra`,
    `scrypt$1000$8$1$${salt}$${key}`,
    `scrypt$4294967296$8$1$${salt}$${key}`,
    `scrypt$32768$0$1$${salt}$${key}`,
    `scrypt$32768$8$99$${salt}$${key}`,
    `scrypt$32768$8$1$$${key}`,
    `scrypt$32768$8$1$${salt}$AAAA`,
  ];

  for (const value of stored) {
    assert.equal(await verifyPassphrase(PASSPHRASE, value), false, String(value));
  }
});

test('passphrase length is bounded when a profile is created', () => {
  assert.doesNotThrow(() => assertPassphraseAcceptable('a'.repeat(12)));
  assert.doesNotThrow(() => assertPassphraseAcceptable('a'.repeat(128)));
  for (const value of ['a'.repeat(11), 'a'.repeat(129), '', undefined, 12345678901234, ['a'.repeat(12)]]) {
    assert.throws(() => assertPassphraseAcceptable(value), /passphrase must be 12 to 128 characters/i, String(value));
  }
});

test('an access token is 32 random bytes, and only its SHA-256 digest is derived for storage', () => {
  const token = newAccessToken();
  const other = newAccessToken();

  assert.match(token, /^[\w-]{43}$/);
  assert.notEqual(token, other);
  assert.equal(Buffer.from(token, 'base64url').length, 32);
  assert.match(digestToken(token), /^[\da-f]{64}$/);
  assert.notEqual(digestToken(token), token);
  assert.equal(digestToken(token), digestToken(token));
});

test('only strings shaped like an issued token are looked up', () => {
  assert.equal(isTokenShaped(newAccessToken()), true);
  for (const value of [undefined, '', 'short', `${newAccessToken()}x`, 'a'.repeat(43).replace('a', '/'), 42]) {
    assert.equal(isTokenShaped(value), false, String(value));
  }
});
