import type {
  Shop,
  ShopUpdate,
  ShopCreate,
  ShopWithMarketSyncLogs,
} from "~/@types/shop";

/**
 * Interface defining methods for managing shops in the db.
 */
export default interface ShopRepository {
  /**
   * Retrieves a shop by its URL.
   *
   * @param {string} shopUrl - The unique URL identifier of the shop.
   * @returns {Promise<Shop | null>} A promise that resolves to the Shop object if found, or null otherwise.
   */
  getShop(shopUrl: string): Promise<Shop | null>;

  /**
   * Retrieves a shop by its domain.
   *
   * @param {string} domain - The unique domain identifier of the shop.
   * @returns {Promise<Shop | null>} A promise that resolves to the Shop object if found, or null otherwise.
   */
  getShopByDomain(domain: string): Promise<Shop | null>;

  /**
   * Creates a new shop record in the db.
   *
   * @param {ShopCreate} data - The data used to create the shop.
   * @returns {Promise<Shop>} A promise that resolves to the newly created Shop object.
   */
  createShop(data: ShopCreate): Promise<Shop>;

  /**
   * Updates an existing shop identified by its URL.
   *
   * @param {string} shopUrl - The unique URL identifier of the shop to update.
   * @param {ShopUpdate} data - The data used to update the shop.
   * @returns {Promise<Shop>} A promise that resolves to the updated Shop object.
   */
  updateShop(shopUrl: string, data: ShopUpdate): Promise<Shop>;

  /**
   * Claims a one-time product-sync rollout for a shop.
   * Succeeds only while `productSyncAutoEnable` is still true and an API key exists.
   *
   * @param {string} shopUrl - The unique URL identifier of the shop.
   * @param {boolean} isMarketSyncEnabled - Whether this shop has markets to sync.
   * @returns {Promise<boolean>} True when this call won the claim.
   */
  claimProductSyncRollout(
    shopUrl: string,
    isMarketSyncEnabled: boolean,
  ): Promise<boolean>;

  /**
   * Restores a shop to the pre-rollout state after a failed enable.
   *
   * @param {string} shopUrl - The unique URL identifier of the shop.
   * @param {boolean} isMarketSyncEnabled - Market sync flag to put back.
   * @returns {Promise<void>}
   */
  releaseProductSyncRollout(
    shopUrl: string,
    isMarketSyncEnabled: boolean,
  ): Promise<void>;

  /**
   * Returns active shops eligible for market sync cron, each with the minimal
   * MarketSyncLog fields (status + updatedAt) needed to tell which shops are due
   * and pick first the shops with a country synced longest ago.
   */
  getShopsForMarketSync(): Promise<ShopWithMarketSyncLogs[]>;

  /**
   * Returns the URL of every shop in the database. Used by the one-time offline
   * token migration to enqueue a job per shop.
   */
  getAllShops(): Promise<{ shopUrl: string }[]>;

  /**
   * Returns the URL of every active shop without a key for signing event data.
   * Used by the seeding script to enqueue a job per shop.
   */
  getShopUrlsWithoutPublicApiKey(): Promise<{ shopUrl: string }[]>;

  /**
   * Returns the id and URL of every active shop with product sync enabled and
   * an API key. Used by the daily product retry cron to enqueue a job per shop.
   */
  getShopsForProductRetry(): Promise<{ id: number; shopUrl: string }[]>;

  /** Active shops connected to Yespo, for the token cron. Without the API key. */
  getShopsForYespoToken(): Promise<
    { id: number; shopUrl: string; yespoTokenExpires: Date | null }[]
  >;

  /**
   * Saves the expiry of the token Yespo accepted, unless the shop row changed after
   * `updatedAt` (reconnected, disconnected or uninstalled meanwhile).
   */
  saveYespoTokenExpires(
    shopId: number,
    updatedAt: Date | null,
    expires: Date,
  ): Promise<void>;
}
