-- Adiciona dimensões de frete, garagem por conta e estado de pagamento do pedido.
ALTER TABLE sku_inventory
  ADD COLUMN IF NOT EXISTS shipping_width_cm NUMERIC(8,2),
  ADD COLUMN IF NOT EXISTS shipping_height_cm NUMERIC(8,2),
  ADD COLUMN IF NOT EXISTS shipping_length_cm NUMERIC(8,2),
  ADD COLUMN IF NOT EXISTS shipping_weight_kg NUMERIC(8,3),
  ADD COLUMN IF NOT EXISTS shipping_insurance_cents INTEGER NOT NULL DEFAULT 0
    CHECK (shipping_insurance_cents >= 0);

CREATE TABLE IF NOT EXISTS customer_garage_motos (
  garage_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES auth_accounts(id) ON DELETE CASCADE,
  brand VARCHAR(64) NOT NULL,
  model VARCHAR(64) NOT NULL,
  year INTEGER NOT NULL CHECK (year BETWEEN 1900 AND 2100),
  color VARCHAR(64),
  plate VARCHAR(16),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS customer_garage_motos_unique
  ON customer_garage_motos (
    account_id,
    LOWER(brand),
    LOWER(model),
    year
  );

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS payment_status VARCHAR(16) NOT NULL DEFAULT 'PENDING'
  CHECK (payment_status IN ('PENDING', 'PAID'));

