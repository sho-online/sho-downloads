-- B E L backend schema (Cloudflare D1 / SQLite). M2.
-- Money: integer piastres everywhere (1 EGP = 100). Qty: whole units.

CREATE TABLE users (
    id TEXT PRIMARY KEY,
    phone TEXT UNIQUE NOT NULL,       -- login identifier (Volt-style: phone + password + quick PIN)
    pass_hash TEXT NOT NULL,          -- PBKDF2-SHA256 via WebCrypto
    salt TEXT NOT NULL,
    pin_hash TEXT,                    -- optional 4-digit quick-POS PIN, hashed with same salt
    role TEXT NOT NULL CHECK (role IN ('owner','manager','cashier','custom')),
    display_name TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
);

CREATE TABLE sessions (
    id TEXT PRIMARY KEY,              -- sha256 of the bearer token, never the token itself
    user_id TEXT NOT NULL REFERENCES users(id),
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
);

CREATE TABLE products (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'عام',
    barcode TEXT NOT NULL DEFAULT '',
    qty INTEGER NOT NULL DEFAULT 0 CHECK (qty >= 0),
    cost INTEGER NOT NULL DEFAULT 0,  -- piastres
    price INTEGER NOT NULL DEFAULT 0, -- piastres
    low_at INTEGER,                   -- NULL = use settings.low_at
    created_at INTEGER NOT NULL
);
CREATE INDEX idx_products_category ON products(category);

CREATE TABLE sales (
    id TEXT PRIMARY KEY,
    product_id TEXT REFERENCES products(id),  -- NULL = uncoded ad-hoc item
    name TEXT NOT NULL,
    qty INTEGER NOT NULL CHECK (qty > 0),
    price INTEGER NOT NULL,           -- piastres per unit, snapshot
    cost INTEGER NOT NULL DEFAULT 0,  -- piastres per unit, snapshot for COGS
    cost_unknown INTEGER NOT NULL DEFAULT 0, -- 1 = excluded from asserted net profit
    total INTEGER NOT NULL,           -- qty * price, original value (audit)
    customer TEXT NOT NULL,
    method TEXT NOT NULL CHECK (method IN ('cash','credit','vodafone')),
    returned_qty INTEGER NOT NULL DEFAULT 0 CHECK (returned_qty >= 0 AND returned_qty <= qty),
    created_by TEXT REFERENCES users(id),
    ts INTEGER NOT NULL,
    ref TEXT,                         -- client idempotency key (unique when present)
    invoice_id TEXT,                  -- lines of one invoice share it (NULL = single-line sale)
    list_price INTEGER,               -- product list price per unit before a discount (NULL = no discount info)
    discount_unit INTEGER NOT NULL DEFAULT 0,  -- per-unit discount in piastres; price = list_price - discount_unit
    below_cost_auth INTEGER NOT NULL DEFAULT 0 -- 1 = manager/owner explicitly authorised selling below cost
);
CREATE INDEX idx_sales_ts ON sales(ts);
CREATE UNIQUE INDEX uniq_sales_ref ON sales(ref) WHERE ref IS NOT NULL;

-- Cash/vodafone refund movements per sale (credit refunds live in payments as negative rows).
CREATE TABLE sale_refunds (
    id TEXT PRIMARY KEY,
    sale_id TEXT NOT NULL REFERENCES sales(id),
    qty INTEGER NOT NULL CHECK (qty > 0),
    amount INTEGER NOT NULL CHECK (amount > 0),  -- piastres refunded
    wallet TEXT NOT NULL CHECK (wallet IN ('cash','vodafone')),
    ts INTEGER NOT NULL
);

CREATE TABLE purchases (
    id TEXT PRIMARY KEY,
    supplier TEXT NOT NULL,
    created_by TEXT REFERENCES users(id),
    ts INTEGER NOT NULL
);
CREATE TABLE purchase_lines (
    purchase_id TEXT NOT NULL REFERENCES purchases(id),
    line_index INTEGER NOT NULL,
    product_id TEXT NOT NULL REFERENCES products(id),
    name TEXT NOT NULL,
    qty INTEGER NOT NULL CHECK (qty > 0),
    cost INTEGER NOT NULL,            -- piastres
    total INTEGER NOT NULL,
    returned INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (purchase_id, line_index)
);

CREATE TABLE services (
    id TEXT PRIMARY KEY,
    descr TEXT NOT NULL,
    customer TEXT NOT NULL,
    price INTEGER NOT NULL,           -- piastres
    done INTEGER NOT NULL DEFAULT 0,
    ts INTEGER NOT NULL,
    cost INTEGER NOT NULL DEFAULT 0   -- piastres: maintenance parts cost snapshotted at collection
);

CREATE TABLE expenses (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    amount INTEGER NOT NULL CHECK (amount > 0),  -- piastres
    ts INTEGER NOT NULL
);

CREATE TABLE parties (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('customer','supplier')),
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (kind, name)
);

CREATE TABLE debts (
    id TEXT PRIMARY KEY,
    customer TEXT NOT NULL,
    total INTEGER NOT NULL CHECK (total >= 0),   -- shrinks on partial sale returns; row deleted at 0
    paid INTEGER NOT NULL DEFAULT 0 CHECK (paid <= total),
    sale_id TEXT REFERENCES sales(id),           -- NULL = manual debt
    ts INTEGER NOT NULL
);

CREATE TABLE payments (
    id TEXT PRIMARY KEY,
    debt_id TEXT REFERENCES debts(id),           -- NULL only for refund rows whose debt was deleted
    customer TEXT NOT NULL,
    amount INTEGER NOT NULL,                     -- positive = payment in; negative = refund out
    kind TEXT NOT NULL CHECK (kind IN ('payment','refund')),
    ts INTEGER NOT NULL,
    ref TEXT                          -- client idempotency key (unique when present)
);
CREATE UNIQUE INDEX uniq_payments_ref ON payments(ref) WHERE ref IS NOT NULL;

CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE categories (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL
);
-- seed: currency='ج.م', low_at='3', footer=''

-- Ledger entries are DERIVED from sales/sale_refunds/services/payments/purchase_lines/expenses
-- (same derivation as the tested model), so the ledger can never drift from the documents
-- behind it. Every mutation is one D1 batch transaction (documented: a failed statement
-- rolls back the whole batch); stock guards are conditional UPDATEs checked via meta.changes.

CREATE TABLE IF NOT EXISTS svc_ops (id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT, amount INTEGER NOT NULL DEFAULT 0, cost INTEGER NOT NULL DEFAULT 0, fee INTEGER NOT NULL DEFAULT 0, note TEXT, ts INTEGER NOT NULL, by_user TEXT, extra TEXT);

CREATE TABLE IF NOT EXISTS dept_links (ref_kind TEXT NOT NULL, ref_id TEXT NOT NULL, account TEXT NOT NULL, ts INTEGER, PRIMARY KEY (ref_kind, ref_id));

-- Supplier credit (additive; also created on demand by the worker). Purchases without a supplier_credit row were paid at registration.
CREATE TABLE IF NOT EXISTS supplier_credit (purchase_id TEXT PRIMARY KEY, ts INTEGER);
CREATE TABLE IF NOT EXISTS supplier_payments (id TEXT PRIMARY KEY, purchase_id TEXT NOT NULL, supplier TEXT, amount INTEGER NOT NULL CHECK (amount > 0), wallet TEXT NOT NULL DEFAULT 'cash', ts INTEGER NOT NULL, by_user TEXT);
CREATE TABLE IF NOT EXISTS supplier_old_debts (id TEXT PRIMARY KEY, supplier TEXT NOT NULL, amount INTEGER NOT NULL CHECK (amount > 0), note TEXT, ts INTEGER NOT NULL, by_user TEXT);
CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, note TEXT, assignee TEXT NOT NULL DEFAULT '*', due_at INTEGER, status TEXT NOT NULL DEFAULT 'open', done_by TEXT, done_at INTEGER, created_by TEXT, created_at INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS maint_funds (id TEXT PRIMARY KEY, amount INTEGER NOT NULL CHECK (amount > 0), note TEXT, ts INTEGER NOT NULL, by_user TEXT);

CREATE TABLE IF NOT EXISTS maint_lock (id INTEGER PRIMARY KEY, token TEXT NOT NULL, chk INTEGER NOT NULL DEFAULT 1, chk2 INTEGER NOT NULL DEFAULT 1);

-- v30.17: owner cashbox deposits/withdrawals (صندوق المحل / صندوق المحافظ وفوري). Pure money movements, never reports.
CREATE TABLE IF NOT EXISTS box_moves (id TEXT PRIMARY KEY, box TEXT NOT NULL CHECK (box IN ('main','wallets')), kind TEXT NOT NULL CHECK (kind IN ('deposit','withdraw')), amount INTEGER NOT NULL CHECK (amount > 0), note TEXT, ts INTEGER NOT NULL, by_user TEXT);
