import { createHash, randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const deriveAsync = promisify(scrypt);

/**
 * Passphrase hashing parameters. N=2^15, r=8, p=1 is the starting point from the RP-03 design and uses about
 * 32 MiB per hash; measured timing is recorded in STAGE-B-EVIDENCE.md. Stored hashes carry their own
 * parameters, so raising them later does not invalidate existing profiles.
 */
export const SCRYPT_PARAMETERS = Object.freeze({ N: 2 ** 15, r: 8, p: 1, keyLength: 32, saltLength: 16 });
export const PASSPHRASE_LIMITS = Object.freeze({ minimum: 12, maximum: 128 });

const ACCEPTED_COST = Object.freeze({ minimumN: 2 ** 14, maximumN: 2 ** 17, maximumR: 16, maximumP: 4 });
const TOKEN_BYTES = 32;
const TOKEN_PATTERN = /^[\w-]{43}$/;
const SCRYPT_OVERHEAD_BYTES = 1024 * 1024;

function normalize(passphrase) {
  return String(passphrase).normalize('NFKC');
}

function memoryLimit({ N, r }) {
  return 128 * N * r + SCRYPT_OVERHEAD_BYTES;
}

function formatHash({ N, r, p }, salt, key) {
  return ['scrypt', N, r, p, salt.toString('base64url'), key.toString('base64url')].join('$');
}

export function assertPassphraseAcceptable(passphrase) {
  const { minimum, maximum } = PASSPHRASE_LIMITS;
  if (typeof passphrase !== 'string' || passphrase.length < minimum || passphrase.length > maximum) {
    throw new Error(`The passphrase must be ${minimum} to ${maximum} characters.`);
  }
}

export async function hashPassphrase(passphrase) {
  const salt = randomBytes(SCRYPT_PARAMETERS.saltLength);
  const key = await deriveAsync(normalize(passphrase), salt, SCRYPT_PARAMETERS.keyLength, {
    ...SCRYPT_PARAMETERS,
    maxmem: memoryLimit(SCRYPT_PARAMETERS),
  });
  return formatHash(SCRYPT_PARAMETERS, salt, key);
}

/** Startup-only: seeding synthetic demo profiles happens before the server accepts requests. */
export function hashPassphraseSync(passphrase) {
  const salt = randomBytes(SCRYPT_PARAMETERS.saltLength);
  const key = scryptSync(normalize(passphrase), salt, SCRYPT_PARAMETERS.keyLength, {
    ...SCRYPT_PARAMETERS,
    maxmem: memoryLimit(SCRYPT_PARAMETERS),
  });
  return formatHash(SCRYPT_PARAMETERS, salt, key);
}

function isAcceptedCost({ N, r, p }) {
  const isPowerOfTwo = Number.isInteger(N) && (N & (N - 1)) === 0;
  return (
    isPowerOfTwo &&
    N >= ACCEPTED_COST.minimumN &&
    N <= ACCEPTED_COST.maximumN &&
    Number.isInteger(r) &&
    r >= 1 &&
    r <= ACCEPTED_COST.maximumR &&
    Number.isInteger(p) &&
    p >= 1 &&
    p <= ACCEPTED_COST.maximumP
  );
}

function parseStoredHash(stored) {
  const parts = typeof stored === 'string' ? stored.split('$') : [];
  if (parts.length !== 6 || parts[0] !== 'scrypt') return null;
  const [N, r, p] = parts.slice(1, 4).map(Number);
  const salt = Buffer.from(parts[4], 'base64url');
  const expected = Buffer.from(parts[5], 'base64url');
  const hasExpectedSizes =
    salt.length === SCRYPT_PARAMETERS.saltLength && expected.length === SCRYPT_PARAMETERS.keyLength;
  return hasExpectedSizes && isAcceptedCost({ N, r, p }) ? { N, r, p, salt, expected } : null;
}

export async function verifyPassphrase(passphrase, stored) {
  const parsed = parseStoredHash(stored);
  if (parsed === null) return false;
  const { N, r, p, salt, expected } = parsed;
  const key = await deriveAsync(normalize(passphrase), salt, expected.length, {
    N,
    r,
    p,
    maxmem: memoryLimit({ N, r }),
  });
  return timingSafeEqual(key, expected);
}

/** Startup-only counterpart of verifyPassphrase, used to see whether a seeded profile already matches. */
export function verifyPassphraseSync(passphrase, stored) {
  const parsed = parseStoredHash(stored);
  if (parsed === null) return false;
  const { N, r, p, salt, expected } = parsed;
  const key = scryptSync(normalize(passphrase), salt, expected.length, { N, r, p, maxmem: memoryLimit({ N, r }) });
  return timingSafeEqual(key, expected);
}

export function newAccessToken() {
  return randomBytes(TOKEN_BYTES).toString('base64url');
}

export function digestToken(token) {
  return createHash('sha256').update(String(token)).digest('hex');
}

export function isTokenShaped(value) {
  return typeof value === 'string' && TOKEN_PATTERN.test(value);
}
