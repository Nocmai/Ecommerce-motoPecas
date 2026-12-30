-- backend/app/db/migrations/005b_stock_soft_lock.sql
CREATE TABLE IF NOT EXISTS sku_inventory (
  sku_id BIGINT PRIMARY KEY,
  sku_code VARCHAR(64) NOT NULL UNIQUE,
  quantity INTEGER NOT NULL CHECK (quantity >= 0),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS orders (
  order_id UUID PRIMARY KEY,
  customer_ref VARCHAR(128) NOT NULL,
  channel VARCHAR(16) NOT NULL CHECK (channel IN ('GUEST', 'ACCOUNT')),
  status VARCHAR(32) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS order_items (
  order_id UUID NOT NULL REFERENCES orders(order_id) ON DELETE CASCADE,
  sku_id BIGINT NOT NULL REFERENCES sku_inventory(sku_id),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (order_id, sku_id)
);

CREATE TABLE IF NOT EXISTS audit_logs (
  audit_id BIGSERIAL PRIMARY KEY,
  request_id VARCHAR(64) NOT NULL,
  actor_id VARCHAR(128) NOT NULL,
  actor_role VARCHAR(32) NOT NULL,
  order_id UUID,
  event_type VARCHAR(64) NOT NULL,
  before_state JSONB,
  after_state JSONB,
  metadata JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
