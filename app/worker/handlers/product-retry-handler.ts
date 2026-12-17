import type { GraphQLClient } from "@shopify/graphql-client";
import type { Job } from "bullmq";

import type { ProductVariant } from "~/@types/productVariant";
import type { ProductVariantSync } from "~/@types/productVariantSync";
import type { ShopMarketsConfig } from "~/@types/shopMarketsConfig";
import {
  shopRepository,
  marketSyncRepository,
  productVariantSyncRepository,
  productVariantSyncLogRepository,
} from "~/repositories/repositories.server";
import { updateProductVariants } from "~/api/update-product-variants";
import { deleteProductVariants } from "~/api/delete-product-variants";
import type { ProductRetryJobData } from "~/services/queue";
import { createClient } from "../services/create-client";
import { createOfflineTokenManager } from "../services/offline-token-manager";
import { withRequestPacing } from "../services/shopify-request-pacing";
import { getProducts } from "../services/get-products";
import { getProductVariantsCount } from "../services/get-product-variants-count";
import { getMissingVariantIds } from "../services/get-missing-variant-ids";
import { fetchAllProductVariants } from "../services/get-product-variants";
import { createProductVariantPayload } from "../services/create-product-variant-payload";
import { yespoProductAction } from "../services/yespo-product-action";
import { fetchShopMarketsConfig } from "../services/fetch-shop-markets-config";
import { getPublishedInAnyMarket } from "../services/get-product-market-publication";
import { getShopLanguages } from "../services/get-shop-locales";
import {
  getProductTranslations,
  type ProductTranslationsResult,
} from "../services/get-product-translations";
import { sendLogEvent } from "~/api/send-log-event";
import {
  EVENT_MESSAGES,
  PRODUCT_RETRY_STALE_LOG_MS,
  PRODUCT_SYNC_MAX_RETRIES,
} from "~/config/constants";
import { markProductVariantSyncResults } from "~/services/refresh-product-variant-sync-log.server";

const PRODUCTS_CHUNK_SIZE = 50;
const VARIANTS_API_CHUNK_SIZE = 500;

export type ProductRetryStatus =
  | "complete"
  | "error"
  | "cancelled"
  | "not_found"
  | "inactive"
  | "sync_disabled"
  | "no_api_key"
  | "no_session"
  | "in_progress";

export interface ProductRetryResult {
  status: ProductRetryStatus;
  totalCount?: number;
  syncedCount?: number;
  failedCount?: number;
  skippedCount?: number;
  /**
   * Failed variants not sent because they used up PRODUCT_SYNC_MAX_RETRIES;
   * also counted in `failedCount`.
   */
  exhaustedCount?: number;
  /** Orphaned variants Yespo accepted to delete. */
  deletedCount?: number;
  errorMessage?: string;
}

/**
 * Sets ERROR on the shop's product sync log if it is still IN_PROGRESS, like
 * `markUnfinishedSyncLogsAsError` in worker.ts. Never throws.
 */
export async function markProductRetryLogAsError(shopId: number) {
  try {
    const log =
      await productVariantSyncLogRepository.getProductVariantSyncLogByShopId(
        shopId,
      );
    if (log?.status === "IN_PROGRESS") {
      await productVariantSyncLogRepository.createOrUpdateProductVariantSyncLog(
        { status: "ERROR", shop: { connect: { id: shopId } } },
      );
    }
  } catch (error: unknown) {
    console.error(
      `[product-retry] failed to mark the sync log as ERROR for shop ${shopId}:`,
      error,
    );
  }
}

/**
 * `failed` listener of the product-retry worker (a job whose processor threw).
 * A job that stalled more than `maxStalledCount` times does not reach it: BullMQ
 * fails it in Redis and the Worker emits only `stalled`, so its IN_PROGRESS log
 * waits for PRODUCT_RETRY_STALE_LOG_MS. Never throws.
 */
export async function onProductRetryJobFailed(
  job: Job<ProductRetryJobData> | undefined,
  error: Error,
) {
  console.error(
    `[product-retry] ${job?.data?.shop ?? "unknown job"} failed:`,
    error?.message,
  );
  if (job?.data) await markProductRetryLogAsError(job.data.shopId);
}

/**
 * Product retry of one shop: the same full product sync the worker runs when
 * the merchant enables it (`productSyncHandler`), without the market sync, the
 * PRODUCT_SYNC_ENABLED event and changes to the shop's flags. Shopify Admin
 * requests are paced (`withRequestPacing`, `data.delayMs`). By default a
 * variant is sent only when it has no ProductVariantSync row or the row is
 * failed with `retriesCount` below PRODUCT_SYNC_MAX_RETRIES; a Yespo rejection
 * adds 1 to it. `data.includeExhausted` also sends failed rows at the limit;
 * `data.includeSynced` sends every variant.
 *
 * @param data - The job data.
 * @param options.resumed - The job was restarted after the worker stopped
 * (`job.stalledCounter > 0`): the IN_PROGRESS log is its own.
 * @returns The result for the worker log. Never throws.
 */
export async function productRetryHandler(
  data: ProductRetryJobData,
  { resumed }: { resumed: boolean },
): Promise<ProductRetryResult> {
  const { shop: shopUrl, shopId } = data;
  // Whether an IN_PROGRESS log belongs to this job, so an early exit or an
  // error may set it to ERROR. Another sync's log is never touched.
  let ownsLog = resumed;

  // A restarted job closes the IN_PROGRESS log of its interrupted run.
  const exit = async (
    status: ProductRetryStatus,
  ): Promise<ProductRetryResult> => {
    if (resumed) await markProductRetryLogAsError(shopId);
    return { status };
  };

  try {
    const shop = await shopRepository.getShop(shopUrl);
    if (!shop) return await exit("not_found");
    if (shop.active !== true) return await exit("inactive");
    if (!shop.isProductVariantSyncEnabled) return await exit("sync_disabled");
    if (!shop.apiKey) return await exit("no_api_key");

    if (!resumed) {
      // Another sync (e.g. a data-sync after Enable) is running, unless its
      // log was not written for PRODUCT_RETRY_STALE_LOG_MS (a crashed sync).
      const log =
        await productVariantSyncLogRepository.getProductVariantSyncLogByShopId(
          shopId,
        );
      if (
        log?.status === "IN_PROGRESS" &&
        !(
          log.updatedAt &&
          Date.now() - log.updatedAt.getTime() > PRODUCT_RETRY_STALE_LOG_MS
        )
      ) {
        return { status: "in_progress" };
      }
    }

    const tokenManager = createOfflineTokenManager(shopUrl);
    const accessToken = await tokenManager.getAccessToken();
    if (!accessToken) return await exit("no_session");

    await productVariantSyncLogRepository.createOrUpdateProductVariantSyncLog({
      status: "IN_PROGRESS",
      skippedCount: 0,
      syncedCount: 0,
      failedCount: 0,
      totalCount: 0,
      shop: { connect: { id: shopId } },
    });
    ownsLog = true;

    const client = withRequestPacing(
      createClient({ shop: shopUrl, accessToken, tokenManager }),
      { minIntervalMs: data.delayMs },
    );

    return await syncProducts(
      client,
      shopUrl,
      shop.apiKey,
      shopId,
      shop.orgId,
      shop.siteId,
      data.includeSynced,
      data.includeExhausted === true,
      // A run restarted after a stall already counted its first attempts.
      !resumed,
    );
  } catch (error: unknown) {
    console.error(`[product-retry] ${shopUrl}: error`, error);
    if (ownsLog) await markProductRetryLogAsError(shopId);
    return {
      status: "error",
      errorMessage: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * A copy of `productSyncHandler` (product-sync-handler.ts), kept line by line
 * so a change there is easy to repeat here. It differs only in: the client is
 * passed in; the send criterion (`shouldSend`: no row, a failed row below the
 * retry limit, `includeExhausted` or `includeSynced`); a rejection adds 1 to
 * `retriesCount`; a product with no variant to send is skipped before its
 * translations are requested; the shop is read again before every page,
 * before and after a page is sent and on a chunk error, and the run stops
 * (without orphans, a Yespo event, or creating again a deleted log) once sync
 * is disabled, the shop is inactive or its API key changed; a run restarted
 * after a stall does not add to `retriesCount`; a progress line per page;
 * before a page is sent its rows are read again and variants a product
 * webhook accepted or deleted meanwhile are skipped; orphans are only rows
 * created before the run started that Shopify no longer has; it returns a
 * result.
 * tests/unit/worker/handlers/product-retry-handler.test.ts checks the parity.
 */
async function syncProducts(
  client: GraphQLClient,
  shop: string,
  apiKey: string,
  shopId: number,
  orgId: number | null | undefined,
  siteId: string | null | undefined,
  includeSynced: boolean,
  includeExhausted: boolean,
  countRetries: boolean,
): Promise<ProductRetryResult> {
  console.log(`⏳ Synchronizing products start for ${shop}`);
  // Retry: a run takes hours, so variants created meanwhile (by product
  // webhooks) are not orphans, even if their product's page was already read.
  const runStartedAt = new Date();

  const variantsCount = await getProductVariantsCount({ client });

  const shopData = await shopRepository.getShop(shop);
  const logDomain = shopData?.domain || shop;
  const storedLanguageCode = shopData?.defaultLanguageCode ?? null;

  // Resolve languageCode and the locales to translate once at the start.
  const { languageCode, secondaryLocales } = await getShopLanguages({
    client,
    storedLanguageCode,
  });
  const hasTranslations = secondaryLocales.length > 0;
  let marketsConfig: ShopMarketsConfig | undefined;

  // Persist defaultLanguageCode after the first batch when none is stored yet.
  let needsLanguageCodePersist = languageCode !== storedLanguageCode;

  let cursor: string | null | undefined = null;
  let shopCurrency = "";
  let totalSkippedCount = 0;
  let totalFailedCount = 0;
  let totalSyncedCount = 0;
  let deletedCount = 0;
  let cancelled = false;
  let page = 0;
  // Collects every Shopify variant GID seen across all pages.
  // Used after the loop to find variants deleted from Shopify.
  const seenVariantIds = new Set<string>();
  // Retry: the send criterion, also used to skip a whole product.
  const shouldSend = (row: ProductVariantSync | undefined) =>
    includeSynced ||
    !row ||
    (row.syncFailed &&
      (includeExhausted || row.retriesCount < PRODUCT_SYNC_MAX_RETRIES));
  let totalExhaustedCount = 0;
  // Retry: read the shop again, so disabling sync or changing the account
  // stops a run that takes hours.
  const shopUnchanged = async () => {
    const currentShop = await shopRepository.getShop(shop);
    return (
      currentShop?.active === true &&
      currentShop.isProductVariantSyncEnabled === true &&
      currentShop.apiKey === apiKey
    );
  };
  const stop = () => {
    console.log(
      `[product-retry] ${shop}: stopped — sync disabled or account changed`,
    );
    cancelled = true;
    cursor = null;
  };

  try {
    do {
      try {
        // Read once, inside the chunk try: a failure is logged to Yespo and
        // ends the sync with ERROR like any other chunk error.
        marketsConfig ??= await fetchShopMarketsConfig({ client });

        if (await shopUnchanged()) {
          const response = await getProducts({
            client,
            count: PRODUCTS_CHUNK_SIZE,
            cursor,
          });
          const products = response.products;
          cursor = response.cursor;
          shopCurrency = response.shopCurrency ?? shopCurrency;
          const publishedInAnyMarket = await getPublishedInAnyMarket({
            client,
            productIds: products.map((product) => product.id),
            countries: marketsConfig.countries,
          });

          let productVariantsData: ProductVariant[] = [];
          // Retry: the variant GID of each payload, for the read before the send.
          const payloadVariantIds: string[] = [];
          let chunkSkippedCount = 0;
          let chunkFailedCount = 0;
          // Retry: failed variants not sent (retry limit reached).
          let chunkExhaustedCount = 0;

          for (const product of products) {
            const variants = await fetchAllProductVariants({ client, product });

            // Read once, before the translations: a product with no variant
            // to send is skipped without requesting them.
            const variantIds = variants.map((variant) => variant.id);
            const productVariantSyncs =
              await productVariantSyncRepository.getProductVariantSyncByVariantIds(
                shopId,
                variantIds,
              );
            const rowOf = (variantId: string) =>
              productVariantSyncs.find((row) => row.variantId === variantId);

            if (
              !includeSynced &&
              !variants.some((variant) => shouldSend(rowOf(variant.id)))
            ) {
              for (const variant of variants) {
                // Seen, so the orphan step below does not delete them.
                seenVariantIds.add(variant.id);
                if (rowOf(variant.id)?.syncFailed) chunkExhaustedCount++;
                else chunkSkippedCount++;
              }
              continue;
            }

            const productTranslations = hasTranslations
              ? await getProductTranslations({
                  client,
                  productId: product.id,
                  variantGids: variants.map((v) => v.id),
                  locales: secondaryLocales,
                  shopDomain: shop,
                  productHandle: product.handle,
                  collections: (product.collections?.nodes ?? []).map((n) => ({
                    id: n.id,
                    name: n.title,
                  })),
                  shop,
                  categoryId: product.category?.id,
                })
              : ({
                  product: {},
                  variants: {},
                } satisfies ProductTranslationsResult);

            if (Object.keys(productTranslations.product).length > 0) {
              product.translations = productTranslations.product;
            }
            if (Object.keys(productTranslations.variants).length > 0) {
              product.variantTranslations = productTranslations.variants;
            }

            for (const variant of variants) {
              seenVariantIds.add(variant.id);

              const productVariantSync = productVariantSyncs.find(
                (value) => value.variantId === variant.id,
              );

              const variantUpdatedDate =
                new Date(variant.updatedAt)?.getTime() ?? 0;
              const productUpdatedDate =
                new Date(product.updatedAt)?.getTime() ?? 0;
              const entityUpdatedDate = Math.max(
                variantUpdatedDate,
                productUpdatedDate,
              );

              // Retry: dates are not compared; see shouldSend.
              if (shouldSend(productVariantSync)) {
                const action = yespoProductAction(productVariantSync);
                // Use the public custom domain for URL construction (fallback when
                // onlineStoreUrl is null). shopData.domain is the primary domain
                // (custom domain if set, otherwise the myshopify.com domain).
                const shopDomain = shopData?.domain ?? shop;
                const previousTagKeys = productVariantSync?.syncedTagKeys ?? [];
                const payload = createProductVariantPayload(
                  product,
                  variant,
                  shopCurrency,
                  shopDomain,
                  action,
                  previousTagKeys,
                  publishedInAnyMarket.get(product.id) ?? false,
                );
                productVariantsData.push(payload);
                payloadVariantIds.push(variant.id);

                const currentTagKeys = Object.keys(payload.tags ?? {});
                await productVariantSyncRepository.createOrUpdateProductVariantSync(
                  {
                    variantId: variant.id,
                    productId: product.id,
                    syncedTagKeys: currentTagKeys,
                    // Stay failed until Yespo accepts. A thrown request then retries,
                    // because a successful row with a newer updatedAt would be skipped.
                    syncFailed: true,
                    createdAt: variant.createdAt ?? product.createdAt,
                    // Persist the same timestamp we compare on the next run
                    // (max of variant + product), otherwise Enable resends
                    // every variant whose product is newer than the variant.
                    updatedAt: new Date(entityUpdatedDate),
                    shop: {
                      connect: {
                        id: shopId,
                      },
                    },
                  },
                );
              } else if (productVariantSync?.syncFailed) {
                chunkExhaustedCount++;
              } else {
                chunkSkippedCount++;
              }
            }
          }

          // Retry: check again before sending, since reading a page takes
          // minutes: nothing goes to a disconnected account. Rows written
          // above stay syncFailed, so the next sync sends them.
          if (productVariantsData.length > 0 && !(await shopUnchanged())) {
            stop();
            continue;
          }

          // Retry: rows written above are syncFailed; a product webhook that
          // Yespo accepted meanwhile set false (fresher data), a products/delete
          // removed them. Those variants are skipped, so stale data does not
          // overwrite the webhook's or create the deleted product again.
          if (productVariantsData.length > 0) {
            const stillFailed = new Set(
              (
                await productVariantSyncRepository.getProductVariantSyncByVariantIds(
                  shopId,
                  payloadVariantIds,
                )
              )
                .filter((row) => row.syncFailed)
                .map((row) => row.variantId),
            );
            const pageSize = productVariantsData.length;
            productVariantsData = productVariantsData.filter((_, position) =>
              stillFailed.has(payloadVariantIds[position]),
            );
            chunkSkippedCount += pageSize - productVariantsData.length;
          }

          for (
            let index = 0;
            index < productVariantsData.length;
            index += VARIANTS_API_CHUNK_SIZE
          ) {
            const variantsChunk = productVariantsData.slice(
              index,
              index + VARIANTS_API_CHUNK_SIZE,
            );

            if (variantsChunk.length === 0) {
              continue;
            }

            const variantsUpdateResponse = await updateProductVariants({
              apiKey,
              siteId: siteId ?? "",
              languageCode,
              productVariants: variantsChunk,
              domain: logDomain,
              orgId,
            });

            // Persist locale cache once after the first successful batch.
            if (needsLanguageCodePersist) {
              needsLanguageCodePersist = false;
              await shopRepository.updateShop(shop, {
                defaultLanguageCode: languageCode,
                ...(shopCurrency ? { defaultCurrency: shopCurrency } : {}),
              });
            }

            if (variantsUpdateResponse?.failedVariants) {
              if (Array.isArray(variantsUpdateResponse.failedVariants)) {
                chunkFailedCount +=
                  variantsUpdateResponse.failedVariants.length;
              } else {
                chunkFailedCount += 1;
              }
            }

            await markProductVariantSyncResults(
              shopId,
              variantsChunk.map((variant) => variant.productId),
              variantsUpdateResponse,
              { countRetries },
            );
          }

          totalFailedCount += chunkFailedCount + chunkExhaustedCount;
          totalExhaustedCount += chunkExhaustedCount;
          totalSkippedCount += chunkSkippedCount;
          totalSyncedCount += productVariantsData.length - chunkFailedCount;

          // Retry: a disconnect or uninstall during the send deletes the log;
          // the upsert below would create it again.
          if (!(await shopUnchanged())) {
            stop();
            continue;
          }

          await productVariantSyncLogRepository.createOrUpdateProductVariantSyncLog(
            {
              status: "IN_PROGRESS",
              skippedCount: totalSkippedCount,
              failedCount: totalFailedCount,
              syncedCount: totalSyncedCount,
              totalCount: variantsCount,
              shop: {
                connect: {
                  id: shopId,
                },
              },
            },
          );

          page++;
          console.log(
            `[product-retry] ${shop}: page ${page}, synced ${totalSyncedCount}, ` +
              `failed ${totalFailedCount} (exhausted ${totalExhaustedCount}), ` +
              `skipped ${totalSkippedCount}`,
          );
        } else {
          stop();
        }
      } catch (error: any) {
        console.error("Error products sync in chunk", error);

        // Retry: an error after a disconnect or uninstall (e.g. the revoked
        // token) stops the run without an event or an ERROR log. A failed
        // read keeps the usual error path.
        if (!(await shopUnchanged().catch(() => true))) {
          stop();
          continue;
        }

        await sendLogEvent({
          orgId,
          errorMessage: `Error bulk products sync ${error?.message}`,
          data: JSON.stringify({
            domain: logDomain,
            offset: VARIANTS_API_CHUNK_SIZE,
            responseBody: {},
            statusCode: error?.status ?? 400,
          }),
          message: EVENT_MESSAGES.CUSTOM_LOG_SEND_PRODUCT_VARIANTS_ERROR,
          logLevel: "ERROR",
        });

        throw Error(error);
      }
    } while (cursor);

    // Detect variants that exist in our DB but are no longer present in Shopify
    // (i.e. were deleted from Shopify since the last sync run).
    // Retry: not after a stop.
    if (!cancelled) {
      const allTrackedIds =
        await productVariantSyncRepository.getVariantIdsByShop(
          shopId,
          runStartedAt,
        );
      const candidateIds = allTrackedIds.filter(
        (id) => !seenVariantIds.has(id),
      );
      // Retry: the run reads only active products published to the Online
      // Store, while product webhooks sync any product, so only variants
      // Shopify no longer has are deleted. A failed check deletes nothing.
      let deletedIds: string[] = [];
      if (candidateIds.length > 0) {
        try {
          deletedIds = await getMissingVariantIds({
            client,
            variantIds: candidateIds,
          });
        } catch (error: unknown) {
          console.error(
            `[product-retry] ${shop}: orphans not deleted, the Shopify check failed:`,
            error,
          );
          // A disconnect or uninstall (the revoked token) stops the run.
          if (!(await shopUnchanged().catch(() => true))) stop();
        }
      }

      if (deletedIds.length > 0) {
        console.log(
          `🗑️ Deleting ${deletedIds.length} orphaned variants from Yespo`,
        );

        for (let i = 0; i < deletedIds.length; i += VARIANTS_API_CHUNK_SIZE) {
          const chunk = deletedIds.slice(i, i + VARIANTS_API_CHUNK_SIZE);
          // Yespo stores products by numeric ID; extract it from the GID.
          const numericChunk = chunk.map((gid) => gid.split("/").pop() ?? gid);
          const acceptedIds = new Set(
            await deleteProductVariants({
              apiKey,
              siteId: siteId ?? "",
              externalVariantIds: numericChunk,
              domain: logDomain,
              orgId,
            }),
          );
          // Rejected variants keep their rows, so the next sync retries them.
          const acceptedGids = chunk.filter((gid) =>
            acceptedIds.has(gid.split("/").pop() ?? gid),
          );
          await productVariantSyncRepository.deleteByVariantIds(
            shopId,
            acceptedGids,
          );
          await marketSyncRepository.deleteByVariantIds(shopId, acceptedGids);
          deletedCount += acceptedGids.length;
        }
      }
    }

    // Retry: after a stop, a log that disconnect or uninstall deleted is not
    // created again.
    if (
      !cancelled ||
      (await productVariantSyncLogRepository.getProductVariantSyncLogByShopId(
        shopId,
      ))
    ) {
      await productVariantSyncLogRepository.createOrUpdateProductVariantSyncLog(
        {
          status: "COMPLETE",
          skippedCount: totalSkippedCount,
          failedCount: totalFailedCount,
          syncedCount: totalSyncedCount,
          totalCount: variantsCount,
          shop: {
            connect: {
              id: shopId,
            },
          },
        },
      );
    }

    console.log(`✅ Synchronizing products finish for ${shop}`);
  } catch (error: any) {
    console.error("Synchronization error", error);
    await productVariantSyncLogRepository.createOrUpdateProductVariantSyncLog({
      status: "ERROR",
      skippedCount: totalSkippedCount,
      failedCount: totalFailedCount,
      syncedCount: totalSyncedCount,
      totalCount: variantsCount,
      shop: {
        connect: {
          id: shopId,
        },
      },
    });

    return {
      status: "error",
      totalCount: variantsCount,
      syncedCount: totalSyncedCount,
      failedCount: totalFailedCount,
      skippedCount: totalSkippedCount,
      exhaustedCount: totalExhaustedCount,
      deletedCount,
      errorMessage: error?.message,
    };
  }

  return {
    status: cancelled ? "cancelled" : "complete",
    totalCount: variantsCount,
    syncedCount: totalSyncedCount,
    failedCount: totalFailedCount,
    skippedCount: totalSkippedCount,
    exhaustedCount: totalExhaustedCount,
    deletedCount,
  };
}
