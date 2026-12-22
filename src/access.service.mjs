import { randomUUID } from 'node:crypto';
import { digestToken, hashPassphrase, isTokenShaped, newAccessToken, verifyPassphrase } from './identity.mjs';
import { createSignInLimiter } from './sign-in-limiter.mjs';

export const SESSION_LIMITS = Object.freeze({ absoluteMs: 8 * 60 * 60 * 1000, idleMs: 30 * 60 * 1000 });
const RETAINED_AFTER_EXPIRY_MS = 24 * 60 * 60 * 1000;

const ROLE_CAPABILITIES = Object.freeze({
  owner: Object.freeze({ stock: true, alertEdit: true, ingest: true }),
  manager: Object.freeze({ stock: false, alertEdit: false, ingest: false }),
});

/** A refusal with a stable code; the HTTP layer maps `messageKey` to model copy and never leaks the cause. */
export class AccessError extends Error {
  constructor({ status, code, messageKey, retryAfterSeconds }) {
    super(code);
    this.name = 'AccessError';
    this.status = status;
    this.code = code;
    this.messageKey = messageKey;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

const refusals = Object.freeze({
  authRequired: () => new AccessError({ status: 401, code: 'AUTH_REQUIRED', messageKey: 'authRequired' }),
  sessionExpired: () => new AccessError({ status: 401, code: 'SESSION_EXPIRED', messageKey: 'sessionExpired' }),
  signInFailed: () => new AccessError({ status: 401, code: 'SIGN_IN_FAILED', messageKey: 'signInFailed' }),
  noProfiles: () =>
    new AccessError({ status: 503, code: 'NO_PROFILES_CONFIGURED', messageKey: 'noProfilesConfigured' }),
  forbidden: () => new AccessError({ status: 403, code: 'FORBIDDEN', messageKey: 'forbidden' }),
  throttled: (retryAfterSeconds) =>
    new AccessError({ status: 429, code: 'SIGN_IN_THROTTLED', messageKey: 'signInThrottled', retryAfterSeconds }),
});

export function createAccessService({
  access,
  listStoreIds,
  clock = () => new Date(),
  limiter = createSignInLimiter(),
}) {
  let decoyHash = null;

  function buildSubject({ profileId, displayName, role }) {
    const storeIds = role === 'owner' ? listStoreIds() : access.getGrantedStoreIds(profileId);
    return {
      subjectId: profileId,
      name: displayName,
      role,
      storeIds,
      capabilities: ROLE_CAPABILITIES[role],
      // What the data layer enforces: null means every location; an empty list means none, never "all".
      scope: { storeIds: role === 'owner' ? null : storeIds, stockVisible: ROLE_CAPABILITIES[role].stock },
    };
  }

  function sessionTimes(nowMs, expiresAtMs) {
    return {
      expiresAt: new Date(expiresAtMs).toISOString(),
      idleExpiresAt: new Date(Math.min(nowMs + SESSION_LIMITS.idleMs, expiresAtMs)).toISOString(),
    };
  }

  async function checkPassphrase(profile, passphrase) {
    decoyHash ??= await hashPassphrase(newAccessToken());
    // An unknown profile pays the same hashing cost as a known one, so timing does not reveal which exist.
    const matches = await verifyPassphrase(passphrase, profile?.passphraseHash ?? decoyHash);
    return profile !== null && matches;
  }

  async function signIn({ profileId, passphrase }) {
    if (access.countProfiles() === 0) throw refusals.noProfiles();
    const nowMs = clock().getTime();
    const admission = limiter.admit(profileId, nowMs);
    if (!admission.admitted) throw refusals.throttled(admission.retryAfterSeconds);
    const profile = access.getProfile(profileId);
    if (!(await checkPassphrase(profile, passphrase))) throw refusals.signInFailed();
    limiter.release(profileId);

    const accessToken = newAccessToken();
    const times = sessionTimes(nowMs, nowMs + SESSION_LIMITS.absoluteMs);
    access.pruneSessions(new Date(nowMs - RETAINED_AFTER_EXPIRY_MS).toISOString());
    access.createSession({
      id: randomUUID(),
      tokenDigest: digestToken(accessToken),
      profileId: profile.id,
      createdAt: new Date(nowMs).toISOString(),
      ...times,
    });
    return { accessToken, ...times, subject: buildSubject({ ...profile, profileId: profile.id }) };
  }

  function authenticate(bearer) {
    if (!isTokenShaped(bearer)) throw refusals.authRequired();
    const record = access.findSession(digestToken(bearer));
    if (record === null) throw refusals.authRequired();
    const nowMs = clock().getTime();
    const expiresAtMs = Date.parse(record.expiresAt);
    const isLive = record.revokedAt === null && nowMs < expiresAtMs && nowMs < Date.parse(record.idleExpiresAt);
    if (!isLive) throw refusals.sessionExpired();

    const times = sessionTimes(nowMs, expiresAtMs);
    access.touchSession(record.id, times.idleExpiresAt);
    return { ...buildSubject(record), sessionId: record.id, ...times };
  }

  function signOut(principal) {
    access.revokeSession(principal.sessionId, clock().toISOString());
  }

  return { signIn, authenticate, signOut, hasProfiles: () => access.countProfiles() > 0 };
}

export { refusals as accessRefusals };
