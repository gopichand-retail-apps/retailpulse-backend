import { formatDay } from './analytics.metrics.mjs';
import { runInTransaction } from './transactions.mjs';

/**
 * Adds one synthetic batch of sample sales (demo profile only). The idempotency key makes a repeat a replay: the
 * first result is returned and nothing is written again. The batch and its audit row commit together or not at all.
 */
export function ingestSampleSales({ database, model, idempotencyKey, now, recordAuditEvent }) {
  const existing = database
    .prepare(
      `SELECT batch_number AS batchNumber, imported_at AS importedAt, records_added AS recordsAdded
      FROM ingestion_batches WHERE idempotency_key = ?`,
    )
    .get(idempotencyKey);
  if (existing) return { ...existing, replayed: true };

  const batchNumber = Number(
    database.prepare('SELECT COALESCE(MAX(batch_number), 0) + 1 AS nextBatch FROM ingestion_batches').get().nextBatch,
  );
  const importedAt = now.toISOString();
  const day = new Date(now);
  day.setUTCHours(0, 0, 0, 0);
  const dateKey = formatDay(day);
  const products = new Map(model.seed.products.map((product) => [product.id, product]));
  const insertSale = database.prepare(`
    INSERT INTO sales_facts
      (id, receipt_id, store_id, product_id, happened_at, quantity, unit_price_cents, channel)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  let recordsAdded = 0;
  runInTransaction(database, () => {
    model.seed.patterns.forEach((pattern, index) => {
      const product = products.get(pattern.productId);
      if (!product) throw new Error('Configured sales pattern references an unknown product.');
      const happenedAt = new Date(day);
      happenedAt.setUTCHours(pattern.hour, index % 60, 0, 0);
      const result = insertSale.run(
        `ingest-${batchNumber}-${index}`,
        `ingest-${dateKey}-${batchNumber}-${index}`,
        pattern.storeId,
        pattern.productId,
        happenedAt.toISOString(),
        pattern.units,
        product.unitPriceCents,
        pattern.channel,
      );
      recordsAdded += Number(result.changes);
    });
    database
      .prepare(
        `INSERT INTO ingestion_batches (idempotency_key, batch_number, imported_at, records_added)
        VALUES (?, ?, ?, ?)`,
      )
      .run(idempotencyKey, batchNumber, importedAt, recordsAdded);
    recordAuditEvent();
  });
  return { batchNumber, importedAt, recordsAdded, replayed: false };
}
