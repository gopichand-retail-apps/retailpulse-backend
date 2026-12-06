import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createAnalyticsRepository } from './analytics.repository.mjs';
import { aggregateSales, createRange, mapMetric } from './analytics.metrics.mjs';
import { seedSales } from './analytics.seed.mjs';
import { UNRESTRICTED_SCOPE } from './analytics.query.mjs';
import { loadModel } from './server.mjs';

function createTestRepository(t, model = loadModel(), profile = 'demo') {
  const repository = createAnalyticsRepository({ databasePath: ':memory:', model, profile });
  t.after(() => repository.close());
  return repository;
}

const allStores = { days: 30, storeId: null, category: null, access: UNRESTRICTED_SCOPE };
const audit = {
  subjectId: 'owner-test',
  scope: ['store-harbor', 'store-market', 'store-cedar', 'store-river'],
  requestId: 'request-1',
};

test('seeded sales produce consistent dashboard metrics and daily series', (t) => {
  const repository = createTestRepository(t);
  const dashboard = repository.getDashboard(allStores);

  assert.ok(dashboard.metrics.revenueCents > 0);
  assert.ok(dashboard.metrics.transactions > 0);
  assert.ok(dashboard.metrics.unitsSold > dashboard.metrics.transactions);
  assert.equal(dashboard.series.length, 30);
  assert.equal(dashboard.stores.length, 4);
  assert.equal(dashboard.products.length, 6);
  assert.equal(dashboard.categories.length, 4);
  assert.ok(dashboard.metrics.grossMarginCents < dashboard.metrics.revenueCents);
});

test('store filter limits the store comparison to the requested store', (t) => {
  const repository = createTestRepository(t);
  const dashboard = repository.getDashboard({ ...allStores, storeId: 'store-harbor' });

  assert.equal(dashboard.stores.length, 1);
  assert.equal(dashboard.stores[0].id, 'store-harbor');
  assert.ok(dashboard.stores[0].revenueCents > 0);
});

test('alert edits persist enabled state and threshold', (t) => {
  const repository = createTestRepository(t);
  const updated = repository.updateAlert('alert-revenue-drop', { threshold: -18, enabled: false }, audit);
  const alert = repository.getAlerts(allStores).find((item) => item.id === 'alert-revenue-drop');

  assert.equal(updated, true);
  assert.equal(alert.threshold, -18);
  assert.equal(alert.enabled, false);
  assert.equal(repository.getActivity(1, UNRESTRICTED_SCOPE)[0].eventName, 'alert.updated');
  assert.equal(repository.updateAlert('missing-alert', { threshold: 1, enabled: true }, audit), false);
});

test('replayed ingestion keys do not insert duplicate sales records', (t) => {
  const repository = createTestRepository(t);
  const before = repository.getDashboard(allStores).metrics.revenueCents;
  const first = repository.ingestSales('retailpulse-test-batch', audit);
  const after = repository.getDashboard(allStores).metrics.revenueCents;
  const replay = repository.ingestSales('retailpulse-test-batch', audit);

  assert.equal(first.replayed, false);
  assert.ok(first.recordsAdded > 0);
  assert.ok(after > before);
  assert.equal(replay.replayed, true);
  assert.equal(replay.recordsAdded, first.recordsAdded);
  assert.equal(repository.getDashboard(allStores).metrics.revenueCents, after);
});

test('product lists support name and stock sorting', (t) => {
  const repository = createTestRepository(t);
  const ranges = {
    current: { start: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString(), end: new Date().toISOString() },
    previous: {
      start: new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString(),
      end: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString(),
    },
  };
  const names = repository.getProducts(allStores, ranges, 'name');
  const stock = repository.getProducts(allStores, ranges, 'stock');

  assert.ok(names[0].name.localeCompare(names[1].name) < 0);
  assert.ok(stock[0].stockOnHand <= stock[1].stockOnHand);
  for (const product of stock) {
    assert.equal(typeof product.transactionsChangePct, 'number');
    assert.equal(typeof product.unitsChangePct, 'number');
    assert.equal(typeof product.averageBasketChangePct, 'number');
  }
});

test('creates UTC date ranges with exclusive end boundaries', () => {
  const range = createRange(7, '2026-11-01T13:45:00.000Z');

  assert.equal(range.start, '2026-10-26T00:00:00.000Z');
  assert.equal(range.end, '2026-11-02T00:00:00.000Z');
});

test('handles empty date ranges and unknown product/store identifiers', (t) => {
  const repository = createTestRepository(t);
  const current = createRange(7, '2099-01-10T12:00:00.000Z');
  const previous = createRange(7, new Date(new Date(current.start).getTime() - 1));
  const ranges = { current, previous };
  const products = repository.getProducts(allStores, ranges, 'units');
  const stores = repository.getStorePerformance(allStores, ranges);

  assert.ok(products.length > 0);
  assert.equal(
    products.every((product) => product.revenueCents === 0),
    true,
  );
  assert.equal(
    products.every((product) => product.revenueChangePct === 0),
    true,
  );
  assert.equal(stores.length, 4);
  assert.equal(
    stores.every((store) => store.averageBasketCents === 0),
    true,
  );
  assert.deepEqual(repository.getProductBreakdown('missing-product', allStores, current), []);
  assert.equal(repository.getStore('missing-store'), null);
  assert.equal(repository.getProduct('missing-product', UNRESTRICTED_SCOPE), null);
});

test('returns filtered store and product breakdowns', (t) => {
  const repository = createTestRepository(t);
  const current = createRange(30, new Date());
  const product = loadModel().seed.products[0];
  const breakdown = repository.getProductBreakdown(product.id, { ...allStores, category: product.category }, current);
  const filtered = repository.getProductBreakdown(product.id, { ...allStores, storeId: 'store-harbor' }, current);

  assert.ok(breakdown.length > 0);
  assert.ok(breakdown.every((row) => row.revenueCents > 0));
  assert.ok(filtered.every((row) => row.storeId === 'store-harbor'));
  assert.ok(
    repository
      .getProducts(
        { ...allStores, category: product.category },
        {
          current,
          previous: createRange(30, new Date(new Date(current.start).getTime() - 1)),
        },
      )
      .every((item) => item.category === product.category),
  );
});

test('evaluates every alert comparison operator and safely defaults unknown metrics', (t) => {
  const model = loadModel();
  model.seed.alerts = [
    { ...model.seed.alerts[0], id: 'lt', metricKey: 'revenueCents', operator: '<', threshold: 1e15 },
    { ...model.seed.alerts[0], id: 'lte', metricKey: 'revenueCents', operator: '<=', threshold: 1e15 },
    { ...model.seed.alerts[0], id: 'gt', metricKey: 'revenueCents', operator: '>', threshold: -1 },
    { ...model.seed.alerts[0], id: 'gte', metricKey: 'revenueCents', operator: '>=', threshold: 0 },
    { ...model.seed.alerts[0], id: 'unknown', metricKey: 'missingMetric', operator: '?', threshold: 1 },
  ];
  const repository = createTestRepository(t, model);
  const alerts = repository.getAlerts(allStores);

  assert.equal(alerts.find((alert) => alert.id === 'lt').triggered, true);
  assert.equal(alerts.find((alert) => alert.id === 'lte').triggered, true);
  assert.equal(alerts.find((alert) => alert.id === 'gt').triggered, true);
  assert.equal(alerts.find((alert) => alert.id === 'gte').triggered, true);
  assert.equal(alerts.find((alert) => alert.id === 'unknown').value, 0);
  assert.equal(alerts.find((alert) => alert.id === 'unknown').triggered, false);
  assert.equal(
    alerts.every((alert) => typeof alert.enabled === 'boolean'),
    true,
  );
});

test('rolls back a failed sales batch so its idempotency key can be retried', (t) => {
  const model = loadModel();
  const repository = createTestRepository(t, model);
  const originalProductId = model.seed.patterns[0].productId;
  model.seed.patterns[0].productId = 'missing-product';

  assert.throws(() => repository.ingestSales('rollback-test-batch', audit), /unknown product/);
  assert.equal(repository.getActivity(20, UNRESTRICTED_SCOPE).length, 0);

  model.seed.patterns[0].productId = originalProductId;
  const retry = repository.ingestSales('rollback-test-batch', audit);
  assert.equal(retry.replayed, false);
  assert.ok(retry.recordsAdded > 0);
  assert.equal(repository.getActivity(20, UNRESTRICTED_SCOPE)[0].eventName, 'sales.ingested');
});

test('maps zero metrics and sorts unsupported product modes by revenue', (t) => {
  const model = loadModel();
  model.seed.salesDays = 0;
  const repository = createTestRepository(t, model);
  const current = createRange(7, new Date());
  const ranges = {
    current,
    previous: createRange(7, new Date(new Date(current.start).getTime() - 1)),
  };
  const byRevenue = repository.getProducts(allStores, ranges, 'revenue');
  const fallback = repository.getProducts(allStores, ranges, 'unsupported');
  const dashboard = repository.getDashboard({ ...allStores, days: 7 });

  assert.deepEqual(fallback, byRevenue);
  assert.equal(dashboard.metrics.revenueCents, 0);
  assert.equal(dashboard.metrics.grossMarginPct, 0);
  assert.equal(
    dashboard.series.every((day) => day.revenueCents === 0),
    true,
  );
  assert.deepEqual(dashboard.categories, []);
  assert.deepEqual(aggregateSales([]), mapMetric());
});

test('rejects seed patterns that reference unavailable products', () => {
  const database = {
    prepare: () => ({
      run: () => {
        throw new Error('Unexpected seed insert.');
      },
    }),
  };
  const model = {
    seed: {
      products: [],
      salesDays: 1,
      patterns: [{ productId: 'missing-product' }],
    },
  };

  assert.throws(() => seedSales(database, model, new Date('2026-11-01T00:00:00.000Z')), /unknown product/);
});

const dayMs = 24 * 60 * 60 * 1000;
const staleWindowMs = 36 * 60 * 60 * 1000;

function openRepository(t, options) {
  const repository = createAnalyticsRepository({ model: loadModel(), ...options });
  t.after(() => repository.close());
  return repository;
}

function currentRanges(days = 30) {
  const current = createRange(days, new Date());
  return { current, previous: createRange(days, new Date(new Date(current.start).getTime() - 1)) };
}

function createTempDatabasePath(t) {
  const directory = mkdtempSync(join(tmpdir(), 'retailpulse-profile-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, 'retailpulse.sqlite');
}

function openAndClose(options) {
  const repository = createAnalyticsRepository({ model: loadModel(), ...options });
  const result = { profile: repository.getProfile(), dashboard: repository.getDashboard(allStores) };
  repository.close();
  return result;
}

function forgetStoredProfile(databasePath) {
  const raw = new DatabaseSync(databasePath);
  raw.exec("DELETE FROM app_settings WHERE key = 'profile'");
  raw.close();
}

test('a fresh install defaults to the empty profile and shows no invented numbers', (t) => {
  const model = loadModel();
  const repository = openRepository(t, { databasePath: ':memory:', model });
  const dashboard = repository.getDashboard(allStores);

  assert.equal(repository.getProfile(), 'empty');
  assert.deepEqual(dashboard.source, {
    profile: 'empty',
    connection: 'none',
    state: 'awaiting_first_sale',
    cutoffAt: null,
    coverage: { daysWithSales: 0, daysInPeriod: 30 },
  });
  assert.equal(dashboard.metrics.revenueCents, 0);
  assert.equal(dashboard.metrics.transactions, 0);
  assert.equal(dashboard.stores.length, model.seed.stores.length);
  assert.ok(repository.getProducts(allStores, currentRanges()).every((product) => product.stockOnHand === 0));
  assert.deepEqual(repository.getActivity(10, UNRESTRICTED_SCOPE), []);
});

test('the demo profile seeds fixture sales, stock snapshots and a recent cutoff', (t) => {
  const model = loadModel();
  const repository = openRepository(t, { databasePath: ':memory:', model, profile: 'demo' });
  const { source } = repository.getDashboard(allStores);
  const products = repository.getProducts(allStores, currentRanges());

  assert.equal(repository.getProfile(), 'demo');
  assert.equal(source.connection, 'fixture');
  assert.equal(source.state, 'current');
  assert.deepEqual(source.coverage, { daysWithSales: 30, daysInPeriod: 30 });
  assert.ok(Date.parse(source.cutoffAt) <= Date.now());
  assert.ok(Date.now() - Date.parse(source.cutoffAt) < staleWindowMs);
  for (const seeded of model.seed.products) {
    assert.equal(products.find((product) => product.id === seeded.id).stockOnHand, seeded.stockOnHand);
  }
});

test('a connected source with no sales in the filtered scope reports an accurate zero', (t) => {
  const repository = openRepository(t, { databasePath: ':memory:', profile: 'demo' });
  const dashboard = repository.getDashboard({ ...allStores, storeId: 'store-harbor', category: 'beauty' });

  assert.equal(dashboard.source.state, 'empty_period');
  assert.equal(dashboard.metrics.revenueCents, 0);
  assert.deepEqual(dashboard.source.coverage, { daysWithSales: 30, daysInPeriod: 30 });
  assert.ok(dashboard.source.cutoffAt);
});

test('an idle source turns stale and keeps reporting the cutoff it stopped at', (t) => {
  const repository = openRepository(t, { databasePath: ':memory:', profile: 'demo' });
  const seeded = repository.getDashboard(allStores).source;
  const stale = repository.getDashboard(allStores, new Date(Date.now() + 3 * dayMs)).source;

  assert.equal(stale.state, 'stale');
  assert.ok(Date.parse(stale.cutoffAt) >= Date.parse(seeded.cutoffAt));
  assert.ok(stale.coverage.daysWithSales > 0);
  assert.ok(stale.coverage.daysWithSales < stale.coverage.daysInPeriod);
});

test('a connected demo install with no sales yet is awaiting its first sale until one is committed', (t) => {
  const model = loadModel();
  model.seed.salesDays = 0;
  const repository = openRepository(t, { databasePath: ':memory:', model, profile: 'demo' });
  const before = repository.getDashboard(allStores).source;

  assert.equal(before.state, 'awaiting_first_sale');
  assert.equal(before.connection, 'fixture');
  assert.equal(before.cutoffAt, null);

  repository.ingestSales('first-committed-batch', audit);
  const after = repository.getDashboard(allStores).source;
  assert.equal(after.state, 'current');
  assert.ok(after.coverage.daysWithSales >= 1);
});

test('alerts never trigger while the install is awaiting its first sale', (t) => {
  const model = loadModel();
  model.seed.alerts = [
    { ...model.seed.alerts[0], id: 'always', metricKey: 'revenueCents', operator: '<', threshold: 1e15 },
  ];
  const repository = openRepository(t, { databasePath: ':memory:', model, profile: 'empty' });

  assert.equal(repository.getAlerts(allStores)[0].value, 0);
  assert.equal(repository.getAlerts(allStores)[0].triggered, false);
});

test('an empty install stays empty across restarts and refuses a demo request', (t) => {
  const databasePath = createTempDatabasePath(t);

  assert.equal(openAndClose({ databasePath, profile: 'empty' }).profile, 'empty');
  assert.throws(
    () => createAnalyticsRepository({ databasePath, model: loadModel(), profile: 'demo' }),
    /conflicts with the database profile/,
  );
  const reopened = openAndClose({ databasePath });
  assert.equal(reopened.profile, 'empty');
  assert.equal(reopened.dashboard.source.state, 'awaiting_first_sale');
});

test('a demo install keeps its fixtures across restarts and refuses an empty request', (t) => {
  const databasePath = createTempDatabasePath(t);

  assert.equal(openAndClose({ databasePath, profile: 'demo' }).profile, 'demo');
  assert.throws(
    () => createAnalyticsRepository({ databasePath, model: loadModel(), profile: 'empty' }),
    /conflicts with the database profile/,
  );
  const reopened = openAndClose({ databasePath });
  assert.equal(reopened.profile, 'demo');
  assert.equal(reopened.dashboard.source.state, 'current');
});

test('a database created before profiles existed is demo data, never an empty install', (t) => {
  const databasePath = createTempDatabasePath(t);
  openAndClose({ databasePath, profile: 'demo' });

  forgetStoredProfile(databasePath);
  assert.equal(openAndClose({ databasePath }).profile, 'demo');

  forgetStoredProfile(databasePath);
  assert.throws(
    () => createAnalyticsRepository({ databasePath, model: loadModel(), profile: 'empty' }),
    /conflicts with the database profile/,
  );
});
