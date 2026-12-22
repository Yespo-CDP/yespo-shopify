import type {
  ProductVariantSync,
  ProductVariantSyncCreate,
  ProductVariantSyncUpdate,
} from "~/@types/productVariantSync";

/**
 * Interface for managing product variant sync records in the data store.
 *
 * Provides methods to retrieve, create and update product variant sync records by ids.
 *
 * @interface ProductVariantSyncRepository
 */
export default interface ProductVariantSyncRepository {
  /**
   * Retrieves synced product variants by Shopify variant ids.
   *
   * @param {number} shopId - Shop.id of the shop the records belong to.
   * @param {string[]} variantIds - Shopify variant IDs array (e.g. gid://shopify/ProductVariant/123).
   * @returns {Promise<ProductVariantSync[]>} A promise that resolves to the product variant sync records.
   */
  getProductVariantSyncByVariantIds(
    shopId: number,
    variantIds: string[],
  ): Promise<ProductVariantSync[]>;

  /**
   * Creates a new product variant sync record.
   *
   * @param {ProductVariantSyncCreate} data - The data to be stored.
   * @returns {Promise<ProductVariantSync>} A promise that resolves to the created product variant sync record.
   */
  createProductVariantSync(
    data: ProductVariantSyncCreate,
  ): Promise<ProductVariantSync>;

  /**
   * Creates or updates a product variant sync record.
   *
   * @param {ProductVariantSyncCreate} data - The data to be stored.
   * @returns {Promise<ProductVariantSync>} A promise that resolves to the created or updated product variant sync record.
   */
  createOrUpdateProductVariantSync(
    data: ProductVariantSyncCreate,
  ): Promise<ProductVariantSync>;

  /**
   * Updates an existing product variant sync record identified by variant ID.
   *
   * @param {string} variantId - Shopify variant ID to update the product variant sync record.
   * @param {ProductVariantSyncUpdate} data - The data to update the product variant sync record.
   * @returns {Promise<ProductVariantSync>} A promise that resolves to the updated product variant sync record.
   */
  updateProductVariantSync(
    variantId: string,
    data: ProductVariantSyncUpdate,
  ): Promise<ProductVariantSync>;

  /**
   * Returns all variant IDs currently tracked for a given shop.
   * Used to detect variants that have been deleted from Shopify.
   * With `createdBefore`, only rows whose `createdAt` (the Shopify creation
   * time of the variant) is earlier.
   */
  getVariantIdsByShop(shopId: number, createdBefore?: Date): Promise<string[]>;

  /**
   * Returns all variant IDs tracked for a specific Shopify product GID.
   * Used when a PRODUCTS_DELETE webhook arrives (no variants in payload).
   */
  getVariantIdsByProductId(shopId: number, productId: string): Promise<string[]>;

  /**
   * Removes product variant sync records for the given variant IDs.
   */
  deleteByVariantIds(shopId: number, variantIds: string[]): Promise<void>;

  /**
   * Removes all product variant sync records for a given Shopify product GID.
   */
  deleteByProductId(shopId: number, productId: string): Promise<void>;

  countByShop(shopId: number): Promise<number>;

  countFailedByShop(shopId: number): Promise<number>;

  /**
   * Distinct product GIDs of the shop that have at least one variant Yespo did not accept.
   */
  getFailedProductIdsByShop(shopId: number): Promise<string[]>;

  /**
   * Unique Shopify products that have at least one successfully synced variant.
   */
  countSyncedProductsByShop(shopId: number): Promise<number>;

  /**
   * Sets `syncFailed` of the shop's variants. `false` (Yespo accepted) also
   * resets `retriesCount` to 0.
   */
  setSyncFailed(
    shopId: number,
    variantIds: string[],
    syncFailed: boolean,
  ): Promise<void>;

  /**
   * Marks the shop's variants failed and adds 1 to their `retriesCount`
   * (a Yespo rejection during product retry). An empty list does nothing.
   */
  markRetryFailed(shopId: number, variantIds: string[]): Promise<void>;

  /**
   * Marks every variant of the shop's product failed, leaving `retriesCount`
   * (a product webhook job that used up its attempts).
   */
  markProductSyncFailed(shopId: number, productId: string): Promise<void>;
}
