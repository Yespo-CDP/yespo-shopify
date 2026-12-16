import {
  productVariantSyncLogRepository,
  productVariantSyncRepository,
  shopRepository,
} from "~/repositories/repositories.server";
import {
  enqueueProductWebhookJob,
  followUpJobId,
  ProductWebhookQueue,
  productWebhookJobId,
} from "~/services/queue";

export type FailedProductsResyncStatus =
  | "enqueued"
  | "nothing_failed"
  | "not_found"
  | "inactive"
  | "sync_disabled"
  | "no_api_key"
  | "in_progress";

export interface FailedProductsResyncResult {
  shopUrl?: string;
  status: FailedProductsResyncStatus;
  /** Products queued by this run. */
  productCount?: number;
  /** Products skipped because a job for them is already pending or running. */
  alreadyQueued?: number;
  /** Product variant sync log update time, for "in_progress". */
  logUpdatedAt?: Date | null;
}

const PENDING_STATES = new Set([
  "delayed",
  "waiting",
  "waiting-children",
  "active",
]);

/**
 * Splits a comma-separated list of shop domains: trims, lower-cases, strips the
 * protocol and trailing slashes, drops empty entries and duplicates (keeps order).
 */
export function parseShopDomains(input: string): string[] {
  const domains = input
    .split(",")
    .map((value) =>
      value
        .trim()
        .toLowerCase()
        .replace(/^https?:\/\//, "")
        .replace(/\/+$/, ""),
    )
    .filter(Boolean);
  return [...new Set(domains)];
}

async function isProductJobPending(
  shopId: number,
  productGid: string,
): Promise<boolean> {
  const jobId = productWebhookJobId(shopId, productGid);
  for (const id of [jobId, followUpJobId(jobId)]) {
    const job = await ProductWebhookQueue.getJob(id);
    if (job && PENDING_STATES.has(await job.getState())) return true;
  }
  return false;
}

/**
 * Queues a products/update webhook job for every product of the shop that has
 * a variant with ProductVariantSync.syncFailed = true. Products whose job is
 * already pending are skipped: re-queueing would overwrite its topic (e.g. a
 * real PRODUCTS_DELETE). Errors are not caught here.
 *
 * @param domain - Shop URL (xxx.myshopify.com) or the shop's primary domain.
 * @param onFound - Called with the number of failed products before queueing.
 */
export async function resyncFailedProducts(
  domain: string,
  onFound?: (productCount: number) => void,
): Promise<FailedProductsResyncResult> {
  const shop =
    (await shopRepository.getShop(domain)) ??
    (await shopRepository.getShopByDomain(domain));
  if (!shop) return { status: "not_found" };

  const shopUrl = shop.shopUrl;
  if (shop.active !== true) return { shopUrl, status: "inactive" };
  if (!shop.isProductVariantSyncEnabled) {
    return { shopUrl, status: "sync_disabled" };
  }
  if (!shop.apiKey) return { shopUrl, status: "no_api_key" };

  // A running full sync retries the failed variants itself.
  const log =
    await productVariantSyncLogRepository.getProductVariantSyncLogByShop(
      shopUrl,
    );
  if (log?.status === "IN_PROGRESS") {
    return { shopUrl, status: "in_progress", logUpdatedAt: log.updatedAt };
  }

  const productIds =
    await productVariantSyncRepository.getFailedProductIdsByShop(shop.id);
  if (productIds.length === 0) return { shopUrl, status: "nothing_failed" };

  onFound?.(productIds.length);

  let productCount = 0;
  let alreadyQueued = 0;
  for (const productGid of productIds) {
    if (await isProductJobPending(shop.id, productGid)) {
      alreadyQueued++;
      continue;
    }
    await enqueueProductWebhookJob({
      shop: shopUrl,
      shopId: shop.id,
      topic: "PRODUCTS_UPDATE",
      productGid,
    });
    productCount++;
  }

  return { shopUrl, status: "enqueued", productCount, alreadyQueued };
}
