import { ensureAccessSchema } from './access.repository.mjs';

/** Creates every table the API needs. Safe to run on each startup and on files created by older releases. */
export function createSchema(database) {
  database.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS stores (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      city TEXT NOT NULL,
      region TEXT NOT NULL,
      format TEXT NOT NULL,
      square_feet INTEGER NOT NULL CHECK (square_feet > 0),
      display_order INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS products (
      id TEXT PRIMARY KEY,
      sku TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents >= 0),
      unit_cost_cents INTEGER NOT NULL CHECK (unit_cost_cents >= 0),
      stock_on_hand INTEGER NOT NULL CHECK (stock_on_hand >= 0),
      display_order INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS alert_rules (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      metric_key TEXT NOT NULL,
      operator TEXT NOT NULL,
      threshold REAL NOT NULL,
      unit TEXT NOT NULL,
      severity TEXT NOT NULL,
      enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
      display_order INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sales_facts (
      id TEXT PRIMARY KEY,
      receipt_id TEXT NOT NULL,
      store_id TEXT NOT NULL REFERENCES stores(id),
      product_id TEXT NOT NULL REFERENCES products(id),
      happened_at TEXT NOT NULL,
      quantity INTEGER NOT NULL CHECK (quantity > 0),
      unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents >= 0),
      channel TEXT NOT NULL,
      UNIQUE (receipt_id, product_id)
    );
    CREATE INDEX IF NOT EXISTS sales_facts_time_idx ON sales_facts(happened_at);
    CREATE INDEX IF NOT EXISTS sales_facts_store_time_idx ON sales_facts(store_id, happened_at);
    CREATE INDEX IF NOT EXISTS sales_facts_product_time_idx ON sales_facts(product_id, happened_at);
    CREATE TABLE IF NOT EXISTS ingestion_batches (
      idempotency_key TEXT PRIMARY KEY,
      batch_number INTEGER NOT NULL,
      imported_at TEXT NOT NULL,
      records_added INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS activity_events (
      id TEXT PRIMARY KEY,
      event_name TEXT NOT NULL,
      occurred_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS activity_events_time_idx ON activity_events(occurred_at);
  `);
  ensureAccessSchema(database);
}
