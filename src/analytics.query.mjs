/**
 * Every read is built from a data scope: `{ storeIds, stockVisible }`. `storeIds: null` means every location;
 * a list limits the read to those locations (an empty list matches nothing). A read without a scope is a
 * programming error and throws, so a forgotten scope can never widen access.
 */
export const UNRESTRICTED_SCOPE = Object.freeze({ storeIds: null, stockVisible: true });

export function requireScope(access) {
  if (access === undefined || access === null || !('storeIds' in access)) {
    throw new Error('A data scope is required for every read.');
  }
  return access;
}

export function isStoreInScope(access, storeId) {
  const { storeIds } = requireScope(access);
  return storeIds === null || storeIds.includes(storeId);
}

/** SQL for "store column is inside the scope"; `null` when the scope is unrestricted. */
export function storeScopeClause(access, column) {
  const { storeIds } = requireScope(access);
  if (storeIds === null) return null;
  if (storeIds.length === 0) return { sql: '1 = 0', values: [] };
  return { sql: `${column} IN (${storeIds.map(() => '?').join(', ')})`, values: [...storeIds] };
}

function getConditions(filters, range) {
  const conditions = ['s.happened_at >= ?', 's.happened_at < ?'];
  const values = [range.start, range.end];
  const scope = storeScopeClause(filters.access, 's.store_id');
  if (scope) {
    conditions.push(scope.sql);
    values.push(...scope.values);
  }
  if (filters.storeId) {
    conditions.push('s.store_id = ?');
    values.push(filters.storeId);
  }
  if (filters.category) {
    conditions.push('p.category = ?');
    values.push(filters.category);
  }
  return { sql: conditions.join(' AND '), values };
}

export function getSalesRows(database, filters, range) {
  const conditions = getConditions(filters, range);
  return database
    .prepare(
      `SELECT s.store_id AS groupId, s.product_id AS productId, s.happened_at AS happenedAt,
        s.receipt_id AS receiptId, s.quantity, s.unit_price_cents AS unitPriceCents,
        p.unit_cost_cents AS unitCostCents, p.category
      FROM sales_facts s
      JOIN products p ON p.id = s.product_id
      WHERE ${conditions.sql}`,
    )
    .all(...conditions.values);
}

/**
 * Committed-sale activity behind the source summary, limited to the caller's locations. The cutoff is the
 * latest sale at or before `now`; coverage counts days with any sale in the period, whatever store or category
 * filter is applied.
 */
export function getSourceActivity(database, { filters, range, now }) {
  const scope = getConditions(filters, range);
  const locations = storeScopeClause(filters.access, 'store_id');
  const where = locations ? `WHERE ${locations.sql}` : '';
  const totals = database
    .prepare(
      `SELECT COUNT(*) AS totalSales, MAX(CASE WHEN happened_at <= ? THEN happened_at END) AS lastSaleAt
      FROM sales_facts ${where}`,
    )
    .get(now.toISOString(), ...(locations?.values ?? []));
  const inScope = database
    .prepare(
      `SELECT COUNT(*) AS scopeSales
      FROM sales_facts s JOIN products p ON p.id = s.product_id
      WHERE ${scope.sql}`,
    )
    .get(...scope.values);
  const covered = database
    .prepare(
      `SELECT COUNT(DISTINCT substr(happened_at, 1, 10)) AS daysWithSales
      FROM sales_facts WHERE happened_at >= ? AND happened_at < ? ${locations ? `AND ${locations.sql}` : ''}`,
    )
    .get(range.start, range.end, ...(locations?.values ?? []));
  return {
    totalSales: Number(totals.totalSales),
    lastSaleAt: totals.lastSaleAt ?? null,
    scopeSales: Number(inScope.scopeSales),
    daysWithSales: Number(covered.daysWithSales),
  };
}

/** The latest committed sale at or before `now` inside the scope, or null when there is none. */
export function getLatestSaleAt(database, { access, now }) {
  const locations = storeScopeClause(access, 'store_id');
  const row = database
    .prepare(
      `SELECT MAX(happened_at) AS latest FROM sales_facts WHERE happened_at <= ? ${locations ? `AND ${locations.sql}` : ''}`,
    )
    .get(now.toISOString(), ...(locations?.values ?? []));
  return row.latest ?? null;
}

export function getProductConditions(filters, range) {
  return getConditions({ ...filters, category: undefined }, range);
}
