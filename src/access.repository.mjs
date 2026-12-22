import { runInTransaction } from './transactions.mjs';

/**
 * Local identity storage (RP-03): profiles with passphrase hashes, per-store grants, and server-side sessions.
 * Tables follow the repository's startup `CREATE TABLE IF NOT EXISTS` pattern. Existing files that predate
 * RP-03 gain the audit columns on `activity_events` through a guarded ALTER, which never runs twice.
 */
const AUDIT_COLUMNS = Object.freeze([
  ['subject_id', 'TEXT'],
  ['scope', 'TEXT'],
  ['reporting_cutoff', 'TEXT'],
  ['request_id', 'TEXT'],
]);

export function ensureAccessSchema(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS profiles (
      id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 64),
      display_name TEXT NOT NULL CHECK (length(display_name) BETWEEN 1 AND 60),
      role TEXT NOT NULL CHECK (role IN ('owner', 'manager')),
      passphrase_hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS profile_store_grants (
      profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
      store_id TEXT NOT NULL REFERENCES stores(id),
      PRIMARY KEY (profile_id, store_id)
    );
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      token_digest TEXT NOT NULL UNIQUE,
      profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      idle_expires_at TEXT NOT NULL,
      revoked_at TEXT
    );
    CREATE INDEX IF NOT EXISTS sessions_profile_idx ON sessions(profile_id);
  `);
  const present = new Set(
    database
      .prepare('PRAGMA table_info(activity_events)')
      .all()
      .map((column) => column.name),
  );
  for (const [name, type] of AUDIT_COLUMNS) {
    if (!present.has(name)) database.exec(`ALTER TABLE activity_events ADD COLUMN ${name} ${type}`);
  }
}

export function createAccessRepository(database) {
  const statements = {
    countProfiles: database.prepare('SELECT COUNT(*) AS total FROM profiles'),
    getProfile: database.prepare(
      `SELECT id, display_name AS displayName, role, passphrase_hash AS passphraseHash FROM profiles WHERE id = ?`,
    ),
    getGrants: database.prepare(
      `SELECT g.store_id AS storeId FROM profile_store_grants g
      JOIN stores s ON s.id = g.store_id WHERE g.profile_id = ? ORDER BY s.display_order`,
    ),
    insertProfile: database.prepare(
      `INSERT INTO profiles (id, display_name, role, passphrase_hash, created_at) VALUES (?, ?, ?, ?, ?)`,
    ),
    insertGrant: database.prepare('INSERT INTO profile_store_grants (profile_id, store_id) VALUES (?, ?)'),
    updateHash: database.prepare('UPDATE profiles SET passphrase_hash = ? WHERE id = ?'),
    revokeForProfile: database.prepare(
      'UPDATE sessions SET revoked_at = ? WHERE profile_id = ? AND revoked_at IS NULL',
    ),
    insertSession: database.prepare(
      `INSERT INTO sessions (id, token_digest, profile_id, created_at, expires_at, idle_expires_at)
      VALUES (?, ?, ?, ?, ?, ?)`,
    ),
    findSession: database.prepare(
      `SELECT s.id, s.profile_id AS profileId, s.expires_at AS expiresAt, s.idle_expires_at AS idleExpiresAt,
        s.revoked_at AS revokedAt, p.display_name AS displayName, p.role
      FROM sessions s JOIN profiles p ON p.id = s.profile_id WHERE s.token_digest = ?`,
    ),
    touchSession: database.prepare('UPDATE sessions SET idle_expires_at = ? WHERE id = ?'),
    revokeSession: database.prepare('UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL'),
    pruneSessions: database.prepare(
      'DELETE FROM sessions WHERE expires_at < ? OR (revoked_at IS NOT NULL AND revoked_at < ?)',
    ),
  };

  return {
    countProfiles: () => Number(statements.countProfiles.get().total),
    getProfile: (id) => statements.getProfile.get(id) ?? null,
    getGrantedStoreIds: (profileId) => statements.getGrants.all(profileId).map((row) => row.storeId),
    createProfile({ id, displayName, role, passphraseHash, storeIds, createdAt }) {
      runInTransaction(database, () => {
        statements.insertProfile.run(id, displayName, role, passphraseHash, createdAt);
        for (const storeId of storeIds) statements.insertGrant.run(id, storeId);
      });
    },
    replacePassphraseHash({ profileId, passphraseHash, revokedAt }) {
      runInTransaction(database, () => {
        statements.updateHash.run(passphraseHash, profileId);
        statements.revokeForProfile.run(revokedAt, profileId);
      });
    },
    createSession: ({ id, tokenDigest, profileId, createdAt, expiresAt, idleExpiresAt }) =>
      statements.insertSession.run(id, tokenDigest, profileId, createdAt, expiresAt, idleExpiresAt),
    findSession: (tokenDigest) => statements.findSession.get(tokenDigest) ?? null,
    touchSession: (id, idleExpiresAt) => statements.touchSession.run(idleExpiresAt, id),
    revokeSession: (id, revokedAt) => statements.revokeSession.run(revokedAt, id),
    pruneSessions: (cutoff) => statements.pruneSessions.run(cutoff, cutoff),
  };
}
