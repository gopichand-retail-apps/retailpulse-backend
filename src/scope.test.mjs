import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { loadModel } from './server.mjs';
import { DEMO_PROFILES, createTempDatabase, startTestServer } from './testkit.mjs';

const OTHER_STORE_IDS = ['store-market', 'store-cedar', 'store-river'];

async function startWithInspector(t) {
  const databasePath = createTempDatabase();
  const server = await startTestServer(t, { databasePath });
  const inspector = new DatabaseSync(databasePath);
  t.after(() => inspector.close());
  return { ...server, inspector };
}

async function json(response) {
  return response.json();
}

test('a one-location manager sees one location in the dashboard and the store list', async (t) => {
  const server = await startTestServer(t);
  const owner = await server.signedIn(DEMO_PROFILES.owner);
  const harbor = await server.signedIn(DEMO_PROFILES.harbor);

  const dashboard = (await json(await harbor.get('/api/v1/dashboard?days=30'))).data;
  const ownerHarbor = (await json(await owner.get('/api/v1/dashboard?days=30&storeId=store-harbor'))).data;
  const stores = (await json(await harbor.get('/api/v1/stores'))).data;

  assert.deepEqual(
    dashboard.stores.map((store) => store.id),
    ['store-harbor'],
  );
  assert.deepEqual(
    stores.map((store) => store.id),
    ['store-harbor'],
  );
  assert.deepEqual(dashboard.metrics, ownerHarbor.metrics);
  assert.deepEqual(dashboard.series, ownerHarbor.series);
  assert.deepEqual(dashboard.categories, ownerHarbor.categories);
  assert.equal(dashboard.source.state, ownerHarbor.source.state);
});

test('a manager who asks for another location gets 404, identical to a location that does not exist', async (t) => {
  const server = await startTestServer(t);
  const harbor = await server.signedIn(DEMO_PROFILES.harbor);
  const missing = await json(await harbor.get('/api/v1/dashboard?storeId=store-nowhere'));

  for (const storeId of OTHER_STORE_IDS) {
    for (const path of [
      `/api/v1/dashboard?storeId=${storeId}`,
      `/api/v1/stores?storeId=${storeId}`,
      `/api/v1/products?storeId=${storeId}`,
      `/api/v1/alerts?storeId=${storeId}`,
      `/api/v1/reports/export?storeId=${storeId}`,
    ]) {
      const response = await harbor.get(path);
      const body = await json(response);
      assert.equal(response.status, 404, path);
      assert.equal(body.error.code, 'STORE_NOT_FOUND', path);
      assert.equal(body.error.message, missing.error.message, path);
      assert.equal(body.data, undefined, path);
    }
    const drilldown = await harbor.get(`/api/v1/stores/${storeId}`);
    assert.equal(drilldown.status, 404, storeId);
    assert.equal((await json(drilldown)).error.code, 'STORE_NOT_FOUND', storeId);
  }
  assert.equal((await harbor.get('/api/v1/stores/store-harbor')).status, 200);
});

test('a two-location manager sees both of their locations and no others', async (t) => {
  const server = await startTestServer(t);
  const manager = await server.signedIn(DEMO_PROFILES.marketRiver);

  const stores = (await json(await manager.get('/api/v1/stores'))).data;
  assert.deepEqual(stores.map((store) => store.id).sort(), ['store-market', 'store-river']);
  assert.equal((await manager.get('/api/v1/dashboard?storeId=store-market')).status, 200);
  assert.equal((await manager.get('/api/v1/dashboard?storeId=store-river')).status, 200);
  assert.equal((await manager.get('/api/v1/dashboard?storeId=store-harbor')).status, 404);
  assert.equal((await manager.get('/api/v1/stores/store-cedar')).status, 404);
});

test('product drilldowns and rankings count only granted locations', async (t) => {
  const server = await startTestServer(t);
  const owner = await server.signedIn(DEMO_PROFILES.owner);
  const harbor = await server.signedIn(DEMO_PROFILES.harbor);

  const scoped = (await json(await harbor.get('/api/v1/products?days=30'))).data;
  const ownerScoped = (await json(await owner.get('/api/v1/products?days=30&storeId=store-harbor'))).data;
  const ownerAll = (await json(await owner.get('/api/v1/products?days=30'))).data;

  const strip = (products) => products.map((product) => ({ ...product, stockOnHand: null }));
  assert.deepEqual(strip(scoped), strip(ownerScoped));
  assert.ok(
    scoped.reduce((sum, item) => sum + item.revenueCents, 0) < ownerAll.reduce((s, i) => s + i.revenueCents, 0),
  );

  const productId = ownerScoped.find((product) => product.revenueCents > 0).id;
  const detail = (await json(await harbor.get(`/api/v1/products/${productId}?days=30`))).data;
  const ownerDetail = (await json(await owner.get(`/api/v1/products/${productId}?days=30&storeId=store-harbor`))).data;
  assert.equal(detail.revenueCents, ownerDetail.revenueCents);
  assert.equal(detail.transactions, ownerDetail.transactions);
});

test('stock is hidden from managers everywhere it appears and cannot be inferred by sorting', async (t) => {
  const server = await startTestServer(t);
  const owner = await server.signedIn(DEMO_PROFILES.owner);
  const manager = await server.signedIn(DEMO_PROFILES.marketRiver);

  const list = (await json(await manager.get('/api/v1/products'))).data;
  const dashboard = (await json(await manager.get('/api/v1/dashboard'))).data;
  const productId = list[0].id;
  const detail = (await json(await manager.get(`/api/v1/products/${productId}`))).data;
  assert.ok(list.length > 0);
  for (const product of [...list, ...dashboard.products, detail]) assert.equal(product.stockOnHand, null);

  const ownerList = (await json(await owner.get('/api/v1/products'))).data;
  assert.ok(ownerList.every((product) => Number.isInteger(product.stockOnHand)));
  const sorted = await manager.get('/api/v1/products?sort=stock');
  assert.equal(sorted.status, 400);
  assert.equal((await json(sorted)).error.code, 'INVALID_SORT');
  assert.equal((await owner.get('/api/v1/products?sort=stock')).status, 200);
});

test('a manager reads alerts computed on their own locations but cannot change any alert', async (t) => {
  const server = await startTestServer(t);
  const owner = await server.signedIn(DEMO_PROFILES.owner);
  const harbor = await server.signedIn(DEMO_PROFILES.harbor);

  const managerAlerts = (await json(await harbor.get('/api/v1/alerts'))).data;
  const ownerHarborAlerts = (await json(await owner.get('/api/v1/alerts?storeId=store-harbor'))).data;
  assert.deepEqual(managerAlerts, ownerHarborAlerts);

  const body = JSON.stringify({ threshold: -5, enabled: false });
  for (const alertId of [managerAlerts[0].id, 'alert-that-does-not-exist']) {
    const response = await harbor.send(`/api/v1/alerts/${alertId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body,
    });
    assert.equal(response.status, 403, alertId);
    assert.equal((await json(response)).error.code, 'FORBIDDEN', alertId);
  }
  const unchanged = (await json(await owner.get('/api/v1/alerts'))).data;
  assert.equal(unchanged[0].enabled, true);
});

test('a manager cannot add sample sales; an owner can', async (t) => {
  const server = await startTestServer(t);
  const owner = await server.signedIn(DEMO_PROFILES.owner);
  const harbor = await server.signedIn(DEMO_PROFILES.harbor);

  const refused = await harbor.send('/api/v1/sales/ingest', {
    method: 'POST',
    headers: { 'Idempotency-Key': 'manager-1' },
  });
  assert.equal(refused.status, 403);
  assert.equal((await json(refused)).error.code, 'FORBIDDEN');
  const accepted = await owner.send('/api/v1/sales/ingest', {
    method: 'POST',
    headers: { 'Idempotency-Key': 'owner-1' },
  });
  assert.equal(accepted.status, 201);
  const replay = await harbor.send('/api/v1/sales/ingest', {
    method: 'POST',
    headers: { 'Idempotency-Key': 'owner-1' },
  });
  assert.equal(replay.status, 403);
});

test('an export holds only granted rows: one location, two locations, all locations', async (t) => {
  const server = await startTestServer(t);
  const model = loadModel();
  const names = Object.fromEntries(model.seed.stores.map((store) => [store.id, store.name]));
  const owner = await server.signedIn(DEMO_PROFILES.owner);
  const harbor = await server.signedIn(DEMO_PROFILES.harbor);
  const pair = await server.signedIn(DEMO_PROFILES.marketRiver);

  async function storeRows(session) {
    const csv = await (await session.get('/api/v1/reports/export?days=30')).text();
    return csv
      .split('\r\n')
      .filter((row) => row.startsWith(`"${model.reports.recordTypes.store}"`))
      .map((row) => row.split('","')[1]);
  }

  assert.deepEqual(await storeRows(harbor), [names['store-harbor']]);
  assert.deepEqual((await storeRows(pair)).sort(), [names['store-market'], names['store-river']].sort());
  assert.equal((await storeRows(owner)).length, model.seed.stores.length);
});

test('the activity feed shows a manager only events whose scope lies inside their grants', async (t) => {
  const server = await startTestServer(t);
  const owner = await server.signedIn(DEMO_PROFILES.owner);
  const harbor = await server.signedIn(DEMO_PROFILES.harbor);
  const pair = await server.signedIn(DEMO_PROFILES.marketRiver);

  await owner.send('/api/v1/sales/ingest', { method: 'POST', headers: { 'Idempotency-Key': 'activity-1' } });
  await owner.send('/api/v1/alerts/alert-revenue-drop', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ threshold: -12, enabled: true }),
  });
  await harbor.get('/api/v1/reports/export');
  await pair.get('/api/v1/reports/export');

  const names = async (session) =>
    (await json(await session.get('/api/v1/activity'))).data.map((event) => event.eventName).sort();
  assert.deepEqual(await names(owner), ['alert.updated', 'report.exported', 'report.exported', 'sales.ingested']);
  assert.deepEqual(await names(harbor), ['report.exported']);
  assert.deepEqual(await names(pair), ['report.exported']);
});

test('every export, alert change and ingest records subject, scope, reporting cutoff and request ID', async (t) => {
  const server = await startWithInspector(t);
  const owner = await server.signedIn(DEMO_PROFILES.owner);
  const pair = await server.signedIn(DEMO_PROFILES.marketRiver);

  const ingest = await owner.send('/api/v1/sales/ingest', {
    method: 'POST',
    headers: { 'Idempotency-Key': 'audit-1' },
  });
  const alert = await owner.send('/api/v1/alerts/alert-revenue-drop', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ threshold: -11, enabled: true }),
  });
  const exported = await pair.get('/api/v1/reports/export?days=30&storeId=store-river');
  const exportedAll = await pair.get('/api/v1/reports/export?days=30');
  const dashboard = (await json(await pair.get('/api/v1/dashboard?days=30'))).data;

  const rows = server.inspector
    .prepare('SELECT event_name, subject_id, scope, reporting_cutoff, request_id FROM activity_events ORDER BY rowid')
    .all();
  const byRequest = (response) => rows.find((row) => row.request_id === response.headers.get('x-request-id'));
  const allStores = ['store-harbor', 'store-market', 'store-cedar', 'store-river'];

  assert.equal(rows.length, 4);
  assert.deepEqual(
    { ...byRequest(ingest), scope: JSON.parse(byRequest(ingest).scope) },
    {
      event_name: 'sales.ingested',
      subject_id: 'owner-demo',
      scope: allStores,
      reporting_cutoff: byRequest(ingest).reporting_cutoff,
      request_id: ingest.headers.get('x-request-id'),
    },
  );
  assert.match(byRequest(ingest).reporting_cutoff, /^\d{4}-\d\d-\d\dT/);
  assert.equal(byRequest(alert).event_name, 'alert.updated');
  assert.equal(byRequest(alert).subject_id, 'owner-demo');
  assert.deepEqual(JSON.parse(byRequest(alert).scope), allStores);
  assert.ok(byRequest(alert).reporting_cutoff);
  assert.equal(byRequest(exported).event_name, 'report.exported');
  assert.equal(byRequest(exported).subject_id, 'manager-market-river');
  assert.deepEqual(JSON.parse(byRequest(exported).scope), ['store-river']);
  assert.deepEqual(JSON.parse(byRequest(exportedAll).scope), ['store-market', 'store-river']);
  assert.equal(byRequest(exportedAll).reporting_cutoff, dashboard.source.cutoffAt);
});

test('a refused request leaves no audit row and no change', async (t) => {
  const server = await startWithInspector(t);
  const harbor = await server.signedIn(DEMO_PROFILES.harbor);

  await harbor.send('/api/v1/sales/ingest', { method: 'POST', headers: { 'Idempotency-Key': 'refused-1' } });
  await harbor.send('/api/v1/alerts/alert-revenue-drop', { method: 'PATCH', body: '{}' });
  await harbor.get('/api/v1/reports/export?storeId=store-cedar');
  await server.call('/api/v1/reports/export');

  assert.equal(server.inspector.prepare('SELECT COUNT(*) AS total FROM activity_events').get().total, 0);
  assert.equal(server.inspector.prepare('SELECT COUNT(*) AS total FROM ingestion_batches').get().total, 0);
});

test('the reporting cutoff and coverage a manager sees come from their locations only', async (t) => {
  const server = await startWithInspector(t);
  const owner = await server.signedIn(DEMO_PROFILES.owner);
  const harbor = await server.signedIn(DEMO_PROFILES.harbor);
  const before = (await json(await harbor.get('/api/v1/dashboard?days=30'))).data.source;

  const lateSale = new Date(Date.now() - 60_000).toISOString();
  server.inspector
    .prepare(
      `INSERT INTO sales_facts (id, receipt_id, store_id, product_id, happened_at, quantity, unit_price_cents, channel)
      SELECT 'late-sale', 'late-receipt', 'store-cedar', id, ?, 1, unit_price_cents, 'store' FROM products LIMIT 1`,
    )
    .run(lateSale);

  const ownerSource = (await json(await owner.get('/api/v1/dashboard?days=30'))).data.source;
  const harborSource = (await json(await harbor.get('/api/v1/dashboard?days=30'))).data.source;
  assert.equal(ownerSource.cutoffAt, lateSale);
  assert.equal(harborSource.cutoffAt, before.cutoffAt);
  assert.notEqual(harborSource.cutoffAt, lateSale);
});

test('a location removed from a profile stops being visible on the next request', async (t) => {
  const server = await startWithInspector(t);
  const pair = await server.signedIn(DEMO_PROFILES.marketRiver);
  assert.equal((await pair.get('/api/v1/dashboard?storeId=store-river')).status, 200);

  server.inspector
    .prepare("DELETE FROM profile_store_grants WHERE profile_id = ? AND store_id = 'store-river'")
    .run(DEMO_PROFILES.marketRiver);

  assert.equal((await pair.get('/api/v1/dashboard?storeId=store-river')).status, 404);
  const me = (await json(await pair.get('/api/v1/me'))).data;
  assert.deepEqual(me.subject.storeIds, ['store-market']);
});

test('a profile that loses every grant is refused rather than treated as unrestricted', async (t) => {
  const server = await startWithInspector(t);
  const harbor = await server.signedIn(DEMO_PROFILES.harbor);

  server.inspector.prepare('DELETE FROM profile_store_grants WHERE profile_id = ?').run(DEMO_PROFILES.harbor);

  const response = await harbor.get('/api/v1/dashboard');
  assert.equal(response.status, 403);
  assert.equal((await json(response)).error.code, 'FORBIDDEN');
});
