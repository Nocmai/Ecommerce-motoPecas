/** Regras de aplicação do catálogo: consulta pública, criação e disponibilidade por SKU. */
import type {
  CatalogFilter,
  CatalogAvailability,
  CatalogItem,
  CatalogRepository,
  CreateCatalogItemInput,
} from './types.js';

export class CatalogService {
  constructor(private readonly repository: CatalogRepository) {}

  createItem(input: CreateCatalogItemInput): Promise<CatalogItem> {
    return this.repository.createItem(input);
  }

  async findPublicItems(filter: CatalogFilter) {
    const items = await this.repository.findPublicItems(filter);
    const noSpecificParts = !items.some((item) => !item.isUniversal);
    return {
      items,
      noSpecificParts,
      code: noSpecificParts ? 'NO_SPECIFIC_PARTS' : null,
    };
  }

  async getAvailability(
    skuIds: number[]
  ): Promise<{ items: CatalogAvailability[]; missingSkuIds: number[] }> {
    const uniqueIds = [...new Set(skuIds)];
    const items = await this.repository.findAvailability(uniqueIds);
    const foundIds = new Set(items.map((item) => item.skuId));
    return {
      items,
      missingSkuIds: uniqueIds.filter((skuId) => !foundIds.has(skuId)),
    };
  }
}
