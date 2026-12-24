import { Queue } from "bullmq";

import { bullmqConnection, redisConnection } from "~/config/redis";
import db from "~/db.server";
import {
  DB_CLEANER_CRON_PATTERN,
  MARKET_SYNC_CRON_PATTERN,
  MARKET_SYNC_MIN_INTERVAL_MS,
  MARKET_SYNC_STALE_AFTER_MS,
  PRODUCT_RETRY_CRON_PATTERN,
  PRODUCT_RETRY_DEFAULT_DELAY_MS,
  PRODUCT_WEBHOOK_DEBOUNCE_MS,
  PRODUCT_WEBHOOK_JOB_ATTEMPTS,
  YESPO_TOKEN_CRON_PATTERN,
  YESPO_TOKEN_REFRESH_BEFORE_MS,
} from "~/config/constants";
import {
  customerSyncLogRepository,
  orderSyncLogRepository,
  productVariantSyncLogRepository,
  shopRepository,
} from "~/repositories/repositories.server";
import type { Shop, ShopWithMarketSyncLogs } from "~/@types/shop";
import type { Session } from "@shopify/shopify-app-react-router/server";

function createQueue(name: string): Queue {
  const queue = new Queue(name, { connection: bullmqConnection });
  queue.on("error", (error) => {
    console.error(`[queue:${name}] Redis error:`, error?.message);
  });
  return queue;
}

export const DataSyncQueue = createQueue("data-sync");

export const DataSyncMarketQueue = createQueue("data-sync-market");

export const CronQueue = createQueue("cron-jobs");

export const TokenMigrationQueue = createQueue("token-migration");

export const SHOP_PUBLIC_KEY_QUEUE_NAME = "shop-public-key";

export const ShopPublicKeyQueue = createQueue(SHOP_PUBLIC_KEY_QUEUE_NAME);

export const PRODUCT_WEBHOOK_QUEUE_NAME = "product-webhooks";
export const PRODUCT_WEBHOOK_JOB_NAME = "product-webhook";

export const ProductWebhookQueue = createQueue(PRODUCT_WEBHOOK_QUEUE_NAME);

export type ProductWebhookTopic =
  "PRODUCTS_CREATE" | "PRODUCTS_UPDATE" | "PRODUCTS_DELETE";

export interface ProductWebhookJobData {
  shop: string;
  shopId: number;
  topic: ProductWebhookTopic;
  productGid: string;
}

export const PRODUCT_RETRY_QUEUE_NAME = "product-retry";
export const PRODUCT_RETRY_JOB_NAME = "product-retry";

export const ProductRetryQueue = createQueue(PRODUCT_RETRY_QUEUE_NAME);

/**
 * A full product sync of one shop, queued by `resync:failed-products
 * --mode=retry` or by the daily product retry cron.
 */
export interface ProductRetryJobData {
  /** shopUrl (xxx.myshopify.com). */
  shop: string;
  shopId: number;
  /** Minimum pause between Shopify Admin requests. */
  delayMs: number;
  /** Resend variants Yespo already accepted too. */
  includeSynced: boolean;
  /**
   * Resend variants that used up PRODUCT_SYNC_MAX_RETRIES too (script only).
   * Missing in jobs queued before the field existed.
   */
  includeExhausted?: boolean;
}

export function productRetryJobId(shopId: number): string {
  return `product-retry-${shopId}`;
}

/**
 * Enqueues the product retry of a shop. One job per shop: while one is pending
 * or running, adding another does nothing. A finished job is removed, so the
 * shop can be queued again; the worker logs the result. Not retried: a failed
 * run ends with an ERROR log and the operator runs it again.
 */
export async function enqueueProductRetryJob(
  data: ProductRetryJobData,
): Promise<void> {
  await ProductRetryQueue.add(
    PRODUCT_RETRY_JOB_NAME,
    data,
    productRetryJobOpts(data.shopId),
  );
}

function productRetryJobOpts(shopId: number) {
  return {
    jobId: productRetryJobId(shopId),
    attempts: 1,
    removeOnComplete: true,
    removeOnFail: true,
  };
}

/**
 * Daily cron entrypoint: queues the product retry of every active shop with
 * product sync enabled and an API key, in one Redis request. A shop whose job
 * is still pending or running keeps it (same job id). A shop whose log is
 * IN_PROGRESS is left to the handler, which returns `in_progress`.
 *
 * @returns The number of shops, queued or kept.
 */
export async function enqueueProductRetryTasks(): Promise<number> {
  const shops = await shopRepository.getShopsForProductRetry();

  if (shops.length) {
    await ProductRetryQueue.addBulk(
      shops.map((shop) => ({
        name: PRODUCT_RETRY_JOB_NAME,
        data: {
          shop: shop.shopUrl,
          shopId: shop.id,
          delayMs: PRODUCT_RETRY_DEFAULT_DELAY_MS,
          includeSynced: false,
          includeExhausted: false,
        } satisfies ProductRetryJobData,
        opts: productRetryJobOpts(shop.id),
      })),
    );
  }

  return shops.length;
}

export const WEBHOOK_EVENT_QUEUE_NAME = "webhook-events";

export const WebhookEventQueue = createQueue(WEBHOOK_EVENT_QUEUE_NAME);

/** A customers, orders or carts webhook, processed by the worker. */
export interface WebhookEventJobData {
  shop: string;
  topic: string;
  payload: unknown;
  /** The ORDERS_UPDATED job was queued by an orders/create job. */
  fromOrderCreate?: boolean;
}

/**
 * Enqueues a customers/orders/carts webhook so the route can answer Shopify
 * right away. The job id comes from X-Shopify-Webhook-Id, so a repeated
 * delivery is skipped while the first job is still in the queue. Failed jobs
 * are removed because the payload holds customer data; the worker logs them.
 * The worker also queues the order of an orders/create job this way, with
 * `order-create-<order id>` instead of the webhook id.
 *
 * Yespo answers a repeated `POST /contact` within 1 minute with 409, so
 * customers/* jobs wait 65 s before every retry. Other jobs wait 5, 10, 20 and 40 s.
 */
export async function enqueueWebhookEvent(
  data: WebhookEventJobData,
  webhookId: string,
): Promise<void> {
  await WebhookEventQueue.add(data.topic, data, {
    jobId: `webhook-${webhookId}`,
    attempts: 5,
    backoff: data.topic.startsWith("CUSTOMERS_")
      ? { type: "fixed", delay: 65_000 }
      : { type: "exponential", delay: 5000 },
    removeOnComplete: true,
    removeOnFail: true,
  });
}

export const YESPO_TOKEN_QUEUE_NAME = "yespo-token";
export const YESPO_TOKEN_JOB_NAME = "yespo-token";

export const YespoTokenQueue = createQueue(YESPO_TOKEN_QUEUE_NAME);

/** Keeps the Shopify access token of one shop valid in Yespo. */
export interface YespoTokenJobData {
  /** shopUrl (xxx.myshopify.com). */
  shop: string;
}

/** Whether the token in Yespo is due for a refresh or differs from the stored session. */
function needsYespoToken(
  session:
    | { expires: Date | null; refreshTokenExpires: Date | null }
    | undefined,
  yespoTokenExpires: Date | null,
  now: number,
): boolean {
  if (!session?.expires) return false; // no session, or a non-expiring token (migrated separately)
  const expired = session.expires.getTime() <= now;
  // Only the merchant opening the app can bring this shop back.
  if (
    expired &&
    session.refreshTokenExpires &&
    session.refreshTokenExpires.getTime() <= now
  ) {
    return false;
  }
  return (
    session.expires.getTime() - now < YESPO_TOKEN_REFRESH_BEFORE_MS ||
    session.expires.getTime() !== yespoTokenExpires?.getTime()
  );
}

/**
 * Cron entrypoint: queues a job for every connected shop whose token in Yespo
 * has to be refreshed or sent, in one Redis request. One job per shop: while one
 * is pending or running, adding another does nothing. A finished or failed job is
 * removed, so the next tick queues the shop again. Tokens are not read here.
 *
 * @returns The number of shops, queued or kept.
 */
export async function enqueueYespoTokenTasks(): Promise<number> {
  const shops = await shopRepository.getShopsForYespoToken();
  if (!shops.length) return 0;

  const sessions = await db.session.findMany({
    where: { id: { in: shops.map((shop) => `offline_${shop.shopUrl}`) } },
    select: { id: true, expires: true, refreshTokenExpires: true },
  });
  const sessionsById = new Map(
    sessions.map((session) => [session.id, session]),
  );
  const now = Date.now();
  const dueShops = shops.filter((shop) =>
    needsYespoToken(
      sessionsById.get(`offline_${shop.shopUrl}`),
      shop.yespoTokenExpires,
      now,
    ),
  );

  if (dueShops.length) {
    await YespoTokenQueue.addBulk(
      dueShops.map((shop) => ({
        name: YESPO_TOKEN_JOB_NAME,
        data: { shop: shop.shopUrl } satisfies YespoTokenJobData,
        opts: {
          jobId: `yespo-token-${shop.id}`,
          attempts: 1,
          removeOnComplete: true,
          removeOnFail: true,
        },
      })),
    );
  }

  return dueShops.length;
}

export const MARKET_SYNC_CRON_JOB_NAME = "market-sync-tick";
export const DB_CLEANER_CRON_JOB_NAME = "db-cleaner-tick";
export const PRODUCT_RETRY_CRON_JOB_NAME = "product-retry-tick";
export const YESPO_TOKEN_CRON_JOB_NAME = "yespo-token-tick";
export const TOKEN_MIGRATION_JOB_NAME = "migrate-token";
export const SHOP_PUBLIC_KEY_JOB_NAME = "create-public-key";

/**
 * One-time migration entrypoint: enqueues a token-migration job per shop so the
 * worker can exchange each shop's non-expiring offline token for an expiring one
 * (see migrate-offline-token.server.ts). Safe to run multiple times — jobs are
 * deduplicated by jobId and the migration itself is idempotent. All jobs are
 * added in one Redis request.
 */
export async function enqueueTokenMigration(): Promise<number> {
  const shops = await shopRepository.getAllShops();

  if (shops.length) {
    await TokenMigrationQueue.addBulk(
      shops.map((shop) => ({
        name: TOKEN_MIGRATION_JOB_NAME,
        data: { shop: shop.shopUrl },
        opts: {
          jobId: `migrate-token-${shop.shopUrl}`,
          attempts: 5,
          backoff: { type: "exponential", delay: 5000 },
          removeOnComplete: 1000,
          removeOnFail: 5000,
        },
      })),
    );
  }

  return shops.length;
}

/**
 * Enqueues a job per active shop without a key for signing event data (see
 * ensure-shop-public-api-key.server.ts). Safe to run on every start: shops that
 * have a key are skipped, and a job is removed once it is done, so a failed shop
 * is queued again by the next run. The key itself is never put in a job. All
 * jobs are added in one Redis request.
 */
export async function enqueueShopPublicKeys(): Promise<number> {
  const shops = await shopRepository.getShopUrlsWithoutPublicApiKey();

  if (shops.length) {
    await ShopPublicKeyQueue.addBulk(
      shops.map((shop) => ({
        name: SHOP_PUBLIC_KEY_JOB_NAME,
        data: { shop: shop.shopUrl },
        opts: {
          jobId: `public-key-${shop.shopUrl}`,
          attempts: 5,
          backoff: { type: "exponential", delay: 5000 },
          removeOnComplete: true,
          removeOnFail: true,
        },
      })),
    );
  }

  return shops.length;
}

/**
 * Registers the daily (03:00 UTC) market-sync scheduler in Redis. Safe to call
 * on every worker startup — BullMQ upserts the scheduler by id, replacing the
 * pending run of the previous pattern.
 */
export async function registerMarketSyncCron(): Promise<void> {
  await CronQueue.upsertJobScheduler(
    MARKET_SYNC_CRON_JOB_NAME,
    { pattern: MARKET_SYNC_CRON_PATTERN },
    {
      name: MARKET_SYNC_CRON_JOB_NAME,
      data: {},
      opts: {
        removeOnComplete: 100,
        removeOnFail: 500,
      },
    },
  );
}

/**
 * Registers the daily EventData TTL cleanup scheduler in Redis. The same job
 * also deletes TmpMarketSync rows older than TMP_MARKET_SYNC_TTL_MS (24 h).
 * Safe to call on every worker startup — BullMQ upserts the scheduler by id.
 */
export async function registerDbCleanerCron(): Promise<void> {
  await CronQueue.upsertJobScheduler(
    DB_CLEANER_CRON_JOB_NAME,
    { pattern: DB_CLEANER_CRON_PATTERN },
    {
      name: DB_CLEANER_CRON_JOB_NAME,
      data: {},
      opts: {
        removeOnComplete: 100,
        removeOnFail: 500,
      },
    },
  );
}

/**
 * Registers the daily (01:00 UTC) product retry scheduler in Redis. Safe to
 * call on every worker startup — BullMQ upserts the scheduler by id.
 */
export async function registerProductRetryCron(): Promise<void> {
  await CronQueue.upsertJobScheduler(
    PRODUCT_RETRY_CRON_JOB_NAME,
    { pattern: PRODUCT_RETRY_CRON_PATTERN },
    {
      name: PRODUCT_RETRY_CRON_JOB_NAME,
      data: {},
      opts: {
        removeOnComplete: 100,
        removeOnFail: 500,
      },
    },
  );
}

/**
 * Registers the Yespo token scheduler (every 5 minutes) in Redis. Safe to call
 * on every worker startup — BullMQ upserts the scheduler by id. Completed ticks
 * are not kept: `removeOnComplete` limits count the whole queue, so 288 ticks a
 * day would push out the history of the daily crons.
 */
export async function registerYespoTokenCron(): Promise<void> {
  await CronQueue.upsertJobScheduler(
    YESPO_TOKEN_CRON_JOB_NAME,
    { pattern: YESPO_TOKEN_CRON_PATTERN },
    {
      name: YESPO_TOKEN_CRON_JOB_NAME,
      data: {},
      opts: {
        removeOnComplete: true,
        removeOnFail: 500,
      },
    },
  );
}

export type DataSyncKind = "customer" | "order" | "product";

export async function enqueueDataSyncTasks({
  session,
  shop,
  kinds,
}: {
  session: Session;
  shop: Shop;
  kinds: DataSyncKind[];
}) {
  const syncCustomers = kinds.includes("customer");
  const syncOrders = kinds.includes("order");
  const syncProducts = kinds.includes("product");

  if (!syncCustomers && !syncOrders && !syncProducts) {
    return;
  }

  const [customerSyncLog, orderSyncLog, productVariantSyncLog] =
    await Promise.all([
      syncCustomers
        ? customerSyncLogRepository.getCustomerSyncLogByShop(session.shop)
        : Promise.resolve(null),
      syncOrders
        ? orderSyncLogRepository.getOrderSyncLogByShop(session.shop)
        : Promise.resolve(null),
      syncProducts
        ? productVariantSyncLogRepository.getProductVariantSyncLogByShop(
            session.shop,
          )
        : Promise.resolve(null),
    ]);

  if (
    (syncCustomers && customerSyncLog?.status === "IN_PROGRESS") ||
    (syncOrders && orderSyncLog?.status === "IN_PROGRESS") ||
    (syncProducts && productVariantSyncLog?.status === "IN_PROGRESS")
  ) {
    return;
  }

  const shopConnect = { connect: { id: shop.id } };
  const resetLog = {
    status: "IN_PROGRESS" as const,
    skippedCount: 0,
    syncedCount: 0,
    failedCount: 0,
    totalCount: 0,
    shop: shopConnect,
  };

  if (syncCustomers) {
    await customerSyncLogRepository.createOrUpdateCustomerSyncLog(resetLog);
  }
  if (syncOrders) {
    await orderSyncLogRepository.createOrUpdateOrderSyncLog(resetLog);
  }
  if (syncProducts) {
    await productVariantSyncLogRepository.createOrUpdateProductVariantSyncLog(
      resetLog,
    );
  }

  await DataSyncQueue.add(
    "data-sync",
    { shop: session.shop, kinds },
    {
      removeOnComplete: 1000,
      removeOnFail: 5000,
    },
  );
}

/** Scope member of a full shop sync; the other members are market GIDs. */
const MARKET_SYNC_SCOPE_ALL = "all";

/** Redis set of what the shop's next market sync has to cover. */
function marketSyncScopeKey(shopUrl: string): string {
  return `market-sync:scope:${shopUrl}`;
}

/**
 * Reads and clears the scope of the shop's market sync. Returns the market GID
 * when that one market is all that was asked for. Returns null for a full
 * sync: several markets, a full request, no scope, or Redis failed to read it.
 */
export async function takeMarketSyncScope(
  shopUrl: string,
): Promise<string | null> {
  const key = marketSyncScopeKey(shopUrl);

  try {
    const results = await redisConnection.multi().smembers(key).del(key).exec();
    const [error, members] = results?.[0] ?? [new Error("no reply"), null];
    if (error) {
      throw error;
    }

    const scope = members as string[];
    return scope.length === 1 && scope[0] !== MARKET_SYNC_SCOPE_ALL
      ? scope[0]
      : null;
  } catch (error: unknown) {
    console.error(
      `Market sync: failed to read the scope for ${shopUrl}, running a full sync:`,
      (error as Error)?.message,
    );
    return null;
  }
}

async function enqueueMarketSyncJobIfEligible(
  shop: Shop,
  options?: { marketId?: string },
): Promise<boolean> {
  if (!shop.isMarketSyncEnabled) {
    return false;
  }

  if (!shop.apiKey) {
    console.error(`Market sync: Api key not found for ${shop.shopUrl}`);
    return false;
  }

  // Saved before the job is added: a run that starts after this reads it, and a
  // run without a scope is a full one. It is not in the job data because BullMQ
  // drops the data of a duplicate job.
  await redisConnection.sadd(
    marketSyncScopeKey(shop.shopUrl),
    options?.marketId ?? MARKET_SYNC_SCOPE_ALL,
  );

  // The access token is fetched fresh inside the worker right before the job
  // runs (see worker.ts), so a token captured here can't go stale while the
  // job waits in the queue.
  await DataSyncMarketQueue.add(
    "data-sync-market",
    { shop: shop.shopUrl },
    {
      // At most one active and one waiting job per shop. A job added during a
      // run starts after it. A failed job keeps its place while it waits for a
      // retry, so a job added then is merged into it.
      deduplication: { id: shop.shopUrl, keepLastIfActive: true },
      attempts: 5,
      backoff: { type: "exponential", delay: 60_000 },
      removeOnComplete: 1000,
      removeOnFail: 5000,
    },
  );

  return true;
}

/**
 * Enqueues a market sync job after a shop's data-sync (products) finishes,
 * and after a markets webhook when a market is added, enabled, or removed.
 *
 * `marketId` limits the run to that market. Omit it for a full shop sync
 * (first enable, removal cleanup, post-product sync, daily cron).
 *
 * Requests that reach Redis before the job starts are merged into one run: the
 * same market stays a single-market run, anything else becomes a full one. A
 * request made during a run starts another run after it. A request made while a
 * failed job waits for its retry is merged into the retry, which is a full run.
 *
 * No-ops when the shop is missing, has no API key, or market sync is disabled.
 * Unlike the daily cron, this path does not apply MARKET_SYNC_MIN_INTERVAL_MS.
 */
export async function enqueueMarketSyncTaskForShopUrl(
  shopUrl: string,
  options?: { marketId?: string },
): Promise<number> {
  const shop = await shopRepository.getShop(shopUrl);
  if (!shop) {
    return 0;
  }

  return (await enqueueMarketSyncJobIfEligible(shop, options)) ? 1 : 0;
}

/**
 * Whether a shop currently counts as "in progress": it has at least one
 * MarketSyncLog with status IN_PROGRESS whose updatedAt is fresh (>= staleBefore).
 */
function isFreshInProgress(
  shop: ShopWithMarketSyncLogs,
  staleBefore: Date,
): boolean {
  return shop.marketSyncLogs.some(
    (log) =>
      log.status === "IN_PROGRESS" &&
      log.updatedAt != null &&
      log.updatedAt >= staleBefore,
  );
}

/**
 * When the shop's longest unsynced country was synced = min(updatedAt) across
 * its logs (a log without updatedAt is the oldest), or null when the shop has
 * never synced (highest priority to pick up). A run of one market refreshes only
 * that market's countries, so the newest log says nothing about the others.
 */
function oldestSyncedAt(shop: ShopWithMarketSyncLogs): Date | null {
  let oldest: Date | null = null;
  for (const log of shop.marketSyncLogs) {
    const updatedAt = log.updatedAt ?? new Date(0);
    if (oldest === null || updatedAt < oldest) {
      oldest = updatedAt;
    }
  }
  return oldest;
}

/**
 * Whether the cron can skip the shop: it has MarketSyncLog rows and every one
 * is COMPLETE and fresh (updatedAt >= minIntervalBefore). A run of one market
 * refreshes only that market's countries, so one fresh row is not enough.
 */
function syncedRecently(
  shop: ShopWithMarketSyncLogs,
  minIntervalBefore: Date,
): boolean {
  return (
    shop.marketSyncLogs.length > 0 &&
    shop.marketSyncLogs.every(
      (log) =>
        log.status === "COMPLETE" &&
        log.updatedAt != null &&
        log.updatedAt >= minIntervalBefore,
    )
  );
}

/**
 * Daily cron entrypoint: enqueues a market sync job for every shop that is due,
 * never-synced shops first, then by the country synced longest ago (oldest
 * updatedAt). How many of them run at once is limited by the data-sync-market
 * worker (MARKET_SYNC_MAX_CONCURRENT_SHOPS), not here.
 *
 * Shops with a fresh IN_PROGRESS log are skipped. Shops where every existing
 * country log is COMPLETE and newer than MARKET_SYNC_MIN_INTERVAL_MS (20h) are
 * skipped too (a country without a log is not counted), so a shop synced off
 * schedule later in the day waits for the next day's tick, while a shop that
 * finished shortly after the previous tick is still picked up by this one.
 * Never-synced shops and shops with a country in ERROR are not throttled. This
 * interval applies only to the daily cron path; post data-sync triggers
 * (enqueueMarketSyncTaskForShopUrl) bypass it, but still require
 * isMarketSyncEnabled.
 */
export async function enqueueMarketSyncTasks(): Promise<number> {
  const staleBefore = new Date(Date.now() - MARKET_SYNC_STALE_AFTER_MS);
  const minIntervalBefore = new Date(Date.now() - MARKET_SYNC_MIN_INTERVAL_MS);
  const shops = await shopRepository.getShopsForMarketSync();

  const candidates = shops
    .filter((shop) => !isFreshInProgress(shop, staleBefore))
    .filter((shop) => !syncedRecently(shop, minIntervalBefore))
    .map((shop) => ({ shop, oldestSyncedAt: oldestSyncedAt(shop) }))
    .sort((a, b) => {
      // Never-synced shops (null) come first, then oldest updatedAt first.
      if (a.oldestSyncedAt === null && b.oldestSyncedAt === null) return 0;
      if (a.oldestSyncedAt === null) return -1;
      if (b.oldestSyncedAt === null) return 1;
      return a.oldestSyncedAt.getTime() - b.oldestSyncedAt.getTime();
    });

  let enqueued = 0;
  for (const { shop } of candidates) {
    if (await enqueueMarketSyncJobIfEligible(shop)) {
      enqueued++;
    }
  }

  return enqueued;
}

const PRODUCT_WEBHOOK_JOB_OPTS = {
  delay: PRODUCT_WEBHOOK_DEBOUNCE_MS,
  attempts: PRODUCT_WEBHOOK_JOB_ATTEMPTS,
  backoff: { type: "exponential" as const, delay: 5000 },
  removeOnComplete: true,
  removeOnFail: 1000,
};

/** BullMQ job ids cannot contain ":". GIDs do, so the id uses the numeric product id. */
export function productWebhookJobId(
  shopId: number,
  productGid: string,
): string {
  const numericId = productGid.split("/").pop() ?? "";
  return `product-webhook-${shopId}-${numericId}`;
}

export function followUpJobId(jobId: string): string {
  return jobId.endsWith("-next")
    ? jobId.slice(0, -"-next".length)
    : `${jobId}-next`;
}

async function resetProductWebhookDelay(job: {
  changeDelay: (delay: number) => Promise<void>;
}): Promise<void> {
  try {
    await job.changeDelay(PRODUCT_WEBHOOK_DEBOUNCE_MS);
  } catch (error) {
    console.warn("[product-webhook] could not reset job delay", error);
  }
}

/**
 * Enqueues one debounced product webhook job.
 *
 * A later create/update/delete for the same product replaces the waiting job
 * and restarts the delay, so a CSV import's create-then-update pair becomes
 * a single run. If that job is already active, the new event is parked on a
 * sibling id and runs after.
 */
export async function enqueueProductWebhookJob(
  data: ProductWebhookJobData,
): Promise<void> {
  await placeProductWebhookJob(
    productWebhookJobId(data.shopId, data.productGid),
    data,
    true,
  );
}

async function placeProductWebhookJob(
  jobId: string,
  data: ProductWebhookJobData,
  canRedirect: boolean,
): Promise<void> {
  const existing = await ProductWebhookQueue.getJob(jobId);

  if (!existing) {
    const job = await ProductWebhookQueue.add(PRODUCT_WEBHOOK_JOB_NAME, data, {
      ...PRODUCT_WEBHOOK_JOB_OPTS,
      jobId,
    });
    const state = await job.getState();
    if (state === "delayed") {
      await job.updateData(data);
      await resetProductWebhookDelay(job);
      return;
    }
    if (
      canRedirect &&
      (state === "active" ||
        state === "waiting" ||
        state === "waiting-children")
    ) {
      await placeProductWebhookJob(followUpJobId(jobId), data, false);
    }
    return;
  }

  const state = await existing.getState();

  if (state === "delayed") {
    await existing.updateData(data);
    await resetProductWebhookDelay(existing);
    return;
  }

  if (state === "active" && canRedirect) {
    await placeProductWebhookJob(followUpJobId(jobId), data, false);
    return;
  }

  if (
    state === "waiting" ||
    state === "waiting-children" ||
    state === "completed" ||
    state === "failed" ||
    state === "unknown"
  ) {
    await existing.remove().catch(() => undefined);
    await ProductWebhookQueue.add(PRODUCT_WEBHOOK_JOB_NAME, data, {
      ...PRODUCT_WEBHOOK_JOB_OPTS,
      jobId,
    });
  }
}
