-- Adiciona IDs automáticos, variantes e compatibilidade entre produtos e motos.
CREATE SEQUENCE IF NOT EXISTS catalog_sku_id_seq;

SELECT setval(
  'catalog_sku_id_seq',
  GREATEST(COALESCE((SELECT MAX(sku_id) FROM sku_inventory), 0) + 1, 1),
  FALSE
);

ALTER TABLE sku_inventory
  ALTER COLUMN sku_id SET DEFAULT nextval('catalog_sku_id_seq'),
  ADD COLUMN IF NOT EXISTS size VARCHAR(64),
  ADD COLUMN IF NOT EXISTS color VARCHAR(64);

ALTER SEQUENCE catalog_sku_id_seq OWNED BY sku_inventory.sku_id;

CREATE TABLE IF NOT EXISTS sku_vehicle_compatibility (
  sku_id BIGINT NOT NULL REFERENCES sku_inventory(sku_id) ON DELETE CASCADE,
  vehicle_brand VARCHAR(64) NOT NULL,
  vehicle_model VARCHAR(64) NOT NULL,
  vehicle_year INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS sku_vehicle_compatibility_unique
  ON sku_vehicle_compatibility (
    sku_id,
    LOWER(vehicle_brand),
    LOWER(vehicle_model),
    COALESCE(vehicle_year, -1)
  );

CREATE INDEX IF NOT EXISTS sku_vehicle_compatibility_vehicle_idx
  ON sku_vehicle_compatibility (
    LOWER(vehicle_brand),
    LOWER(vehicle_model),
    vehicle_year,
    sku_id
  );
