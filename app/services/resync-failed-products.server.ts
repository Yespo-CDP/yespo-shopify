import {
  PRODUCT_RETRY_DEFAULT_DELAY_MS,
  PRODUCT_RETRY_STALE_LOG_MS,
} from "~/config/constants";
import {
  productVariantSyncLogRepository,
  productVariantSyncRepository,
  shopRepository,
} from "~/repositories/repositories.server";
import {
  enqueueProductRetryJob,
  enqueueProductWebhookJob,
  followUpJobId,
  ProductRetryQueue,
  type ProductRetryJobData,
  productRetryJobId,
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

export type ScriptMode = "resync" | "retry";

export interface ScriptArgs {
  mode: ScriptMode;
  /** Minimum pause between Shopify Admin requests (retry only). */
  delayMs: number;
  /** Resend variants Yespo already accepted too (retry only). */
  includeSynced: boolean;
  /** Resend variants that used up PRODUCT_SYNC_MAX_RETRIES too (retry only). */
  includeExhausted: boolean;
  domains: string[];
}

/**
 * Parses the arguments of `resync:failed-products`:
 * `[--mode=resync|retry] [--delay-ms=<int >= 0>] [--include-synced] [--include-exhausted] domains...`.
 * Other arguments are shop domains, comma-separated or separate.
 * Throws on an unknown flag, an invalid value, or a retry flag in resync mode.
 */
export function parseScriptArgs(argv: string[]): ScriptArgs {
  let mode: ScriptMode = "resync";
  let delayMs: number | undefined;
  let includeSynced: boolean | undefined;
  let includeExhausted: boolean | undefined;
  const rest: string[] = [];

  for (const arg of argv) {
    if (!arg.startsWith("--")) {
      rest.push(arg);
    } else if (arg === "--mode=resync" || arg === "--mode=retry") {
      mode = arg.slice("--mode=".length) as ScriptMode;
    } else if (arg.startsWith("--delay-ms=")) {
      const value = arg.slice("--delay-ms=".length);
      if (!/^\d+$/.test(value)) throw new Error(`Invalid ${arg}`);
      delayMs = Number(value);
    } else if (arg === "--include-synced") {
      includeSynced = true;
    } else if (arg === "--include-exhausted") {
      includeExhausted = true;
    } else {
      throw new Error(`Unknown argument ${arg}`);
    }
  }

  if (
    mode === "resync" &&
    (delayMs !== undefined || includeSynced || includeExhausted)
  ) {
    throw new Error(
      "--delay-ms, --include-synced and --include-exhausted need --mode=retry",
    );
  }

  return {
    mode,
    delayMs: delayMs ?? PRODUCT_RETRY_DEFAULT_DELAY_MS,
    includeSynced: includeSynced ?? false,
    includeExhausted: includeExhausted ?? false,
    domains: parseShopDomains(rest.join(",")),
  };
}

export type ProductRetryEnqueueStatus =
  | "enqueued"
  | "already_queued"
  | "not_found"
  | "inactive"
  | "sync_disabled"
  | "no_api_key"
  | "in_progress";

export interface ProductRetryEnqueueResult {
  shopUrl?: string;
  status: ProductRetryEnqueueStatus;
  /** Product variant sync log update time, for "in_progress". */
  logUpdatedAt?: Date | null;
  /** For "already_queued": the parameters of the pending job, which are kept. */
  queued?: {
    delayMs: number;
    includeSynced: boolean;
    includeExhausted: boolean;
  };
}

/**
 * Queues the product retry of a shop (a full product sync run by the worker,
 * see product-retry-handler.ts). The log is not changed here: the job sets it
 * to IN_PROGRESS when it starts. Errors are not caught here.
 *
 * @param domain - Shop URL (xxx.myshopify.com) or the shop's primary domain.
 */
export async function queueProductRetry(
  domain: string,
  options: { delayMs: number; includeSynced: boolean; includeExhausted: boolean },
): Promise<ProductRetryEnqueueResult> {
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

  // Before the log check: a running retry job sets the log to IN_PROGRESS.
  const job = await ProductRetryQueue.getJob(productRetryJobId(shop.id));
  if (job && PENDING_STATES.has(await job.getState())) {
    const data = job.data as ProductRetryJobData;
    return {
      shopUrl,
      status: "already_queued",
      queued: {
        delayMs: data.delayMs,
        includeSynced: data.includeSynced,
        includeExhausted: data.includeExhausted === true,
      },
    };
  }

  // Another sync (e.g. a data-sync after Enable) is running, unless its log
  // was not written for PRODUCT_RETRY_STALE_LOG_MS, as in the handler.
  const log =
    await productVariantSyncLogRepository.getProductVariantSyncLogByShop(
      shopUrl,
    );
  if (
    log?.status === "IN_PROGRESS" &&
    !(
      log.updatedAt &&
      Date.now() - log.updatedAt.getTime() > PRODUCT_RETRY_STALE_LOG_MS
    )
  ) {
    return { shopUrl, status: "in_progress", logUpdatedAt: log.updatedAt };
  }

  await enqueueProductRetryJob({
    shop: shopUrl,
    shopId: shop.id,
    delayMs: options.delayMs,
    includeSynced: options.includeSynced,
    includeExhausted: options.includeExhausted,
  });
  return { shopUrl, status: "enqueued" };
}
