import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  DAY_MS,
  addDays,
  aggregateSales,
  calculateAlertValue,
  createRange,
  formatDay,
  groupBy,
  groupByDay,
  groupedMetric,
  isAlertTriggered,
  mapPerformance,
} from './analytics.metrics.mjs';
import { createAccessRepository } from './access.repository.mjs';
import { ingestSampleSales } from './analytics.ingest.mjs';
import { createSchema } from './analytics.schema.mjs';
import {
  getLatestSaleAt,
  getProductConditions,
  getSalesRows,
  getSourceActivity,
  requireScope,
  storeScopeClause,
} from './analytics.query.mjs';
import { seedSales } from './analytics.seed.mjs';
import { seedDemoProfiles } from './profile-admin.mjs';
import { runInTransaction as executeTransaction } from './transactions.mjs';
import { SOURCE_STATES, buildSource, establishProfile } from './analytics.source.mjs';

function assertAudit(audit) {
  const isValid =
    typeof audit?.subjectId === 'string' &&
    audit.subjectId !== '' &&
    Array.isArray(audit.scope) &&
    typeof audit.requestId === 'string';
  if (!isValid) throw new Error('Every change and export needs an audit record: subject, scope and request ID.');
}

export function createAnalyticsRepository({ databasePath, model, profile: requestedProfile, demoPassphrase }) {
  const database = new DatabaseSync(databasePath);
  createSchema(database);
  const profile = establishProfile(database, requestedProfile);
  const access = createAccessRepository(database);

  const insertStore = database.prepare(`
    INSERT OR IGNORE INTO stores
      (id, name, city, region, format, square_feet, display_order)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const insertProduct = database.prepare(`
    INSERT OR IGNORE INTO products
      (id, sku, name, category, unit_price_cents, unit_cost_cents, stock_on_hand, display_order)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertAlert = database.prepare(`
    INSERT OR IGNORE INTO alert_rules
      (id, title, description, metric_key, operator, threshold, unit, severity, enabled, display_order)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  executeTransaction(database, () => {
    for (const store of model.seed.stores) {
      insertStore.run(
        store.id,
        store.name,
        store.city,
        store.region,
        store.format,
        store.squareFeet,
        store.displayOrder,
      );
    }
    for (const product of model.seed.products) {
      insertProduct.run(
        product.id,
        product.sku,
        product.name,
        product.category,
        product.unitPriceCents,
        product.unitCostCents,
        profile === 'demo' ? product.stockOnHand : 0,
        product.displayOrder,
      );
    }
    for (const alert of model.seed.alerts) {
      insertAlert.run(
        alert.id,
        alert.title,
        alert.description,
        alert.metricKey,
        alert.operator,
        alert.threshold,
        alert.unit,
        alert.severity,
        Number(alert.enabled),
        alert.displayOrder,
      );
    }
    database
      .prepare('INSERT OR IGNORE INTO app_settings (key, value) VALUES (?, ?)')
      .run('seed_version', String(model.seed.version));
    if (profile === 'demo') seedSales(database, model, new Date());
  });
  if (profile === 'demo' && demoPassphrase) {
    seedDemoProfiles({ access, knownStoreIds: getStoreIds(), passphrase: demoPassphrase });
  }

  function getMetrics(filters, range) {
    return aggregateSales(getSalesRows(database, filters, range));
  }

  function getGroupedPerformance(key, filters, currentRange, previousRange) {
    const current = groupBy(getSalesRows(database, filters, currentRange), key);
    const previous = groupBy(getSalesRows(database, filters, previousRange), key);
    return { current, previous };
  }

  function getProducts(filters, ranges, sortBy = 'revenue') {
    const products = database
      .prepare(
        `SELECT id, sku, name, category, unit_price_cents AS unitPriceCents,
          unit_cost_cents AS unitCostCents, stock_on_hand AS stockOnHand, display_order AS displayOrder
        FROM products
        ${filters.category ? 'WHERE category = ?' : ''}
        ORDER BY display_order`,
      )
      .all(...(filters.category ? [filters.category] : []));
    const { current, previous } = getGroupedPerformance('productId', filters, ranges.current, ranges.previous);
    const productsWithPerformance = products.map((product) => ({
      ...withStockVisibility(product, filters.access),
      ...mapPerformance(groupedMetric(current, product.id), groupedMetric(previous, product.id)),
    }));
    const sorters = {
      revenue: (left, right) => right.revenueCents - left.revenueCents,
      units: (left, right) => right.unitsSold - left.unitsSold,
      name: (left, right) => left.name.localeCompare(right.name),
      stock: (left, right) => left.stockOnHand - right.stockOnHand,
    };
    return productsWithPerformance.sort(sorters[sortBy] ?? sorters.revenue);
  }

  /** Stock is one global snapshot, not per location, so a scope without stock visibility gets none. */
  function withStockVisibility(product, scope) {
    return requireScope(scope).stockVisible ? product : { ...product, stockOnHand: null };
  }

  function getStorePerformance(filters, ranges) {
    const conditions = [];
    const values = [];
    const scope = storeScopeClause(filters.access, 'id');
    if (scope) {
      conditions.push(scope.sql);
      values.push(...scope.values);
    }
    if (filters.storeId) {
      conditions.push('id = ?');
      values.push(filters.storeId);
    }
    const stores = database
      .prepare(
        `SELECT id, name, city, region, format, square_feet AS squareFeet
        FROM stores ${conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''} ORDER BY display_order`,
      )
      .all(...values);
    const groups = getGroupedPerformance('groupId', filters, ranges.current, ranges.previous);
    return stores.map((store) => ({
      ...store,
      ...mapPerformance(groupedMetric(groups.current, store.id), groupedMetric(groups.previous, store.id)),
    }));
  }

  function getSeries(filters, ranges, days) {
    const current = groupByDay(getSalesRows(database, filters, ranges.current));
    const previous = groupByDay(getSalesRows(database, filters, ranges.previous));
    return Array.from({ length: days }, (_, index) => {
      const currentDay = addDays(new Date(ranges.current.start), index);
      const previousDay = addDays(new Date(ranges.previous.start), index);
      return {
        date: formatDay(currentDay),
        revenueCents: current.get(formatDay(currentDay))?.revenueCents ?? 0,
        previousRevenueCents: previous.get(formatDay(previousDay))?.revenueCents ?? 0,
        transactions: current.get(formatDay(currentDay))?.transactions ?? 0,
      };
    });
  }

  function getCategoryPerformance(filters, range) {
    const rows = getSalesRows(database, filters, range);
    const grouped = new Map();
    for (const row of rows) {
      const category = grouped.get(row.category) ?? { revenueCents: 0, unitsSold: 0 };
      category.revenueCents += row.quantity * row.unitPriceCents;
      category.unitsSold += row.quantity;
      grouped.set(row.category, category);
    }
    return [...grouped.entries()].map(([id, metrics]) => ({ id, ...metrics }));
  }

  function getSource(filters, now, current) {
    return buildSource({
      profile,
      activity: getSourceActivity(database, { filters, range: current, now }),
      days: filters.days,
      now,
      staleAfterHours: model.source.staleAfterHours,
    });
  }

  function getDashboard(filters, today = new Date()) {
    const current = createRange(filters.days, today);
    const previous = createRange(filters.days, new Date(new Date(current.start).getTime() - DAY_MS));
    const ranges = { current, previous };
    const metrics = mapPerformance(getMetrics(filters, current), getMetrics(filters, previous));
    return {
      period: { days: filters.days, from: formatDay(new Date(current.start)), to: formatDay(today) },
      source: getSource(filters, today, current),
      metrics,
      series: getSeries(filters, ranges, filters.days),
      stores: getStorePerformance(filters, ranges),
      products: getProducts(filters, ranges).slice(0, 6),
      categories: getCategoryPerformance(filters, current),
    };
  }
  function getProductBreakdown(productId, filters, range) {
    const conditions = getProductConditions(filters, range);
    const rows = database
      .prepare(
        `SELECT s.store_id AS storeId, SUM(s.quantity * s.unit_price_cents) AS revenueCents,
          SUM(s.quantity) AS unitsSold, COUNT(DISTINCT s.receipt_id) AS transactions
        FROM sales_facts s
        JOIN products p ON p.id = s.product_id
        WHERE ${conditions.sql} AND s.product_id = ?
        GROUP BY s.store_id`,
      )
      .all(...conditions.values, productId);
    return rows;
  }

  function getStore(id) {
    return (
      database
        .prepare(
          `SELECT id, name, city, region, format, square_feet AS squareFeet
        FROM stores WHERE id = ?`,
        )
        .get(id) ?? null
    );
  }

  function getProduct(id, scope) {
    requireScope(scope);
    const product = database
      .prepare(
        `SELECT id, sku, name, category, unit_price_cents AS unitPriceCents,
          unit_cost_cents AS unitCostCents, stock_on_hand AS stockOnHand
        FROM products WHERE id = ?`,
      )
      .get(id);
    return product ? withStockVisibility(product, scope) : null;
  }

  function getStoreIds() {
    return database
      .prepare('SELECT id FROM stores ORDER BY display_order')
      .all()
      .map((row) => row.id);
  }

  function getAlerts(filters, now = new Date()) {
    const { metrics, source } = getDashboard(filters, now);
    const hasInput = source.state !== SOURCE_STATES.awaitingFirstSale;
    return database
      .prepare(
        `SELECT id, title, description, metric_key AS metricKey, operator, threshold,
          unit, severity, enabled FROM alert_rules ORDER BY display_order`,
      )
      .all()
      .map((alert) => {
        const value = calculateAlertValue(alert.metricKey, metrics);
        return {
          ...alert,
          enabled: Boolean(alert.enabled),
          value,
          triggered: hasInput && isAlertTriggered(alert.operator, value, alert.threshold),
        };
      });
  }

  function updateAlert(id, changes, audit) {
    assertAudit(audit);
    const now = new Date();
    return executeTransaction(database, () => {
      const result = database
        .prepare('UPDATE alert_rules SET threshold = ?, enabled = ? WHERE id = ?')
        .run(changes.threshold, Number(changes.enabled), id);
      if (result.changes > 0) recordAudit({ eventName: 'alert.updated', now, audit });
      return result.changes > 0;
    });
  }

  /**
   * One audit row per export, alert change and ingest: who (subject), what they could see (scope, as store IDs),
   * the reporting cutoff behind it, and the request ID. The same row feeds the activity list, filtered by scope.
   */
  function recordAudit({ eventName, now, audit, reportingCutoff }) {
    const cutoff =
      reportingCutoff === undefined
        ? getLatestSaleAt(database, { access: { storeIds: audit.scope }, now })
        : reportingCutoff;
    database
      .prepare(
        `INSERT INTO activity_events (id, event_name, occurred_at, subject_id, scope, reporting_cutoff, request_id)
        VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        randomUUID(),
        eventName,
        now.toISOString(),
        audit.subjectId,
        JSON.stringify(audit.scope),
        cutoff,
        audit.requestId,
      );
  }

  function recordExport({ audit, reportingCutoff }) {
    assertAudit(audit);
    recordAudit({ eventName: 'report.exported', now: new Date(), audit, reportingCutoff });
  }

  function ingestSales(idempotencyKey, audit, now = new Date()) {
    assertAudit(audit);
    return ingestSampleSales({
      database,
      model,
      idempotencyKey,
      now,
      recordAuditEvent: () => recordAudit({ eventName: 'sales.ingested', now, audit }),
    });
  }

  /** An event is visible when everything it touched lies inside the caller's locations; old events have no scope. */
  function getActivity(limit, scope) {
    const { storeIds } = requireScope(scope);
    if (storeIds === null) {
      return database
        .prepare(
          `SELECT event_name AS eventName, occurred_at AS occurredAt
          FROM activity_events ORDER BY occurred_at DESC LIMIT ?`,
        )
        .all(limit);
    }
    return database
      .prepare(
        `SELECT event_name AS eventName, occurred_at AS occurredAt FROM activity_events
        WHERE scope IS NOT NULL AND json_array_length(scope) > 0
          AND NOT EXISTS (
            SELECT 1 FROM json_each(activity_events.scope) WHERE value NOT IN (SELECT value FROM json_each(?))
          )
        ORDER BY occurred_at DESC LIMIT ?`,
      )
      .all(JSON.stringify(storeIds), limit);
  }

  function close() {
    database.close();
  }

  return {
    access,
    close,
    getActivity,
    getAlerts,
    getDashboard,
    getProduct,
    getProductBreakdown,
    getProducts,
    getProfile: () => profile,
    getStore,
    getStoreIds,
    getStorePerformance,
    ingestSales,
    recordExport,
    updateAlert,
  };
}
