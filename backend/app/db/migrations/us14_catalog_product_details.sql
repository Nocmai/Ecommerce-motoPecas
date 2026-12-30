-- Campos descritivos opcionais para exibir categoria, descrição e imagem no catálogo público.
-- Defaults permitem aplicar a migração sem interromper os produtos já cadastrados.
ALTER TABLE sku_inventory
  ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS category VARCHAR(80) NOT NULL DEFAULT 'Geral',
  ADD COLUMN IF NOT EXISTS image_url TEXT;
