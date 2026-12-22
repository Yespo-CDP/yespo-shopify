import { marketSyncRepository, shopMarketRepository } from "~/repositories/repositories.server";
import type { MarketProductItem } from "~/api/update-market-products";
import { updateMarketProducts } from "~/api/update-market-products";
import { createClient } from "~/worker/services/create-client";
import type { OfflineTokenManager } from "~/worker/services/offline-token-manager";
import { fetchShopMarketsConfig } from "~/worker/services/fetch-shop-markets-config";
import { getProductContextualPricing } from "~/worker/services/get-product-contextual-pricing";
import { computeContentHash } from "~/worker/services/compute-content-hash";
import {
  applyMarketClearing,
  resolveMarketUrls,
} from "~/worker/services/resolve-market-urls";
import type { ShopMarketConfig } from "~/@types/shopMarketsConfig";

function computeMarketHash(item: MarketProductItem): string {
  return computeContentHash({
    price: item.price,
    oldPrice: item.oldPrice ?? null,
    currency: item.currency,
    isInStock: item.isInStock,
    urls: item.urls ?? null,
    remove: item.remove ?? null,
  });
}

/**
 * Syncs market-specific prices, stock and URLs for a single product to Yespo
 * after a PRODUCTS_CREATE or PRODUCTS_UPDATE webhook.
 *
 * Flow:
 *  1. Fetch active markets config from Shopify.
 *  2. Fetch contextual pricing. A market with catalogs includes this product
 *     when it is published on one of them. A market with no catalog includes
 *     it when it is an active product published to the Online Store.
 *  3. Skip variants that are not sold in a market.
 *  4. Build market items and compute content hashes.
 *  5. Compare against stored MarketSync records — only send changed items.
 *  6. Call POST /v1/markets and update the MarketSync table.
 */
export async function updateMarketFromWebhook({
  shopId,
  shopifyDomain,
  accessToken,
  productGid,
  isMarketSyncEnabled,
  apiKey,
  siteId,
  domain,
  orgId,
  tokenManager,
}: {
  shopId: number;
  shopifyDomain: string;
  accessToken: string;
  productGid: string;
  isMarketSyncEnabled: boolean;
  apiKey: string;
  siteId: string;
  domain: string;
  orgId?: number | null;
  tokenManager?: OfflineTokenManager;
}): Promise<void> {
  if (!isMarketSyncEnabled) return;

  const client = createClient({
    shop: shopifyDomain,
    accessToken,
    tokenManager,
  });

  const marketsConfig = await fetchShopMarketsConfig({ client });
  if (!marketsConfig.countries.length) return;

  // Rows used to be stored with the numeric product id. Read them too, so the
  // first webhook after the switch to the GID replaces or clears them.
  const legacyProductId = productGid.split("/").pop() ?? productGid;
  const productIds = [productGid, legacyProductId];

  const previousShopMarkets = await shopMarketRepository.getByShopId(shopId);
  const previousLocalesByMarketId = new Map(
    previousShopMarkets.map((market) => [market.marketId, market.locales]),
  );

  const pricing = await getProductContextualPricing({
    client,
    productGid,
    config: marketsConfig,
  });

  if (!pricing) return;

  const { handle, publishedInCountry, variants } = pricing;

  // Build countryCode → ShopMarketConfig lookup
  const countryToMarket = new Map<string, ShopMarketConfig>();
  for (const market of marketsConfig.markets) {
    for (const country of market.countries) {
      countryToMarket.set(country, market);
    }
  }

  const currentCountrySet = new Set(marketsConfig.countries);

  // All country codes that have ever been synced for this shop.
  // Any code absent from the current Shopify markets is a removed market.
  const allSyncedCountries =
    await marketSyncRepository.getSyncedCountryCodes(shopId);
  const removedCountries = allSyncedCountries.filter(
    (cc) => !currentCountrySet.has(cc),
  );

  // For removed countries: find records belonging to this product, send
  // isInStock: 0 to Yespo and delete from DB.
  if (removedCountries.length > 0) {
    const orphanedRecords = await marketSyncRepository.getByKeys(
      shopId,
      variants.flatMap((v) =>
        removedCountries.flatMap((cc) =>
          productIds.map((productId) => ({
            productId,
            variantId: v.variantId,
            countryCode: cc,
          })),
        ),
      ),
    );

    if (orphanedRecords.length > 0) {
      const orphansByCountry = new Map<string, MarketProductItem[]>();
      const removedAt = new Date().toISOString();
      for (const record of orphanedRecords) {
        const numericVariantId =
          record.variantId.split("/").pop() ?? record.variantId;
        const item: MarketProductItem = {
          productId: numericVariantId,
          updatedDate: removedAt,
          isInStock: 0,
        };
        const list = orphansByCountry.get(record.countryCode) ?? [];
        // A variant can have both a GID and a numeric row: send it once.
        if (!list.some((i) => i.productId === numericVariantId)) {
          list.push(item);
        }
        orphansByCountry.set(record.countryCode, list);
      }

      const orphanMarkets = Array.from(orphansByCountry.entries()).map(
        ([marketId, products]) => ({ marketId, products }),
      );
      const { failedItems } = await updateMarketProducts({
        apiKey,
        siteId,
        markets: orphanMarkets,
        domain,
        orgId,
      });
      // Rows of rejected variants stay, so the next webhook or full sync retries them.
      const failed = new Set(failedItems);
      await marketSyncRepository.deleteManyByKeys(
        shopId,
        orphanedRecords
          .filter((r) => !failed.has(r.variantId.split("/").pop() ?? r.variantId))
          .map((r) => ({
            productId: r.productId,
            variantId: r.variantId,
            countryCode: r.countryCode,
          })),
      );
    }
  }

  // Load existing MarketSync records for this product in current countries
  const existingRecords = await marketSyncRepository.getByKeys(
    shopId,
    variants.flatMap((v) =>
      marketsConfig.countries.flatMap((cc) =>
        productIds.map((productId) => ({
          productId,
          variantId: v.variantId,
          countryCode: cc,
        })),
      ),
    ),
  );

  // A numeric row may hold what Yespo has now, newer than the GID row's hash.
  // Treat the hash as unknown so the current data is sent.
  const existingHashMap = new Map<string, string | null | undefined>();
  for (const r of existingRecords) {
    const key = `${r.variantId}:${r.countryCode}`;
    const legacy = r.productId !== productGid || existingHashMap.has(key);
    existingHashMap.set(key, legacy ? undefined : r.contentHash);
  }

  // changed items to send + DB records to upsert
  const changedByCountry = new Map<string, MarketProductItem[]>();
  const upserts: Array<{
    productId: string;
    variantId: string;
    countryCode: string;
    contentHash: string;
  }> = [];

  for (const variant of variants) {
    const numericVariantId = variant.variantId.split("/").pop() ?? variant.variantId;

    for (const cc of marketsConfig.countries) {
      if (!publishedInCountry[cc]) continue;

      const countryPricing = variant.perCountry[cc];
      if (!countryPricing?.price?.amount || !countryPricing.price.currencyCode) {
        continue;
      }

      const price = parseFloat(countryPricing.price.amount);
      if (Number.isNaN(price)) continue;

      const isInStock: 0 | 1 =
        variant.inventoryQuantity == null || variant.inventoryQuantity > 0
          ? 1
          : 0;

      const item: MarketProductItem = {
        productId: numericVariantId,
        updatedDate: variant.updatedAt,
        price,
        currency: countryPricing.price.currencyCode,
        isInStock,
      };

      const compareAt = countryPricing.compareAtPrice?.amount
        ? parseFloat(countryPricing.compareAtPrice.amount)
        : 0;

      const market = countryToMarket.get(cc);
      const previousLocales = market
        ? (previousLocalesByMarketId.get(market.id) ?? [])
        : [];
      Object.assign(
        item,
        applyMarketClearing({
          price,
          compareAt,
          resolved: resolveMarketUrls(
            market,
            handle,
            previousLocales,
            numericVariantId,
          ),
        }),
      );

      const newHash = computeMarketHash(item);
      const existingHash = existingHashMap.get(`${variant.variantId}:${cc}`);

      if (newHash === existingHash) continue;

      if (!changedByCountry.has(cc)) changedByCountry.set(cc, []);
      changedByCountry.get(cc)!.push(item);

      upserts.push({
        productId: productGid,
        variantId: variant.variantId,
        countryCode: cc,
        contentHash: newHash,
      });
    }
  }

  if (changedByCountry.size > 0) {
    const markets = Array.from(changedByCountry.entries()).map(
      ([marketId, products]) => ({ marketId, products }),
    );

    const { failedItems } = await updateMarketProducts({
      apiKey,
      siteId,
      markets,
      domain,
      orgId,
    });
    // No hash for rejected variants, so the next webhook sends them again.
    const failed = new Set(failedItems);
    const saved = upserts.filter(
      (u) => !failed.has(u.variantId.split("/").pop() ?? u.variantId),
    );

    await Promise.all(
      saved.map((u) =>
        marketSyncRepository.createOrUpdate({
          productId: u.productId,
          variantId: u.variantId,
          countryCode: u.countryCode,
          contentHash: u.contentHash,
          shop: { connect: { id: shopId } },
        }),
      ),
    );

    // The GID row now holds the state: drop the numeric row it replaces.
    const savedKeys = new Set(
      saved.map((u) => `${u.variantId}:${u.countryCode}`),
    );
    await marketSyncRepository.deleteManyByKeys(
      shopId,
      existingRecords
        .filter(
          (r) =>
            r.productId !== productGid &&
            savedKeys.has(`${r.variantId}:${r.countryCode}`),
        )
        .map((r) => ({
          productId: r.productId,
          variantId: r.variantId,
          countryCode: r.countryCode,
        })),
    );
  }

  // Enabled country, product no longer in its catalog. Same signal as a
  // removed market: isInStock 0, then drop the local row Yespo accepted.
  const unpublishedRecords = existingRecords.filter(
    (record) => !publishedInCountry[record.countryCode],
  );
  if (unpublishedRecords.length === 0) return;

  const unpublishedByCountry = new Map<string, typeof unpublishedRecords>();
  const removedAt = new Date().toISOString();
  for (const record of unpublishedRecords) {
    const list = unpublishedByCountry.get(record.countryCode) ?? [];
    list.push(record);
    unpublishedByCountry.set(record.countryCode, list);
  }

  const unpublishedMarkets = Array.from(unpublishedByCountry.entries()).map(
    ([marketId, records]) => ({
      marketId,
      // A variant can have both a GID and a numeric row: send it once.
      products: [
        ...new Set(
          records.map(
            (record) => record.variantId.split("/").pop() ?? record.variantId,
          ),
        ),
      ].map((productId) => ({
        productId,
        updatedDate: removedAt,
        isInStock: 0 as const,
      })),
    }),
  );

  const response = await updateMarketProducts({
    apiKey,
    siteId,
    markets: unpublishedMarkets,
    domain,
    orgId,
  });
  const failed = new Set(response.failedItems);
  await marketSyncRepository.deleteManyByKeys(
    shopId,
    unpublishedRecords
      .filter(
        (record) =>
          !failed.has(record.variantId.split("/").pop() ?? record.variantId),
      )
      .map((record) => ({
        productId: record.productId,
        variantId: record.variantId,
        countryCode: record.countryCode,
      })),
  );
}
