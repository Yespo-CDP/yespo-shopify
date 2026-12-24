import type { PrismaClient } from "@prisma/client";

import type {
  Shop,
  ShopCreate,
  ShopUpdate,
  ShopWithMarketSyncLogs,
} from "~/@types/shop";
import {
  revealShopApiKey,
  sealShopApiKeyWrite,
} from "~/services/api-key-crypto.server";
import type IShopRepository from "./shopRepository.server";

/**
 * Implementation of the ShopRepository interface using Prisma ORM.
 *
 * Provides methods to perform CRUD operations on the Shop entity
 * within the database.
 */
export default class ShopRepositoryImpl implements IShopRepository {
  /**
   * Creates a new ShopRepositoryImpl instance.
   *
   * @param {PrismaClient} database - The Prisma client instance used for database operations.
   */
  constructor(readonly database: PrismaClient) {}

  /**
   * Retrieves a shop by its URL.
   *
   * @param {string} shopUrl - The unique URL identifier of the shop.
   * @returns {Promise<Shop | null>} A promise that resolves to the Shop object if found, or null otherwise.
   */
  async getShop(shopUrl: string): Promise<Shop | null> {
    const shop = await this.database.shop.findFirst({
      where: { shopUrl },
    });
    return shop ? revealShopApiKey(shop) : null;
  }

  /**
   * Retrieves a shop by its domain.
   *
   * @param {string} domain - The unique domain identifier of the shop.
   * @returns {Promise<Shop | null>} A promise that resolves to the Shop object if found, or null otherwise.
   */
  async getShopByDomain(domain: string): Promise<Shop | null> {
    const shop = await this.database.shop.findFirst({
      where: { domain },
    });
    return shop ? revealShopApiKey(shop) : null;
  }

  /**
   * Creates a new shop record.
   *
   * @param {ShopCreate} data - The data used to create the shop.
   * @returns {Promise<Shop>} A promise that resolves to the newly created Shop object.
   */
  async createShop(data: ShopCreate): Promise<Shop> {
    const shop = await this.database.shop.create({
      data: sealShopApiKeyWrite(data),
    });
    return revealShopApiKey(shop);
  }

  /**
   * Updates an existing shop by its URL.
   *
   * @param {string} shopUrl - The unique URL identifier of the shop to update.
   * @param {ShopUpdate} data - The data used to update the shop.
   * @returns {Promise<Shop>} A promise that resolves to the updated Shop object.
   */
  async updateShop(shopUrl: string, data: ShopUpdate): Promise<Shop> {
    const shop = await this.database.shop.findFirst({
      where: {
        OR: [
          { shopUrl },
          { domain: shopUrl },
        ],
      },
    });

    if (!shop) {
      throw new Error("Shop not found");
    }

    const updated = await this.database.shop.update({
      where: { id: shop.id },
      data: sealShopApiKeyWrite(data),
    });
    return revealShopApiKey(updated);
  }

  /**
   * Claims a one-time product-sync rollout for a shop.
   * The conditional update is the lock: a second caller sees count 0.
   *
   * @param {string} shopUrl - The unique URL identifier of the shop.
   * @param {boolean} isMarketSyncEnabled - Whether this shop has markets to sync.
   * @returns {Promise<boolean>} True when this call won the claim.
   */
  async claimProductSyncRollout(
    shopUrl: string,
    isMarketSyncEnabled: boolean,
  ): Promise<boolean> {
    const result = await this.database.shop.updateMany({
      where: {
        shopUrl,
        productSyncAutoEnable: true,
        apiKey: { not: null },
      },
      data: {
        isProductVariantSyncEnabled: true,
        isMarketSyncEnabled,
        productSyncAutoEnable: false,
        productSyncNoticePending: true,
      },
    });

    return result.count === 1;
  }

  /**
   * Restores a shop to the pre-rollout state after a failed enable.
   *
   * @param {string} shopUrl - The unique URL identifier of the shop.
   * @param {boolean} isMarketSyncEnabled - Market sync flag to put back.
   * @returns {Promise<void>}
   */
  async releaseProductSyncRollout(
    shopUrl: string,
    isMarketSyncEnabled: boolean,
  ): Promise<void> {
    await this.database.shop.updateMany({
      where: { shopUrl },
      data: {
        isProductVariantSyncEnabled: false,
        isMarketSyncEnabled,
        productSyncAutoEnable: true,
        productSyncNoticePending: false,
      },
    });
  }

  /**
   * Deletes a shop by its URL.
   *
   * @param {string} shopUrl - The unique URL identifier of the shop to delete.
   * @returns {Promise<Shop>} A promise that resolves to the deleted Shop object.
   */
  async deleteShop(shopUrl: string): Promise<Shop> {
    const shop = await this.database.shop.delete({
      where: { shopUrl },
    });
    return revealShopApiKey(shop);
  }

  async getShopsForMarketSync(): Promise<ShopWithMarketSyncLogs[]> {
    const shops = await this.database.shop.findMany({
      where: {
        active: true,
        isMarketSyncEnabled: true,
        apiKey: { not: null },
      },
      include: {
        marketSyncLogs: {
          select: { status: true, updatedAt: true },
        },
      },
    });
    return shops.flatMap((shop) => {
      try {
        return [revealShopApiKey(shop)];
      } catch (error) {
        console.error(
          `Market sync: skipping ${shop.shopUrl}: ${(error as Error).message}`,
        );
        return [];
      }
    });
  }

  async getAllShops(): Promise<{ shopUrl: string }[]> {
    return this.database.shop.findMany({ select: { shopUrl: true } });
  }

  async getShopUrlsWithoutPublicApiKey(): Promise<{ shopUrl: string }[]> {
    return this.database.shop.findMany({
      where: { active: true, publicApiKey: null },
      select: { shopUrl: true },
    });
  }

  async getShopsForProductRetry(): Promise<{ id: number; shopUrl: string }[]> {
    return this.database.shop.findMany({
      where: {
        active: true,
        isProductVariantSyncEnabled: true,
        apiKey: { not: null },
      },
      select: { id: true, shopUrl: true },
    });
  }

  async getShopsForYespoToken(): Promise<
    { id: number; shopUrl: string; yespoTokenExpires: Date | null }[]
  > {
    return this.database.shop.findMany({
      where: {
        active: true,
        // Disconnecting the account stores an empty key.
        AND: [{ apiKey: { not: null } }, { apiKey: { not: "" } }],
      },
      select: { id: true, shopUrl: true, yespoTokenExpires: true },
    });
  }

  async saveYespoTokenExpires(
    shopId: number,
    updatedAt: Date | null,
    expires: Date,
  ): Promise<void> {
    await this.database.shop.updateMany({
      where: { id: shopId, updatedAt },
      data: { yespoTokenExpires: expires },
    });
  }
}
