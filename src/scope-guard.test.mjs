import assert from 'node:assert/strict';
import test from 'node:test';
import { createAnalyticsRepository } from './analytics.repository.mjs';
import { UNRESTRICTED_SCOPE } from './analytics.query.mjs';
import { createProfile, seedDemoProfiles, validateProfile } from './profile-admin.mjs';
import { loadModel } from './server.mjs';
import { randomPassphrase } from './testkit.mjs';

const NOTHING = { storeIds: [], stockVisible: false };
const unscoped = { days: 30, storeId: null, category: null };
const STORES = ['store-harbor', 'store-market', 'store-cedar', 'store-river'];

function createRepository(t) {
  const repository = createAnalyticsRepository({ databasePath: ':memory:', model: loadModel(), profile: 'demo' });
  t.after(() => repository.close());
  return repository;
}

test('a read without a data scope fails closed instead of returning everything', (t) => {
  const repository = createRepository(t);
  const ranges = {
    current: { start: '2026-11-01', end: '2026-12-01' },
    previous: { start: '2026-10-01', end: '2026-11-01' },
  };

  assert.throws(() => repository.getDashboard(unscoped), /data scope is required/);
  assert.throws(() => repository.getStorePerformance(unscoped, ranges), /data scope is required/);
  assert.throws(() => repository.getProducts(unscoped, ranges), /data scope is required/);
  assert.throws(() => repository.getActivity(10), /data scope is required/);
  assert.throws(() => repository.getActivity(10, {}), /data scope is required/);
  assert.throws(() => repository.getProduct('any-product'), /data scope is required/);
});

test('an empty scope matches no location, no sale and no activity', (t) => {
  const repository = createRepository(t);
  repository.ingestSales('guard-batch', { subjectId: 'owner-test', scope: STORES, requestId: 'request-1' });
  const dashboard = repository.getDashboard({ ...unscoped, access: NOTHING });

  assert.deepEqual(dashboard.stores, []);
  assert.equal(dashboard.metrics.revenueCents, 0);
  assert.equal(dashboard.source.state, 'awaiting_first_sale');
  assert.deepEqual(repository.getActivity(10, NOTHING), []);
  assert.equal(repository.getActivity(10, UNRESTRICTED_SCOPE).length, 1);
});

test('an event with an empty scope is visible to nobody who is limited to locations', (t) => {
  const repository = createRepository(t);
  repository.recordExport({
    audit: { subjectId: 'owner-test', scope: [], requestId: 'request-2' },
    reportingCutoff: null,
  });

  assert.deepEqual(repository.getActivity(10, { storeIds: ['store-harbor'], stockVisible: false }), []);
  assert.equal(repository.getActivity(10, UNRESTRICTED_SCOPE).length, 1);
});

test('changes and exports without a subject, scope and request ID are refused and write nothing', (t) => {
  const repository = createRepository(t);
  const incomplete = [
    undefined,
    {},
    { subjectId: '', scope: [], requestId: 'r' },
    { subjectId: 's', scope: 'all', requestId: 'r' },
  ];

  for (const audit of incomplete) {
    assert.throws(
      () => repository.updateAlert('alert-revenue-drop', { threshold: -5, enabled: true }, audit),
      /audit record/,
    );
    assert.throws(() => repository.ingestSales('guard-key', audit), /audit record/);
    assert.throws(() => repository.recordExport({ audit }), /audit record/);
  }
  assert.deepEqual(repository.getActivity(10, UNRESTRICTED_SCOPE), []);
});

test('a profile definition is validated before anything is stored', () => {
  const valid = {
    id: 'manager-cedar',
    displayName: ' Cedar manager ',
    role: 'manager',
    storeIds: ['store-cedar', 'store-cedar'],
  };

  assert.deepEqual(validateProfile(valid, STORES), {
    id: 'manager-cedar',
    displayName: 'Cedar manager',
    role: 'manager',
    storeIds: ['store-cedar'],
  });
  const refusals = [
    [{ ...valid, id: 'Upper Case' }, /profile id/],
    [{ ...valid, id: undefined }, /profile id/],
    [{ ...valid, id: '-leading' }, /profile id/],
    [{ ...valid, displayName: '   ' }, /display name/],
    [{ ...valid, displayName: 'x'.repeat(61) }, /display name/],
    [{ ...valid, displayName: undefined }, /display name/],
    [{ ...valid, role: 'admin' }, /role must be one of/],
    [{ ...valid, storeIds: ['store-nowhere'] }, /Unknown store: store-nowhere/],
    [{ ...valid, storeIds: [] }, /manager needs at least one store/],
    [{ ...valid, role: 'owner' }, /owner reaches every store/],
  ];
  for (const [definition, message] of refusals) assert.throws(() => validateProfile(definition, STORES), message);
  assert.deepEqual(validateProfile({ id: 'owner-1', displayName: 'Owner', role: 'owner' }, STORES).storeIds, []);
});

test('a duplicate profile is refused and leaves no partial grants behind', (t) => {
  const repository = createRepository(t);
  const profile = { id: 'manager-cedar', displayName: 'Cedar manager', role: 'manager', storeIds: ['store-cedar'] };
  const passphrase = randomPassphrase();
  createProfile({ access: repository.access, knownStoreIds: STORES, profile, passphrase });

  assert.throws(
    () => createProfile({ access: repository.access, knownStoreIds: STORES, profile, passphrase }),
    /already exists/,
  );
  assert.throws(
    () =>
      repository.access.createProfile({
        id: 'manager-cedar',
        displayName: 'Again',
        role: 'manager',
        passphraseHash: 'x',
        storeIds: ['store-river'],
        createdAt: new Date().toISOString(),
      }),
    /UNIQUE|constraint/i,
  );
  assert.deepEqual(repository.access.getGrantedStoreIds('manager-cedar'), ['store-cedar']);
});

test('seeding demo profiles needs an acceptable passphrase and is repeatable', (t) => {
  const repository = createRepository(t);
  const passphrase = randomPassphrase();

  assert.throws(
    () => seedDemoProfiles({ access: repository.access, knownStoreIds: STORES, passphrase: 'short' }),
    /12 to 128/,
  );
  seedDemoProfiles({ access: repository.access, knownStoreIds: STORES, passphrase });
  seedDemoProfiles({ access: repository.access, knownStoreIds: STORES, passphrase });

  assert.equal(repository.access.countProfiles(), 3);
});
