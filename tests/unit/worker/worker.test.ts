import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";
import { SessionNotFoundError } from "@shopify/shopify-app-react-router/server";

type Kind = "customer" | "order" | "product";
type Processor = (job: { data: unknown; [key: string]: unknown }) => Promise<unknown>;

const processors = new Map<string, Processor>();
const concurrencies = new Map<string, number | undefined>();
const maxStalledCounts = new Map<string, number | undefined>();
const failedListeners = new Map<string, (...args: unknown[]) => void>();
const statuses: Partial<Record<Kind, string>> = {};
const errorWrites: Kind[] = [];
let shopData: { id: number; apiKey: string; shopId?: string } | null = null;
let accessToken: string | null = null;
let customerSyncHandler = async () => {};
const closedQueues: string[] = [];
let finishClose = () => {};
const closeDone = new Promise<void>((resolve) => {
  finishClose = resolve;
});

const syncLog = (kind: Kind) => ({
  get: async () => (statuses[kind] ? { status: statuses[kind] } : null),
  set: async (data: { status: string }) => {
    statuses[kind] = data.status;
    if (data.status === "ERROR") errorWrites.push(kind);
    return {};
  },
});
const customerLog = syncLog("customer");
const orderLog = syncLog("order");
const productLog = syncLog("product");

mock.module("bullmq", {
  namedExports: {
    Worker: class {
      constructor(
        readonly name: string,
        processor: Processor,
        opts: { concurrency?: number; maxStalledCount?: number },
      ) {
        processors.set(name, processor);
        concurrencies.set(name, opts.concurrency);
        maxStalledCounts.set(name, opts.maxStalledCount);
      }
      on(event: string, listener: (...args: unknown[]) => void) {
        if (event === "failed") failedListeners.set(this.name, listener);
      }
      close() {
        closedQueues.push(this.name);
        return closeDone;
      }
    },
  },
});
const constants = await import("../../../app/config/constants");
mock.module("../../../app/config/constants", {
  // Differs from the real value (10), so the worker has to read the constant.
  namedExports: { ...constants, MARKET_SYNC_MAX_CONCURRENT_SHOPS: 7 },
});
mock.module("../../../app/config/redis", {
  namedExports: { bullmqConnection: {} },
});
const enqueueProductRetryTasks = mock.fn(async () => 3);
const registerProductRetryCron = mock.fn(async () => {});
const enqueueYespoTokenTasks = mock.fn(async () => 0);
const registerYespoTokenCron = mock.fn(async () => {});
const takeMarketSyncScope = mock.fn<(shop: string) => Promise<string | null>>(
  async () => null,
);
mock.module("../../../app/services/queue", {
  namedExports: {
    DB_CLEANER_CRON_JOB_NAME: "db-cleaner-tick",
    MARKET_SYNC_CRON_JOB_NAME: "market-sync-tick",
    PRODUCT_RETRY_CRON_JOB_NAME: "product-retry-tick",
    PRODUCT_RETRY_QUEUE_NAME: "product-retry",
    PRODUCT_WEBHOOK_QUEUE_NAME: "product-webhook",
    SHOP_PUBLIC_KEY_QUEUE_NAME: "shop-public-key",
    WEBHOOK_EVENT_QUEUE_NAME: "webhook-events",
    YESPO_TOKEN_CRON_JOB_NAME: "yespo-token-tick",
    YESPO_TOKEN_QUEUE_NAME: "yespo-token",
    enqueueMarketSyncTaskForShopUrl: async () => 0,
    enqueueMarketSyncTasks: async () => 0,
    enqueueProductRetryTasks,
    enqueueYespoTokenTasks,
    registerDbCleanerCron: async () => {},
    registerMarketSyncCron: async () => {},
    registerProductRetryCron,
    registerYespoTokenCron,
    takeMarketSyncScope,
  },
});
const bulkDeleteEventsData = mock.fn(async () => {});
const deleteOlderThan = mock.fn(async (_date: Date) => 0);
mock.module("../../../app/repositories/repositories.server", {
  namedExports: {
    eventDataRepository: { bulkDeleteEventsData },
    tmpMarketSyncRepository: { deleteOlderThan },
    shopRepository: { getShop: async () => shopData },
    customerSyncLogRepository: {
      getCustomerSyncLogByShop: customerLog.get,
      createOrUpdateCustomerSyncLog: customerLog.set,
    },
    orderSyncLogRepository: {
      getOrderSyncLogByShop: orderLog.get,
      createOrUpdateOrderSyncLog: orderLog.set,
    },
    productVariantSyncLogRepository: {
      getProductVariantSyncLogByShop: productLog.get,
      createOrUpdateProductVariantSyncLog: productLog.set,
    },
  },
});
mock.module("../../../app/services/migrate-offline-token.server", {
  namedExports: { migrateOfflineTokenToExpiring: async () => "skipped" },
});
const ADMIN = {};
const unauthenticatedAdmin = mock.fn<(shop: string) => Promise<{ admin: object }>>(
  async () => ({ admin: ADMIN }),
);
mock.module("../../../app/shopify.server", {
  namedExports: { unauthenticated: { admin: unauthenticatedAdmin } },
});
const ensureShopPublicApiKey = mock.fn<(args: unknown) => Promise<void>>(async () => {});
mock.module("../../../app/services/ensure-shop-public-api-key.server", {
  namedExports: { ensureShopPublicApiKey },
});
mock.module("../../../app/worker/services/offline-token-manager", {
  namedExports: {
    createOfflineTokenManager: () => ({
      getAccessToken: async () => accessToken,
    }),
  },
});
mock.module("../../../app/worker/handlers/customer-sync-handler", {
  namedExports: { customerSyncHandler: () => customerSyncHandler() },
});
mock.module("../../../app/worker/handlers/order-sync-handler", {
  namedExports: {
    orderSyncHandler: async () => orderLog.set({ status: "COMPLETE" }),
  },
});
mock.module("../../../app/worker/handlers/product-sync-handler", {
  namedExports: {
    productSyncHandler: async () => productLog.set({ status: "COMPLETE" }),
  },
});
const marketSyncHandler = mock.fn<(...args: unknown[]) => Promise<void>>(async () => {});
mock.module("../../../app/worker/handlers/market-sync-handler", {
  namedExports: { marketSyncHandler },
});
const productRetryHandler = mock.fn<
  (data: unknown, options: { resumed: boolean }) => Promise<unknown>
>(async () => ({ status: "complete" }));
const onProductRetryJobFailed = mock.fn<(job: unknown, error: unknown) => Promise<void>>(
  async () => {},
);
mock.module("../../../app/worker/handlers/product-retry-handler", {
  namedExports: { productRetryHandler, onProductRetryJobFailed },
});
const onProductWebhookJobFailed = mock.fn<(job: unknown, error: unknown) => Promise<void>>(
  async () => {},
);
mock.module("../../../app/worker/handlers/product-webhook-handler", {
  namedExports: { productWebhookHandler: async () => {}, onProductWebhookJobFailed },
});
const webhookEventHandler = mock.fn(async (_data: unknown) => {});
mock.module("../../../app/worker/handlers/webhook-event-handler", {
  namedExports: { webhookEventHandler },
});
const yespoTokenHandler = mock.fn(async (_data: unknown) => "sent");
mock.module("../../../app/worker/handlers/yespo-token-handler", {
  namedExports: { yespoTokenHandler },
});

mock.method(console, "log", () => {});
mock.method(console, "error", () => {});

await import("../../../app/worker/worker");
const runDataSync = (kinds?: Kind[]) =>
  processors.get("data-sync")!({ data: { shop: "demo.myshopify.com", kinds } });

beforeEach(() => {
  statuses.customer = "IN_PROGRESS";
  statuses.order = "IN_PROGRESS";
  statuses.product = "IN_PROGRESS";
  errorWrites.length = 0;
  shopData = { id: 1, apiKey: "key" };
  accessToken = "token";
  customerSyncHandler = async () => {
    await customerLog.set({ status: "COMPLETE" });
  };
});

test("no offline token: IN_PROGRESS logs of the job's kinds become ERROR", async () => {
  accessToken = null;
  statuses.order = "COMPLETE";

  await runDataSync(["customer", "order", "product"]);

  assert.deepEqual(errorWrites, ["customer", "product"]);
  assert.equal(statuses.order, "COMPLETE");
});

test("no Yespo API key: default kinds (customer, order) become ERROR", async () => {
  shopData = { id: 1, apiKey: "" };

  await runDataSync();

  assert.deepEqual(errorWrites, ["customer", "order"]);
  assert.equal(statuses.product, "IN_PROGRESS");
});

test("handler throws: later kinds become ERROR, finished kind is kept", async () => {
  customerSyncHandler = async () => {
    await customerLog.set({ status: "ERROR" });
    throw new Error("boom");
  };

  await runDataSync(["customer", "order", "product"]);

  // customer: only the handler's own write; order/product: the worker's.
  assert.deepEqual(errorWrites, ["customer", "order", "product"]);
});

test("successful run writes no ERROR", async () => {
  await runDataSync(["customer", "order", "product"]);

  assert.deepEqual(errorWrites, []);
  assert.deepEqual(statuses, {
    customer: "COMPLETE",
    order: "COMPLETE",
    product: "COMPLETE",
  });
});

test("db-cleaner-tick deletes expired EventData and TmpMarketSync rows older than 24 hours", async () => {
  const before = Date.now();
  await processors.get("cron-jobs")!({ name: "db-cleaner-tick", data: {} });
  const after = Date.now();

  assert.equal(bulkDeleteEventsData.mock.callCount(), 1);
  assert.equal(deleteOlderThan.mock.callCount(), 1);
  const cutoff = deleteOlderThan.mock.calls[0].arguments[0].getTime();
  const day = 24 * 60 * 60 * 1000;
  assert.ok(cutoff >= before - day && cutoff <= after - day);
});

test("product retry cron: registered on start; only product-retry-tick queues the shops", async () => {
  assert.equal(registerProductRetryCron.mock.callCount(), 1);
  enqueueProductRetryTasks.mock.resetCalls();

  await processors.get("cron-jobs")!({ name: "market-sync-tick", data: {} });
  await processors.get("cron-jobs")!({ name: "db-cleaner-tick", data: {} });
  assert.equal(enqueueProductRetryTasks.mock.callCount(), 0);

  await processors.get("cron-jobs")!({ name: "product-retry-tick", data: {} });
  assert.equal(enqueueProductRetryTasks.mock.callCount(), 1);
});

/** Runs `fn` and returns what it wrote with console[method]. */
const captureConsole = async (method: "log" | "error", fn: () => Promise<unknown>) => {
  const lines: unknown[][] = [];
  const spy = mock.method(console, method, (...args: unknown[]) => {
    lines.push(args);
  });
  await fn();
  spy.mock.restore();
  mock.method(console, method, () => {});
  return lines;
};

test("yespo token cron: registered on start; only yespo-token-tick queues the shops and logs their number", async () => {
  assert.equal(registerYespoTokenCron.mock.callCount(), 1);
  enqueueYespoTokenTasks.mock.resetCalls();
  const tick = (name: string) => processors.get("cron-jobs")!({ name, data: {} });

  await tick("market-sync-tick");
  await tick("db-cleaner-tick");
  await tick("product-retry-tick");
  assert.equal(enqueueYespoTokenTasks.mock.callCount(), 0);

  assert.deepEqual(await captureConsole("log", () => tick("yespo-token-tick")), []);
  enqueueYespoTokenTasks.mock.mockImplementationOnce(async () => 2);
  assert.deepEqual(await captureConsole("log", () => tick("yespo-token-tick")), [
    ["Yespo token cron tick: enqueued 2 shop(s)"],
  ]);
  assert.equal(enqueueYespoTokenTasks.mock.callCount(), 2);
});

test("yespo token cron: a failed tick is logged and rethrown", async () => {
  const failure = new Error("db down");
  enqueueYespoTokenTasks.mock.mockImplementationOnce(async () => {
    throw failure;
  });

  const errors = await captureConsole("error", () =>
    assert.rejects(
      processors.get("cron-jobs")!({ name: "yespo-token-tick", data: {} }),
      (error) => error === failure,
    ),
  );

  assert.deepEqual(errors, [["Yespo token cron tick failed:", "db down"]]);
});

for (const [result, logged] of [
  ["sent", true],
  ["refresh_failed", true],
  ["send_failed", true],
  ["no_session", true],
  ["not_connected", true],
  ["up_to_date", false],
  ["paused", false],
  ["same_token", false],
] as const) {
  test(`yespo-token job: ${result} is ${logged ? "logged" : "not logged"}`, async () => {
    const data = { shop: "demo.myshopify.com" };
    yespoTokenHandler.mock.mockImplementationOnce(async () => result);

    const lines = await captureConsole("log", () =>
      processors.get("yespo-token")!({ data }),
    );

    assert.deepEqual(yespoTokenHandler.mock.calls.at(-1)?.arguments, [data]);
    assert.deepEqual(lines, logged ? [[`[yespo-token] demo.myshopify.com: ${result}`]] : []);
  });
}

test("yespo-token job: a failure is logged as its message only and rethrown", async () => {
  const failure = Object.assign(new Error("db down"), { accessToken: "shpat_secret" });
  yespoTokenHandler.mock.mockImplementationOnce(async () => {
    throw failure;
  });

  const errors = await captureConsole("error", () =>
    assert.rejects(
      processors.get("yespo-token")!({ data: { shop: "demo.myshopify.com" } }),
      (error) => error === failure,
    ),
  );

  assert.deepEqual(errors, [["[yespo-token] demo.myshopify.com failed:", "db down"]]);
});

test("MARKET_SYNC_MAX_CONCURRENT_SHOPS (10) limits only the data-sync-market worker", () => {
  assert.equal(constants.MARKET_SYNC_MAX_CONCURRENT_SHOPS, 10);
  assert.deepEqual(Object.fromEntries(concurrencies), {
    "cron-jobs": 1,
    "data-sync": 10,
    "data-sync-market": 7,
    "product-retry": 2,
    "product-webhook": 1,
    "shop-public-key": 5,
    "token-migration": 5,
    "webhook-events": 5,
    "yespo-token": 5,
  });
});

test("product-retry job: a job restarted after a stall is resumed; 3 stalls are allowed", async () => {
  const data = { shop: "demo.myshopify.com", shopId: 1, delayMs: 500, includeSynced: false };

  await processors.get("product-retry")!({ data, stalledCounter: 0 });
  await processors.get("product-retry")!({ data, stalledCounter: 2 });

  assert.deepEqual(
    productRetryHandler.mock.calls.map((call) => call.arguments),
    [
      [data, { resumed: false }],
      [data, { resumed: true }],
    ],
  );
  assert.equal(maxStalledCounts.get("product-retry"), 3);
  // Two shops at a time.
  assert.equal(concurrencies.get("product-retry"), 2);
});

test("product-retry job: the failed event goes to onProductRetryJobFailed", () => {
  const job = { data: { shopId: 1 } };
  const error = new Error("job stalled more than allowable limit");

  failedListeners.get("product-retry")!(job, error);

  assert.deepEqual(onProductRetryJobFailed.mock.calls[0].arguments, [job, error]);
});

test("product-webhooks job: the failed event goes to onProductWebhookJobFailed", () => {
  const job = { data: { shopId: 1 } };
  const error = new Error("Shopify THROTTLED");

  failedListeners.get("product-webhook")!(job, error);

  assert.deepEqual(onProductWebhookJobFailed.mock.calls[0].arguments, [job, error]);
});

const runMarketSync = (job: { data: unknown; [key: string]: unknown }) =>
  processors.get("data-sync-market")!({ attemptsMade: 0, opts: { attempts: 5 }, ...job });
const syncedMarket = () => marketSyncHandler.mock.calls.at(-1)?.arguments[6];

test("market sync job: syncs the market taken from the scope", async () => {
  takeMarketSyncScope.mock.mockImplementationOnce(
    async () => "gid://shopify/Market/1",
  );

  await runMarketSync({ data: { shop: "demo.myshopify.com" }, stalledCounter: 0 });

  assert.deepEqual(takeMarketSyncScope.mock.calls.at(-1)?.arguments, ["demo.myshopify.com"]);
  assert.equal(syncedMarket(), "gid://shopify/Market/1");
});

test("market sync job: an empty scope is a full run, a market in the data of an old job is ignored", async () => {
  await runMarketSync({
    data: { shop: "demo.myshopify.com", marketId: "gid://shopify/Market/1" },
    stalledCounter: 0,
  });

  assert.equal(syncedMarket(), null);
});

test("market sync job restarted after a crash: full run, its first scope is already taken", async () => {
  takeMarketSyncScope.mock.mockImplementationOnce(
    async () => "gid://shopify/Market/2",
  );

  await runMarketSync({ data: { shop: "demo.myshopify.com" }, stalledCounter: 1 });

  assert.equal(syncedMarket(), null);
});

test("market sync job retried after a failure: full run, its first scope is already taken", async () => {
  takeMarketSyncScope.mock.resetCalls();
  takeMarketSyncScope.mock.mockImplementationOnce(
    async () => "gid://shopify/Market/2",
  );

  await runMarketSync({ data: { shop: "demo.myshopify.com" }, stalledCounter: 0, attemptsMade: 1 });

  assert.equal(takeMarketSyncScope.mock.callCount(), 1);
  assert.equal(syncedMarket(), null);
});

for (const [label, shop] of [
  ["without an API key", { id: 1, apiKey: "" }],
  ["without a row", null],
] as const) {
  test(`market sync job: a shop ${label} is skipped, not retried, even without a session`, async () => {
    shopData = shop;
    accessToken = null;
    takeMarketSyncScope.mock.resetCalls();
    marketSyncHandler.mock.resetCalls();

    await runMarketSync({ data: { shop: "demo.myshopify.com" }, stalledCounter: 0 });

    assert.equal(takeMarketSyncScope.mock.callCount(), 1);
    assert.equal(marketSyncHandler.mock.callCount(), 0);
  });
}

const failedMarketSync = async (expected: object) => {
  const errors: unknown[][] = [];
  const consoleError = mock.method(console, "error", (...args: unknown[]) => {
    errors.push(args);
  });
  await assert.rejects(
    runMarketSync({ data: { shop: "demo.myshopify.com" }, stalledCounter: 0, attemptsMade: 1 }),
    expected,
  );
  consoleError.mock.restore();
  mock.method(console, "error", () => {});
  return errors;
};
const MARKET_SYNC_FAILED = "Market sync for demo.myshopify.com failed (attempt 2/5):";

test("market sync job: a shop with a key but without a session is logged once and retried", async () => {
  accessToken = null;
  takeMarketSyncScope.mock.resetCalls();
  marketSyncHandler.mock.resetCalls();

  const errors = await failedMarketSync(/no valid offline session/);

  assert.equal(takeMarketSyncScope.mock.callCount(), 1);
  assert.equal(marketSyncHandler.mock.callCount(), 0);
  assert.equal(errors.length, 1);
  assert.equal(errors[0][0], MARKET_SYNC_FAILED);
});

test("market sync job: a failure is logged and rethrown for a retry", async () => {
  const failure = new Error("config read failed");
  marketSyncHandler.mock.mockImplementationOnce(async () => {
    throw failure;
  });
  assert.deepEqual(await failedMarketSync((error: unknown) => error === failure), [
    [MARKET_SYNC_FAILED, failure],
  ]);

  // The SDK throws a Response when the token refresh fails.
  const refreshFailure = new Response(undefined, { status: 503 });
  marketSyncHandler.mock.mockImplementationOnce(async () => {
    throw refreshFailure;
  });
  assert.deepEqual(await failedMarketSync((error: unknown) => error === refreshFailure), [
    [MARKET_SYNC_FAILED, "HTTP 503"],
  ]);
});

test("webhook-events job: handler gets job.data; a failure is logged without the payload and rethrown", async () => {
  const data = { shop: "demo.myshopify.com", topic: "CUSTOMERS_UPDATE", payload: { email: "a@example.com" } };
  const job = { name: "CUSTOMERS_UPDATE", data, attemptsMade: 1, opts: { attempts: 5 } };

  await processors.get("webhook-events")!(job);
  assert.deepEqual(webhookEventHandler.mock.calls[0].arguments, [data]);

  const errors: unknown[][] = [];
  const consoleError = mock.method(console, "error", (...args: unknown[]) => {
    errors.push(args);
  });
  webhookEventHandler.mock.mockImplementationOnce(async () => {
    throw new Error("HTTP 503");
  });

  await assert.rejects(processors.get("webhook-events")!(job), /HTTP 503/);
  consoleError.mock.restore();
  mock.method(console, "error", () => {});

  assert.deepEqual(errors, [
    ["[webhook-event] CUSTOMERS_UPDATE for demo.myshopify.com failed (attempt 2/5):", "HTTP 503"],
  ]);
});

const runPublicKey = (data: unknown) =>
  processors.get("shop-public-key")!({
    name: "create-public-key",
    data,
    attemptsMade: 0,
    opts: { attempts: 5 },
  });

test("shop-public-key job: writes the key of the shop with its offline session, returns nothing", async () => {
  shopData = { id: 1, apiKey: "key", shopId: "gid://shopify/Shop/42" };

  assert.equal(await runPublicKey({ shop: "demo.myshopify.com" }), undefined);

  assert.deepEqual(unauthenticatedAdmin.mock.calls[0].arguments, ["demo.myshopify.com"]);
  assert.deepEqual(
    ensureShopPublicApiKey.mock.calls.map((call) => call.arguments),
    [[{ admin: ADMIN, shopUrl: "demo.myshopify.com", shopGid: "gid://shopify/Shop/42" }]],
  );
});

test("shop-public-key job: a shop without a session or a row is skipped, not retried", async () => {
  shopData = { id: 1, apiKey: "key", shopId: "gid://shopify/Shop/42" };
  ensureShopPublicApiKey.mock.resetCalls();
  unauthenticatedAdmin.mock.mockImplementationOnce(async () => {
    throw new SessionNotFoundError("no session");
  });

  await runPublicKey({ shop: "demo.myshopify.com" });
  shopData = null;
  await runPublicKey({ shop: "demo.myshopify.com" });

  assert.equal(ensureShopPublicApiKey.mock.callCount(), 0);
});

test("shop-public-key job: any other failure is logged and rethrown for a retry", async () => {
  shopData = { id: 1, apiKey: "key", shopId: "gid://shopify/Shop/42" };
  const errors: unknown[][] = [];
  const consoleError = mock.method(console, "error", (...args: unknown[]) => {
    errors.push(args);
  });

  unauthenticatedAdmin.mock.mockImplementationOnce(async () => {
    throw new Error("refresh failed");
  });
  await assert.rejects(runPublicKey({ shop: "demo.myshopify.com" }), /refresh failed/);
  ensureShopPublicApiKey.mock.mockImplementationOnce(async () => {
    throw new Error("Throttled");
  });
  await assert.rejects(runPublicKey({ shop: "demo.myshopify.com" }), /Throttled/);
  // The SDK throws a Response when the token refresh fails.
  const refreshFailure = new Response(undefined, { status: 500 });
  unauthenticatedAdmin.mock.mockImplementationOnce(async () => {
    throw refreshFailure;
  });
  await assert.rejects(
    runPublicKey({ shop: "demo.myshopify.com" }),
    (error) => error === refreshFailure,
  );
  consoleError.mock.restore();
  mock.method(console, "error", () => {});

  assert.deepEqual(errors, [
    ["[shop-public-key] demo.myshopify.com failed (attempt 1/5):", "refresh failed"],
    ["[shop-public-key] demo.myshopify.com failed (attempt 1/5):", "Throttled"],
    ["[shop-public-key] demo.myshopify.com failed (attempt 1/5):", "HTTP 500"],
  ]);
});

test("SIGTERM twice: every worker closed once, exit(0) once after close resolves", async (t) => {
  const exit = t.mock.method(process, "exit", () => undefined as never);
  const flush = () => new Promise((resolve) => setImmediate(resolve));

  process.emit("SIGTERM");
  process.emit("SIGTERM");
  await flush();

  assert.deepEqual(closedQueues.sort(), [
    "cron-jobs",
    "data-sync",
    "data-sync-market",
    "product-retry",
    "product-webhook",
    "shop-public-key",
    "token-migration",
    "webhook-events",
    "yespo-token",
  ]);
  assert.equal(exit.mock.callCount(), 0);

  finishClose();
  await flush();

  assert.equal(exit.mock.callCount(), 1);
  assert.deepEqual(exit.mock.calls[0].arguments, [0]);
});
