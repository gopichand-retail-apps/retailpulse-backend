import { assertPassphraseAcceptable, hashPassphraseSync, verifyPassphraseSync } from './identity.mjs';

const PROFILE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const DISPLAY_NAME_MAXIMUM = 60;
export const ROLES = Object.freeze(['owner', 'manager']);

/** Synthetic profiles seeded only in the demo profile, and only when RETAILPULSE_DEMO_PASSPHRASE is set. */
export const DEMO_PROFILES = Object.freeze([
  { id: 'owner-demo', displayName: 'Demo owner', role: 'owner', storeIds: [] },
  { id: 'manager-harbor', displayName: 'Demo manager, Harbor', role: 'manager', storeIds: ['store-harbor'] },
  {
    id: 'manager-market-river',
    displayName: 'Demo manager, Market and River',
    role: 'manager',
    storeIds: ['store-market', 'store-river'],
  },
]);

function fail(message) {
  throw new Error(message);
}

/** Validates one profile definition against the known stores; returns the clean record or throws. */
export function validateProfile({ id, displayName, role, storeIds = [] }, knownStoreIds) {
  if (typeof id !== 'string' || !PROFILE_ID_PATTERN.test(id)) {
    fail('The profile id must be 1 to 64 lowercase letters, digits, dots, hyphens or underscores.');
  }
  const name = typeof displayName === 'string' ? displayName.trim() : '';
  if (name.length < 1 || name.length > DISPLAY_NAME_MAXIMUM) {
    fail(`The display name must be 1 to ${DISPLAY_NAME_MAXIMUM} characters.`);
  }
  if (!ROLES.includes(role)) fail(`The role must be one of: ${ROLES.join(', ')}.`);
  const unique = [...new Set(storeIds)];
  const unknown = unique.filter((storeId) => !knownStoreIds.includes(storeId));
  if (unknown.length > 0) fail(`Unknown store: ${unknown.join(', ')}.`);
  if (role === 'manager' && unique.length === 0) fail('A manager needs at least one store.');
  if (role === 'owner' && unique.length > 0) fail('An owner reaches every store; do not list stores for an owner.');
  return { id, displayName: name, role, storeIds: unique };
}

export function createProfile({ access, knownStoreIds, profile, passphrase, now = new Date() }) {
  const clean = validateProfile(profile, knownStoreIds);
  assertPassphraseAcceptable(passphrase);
  if (access.getProfile(clean.id) !== null) fail(`A profile named "${clean.id}" already exists.`);
  access.createProfile({
    ...clean,
    passphraseHash: hashPassphraseSync(passphrase),
    createdAt: now.toISOString(),
  });
  return clean;
}

/**
 * Creates the three synthetic demo profiles. A profile that already matches the passphrase is left alone, so a
 * restart keeps its sessions; a changed passphrase replaces the hash and signs that profile out everywhere.
 */
export function seedDemoProfiles({ access, knownStoreIds, passphrase, now = new Date() }) {
  assertPassphraseAcceptable(passphrase);
  for (const definition of DEMO_PROFILES) {
    const existing = access.getProfile(definition.id);
    if (existing === null) {
      createProfile({ access, knownStoreIds, profile: definition, passphrase, now });
    } else if (!verifyPassphraseSync(passphrase, existing.passphraseHash)) {
      access.replacePassphraseHash({
        profileId: definition.id,
        passphraseHash: hashPassphraseSync(passphrase),
        revokedAt: now.toISOString(),
      });
    }
  }
}
