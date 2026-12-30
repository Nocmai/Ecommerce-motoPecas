export interface VehicleCompatibility {
  brand: string;
  model: string;
  year?: number | null;
}

export interface CreateCatalogItemInput {
  skuCode: string;
  name: string;
  priceCents: number;
  initialStock: number;
  size?: string | null;
  color?: string | null;
  // Detalhes opcionais exibidos nos cards públicos do catálogo.
  description?: string;
  category?: string;
  imageUrl?: string | null;
  isUniversal: boolean;
  compatibilities: VehicleCompatibility[];
}

export interface CatalogItem {
  skuId: number;
  skuCode: string;
  name: string;
  priceCents: number;
  stockQty: number;
  version: number;
  size: string | null;
  color: string | null;
  // Valores persistidos para apresentar informações completas ao cliente.
  description: string;
  category: string;
  imageUrl: string | null;
  isUniversal: boolean;
  compatibilities: VehicleCompatibility[];
}

export interface CatalogAvailability {
  skuId: number;
  skuCode: string;
  stockQty: number;
  version: number;
}

export interface CatalogFilter {
  brand?: string;
  model?: string;
  year?: number;
}

export interface CatalogRepository {
  createItem(input: CreateCatalogItemInput): Promise<CatalogItem>;
  findPublicItems(filter: CatalogFilter): Promise<CatalogItem[]>;
  findAvailability(skuIds: number[]): Promise<CatalogAvailability[]>;
}
