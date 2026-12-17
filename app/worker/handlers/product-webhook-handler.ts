import type { Job } from "bullmq";

import type { ProductVariant } from "~/@types/productVariant";
import type { Shop } from "~/@types/shop";
import { updateProductVariants } from "~/api/update-product-variants";
import { deleteProductVariants } from "~/api/delete-product-variants";
import { deleteProductVariantService } from "~/services/delete-product-variant.service";
import {
  markProductVariantSyncResults,
  refreshProductVariantSyncLog,
} from "~/services/refresh-product-variant-sync-log.server";
import { updateMarketFromWebhook } from "~/services/update-market-from-webhook.server";
import type { ProductWebhookJobData } from "~/services/queue";
import {
  marketSyncRepository,
  productVariantSyncRepository,
  shopRepository,
} from "~/repositories/repositories.server";
import { createClient } from "../services/create-client";
import { createOfflineTokenManager } from "../services/offline-token-manager";
import { createProductVariantPayload } from "../services/create-product-variant-payload";
import { fetchShopMarketsConfig } from "../services/fetch-shop-markets-config";
import { getPublishedInAnyMarket } from "../services/get-product-market-publication";
import { fetchAllProductVariants } from "../services/get-product-variants";
import { getProductById } from "../services/get-products";
import { getShopLanguages } from "../services/get-shop-locales";
import { getProductTranslations } from "../services/get-product-translations";
import { yespoProductAction } from "../services/yespo-product-action";

export class ProductNotReadyError extends Error {
  constructor(productGid: string) {
    super(`Product ${productGid} is not readable from Shopify yet`);
    this.name = "ProductNotReadyError";
  }
}

/**
 * Processes one debounced product webhook.
 *
 * Create and update both load the product from the Admin API at run time,
 * so the payload includes the image and collections Shopify attaches after
 * the first products/create. Delete still uses the id from the job, because
 * the product is already gone.
 */
export async function productWebhookHandler(
  data: ProductWebhookJobData,
): Promise<void> {
  const shopData = await shopRepository.getShop(data.shop);
  if (!shopData?.apiKey || !shopData.isProductVariantSyncEnabled) {
    return;
  }

  if (data.topic === "PRODUCTS_DELETE") {
    const numericProductId = data.productGid.split("/").pop();
    await deleteProductVariantService(
      { id: numericProductId },
      shopData.apiKey,
      shopData.id,
      shopData.domain || data.shop,
      shopData.orgId,
      shopData.siteId,
    );
    return;
  }

  await syncProductFromAdmin(data, shopData);
}

/**
 * `failed` listener of the product-webhooks worker. When a create or update
 * job used up its attempts (e.g. Shopify THROTTLED or a stopped token before
 * the rows were written), marks the product's rows failed, so the nightly
 * product retry sends it (while `retriesCount` is below the limit). A delete
 * is left to the retry's orphan step. A job that BullMQ failed for stalling
 * does not reach it (the Worker emits only `stalled`). Never throws.
 */
export async function onProductWebhookJobFailed(
  job: Job<ProductWebhookJobData> | undefined,
  error: Error,
) {
  try {
    console.error(
      `[product-webhook] ${job?.id ?? "unknown job"} failed:`,
      error?.message,
    );
    if (
      !job?.data ||
      job.attemptsMade < (job.opts.attempts ?? 1) ||
      (job.data.topic !== "PRODUCTS_CREATE" &&
        job.data.topic !== "PRODUCTS_UPDATE")
    ) {
      return;
    }
    await productVariantSyncRepository.markProductSyncFailed(
      job.data.shopId,
      job.data.productGid,
    );
  } catch (markError: unknown) {
    console.error(
      "[product-webhook] failed to mark the product's rows failed:",
      markError,
    );
  }
}

async function syncProductFromAdmin(
  data: ProductWebhookJobData,
  shopData: Shop,
): Promise<void> {
  const tokenManager = createOfflineTokenManager(data.shop);
  const accessToken = await tokenManager.getAccessToken();
  if (!accessToken) {
    throw new Error(
      `Product webhook: no valid offline session for ${data.shop}`,
    );
  }

  const apiKey = shopData.apiKey;
  if (!apiKey) return;

  const client = createClient({ shop: data.shop, accessToken, tokenManager });
  const { product, shopCurrency } = await getProductById({
    client,
    productId: data.productGid,
  });

  if (!product) {
    throw new ProductNotReadyError(data.productGid);
  }

  const storedLanguageCode = shopData.defaultLanguageCode ?? null;
  const { languageCode, secondaryLocales } = await getShopLanguages({
    client,
    storedLanguageCode,
  });
  const resolvedCurrency = shopCurrency ?? shopData.defaultCurrency ?? "";

  const variants = await fetchAllProductVariants({ client, product });
  const shopDomain = shopData.domain || data.shop;
  const marketsConfig = await fetchShopMarketsConfig({ client });
  const publishedInAnyMarket = await getPublishedInAnyMarket({
    client,
    productIds: [product.id],
    countries: marketsConfig.countries,
  });
  const isPublishedInAnyMarket = publishedInAnyMarket.get(product.id) ?? false;

  const variantIds = variants.map((variant) => variant.id);
  const existingSyncs =
    variantIds.length > 0
      ? await productVariantSyncRepository.getProductVariantSyncByVariantIds(
          shopData.id,
          variantIds,
        )
      : [];
  const syncByVariantId = new Map(
    existingSyncs.map((row) => [row.variantId, row]),
  );

  const productVariantsData: ProductVariant[] = [];

  if (secondaryLocales.length > 0 && variants.length > 0) {
    const translations = await getProductTranslations({
      client,
      productId: product.id,
      variantGids: variantIds,
      locales: secondaryLocales,
      shopDomain: data.shop,
      productHandle: product.handle,
      collections: (product.collections?.nodes ?? []).map((node) => ({
        id: node.id,
        name: node.title,
      })),
      shop: data.shop,
      categoryId: product.category?.id,
    });
    if (Object.keys(translations.product).length > 0) {
      product.translations = translations.product;
    }
    if (Object.keys(translations.variants).length > 0) {
      product.variantTranslations = translations.variants;
    }
  }

  try {
    for (const variant of variants) {
      const existing = syncByVariantId.get(variant.id);
      const entityUpdatedDate = Math.max(
        new Date(variant.updatedAt).getTime() || 0,
        new Date(product.updatedAt).getTime() || 0,
      );
      const syncUpdatedDate = existing?.updatedAt?.getTime() ?? 0;
      const shouldSend =
        !existing || existing.syncFailed || entityUpdatedDate > syncUpdatedDate;

      if (!shouldSend) continue;

      const action = yespoProductAction(existing);
      const payload = createProductVariantPayload(
        product,
        variant,
        resolvedCurrency,
        shopDomain,
        action,
        existing?.syncedTagKeys ?? [],
        isPublishedInAnyMarket,
      );
      productVariantsData.push(payload);

      await productVariantSyncRepository.createOrUpdateProductVariantSync({
        variantId: variant.id,
        productId: product.id,
        syncedTagKeys: Object.keys(payload.tags ?? {}),
        // Stay failed until Yespo accepts. A thrown request then retries,
        // because a successful row with a newer updatedAt would be skipped.
        syncFailed: true,
        createdAt: variant.createdAt ?? product.createdAt,
        updatedAt: new Date(entityUpdatedDate),
        shop: { connect: { id: shopData.id } },
      });
    }

    if (productVariantsData.length > 0) {
      const response = await updateProductVariants({
        apiKey,
        siteId: shopData.siteId ?? "",
        languageCode,
        productVariants: productVariantsData,
        domain: shopData.domain || data.shop,
        orgId: shopData.orgId,
      });

      // Store the language only after Yespo accepted the request.
      if (languageCode !== storedLanguageCode) {
        await shopRepository.updateShop(data.shop, {
          defaultLanguageCode: languageCode,
          ...(resolvedCurrency ? { defaultCurrency: resolvedCurrency } : {}),
        });
      }

      await markProductVariantSyncResults(
        shopData.id,
        productVariantsData.map((variant) => variant.productId),
        response,
      );
    }

    const trackedVariantGids =
      await productVariantSyncRepository.getVariantIdsByProductId(
        shopData.id,
        product.id,
      );
    const presentVariantGids = new Set(variants.map((variant) => variant.id));
    const orphanedVariantGids = trackedVariantGids.filter(
      (gid) => !presentVariantGids.has(gid),
    );

    if (orphanedVariantGids.length > 0 && shopData.siteId) {
      const acceptedIds = new Set(
        await deleteProductVariants({
          apiKey,
          siteId: shopData.siteId,
          externalVariantIds: orphanedVariantGids.map(
            (gid) => gid.split("/").pop() ?? gid,
          ),
          domain: shopData.domain || data.shop,
          orgId: shopData.orgId,
        }),
      );
      // Rejected variants keep their rows, so the next webhook retries them.
      const acceptedGids = orphanedVariantGids.filter((gid) =>
        acceptedIds.has(gid.split("/").pop() ?? gid),
      );
      await productVariantSyncRepository.deleteByVariantIds(
        shopData.id,
        acceptedGids,
      );
      await marketSyncRepository.deleteByVariantIds(shopData.id, acceptedGids);
    }

    await updateMarketFromWebhook({
      shopId: shopData.id,
      shopifyDomain: data.shop,
      accessToken: (await tokenManager.getAccessToken()) ?? accessToken,
      productGid: product.id,
      isMarketSyncEnabled: shopData.isMarketSyncEnabled ?? false,
      apiKey,
      siteId: shopData.siteId ?? "",
      domain: shopData.domain || data.shop,
      orgId: shopData.orgId,
      tokenManager,
    });
  } finally {
    await refreshProductVariantSyncLog(shopData.id);
  }
}
