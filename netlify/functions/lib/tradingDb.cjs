// tradingDb.cjs
// Shared library for the Postgres-backed trading endpoints:
//   db-orders.cjs, db-bot-activity.cjs, db-pnl.cjs
//
// Responsibilities:
//   - Neon client bootstrap from NETLIFY_DATABASE_URL (set by `netlify db init`)
//   - Schema creation (idempotent, memoized per lambda instance)
//   - Field normalizers that accept BOTH engine-blob and raw RH API spellings
//     (order_id/id, order_type/type, limit_price/price, BUY/buy, strike/strike_price…)
//   - The response envelope shared by every db-* endpoint (see `envelope`)
//   - An in-memory client (TRADING_DB_MEMORY=1) for local endpoint testing and jest

'use strict';

const { CORS, json, checkWriteAuth } = require('./http.cjs');

// States that count as "open" — everything else is historical
const OPEN_STATES = new Set(['queued', 'unconfirmed', 'confirmed', 'pending', 'partially_filled', 'new']);

/**
 * Placement stubs: rows written by external tools (e.g. trailing-stop
 * placements via the Robinhood MCP) that carry a client-generated id and no
 * lifecycle state. RH never confirms them under that id, so they are neither
 * open nor historical — bucket them separately instead of rendering
 * "0 @ $0.00" entries in the order book.
 */
function isUntrackedOrder(order) {
  return order.state == null;
}

// ── Client bootstrap ──────────────────────────────────────────────────────────

let testClient   = null;
let memoryClient = null;
let neonClient   = null;
let schemaReady  = null;
let activeSource = 'db';

/** Neon endpoints use the serverless HTTP driver; anything else (e.g. a
 *  Render Postgres) is plain Postgres over TCP via node-postgres. */
function isNeonUrl(url) {
  try { return new URL(url).hostname.endsWith('.neon.tech'); } catch { return false; }
}

function createUrlClient(url) {
  if (isNeonUrl(url)) {
    const { neon } = require('@neondatabase/serverless');
    const sql = neon(url);
    return { query: (text, params = []) => sql.query(text, params) };
  }
  const { Pool } = require('pg');
  const host = (() => { try { return new URL(url).hostname; } catch { return ''; } })();
  const isLocal = host === 'localhost' || host === '127.0.0.1';
  const pool = new Pool({
    connectionString: url,
    max: 2,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 8_000,
    ssl: isLocal ? undefined : { rejectUnauthorized: false },
  });
  return { query: async (text, params = []) => (await pool.query(text, params)).rows };
}

/**
 * Returns a `{ query(text, params) → Promise<rows> }` client, or null if no
 * DB is configured. A real database URL always wins over TRADING_DB_MEMORY,
 * so a site deployed in memory mode self-heals once a database is attached.
 * NETLIFY_DATABASE_URL comes from the Neon extension flow / manual setup;
 * NETLIFY_DB_URL is set by the newer built-in Netlify Database platform.
 */
function getDb() {
  if (testClient) { activeSource = 'db'; return testClient; }
  const url = process.env.NETLIFY_DATABASE_URL
    || process.env.NETLIFY_DATABASE_URL_UNPOOLED
    || process.env.NETLIFY_DB_URL
    || process.env.DATABASE_URL;
  if (url) {
    if (!neonClient) neonClient = createUrlClient(url);
    activeSource = 'db';
    return neonClient;
  }
  if (process.env.TRADING_DB_MEMORY === '1') {
    if (!memoryClient) memoryClient = createMemoryClient();
    activeSource = 'memory';
    return memoryClient;
  }
  return null;
}

function __setTestClient(client) {
  testClient  = client;
  schemaReady = null;
}

function __resetForTests() {
  testClient   = null;
  memoryClient = null;
  neonClient   = null;
  schemaReady  = null;
  activeSource = 'db';
}

// ── Schema ────────────────────────────────────────────────────────────────────

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS stock_orders (
     order_id        TEXT PRIMARY KEY,
     symbol          TEXT,
     side            TEXT,
     order_type      TEXT,
     trigger_type    TEXT,
     state           TEXT,
     quantity        DOUBLE PRECISION,
     limit_price     DOUBLE PRECISION,
     stop_price      DOUBLE PRECISION,
     filled_quantity DOUBLE PRECISION,
     average_price   DOUBLE PRECISION,
     created_at      TIMESTAMPTZ,
     updated_at      TIMESTAMPTZ,
     raw             JSONB,
     ingested_at     TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS stock_orders_created_at_idx ON stock_orders (created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS stock_orders_state_idx ON stock_orders (state)`,
  `CREATE TABLE IF NOT EXISTS option_orders (
     order_id          TEXT PRIMARY KEY,
     chain_symbol      TEXT,
     direction         TEXT,
     state             TEXT,
     quantity          DOUBLE PRECISION,
     price             DOUBLE PRECISION,
     processed_premium DOUBLE PRECISION,
     order_type        TEXT,
     opening_strategy  TEXT,
     legs              JSONB,
     created_at        TIMESTAMPTZ,
     updated_at        TIMESTAMPTZ,
     raw               JSONB,
     ingested_at       TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS option_orders_created_at_idx ON option_orders (created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS option_orders_state_idx ON option_orders (state)`,
  `CREATE TABLE IF NOT EXISTS bot_activity (
     id         BIGSERIAL PRIMARY KEY,
     event_id   TEXT UNIQUE,
     order_id   TEXT,
     event_type TEXT NOT NULL,
     status     TEXT NOT NULL,
     symbol     TEXT,
     quantity   DOUBLE PRECISION,
     price      DOUBLE PRECISION,
     total      DOUBLE PRECISION,
     message    TEXT,
     details    TEXT,
     dry_run    BOOLEAN NOT NULL DEFAULT false,
     metadata   JSONB,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  // Upgrade path for tables created before order_id existed
  `ALTER TABLE bot_activity ADD COLUMN IF NOT EXISTS order_id TEXT`,
  `CREATE INDEX IF NOT EXISTS bot_activity_created_at_idx ON bot_activity (created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS bot_activity_order_id_idx ON bot_activity (order_id)`,
  `CREATE TABLE IF NOT EXISTS market_cache (
     cache_key  TEXT PRIMARY KEY,
     endpoint   TEXT NOT NULL,
     payload    JSONB NOT NULL,
     fetched_at TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  // Current holdings. Unlike orders these are a *set*, not an append-only
  // log: db-positions replaces the whole book each sync so a closed name
  // disappears rather than lingering. profit_loss_pct is stored as a
  // fraction (0.05 = +5%) and converted on read.
  `CREATE TABLE IF NOT EXISTS positions (
     symbol          TEXT PRIMARY KEY,
     quantity        DOUBLE PRECISION,
     avg_buy_price   DOUBLE PRECISION,
     current_price   DOUBLE PRECISION,
     equity          DOUBLE PRECISION,
     profit_loss     DOUBLE PRECISION,
     profit_loss_pct DOUBLE PRECISION,
     asset_type      TEXT,
     raw             JSONB,
     ingested_at     TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE IF NOT EXISTS option_positions (
     position_key     TEXT PRIMARY KEY,
     chain_symbol     TEXT,
     expiration       TEXT,
     strike           DOUBLE PRECISION,
     option_type      TEXT,
     position_type    TEXT,
     quantity         DOUBLE PRECISION,
     avg_price        DOUBLE PRECISION,
     mark_price       DOUBLE PRECISION,
     current_value    DOUBLE PRECISION,
     profit_loss      DOUBLE PRECISION,
     profit_loss_pct  DOUBLE PRECISION,
     dte              INTEGER,
     multiplier       DOUBLE PRECISION,
     cost_basis       DOUBLE PRECISION,
     underlying_price DOUBLE PRECISION,
     greeks           JSONB,
     raw              JSONB,
     ingested_at      TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS option_positions_chain_idx ON option_positions (chain_symbol)`,
  // Single-row account summary that accompanies the position book.
  `CREATE TABLE IF NOT EXISTS account_snapshot (
     account_id      TEXT PRIMARY KEY,
     equity          DOUBLE PRECISION,
     cash            DOUBLE PRECISION,
     buying_power    DOUBLE PRECISION,
     portfolio_value DOUBLE PRECISION,
     raw             JSONB,
     ingested_at     TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
];

async function ensureSchema(db) {
  if (!schemaReady) {
    schemaReady = (async () => {
      for (const stmt of SCHEMA_STATEMENTS) await db.query(stmt);
    })().catch(err => { schemaReady = null; throw err; });
  }
  return schemaReady;
}

// ── Value coercion ────────────────────────────────────────────────────────────

function toNum(v) {
  if (v == null || v === '') return null;
  const n = typeof v === 'number' ? v : parseFloat(v);
  return Number.isNaN(n) ? null : n;
}

/** Naive engine-blob timestamps are UTC without a Z — append it before parsing. */
function toIso(ts) {
  if (!ts) return null;
  if (ts instanceof Date) return Number.isNaN(ts.getTime()) ? null : ts.toISOString();
  let s = String(ts);
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(s) && !/(Z|[+-]\d{2}:?\d{2})$/.test(s)) s += 'Z';
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function safeParse(v, fallback) {
  if (v == null) return fallback;
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch { return fallback; }
}

function r2(n) { return Math.round(n * 100) / 100; }

// ── Normalizers (accept engine-blob AND raw RH API spellings) ─────────────────

/** True when the payload looks like an option order rather than a stock order. */
function isOptionOrder(o) {
  return Boolean(
    (Array.isArray(o.legs) && o.legs.length) ||
    o.chain_symbol ||
    o.direction ||
    o.processed_premium != null ||
    o.opening_strategy
  );
}

function normalizeStockOrder(o) {
  const orderId = o.order_id || o.id;
  if (!orderId) return null;
  const stopPrice = toNum(o.stop_price);
  return {
    order_id:        String(orderId),
    symbol:          o.symbol || null,
    side:            (o.side || '').toUpperCase() || null,
    order_type:      o.order_type || o.type || null,
    // A stop price makes it a stop-triggered order even when the writer
    // (e.g. a trailing-stop placement) omits the trigger field
    trigger:         o.trigger || (stopPrice != null ? 'stop' : null),
    state:           o.state || null,
    quantity:        toNum(o.quantity) ?? 0,
    limit_price:     toNum(o.limit_price ?? o.price) ?? 0,
    stop_price:      stopPrice,
    // null (not 0) when absent — P&L math falls back to quantity via ??
    filled_quantity: toNum(o.filled_quantity ?? o.cumulative_quantity),
    average_price:   toNum(o.average_price),
    // Placement stubs sometimes carry only updated_at — better than sorting as null
    created_at:      toIso(o.created_at) ?? toIso(o.updated_at),
    updated_at:      toIso(o.updated_at),
  };
}

function normalizeOptionOrder(o) {
  const orderId = o.order_id || o.id;
  if (!orderId) return null;
  const rawLegs = Array.isArray(o.legs) ? o.legs : [];
  const legs = rawLegs.map(leg => ({
    chain_symbol:    leg.chain_symbol || o.chain_symbol || null,
    strike_price:    leg.strike_price ?? leg.strike ?? null,
    expiration_date: leg.expiration_date ?? leg.expiration ?? null,
    option_type:     leg.option_type || null,
    side:            (leg.side || '').toUpperCase() || null,
    position_effect: leg.position_effect || null,
  }));
  return {
    order_id:          String(orderId),
    chain_symbol:      o.chain_symbol || legs[0]?.chain_symbol || null,
    direction:         (o.direction || '').toLowerCase() || null,
    state:             o.state || null,
    quantity:          toNum(o.quantity) ?? 0,
    price:             toNum(o.price) ?? 0,
    processed_premium: toNum(o.processed_premium),
    order_type:        o.order_type || o.type || null,
    opening_strategy:  o.opening_strategy || null,
    legs,
    created_at:        toIso(o.created_at) ?? toIso(o.updated_at),
    updated_at:        toIso(o.updated_at),
  };
}

function normalizeBotEvent(e) {
  const quantity = toNum(e.quantity);
  const price    = toNum(e.price);
  const orderId  = e.order_id != null ? String(e.order_id) : (e.orderId != null ? String(e.orderId) : null);
  const status   = e.status || 'unknown';
  // De-dup key precedence: explicit event_id/id wins; otherwise derive one
  // from the RH order id + status so writers can pass order_id straight
  // through and lifecycle events (submitted/filled/…) dedupe on retries.
  const explicitId = e.event_id != null ? String(e.event_id) : (e.id != null ? String(e.id) : null);
  return {
    event_id:   explicitId ?? (orderId ? `${orderId}:${status}` : null),
    order_id:   orderId,
    event_type: e.event_type || e.type || 'UNKNOWN',
    status,
    symbol:     e.symbol || null,
    quantity,
    price,
    total:      toNum(e.total) ?? (quantity != null && price != null ? r2(quantity * price) : null),
    message:    e.message || null,
    details:    e.details || null,
    dry_run:    Boolean(e.dry_run ?? e.dryRun ?? false),
    metadata:   e.metadata ?? null,
    created_at: toIso(e.created_at || e.timestamp) || new Date().toISOString(),
  };
}

/**
 * Normalize a stock position from either spelling:
 *   engine broker shape — qty / avg_entry / market_value / unrealized_pl(_pct)
 *   snapshot shape      — quantity / avg_buy_price / equity / profit_loss(_pct)
 * `unrealized_pl_pct` is a fraction; `profit_loss_pct` is already a percent.
 */
function normalizePosition(p) {
  const symbol = (p.symbol || '').toUpperCase();
  if (!symbol) return null;

  const quantity = toNum(p.quantity ?? p.qty) ?? 0;
  const avgBuy   = toNum(p.avg_buy_price ?? p.avg_entry);
  const equity   = toNum(p.equity ?? p.market_value);
  // current_price is often absent upstream — derive it from the book value.
  const current  = toNum(p.current_price)
                ?? (equity != null && quantity ? equity / quantity : null);

  let pct = toNum(p.unrealized_pl_pct);
  if (pct == null) {
    const asPercent = toNum(p.profit_loss_pct);
    pct = asPercent == null ? null : asPercent / 100;
  }

  return {
    symbol,
    quantity,
    avg_buy_price:   avgBuy,
    current_price:   current,
    equity,
    profit_loss:     toNum(p.profit_loss ?? p.unrealized_pl),
    profit_loss_pct: pct,
    asset_type:      p.asset_type || 'equity',
  };
}

/** Stable identity for an option leg: CHAIN:EXPIRATION:STRIKE:TYPE. */
function optionPositionKey(o) {
  const chain  = (o.chain_symbol || o.symbol || '').toUpperCase();
  const strike = toNum(o.strike);
  const type   = (o.option_type || '').toLowerCase();
  if (!chain || strike == null || !o.expiration) return null;
  return `${chain}:${o.expiration}:${strike}:${type}`;
}

function normalizeOptionPosition(o) {
  const position_key = optionPositionKey(o);
  if (!position_key) return null;

  let pct = toNum(o.unrealized_pl_pct);
  if (pct == null) {
    const asPercent = toNum(o.profit_loss_pct);
    pct = asPercent == null ? null : asPercent / 100;
  }

  return {
    position_key,
    chain_symbol:     (o.chain_symbol || o.symbol || '').toUpperCase(),
    expiration:       o.expiration || null,
    strike:           toNum(o.strike),
    option_type:      (o.option_type || '').toLowerCase() || null,
    position_type:    o.position_type || 'long',
    quantity:         toNum(o.quantity) ?? 0,
    avg_price:        toNum(o.avg_price),
    mark_price:       toNum(o.mark_price),
    current_value:    toNum(o.current_value ?? o.equity),
    profit_loss:      toNum(o.profit_loss ?? o.unrealized_pl),
    profit_loss_pct:  pct,
    dte:              toNum(o.dte),
    multiplier:       toNum(o.multiplier) ?? 100,
    cost_basis:       toNum(o.cost_basis),
    underlying_price: toNum(o.underlying_price),
    greeks:           o.greeks ?? null,
  };
}

function normalizeAccount(a) {
  if (!a || typeof a !== 'object') return null;
  return {
    equity:          toNum(a.equity),
    cash:            toNum(a.cash),
    buying_power:    toNum(a.buying_power),
    portfolio_value: toNum(a.portfolio_value ?? a.market_value),
    // Crypto holdings live outside the equity position book (RH reports only a
    // total). No dedicated column — persisted via the raw JSONB blob.
    crypto_value:    toNum(a.crypto_value),
  };
}

// ── Batched writes ────────────────────────────────────────────────────────────
// One round trip per chunk instead of one per row. The engine posts its whole
// order book every sync (225 rows is normal), and row-at-a-time upserts took
// ~20s against Render Postgres — past the client's read timeout and Netlify's
// own function limit, so the sync failed far more often than it landed.

const CHUNK_ROWS = 50;

function chunk(items, size = CHUNK_ROWS) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** "($1,$2,$3::jsonb),($4,$5,$6::jsonb)" — `casts` is keyed by column index. */
function valuesClause(rowCount, colCount, casts = {}) {
  let n = 0;
  const rows = [];
  for (let r = 0; r < rowCount; r++) {
    const cols = [];
    for (let c = 0; c < colCount; c++) cols.push(`$${++n}${casts[c] || ''}`);
    rows.push(`(${cols.join(',')})`);
  }
  return rows.join(',');
}

/**
 * Keep only the last row per conflict key.
 *
 * Postgres rejects a multi-row INSERT whose ON CONFLICT target matches the same
 * row twice ("cannot affect row a second time"), and a payload can legitimately
 * repeat an id — so collapse duplicates before building the statement.
 */
function dedupeBy(rows, keyFn) {
  const byKey = new Map();
  for (const row of rows) byKey.set(keyFn(row), row);
  return [...byKey.values()];
}

/**
 * Upsert `rows` into `table` in chunks.
 *
 * Args:
 *   spec: { table, columns, casts, conflict, toParams, keyFn }
 *   rows: array of { value, raw } pairs handed to `toParams`.
 *
 * Returns:
 *   Number of rows written.
 */
async function upsertBatch(db, spec, rows) {
  const deduped = dedupeBy(rows, spec.keyFn);
  if (!deduped.length) return 0;

  const updates = spec.columns
    .filter(c => c !== spec.conflict)
    .map(c => `${c} = EXCLUDED.${c}`)
    .concat('ingested_at = now()')
    .join(', ');

  for (const part of chunk(deduped)) {
    const params = [];
    for (const row of part) params.push(...spec.toParams(row));
    await db.query(
      `INSERT INTO ${spec.table} (${spec.columns.join(', ')})
       VALUES ${valuesClause(part.length, spec.columns.length, spec.casts)}
       ON CONFLICT (${spec.conflict}) DO UPDATE SET ${updates}`,
      params
    );
  }
  return deduped.length;
}

const STOCK_ORDER_SPEC = {
  table: 'stock_orders',
  conflict: 'order_id',
  columns: ['order_id', 'symbol', 'side', 'order_type', 'trigger_type', 'state',
            'quantity', 'limit_price', 'stop_price', 'filled_quantity',
            'average_price', 'created_at', 'updated_at', 'raw'],
  casts: { 13: '::jsonb' },
  keyFn: r => r.value.order_id,
  toParams: ({ value: o, raw }) => [
    o.order_id, o.symbol, o.side, o.order_type, o.trigger, o.state, o.quantity,
    o.limit_price, o.stop_price, o.filled_quantity, o.average_price,
    o.created_at, o.updated_at, JSON.stringify(raw ?? null),
  ],
};

const OPTION_ORDER_SPEC = {
  table: 'option_orders',
  conflict: 'order_id',
  columns: ['order_id', 'chain_symbol', 'direction', 'state', 'quantity', 'price',
            'processed_premium', 'order_type', 'opening_strategy', 'legs',
            'created_at', 'updated_at', 'raw'],
  casts: { 9: '::jsonb', 12: '::jsonb' },
  keyFn: r => r.value.order_id,
  toParams: ({ value: o, raw }) => [
    o.order_id, o.chain_symbol, o.direction, o.state, o.quantity, o.price,
    o.processed_premium, o.order_type, o.opening_strategy,
    JSON.stringify(o.legs), o.created_at, o.updated_at,
    JSON.stringify(raw ?? null),
  ],
};

const POSITION_SPEC = {
  table: 'positions',
  conflict: 'symbol',
  columns: ['symbol', 'quantity', 'avg_buy_price', 'current_price', 'equity',
            'profit_loss', 'profit_loss_pct', 'asset_type', 'raw'],
  casts: { 8: '::jsonb' },
  keyFn: r => r.value.symbol,
  toParams: ({ value: p, raw }) => [
    p.symbol, p.quantity, p.avg_buy_price, p.current_price, p.equity,
    p.profit_loss, p.profit_loss_pct, p.asset_type, JSON.stringify(raw ?? null),
  ],
};

const OPTION_POSITION_SPEC = {
  table: 'option_positions',
  conflict: 'position_key',
  columns: ['position_key', 'chain_symbol', 'expiration', 'strike', 'option_type',
            'position_type', 'quantity', 'avg_price', 'mark_price', 'current_value',
            'profit_loss', 'profit_loss_pct', 'dte', 'multiplier', 'cost_basis',
            'underlying_price', 'greeks', 'raw'],
  casts: { 16: '::jsonb', 17: '::jsonb' },
  keyFn: r => r.value.position_key,
  toParams: ({ value: p, raw }) => [
    p.position_key, p.chain_symbol, p.expiration, p.strike, p.option_type,
    p.position_type, p.quantity, p.avg_price, p.mark_price, p.current_value,
    p.profit_loss, p.profit_loss_pct, p.dte, p.multiplier, p.cost_basis,
    p.underlying_price, JSON.stringify(p.greeks), JSON.stringify(raw ?? null),
  ],
};

const upsertStockOrders     = (db, rows) => upsertBatch(db, STOCK_ORDER_SPEC, rows);
const upsertOptionOrders    = (db, rows) => upsertBatch(db, OPTION_ORDER_SPEC, rows);
const upsertPositions       = (db, rows) => upsertBatch(db, POSITION_SPEC, rows);
const upsertOptionPositions = (db, rows) => upsertBatch(db, OPTION_POSITION_SPEC, rows);

// ── Writes ────────────────────────────────────────────────────────────────────

async function upsertStockOrder(db, order, rawSource) {
  await db.query(
    `INSERT INTO stock_orders
       (order_id, symbol, side, order_type, trigger_type, state, quantity, limit_price,
        stop_price, filled_quantity, average_price, created_at, updated_at, raw)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb)
     ON CONFLICT (order_id) DO UPDATE SET
       symbol = EXCLUDED.symbol, side = EXCLUDED.side, order_type = EXCLUDED.order_type,
       trigger_type = EXCLUDED.trigger_type, state = EXCLUDED.state, quantity = EXCLUDED.quantity,
       limit_price = EXCLUDED.limit_price, stop_price = EXCLUDED.stop_price,
       filled_quantity = EXCLUDED.filled_quantity, average_price = EXCLUDED.average_price,
       created_at = COALESCE(EXCLUDED.created_at, stock_orders.created_at),
       updated_at = COALESCE(EXCLUDED.updated_at, stock_orders.updated_at),
       raw = EXCLUDED.raw, ingested_at = now()`,
    [order.order_id, order.symbol, order.side, order.order_type, order.trigger, order.state,
     order.quantity, order.limit_price, order.stop_price, order.filled_quantity,
     order.average_price, order.created_at, order.updated_at,
     JSON.stringify(rawSource ?? null)]
  );
}

async function upsertOptionOrder(db, order, rawSource) {
  await db.query(
    `INSERT INTO option_orders
       (order_id, chain_symbol, direction, state, quantity, price, processed_premium,
        order_type, opening_strategy, legs, created_at, updated_at, raw)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13::jsonb)
     ON CONFLICT (order_id) DO UPDATE SET
       chain_symbol = EXCLUDED.chain_symbol, direction = EXCLUDED.direction,
       state = EXCLUDED.state, quantity = EXCLUDED.quantity, price = EXCLUDED.price,
       processed_premium = EXCLUDED.processed_premium, order_type = EXCLUDED.order_type,
       opening_strategy = EXCLUDED.opening_strategy, legs = EXCLUDED.legs,
       created_at = COALESCE(EXCLUDED.created_at, option_orders.created_at),
       updated_at = COALESCE(EXCLUDED.updated_at, option_orders.updated_at),
       raw = EXCLUDED.raw, ingested_at = now()`,
    [order.order_id, order.chain_symbol, order.direction, order.state, order.quantity,
     order.price, order.processed_premium, order.order_type, order.opening_strategy,
     JSON.stringify(order.legs), order.created_at, order.updated_at,
     JSON.stringify(rawSource ?? null)]
  );
}

/** Inserts one bot event; returns the new id, or null when skipped as a duplicate event_id. */
async function insertBotEvent(db, ev) {
  const rows = await db.query(
    `INSERT INTO bot_activity
       (event_id, order_id, event_type, status, symbol, quantity, price, total, message, details, dry_run, metadata, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13)
     ON CONFLICT (event_id) DO NOTHING
     RETURNING id`,
    [ev.event_id, ev.order_id, ev.event_type, ev.status, ev.symbol, ev.quantity, ev.price, ev.total,
     ev.message, ev.details, ev.dry_run, JSON.stringify(ev.metadata), ev.created_at]
  );
  if (!rows.length) return null;
  // node-postgres returns BIGSERIAL as a string; Neon HTTP returns a number
  return typeof rows[0].id === 'string' ? parseInt(rows[0].id, 10) : rows[0].id;
}

async function upsertPosition(db, pos, rawSource) {
  await db.query(
    `INSERT INTO positions
       (symbol, quantity, avg_buy_price, current_price, equity, profit_loss,
        profit_loss_pct, asset_type, raw)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)
     ON CONFLICT (symbol) DO UPDATE SET
       quantity = EXCLUDED.quantity, avg_buy_price = EXCLUDED.avg_buy_price,
       current_price = EXCLUDED.current_price, equity = EXCLUDED.equity,
       profit_loss = EXCLUDED.profit_loss, profit_loss_pct = EXCLUDED.profit_loss_pct,
       asset_type = EXCLUDED.asset_type, raw = EXCLUDED.raw, ingested_at = now()`,
    [pos.symbol, pos.quantity, pos.avg_buy_price, pos.current_price, pos.equity,
     pos.profit_loss, pos.profit_loss_pct, pos.asset_type,
     JSON.stringify(rawSource ?? null)]
  );
}

async function upsertOptionPosition(db, pos, rawSource) {
  await db.query(
    `INSERT INTO option_positions
       (position_key, chain_symbol, expiration, strike, option_type, position_type,
        quantity, avg_price, mark_price, current_value, profit_loss, profit_loss_pct,
        dte, multiplier, cost_basis, underlying_price, greeks, raw)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb,$18::jsonb)
     ON CONFLICT (position_key) DO UPDATE SET
       chain_symbol = EXCLUDED.chain_symbol, expiration = EXCLUDED.expiration,
       strike = EXCLUDED.strike, option_type = EXCLUDED.option_type,
       position_type = EXCLUDED.position_type, quantity = EXCLUDED.quantity,
       avg_price = EXCLUDED.avg_price, mark_price = EXCLUDED.mark_price,
       current_value = EXCLUDED.current_value, profit_loss = EXCLUDED.profit_loss,
       profit_loss_pct = EXCLUDED.profit_loss_pct, dte = EXCLUDED.dte,
       multiplier = EXCLUDED.multiplier, cost_basis = EXCLUDED.cost_basis,
       underlying_price = EXCLUDED.underlying_price, greeks = EXCLUDED.greeks,
       raw = EXCLUDED.raw, ingested_at = now()`,
    [pos.position_key, pos.chain_symbol, pos.expiration, pos.strike, pos.option_type,
     pos.position_type, pos.quantity, pos.avg_price, pos.mark_price, pos.current_value,
     pos.profit_loss, pos.profit_loss_pct, pos.dte, pos.multiplier, pos.cost_basis,
     pos.underlying_price, JSON.stringify(pos.greeks),
     JSON.stringify(rawSource ?? null)]
  );
}

async function upsertAccountSnapshot(db, account, rawSource, accountId = 'default') {
  // Sticky crypto_value: crypto lives in raw JSONB, and writers that predate
  // crypto support (the engine's tick) omit it — carry the last-known value
  // forward instead of letting their whole-account upsert clobber it.
  let raw = rawSource && typeof rawSource === 'object' ? rawSource : {};
  if (account.crypto_value == null) {
    const prev = await fetchAccountSnapshot(db, accountId);
    const prevCrypto = toNum(safeParse(prev?.raw, null)?.crypto_value);
    if (prevCrypto != null) raw = { ...raw, crypto_value: prevCrypto };
  }
  await db.query(
    `INSERT INTO account_snapshot
       (account_id, equity, cash, buying_power, portfolio_value, raw)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb)
     ON CONFLICT (account_id) DO UPDATE SET
       equity = EXCLUDED.equity, cash = EXCLUDED.cash,
       buying_power = EXCLUDED.buying_power, portfolio_value = EXCLUDED.portfolio_value,
       raw = EXCLUDED.raw, ingested_at = now()`,
    [accountId, account.equity, account.cash, account.buying_power,
     account.portfolio_value, JSON.stringify(raw ?? null)]
  );
}

/**
 * Drop rows whose key is not in `keys` — the second half of a whole-book
 * replace. An empty `keys` clears the table, which is correct when the
 * account holds nothing.
 */
async function pruneMissing(db, table, keyColumn, keys) {
  const rows = await db.query(
    `DELETE FROM ${table} WHERE NOT (${keyColumn} = ANY($1)) RETURNING ${keyColumn}`,
    [keys]
  );
  return rows.length;
}

// ── Reads ─────────────────────────────────────────────────────────────────────

async function fetchStockOrders(db, limit, offset = 0) {
  return db.query(
    `SELECT * FROM stock_orders ORDER BY created_at DESC NULLS LAST LIMIT $1 OFFSET $2`,
    [limit, offset]
  );
}

async function fetchOptionOrders(db, limit, offset = 0) {
  return db.query(
    `SELECT * FROM option_orders ORDER BY created_at DESC NULLS LAST LIMIT $1 OFFSET $2`,
    [limit, offset]
  );
}

async function fetchBotEvents(db, limit, offset = 0) {
  return db.query(
    `SELECT * FROM bot_activity ORDER BY created_at DESC, id DESC LIMIT $1 OFFSET $2`,
    [limit, offset]
  );
}

async function fetchPositions(db) {
  return db.query(`SELECT * FROM positions ORDER BY equity DESC NULLS LAST`);
}

async function fetchOptionPositions(db) {
  return db.query(
    `SELECT * FROM option_positions ORDER BY chain_symbol, expiration, strike`
  );
}

/**
 * When a table was last written, as ISO or null when empty.
 *
 * This is the honest freshness signal. Reporting the *read* time as `as_of`
 * makes a table that stopped updating a month ago look current, which is
 * exactly how a stalled write path stays invisible.
 */
async function fetchLastIngestedAt(db, table) {
  const rows = await db.query(`SELECT max(ingested_at) AS ts FROM ${table}`);
  return rows.length ? toIso(rows[0].ts) : null;
}

async function fetchAccountSnapshot(db, accountId = 'default') {
  const rows = await db.query(
    `SELECT * FROM account_snapshot WHERE account_id = $1`, [accountId]
  );
  return rows.length ? rows[0] : null;
}

// ── Row → API object mappers (SnapshotOrder / SnapshotOptionOrder contracts) ──

function rowToStockOrder(r) {
  return {
    order_id:        r.order_id,
    symbol:          r.symbol,
    side:            r.side,
    order_type:      r.order_type,
    trigger:         r.trigger_type,
    state:           r.state,
    quantity:        toNum(r.quantity) ?? 0,
    limit_price:     toNum(r.limit_price) ?? 0,
    stop_price:      toNum(r.stop_price),
    filled_quantity: toNum(r.filled_quantity),
    average_price:   toNum(r.average_price),
    created_at:      toIso(r.created_at),
    updated_at:      toIso(r.updated_at),
  };
}

// ── Option limit price units ──────────────────────────────────────────────────
// SnapshotOptionOrder.price is per share (Robinhood's convention: 0.91 for a
// contract that costs $91). Some writers store the per-contract figure (91)
// instead, so reads decide the unit per row and always return per share.

const OPTION_MULTIPLIER = 100;
const near = (a, b) => Math.abs(a - b) <= 1e-6 * Math.max(Math.abs(a), Math.abs(b), 1);

/**
 * Unit of an option order's stored `price`, judged from the order alone.
 *
 * Args:
 *   o: option order with price, quantity, state, processed_premium and,
 *      when the writer sent it, premium (the per-contract limit).
 *
 * Returns:
 *   'share', 'contract', or null when the order carries no evidence.
 */
function optionPriceUnit(o) {
  const price = toNum(o.price);
  if (!(price > 0)) return null;
  const premium = toNum(o.premium);
  if (premium > 0) {
    if (near(price * OPTION_MULTIPLIER, premium)) return 'share';
    if (near(price, premium)) return 'contract';
  }
  const qty = toNum(o.quantity);
  const processed = toNum(o.processed_premium);
  if (processed > 0 && qty > 0) {
    // A fill never costs more than its limit by an order of magnitude, so the
    // cash that changed hands tells the two units (100× apart) from each other.
    const ratio = processed / (price * qty);
    if (o.state === 'filled') return ratio >= 10 ? 'share' : 'contract';
    if (ratio > 1.5) return 'share'; // partial fill already past the per-contract total
  }
  // Per-contract dollars are whole numbers; cents can only be a per-share price
  if (!near(price, Math.round(price))) return 'share';
  return null;
}

/**
 * Return option orders with `price` per share.
 *
 * An order with no evidence of its own (an unfilled whole-dollar limit) takes
 * the unit of the nearest-in-time order that has some, since a writer keeps
 * one convention. With no evidence anywhere the price is left as stored.
 */
function optionOrdersPerShare(orders) {
  const time = o => Date.parse(o.created_at || o.updated_at || '') || 0;
  const units = orders.map(optionPriceUnit);
  const known = orders
    .map((o, i) => ({ at: time(o), unit: units[i] }))
    .filter(k => k.unit);
  return orders.map((o, i) => {
    let unit = units[i];
    if (!unit && toNum(o.price) > 0 && known.length) {
      const at = time(o);
      unit = known.reduce((best, k) => (Math.abs(k.at - at) < Math.abs(best.at - at) ? k : best)).unit;
    }
    if (unit !== 'contract') return { ...o };
    return { ...o, price: Math.round((o.price / OPTION_MULTIPLIER) * 1e6) / 1e6 };
  });
}

/** Option order rows → API objects, prices per share. */
function rowsToOptionOrders(rows) {
  // The writer's per-contract `premium` survives only in the raw payload
  const withEvidence = rows.map(r => ({
    ...rowToOptionOrder(r),
    premium: toNum(safeParse(r.raw, null)?.premium),
  }));
  return optionOrdersPerShare(withEvidence).map(order => {
    delete order.premium;
    return order;
  });
}

function rowToOptionOrder(r) {
  return {
    order_id:          r.order_id,
    chain_symbol:      r.chain_symbol,
    direction:         r.direction,
    state:             r.state,
    quantity:          toNum(r.quantity) ?? 0,
    price:             toNum(r.price) ?? 0,
    processed_premium: toNum(r.processed_premium),
    order_type:        r.order_type,
    opening_strategy:  r.opening_strategy,
    legs:              safeParse(r.legs, []),
    created_at:        toIso(r.created_at),
    updated_at:        toIso(r.updated_at),
  };
}

function rowToBotEvent(r) {
  return {
    id:         typeof r.id === 'string' ? parseInt(r.id, 10) : r.id,
    event_id:   r.event_id,
    order_id:   r.order_id ?? null,
    event_type: r.event_type,
    status:     r.status,
    symbol:     r.symbol,
    quantity:   toNum(r.quantity),
    price:      toNum(r.price),
    total:      toNum(r.total),
    message:    r.message,
    details:    r.details,
    dry_run:    Boolean(r.dry_run),
    metadata:   safeParse(r.metadata, null),
    created_at: toIso(r.created_at),
  };
}

/** Row → the SnapshotPosition shape the dashboard already renders. */
function rowToPosition(r) {
  const pct = toNum(r.profit_loss_pct);
  return {
    symbol:          r.symbol,
    name:            r.symbol,
    quantity:        toNum(r.quantity) ?? 0,
    avg_buy_price:   toNum(r.avg_buy_price) ?? 0,
    current_price:   toNum(r.current_price) ?? 0,
    equity:          toNum(r.equity) ?? 0,
    profit_loss:     toNum(r.profit_loss) ?? 0,
    // stored as a fraction, surfaced as a percent
    profit_loss_pct: pct == null ? 0 : r2(pct * 100),
    percent_change:  pct == null ? null : r2(pct * 100),
    percentage:      null,
    asset_type:      r.asset_type || 'equity',
  };
}

function rowToOptionPosition(r) {
  const pct = toNum(r.profit_loss_pct);
  return {
    chain_symbol:      r.chain_symbol,
    expiration:        r.expiration,
    strike:            toNum(r.strike),
    option_type:       r.option_type,
    position_type:     r.position_type,
    quantity:          toNum(r.quantity) ?? 0,
    avg_price:         toNum(r.avg_price) ?? 0,
    mark_price:        toNum(r.mark_price) ?? 0,
    current_value:     toNum(r.current_value) ?? 0,
    unrealized_pl:     toNum(r.profit_loss) ?? 0,
    unrealized_pl_pct: pct ?? 0,
    dte:               toNum(r.dte) ?? 0,
    multiplier:        toNum(r.multiplier) ?? 100,
    cost_basis:        toNum(r.cost_basis) ?? 0,
    underlying_price:  toNum(r.underlying_price) ?? 0,
    greeks:            safeParse(r.greeks, null),
  };
}

function rowToAccount(r) {
  if (!r) return null;
  const raw = safeParse(r.raw, null);
  return {
    equity:          toNum(r.equity) ?? 0,
    cash:            toNum(r.cash) ?? 0,
    buying_power:    toNum(r.buying_power) ?? 0,
    portfolio_value: toNum(r.portfolio_value) ?? 0,
    crypto_value:    toNum(raw?.crypto_value) ?? 0,
    updated_at:      toIso(r.ingested_at),
  };
}

// ── Market data cache (shared across all lambda instances and browsers) ──────

async function getMarketCache(db, cacheKey) {
  const rows = await db.query(
    `SELECT payload, fetched_at FROM market_cache WHERE cache_key = $1`,
    [cacheKey]
  );
  if (!rows.length) return null;
  const fetchedAt = new Date(rows[0].fetched_at).getTime();
  return {
    payload: safeParse(rows[0].payload, null),
    age_ms: Date.now() - fetchedAt,
  };
}

async function setMarketCache(db, cacheKey, endpoint, payload) {
  await db.query(
    `INSERT INTO market_cache (cache_key, endpoint, payload, fetched_at)
     VALUES ($1, $2, $3::jsonb, now())
     ON CONFLICT (cache_key) DO UPDATE SET
       endpoint = EXCLUDED.endpoint, payload = EXCLUDED.payload, fetched_at = now()`,
    [cacheKey, endpoint, JSON.stringify(payload)]
  );
}

// ── Response envelope ─────────────────────────────────────────────────────────
// Every db-* endpoint returns this object. External callers (Robinhood MCP)
// should branch on `ok`, read payload from `data`, and diagnostics from `error`.

function envelope({ resource, action, data = null, count = null, error = null }) {
  return {
    ok:       !error,
    resource,
    action,
    source:   activeSource, // 'db', or 'memory' when TRADING_DB_MEMORY=1
    as_of:    new Date().toISOString(),
    count,
    data,
    error,
  };
}

function errorEnvelope(resource, action, code, message) {
  return envelope({ resource, action, error: { code, message } });
}

const respond = (statusCode, body) => json(statusCode, body);

// ── In-memory client (TRADING_DB_MEMORY=1) ────────────────────────────────────
// Implements exactly the SQL statements this module issues. Data lives for the
// lifetime of the process — for local endpoint testing and jest only.

function createMemoryClient() {
  const stockOrders     = new Map();
  const optionOrders    = new Map();
  const botEvents       = [];
  const marketCache     = new Map();
  const positions       = new Map();
  const optionPositions = new Map();
  const accounts        = new Map();
  let seq = 0;

  const byCreatedDesc = (a, b) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? ''));

  /** Split a multi-row INSERT's flat param list back into per-row groups. */
  const rowsOf = (params, colCount) => {
    const out = [];
    for (let i = 0; i + colCount <= params.length; i += colCount) {
      out.push(params.slice(i, i + colCount));
    }
    return out;
  };

  return {
    async query(text, params = []) {
      const sql = text.trim();

      if (/^CREATE (TABLE|INDEX)|^ALTER TABLE/i.test(sql)) return [];

      if (/^INSERT INTO stock_orders/i.test(sql)) {
        for (const row of rowsOf(params, 14)) {
          const [order_id, symbol, side, order_type, trigger_type, state, quantity, limit_price,
                 stop_price, filled_quantity, average_price, created_at, updated_at, raw] = row;
          const prev = stockOrders.get(order_id) || {};
          stockOrders.set(order_id, {
            order_id, symbol, side, order_type, trigger_type, state, quantity, limit_price,
            stop_price, filled_quantity, average_price,
            created_at: created_at ?? prev.created_at ?? null,
            updated_at: updated_at ?? prev.updated_at ?? null,
            raw,
          });
        }
        return [];
      }

      if (/^INSERT INTO option_orders/i.test(sql)) {
        for (const row of rowsOf(params, 13)) {
          const [order_id, chain_symbol, direction, state, quantity, price, processed_premium,
                 order_type, opening_strategy, legs, created_at, updated_at, raw] = row;
          const prev = optionOrders.get(order_id) || {};
          optionOrders.set(order_id, {
            order_id, chain_symbol, direction, state, quantity, price, processed_premium,
            order_type, opening_strategy, legs,
            created_at: created_at ?? prev.created_at ?? null,
            updated_at: updated_at ?? prev.updated_at ?? null,
            raw,
          });
        }
        return [];
      }

      if (/^INSERT INTO bot_activity/i.test(sql)) {
        const [event_id, order_id, event_type, status, symbol, quantity, price, total,
               message, details, dry_run, metadata, created_at] = params;
        if (event_id != null && botEvents.some(e => e.event_id === event_id)) return [];
        const row = { id: ++seq, event_id, order_id, event_type, status, symbol, quantity, price, total,
                      message, details, dry_run, metadata, created_at };
        botEvents.push(row);
        return [{ id: row.id }];
      }

      if (/^SELECT \* FROM stock_orders/i.test(sql)) {
        const [limit = 500, offset = 0] = params;
        return [...stockOrders.values()].sort(byCreatedDesc).slice(offset, offset + limit);
      }
      if (/^SELECT \* FROM option_orders/i.test(sql)) {
        const [limit = 500, offset = 0] = params;
        return [...optionOrders.values()].sort(byCreatedDesc).slice(offset, offset + limit);
      }
      if (/^SELECT \* FROM bot_activity/i.test(sql)) {
        const [limit = 500, offset = 0] = params;
        return [...botEvents].sort((a, b) => byCreatedDesc(a, b) || b.id - a.id).slice(offset, offset + limit);
      }

      if (/^DELETE FROM stock_orders/i.test(sql)) {
        const existed = stockOrders.delete(params[0]);
        return existed ? [{ order_id: params[0] }] : [];
      }
      if (/^DELETE FROM option_orders/i.test(sql)) {
        const existed = optionOrders.delete(params[0]);
        return existed ? [{ order_id: params[0] }] : [];
      }

      if (/^INSERT INTO positions/i.test(sql)) {
        for (const row of rowsOf(params, 9)) {
          const [symbol, quantity, avg_buy_price, current_price, equity,
                 profit_loss, profit_loss_pct, asset_type, raw] = row;
          positions.set(symbol, { symbol, quantity, avg_buy_price, current_price, equity,
                                  profit_loss, profit_loss_pct, asset_type, raw });
        }
        return [];
      }
      if (/^INSERT INTO option_positions/i.test(sql)) {
        for (const row of rowsOf(params, 18)) {
          const [position_key, chain_symbol, expiration, strike, option_type, position_type,
                 quantity, avg_price, mark_price, current_value, profit_loss, profit_loss_pct,
                 dte, multiplier, cost_basis, underlying_price, greeks, raw] = row;
          optionPositions.set(position_key, {
            position_key, chain_symbol, expiration, strike, option_type, position_type,
            quantity, avg_price, mark_price, current_value, profit_loss, profit_loss_pct,
            dte, multiplier, cost_basis, underlying_price, greeks, raw,
          });
        }
        return [];
      }
      if (/^INSERT INTO account_snapshot/i.test(sql)) {
        const [account_id, equity, cash, buying_power, portfolio_value, raw] = params;
        accounts.set(account_id, {
          account_id, equity, cash, buying_power, portfolio_value, raw,
          ingested_at: new Date(0).toISOString(),
        });
        return [];
      }

      if (/^SELECT \* FROM positions/i.test(sql)) {
        return [...positions.values()]
          .sort((a, b) => (b.equity ?? 0) - (a.equity ?? 0));
      }
      if (/^SELECT \* FROM option_positions/i.test(sql)) {
        return [...optionPositions.values()].sort((a, b) =>
          String(a.chain_symbol).localeCompare(String(b.chain_symbol)) ||
          String(a.expiration).localeCompare(String(b.expiration)) ||
          (a.strike ?? 0) - (b.strike ?? 0));
      }
      if (/^SELECT \* FROM account_snapshot/i.test(sql)) {
        const row = accounts.get(params[0]);
        return row ? [row] : [];
      }

      const maxIngested = sql.match(/^SELECT max\(ingested_at\) AS ts FROM (\w+)/i);
      if (maxIngested) {
        const store = { stock_orders: stockOrders, option_orders: optionOrders,
                        positions, option_positions: optionPositions }[maxIngested[1]];
        // The memory client has no ingested_at column; report "written" as
        // soon as anything exists so freshness plumbing is still exercised.
        return [{ ts: store && store.size ? new Date(0).toISOString() : null }];
      }

      if (/^DELETE FROM positions WHERE symbol = /i.test(sql)) {
        const existed = positions.delete(params[0]);
        return existed ? [{ symbol: params[0] }] : [];
      }
      if (/^DELETE FROM option_positions WHERE position_key = /i.test(sql)) {
        const existed = optionPositions.delete(params[0]);
        return existed ? [{ position_key: params[0] }] : [];
      }

      // Whole-book prune: DELETE FROM <table> WHERE NOT (<col> = ANY($1))
      const prune = sql.match(/^DELETE FROM (positions|option_positions) WHERE NOT \((\w+) = ANY/i);
      if (prune) {
        const [, table, col] = prune;
        const store = table === 'positions' ? positions : optionPositions;
        const keep = new Set(params[0] || []);
        const removed = [];
        for (const [k, row] of store) {
          if (!keep.has(row[col])) { store.delete(k); removed.push({ [col]: row[col] }); }
        }
        return removed;
      }

      if (/^SELECT payload, fetched_at FROM market_cache/i.test(sql)) {
        const row = marketCache.get(params[0]);
        return row ? [row] : [];
      }
      if (/^INSERT INTO market_cache/i.test(sql)) {
        const [cache_key, endpoint, payload] = params;
        marketCache.set(cache_key, { cache_key, endpoint, payload, fetched_at: new Date(Date.now()).toISOString() });
        return [];
      }

      throw new Error(`Memory client: unhandled SQL: ${sql.slice(0, 80)}`);
    },
  };
}

module.exports = {
  CORS,
  OPEN_STATES,
  isUntrackedOrder,
  getDb,
  ensureSchema,
  toNum,
  toIso,
  r2,
  isOptionOrder,
  normalizeStockOrder,
  normalizeOptionOrder,
  normalizeBotEvent,
  normalizePosition,
  normalizeOptionPosition,
  normalizeAccount,
  optionPositionKey,
  upsertStockOrder,
  upsertStockOrders,
  upsertOptionOrders,
  upsertPositions,
  upsertOptionPositions,
  upsertOptionOrder,
  insertBotEvent,
  upsertPosition,
  upsertOptionPosition,
  upsertAccountSnapshot,
  pruneMissing,
  fetchStockOrders,
  fetchOptionOrders,
  fetchBotEvents,
  fetchPositions,
  fetchOptionPositions,
  fetchAccountSnapshot,
  fetchLastIngestedAt,
  getMarketCache,
  setMarketCache,
  rowToStockOrder,
  rowToOptionOrder,
  rowsToOptionOrders,
  optionOrdersPerShare,
  optionPriceUnit,
  rowToBotEvent,
  rowToPosition,
  rowToOptionPosition,
  rowToAccount,
  envelope,
  errorEnvelope,
  respond,
  checkWriteAuth,
  createMemoryClient,
  __setTestClient,
  __resetForTests,
};
