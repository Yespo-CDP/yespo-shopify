import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";

const SHOP_URL = "demo.myshopify.com";
const P1 = "gid://shopify/Product/1";
const P2 = "gid://shopify/Product/2";

type Shop = {
  id: number;
  shopUrl: string;
  active: boolean | null;
  isProductVariantSyncEnabled: boolean | null;
  apiKey: string | null;
};

let shopByUrl: Shop | null = null;
let shopByDomain: Shop | null = null;
let log: { status: string; updatedAt: Date | null } | null = null;
let failedProductIds: string[] = [];
let jobStates: Record<string, string> = {};
let retryJobs: Record<string, { state: string; data: unknown }> = {};
const events: [string, unknown?][] = [];

mock.module("../../../app/repositories/repositories.server", {
  namedExports: {
    shopRepository: {
      getShop: async () => shopByUrl,
      getShopByDomain: async () => shopByDomain,
    },
    productVariantSyncLogRepository: {
      getProductVariantSyncLogByShop: async () => log,
    },
    productVariantSyncRepository: {
      getFailedProductIdsByShop: async () => failedProductIds,
    },
  },
});
mock.module("../../../app/services/queue", {
  namedExports: {
    productWebhookJobId: (shopId: number, gid: string) =>
      `product-webhook-${shopId}-${gid.split("/").pop()}`,
    followUpJobId: (jobId: string) => `${jobId}-next`,
    ProductWebhookQueue: {
      getJob: async (id: string) =>
        jobStates[id] ? { getState: async () => jobStates[id] } : undefined,
    },
    enqueueProductWebhookJob: async (data: unknown) => {
      events.push(["enqueue", data]);
    },
    productRetryJobId: (shopId: number) => `product-retry-${shopId}`,
    ProductRetryQueue: {
      getJob: async (id: string) =>
        retryJobs[id]
          ? {
              data: retryJobs[id].data,
              getState: async () => retryJobs[id].state,
            }
          : undefined,
    },
    enqueueProductRetryJob: async (data: { shopId: number }) => {
      events.push(["retry", data]);
      // Like BullMQ: the job id is taken until the job finishes.
      retryJobs[`product-retry-${data.shopId}`] ??= { state: "waiting", data };
    },
  },
});

const { parseScriptArgs, parseShopDomains, queueProductRetry, resyncFailedProducts } =
  await import("../../../app/services/resync-failed-products.server");
const { PRODUCT_RETRY_DEFAULT_DELAY_MS } = await import("../../../app/config/constants");

const okShop = (): Shop => ({
  id: 7,
  shopUrl: SHOP_URL,
  active: true,
  isProductVariantSyncEnabled: true,
  apiKey: "key",
});

const enqueued = () => events.filter(([kind]) => kind === "enqueue");

beforeEach(() => {
  shopByUrl = okShop();
  shopByDomain = null;
  log = { status: "COMPLETE", updatedAt: null };
  failedProductIds = [P1, P2];
  jobStates = {};
  retryJobs = {};
  events.length = 0;
});

test("parseShopDomains normalises, drops empties and duplicates", () => {
  assert.deepEqual(
    parseShopDomains(
      " NewbornK.com , https://maxidepot.de/,,http://a.myshopify.com//, newbornk.com ",
    ),
    ["newbornk.com", "maxidepot.de", "a.myshopify.com"],
  );
  assert.deepEqual(parseShopDomains(" , "), []);
});

test("queues every failed product as PRODUCTS_UPDATE", async () => {
  const result = await resyncFailedProducts(SHOP_URL, (count) =>
    events.push(["found", count]),
  );

  assert.deepEqual(result, {
    shopUrl: SHOP_URL,
    status: "enqueued",
    productCount: 2,
    alreadyQueued: 0,
  });
  assert.deepEqual(events, [
    ["found", 2],
    [
      "enqueue",
      { shop: SHOP_URL, shopId: 7, topic: "PRODUCTS_UPDATE", productGid: P1 },
    ],
    [
      "enqueue",
      { shop: SHOP_URL, shopId: 7, topic: "PRODUCTS_UPDATE", productGid: P2 },
    ],
  ]);
});

test("shop found only by domain queues with its shopUrl", async () => {
  shopByUrl = null;
  shopByDomain = okShop();
  failedProductIds = [P1];

  const result = await resyncFailedProducts("newbornk.com");

  assert.equal(result.status, "enqueued");
  assert.equal(result.shopUrl, SHOP_URL);
  assert.deepEqual(enqueued(), [
    [
      "enqueue",
      { shop: SHOP_URL, shopId: 7, topic: "PRODUCTS_UPDATE", productGid: P1 },
    ],
  ]);
});

test("skips a product whose job or follow-up job is pending", async () => {
  for (const [jobs, expectedQueued] of [
    [{ "product-webhook-7-1": "delayed" }, 1],
    [{ "product-webhook-7-1-next": "waiting" }, 1],
    [
      {
        "product-webhook-7-1": "active",
        "product-webhook-7-2": "waiting-children",
      },
      0,
    ],
  ] as const) {
    jobStates = { ...jobs };
    events.length = 0;

    const result = await resyncFailedProducts(SHOP_URL);

    assert.equal(result.productCount, expectedQueued);
    assert.equal(result.alreadyQueued, 2 - expectedQueued);
    assert.ok(
      enqueued().every(
        ([, data]) => (data as { productGid: string }).productGid !== P1,
      ),
    );
  }
});

test("queues a product whose previous job is completed or failed", async () => {
  jobStates = {
    "product-webhook-7-1": "completed",
    "product-webhook-7-2-next": "failed",
  };

  const result = await resyncFailedProducts(SHOP_URL);

  assert.equal(result.productCount, 2);
  assert.equal(result.alreadyQueued, 0);
});

test("nothing failed queues nothing", async () => {
  failedProductIds = [];

  const result = await resyncFailedProducts(SHOP_URL, () =>
    events.push(["found"]),
  );

  assert.deepEqual(result, { shopUrl: SHOP_URL, status: "nothing_failed" });
  assert.deepEqual(events, []);
});

test("skipped shops queue nothing", async () => {
  const updatedAt = new Date("2026-12-01T00:00:00Z");
  const cases: [() => void, Record<string, unknown>][] = [
    [() => (shopByUrl = null), { status: "not_found" }],
    [
      () => (shopByUrl!.active = false),
      { shopUrl: SHOP_URL, status: "inactive" },
    ],
    [
      () => (shopByUrl!.active = null),
      { shopUrl: SHOP_URL, status: "inactive" },
    ],
    [
      () => (shopByUrl!.isProductVariantSyncEnabled = false),
      { shopUrl: SHOP_URL, status: "sync_disabled" },
    ],
    [
      () => (shopByUrl!.apiKey = null),
      { shopUrl: SHOP_URL, status: "no_api_key" },
    ],
    [
      () => (log = { status: "IN_PROGRESS", updatedAt }),
      { shopUrl: SHOP_URL, status: "in_progress", logUpdatedAt: updatedAt },
    ],
  ];

  for (const [arrange, expected] of cases) {
    shopByUrl = okShop();
    log = null;
    arrange();

    assert.deepEqual(await resyncFailedProducts(SHOP_URL), expected);
  }
  assert.deepEqual(events, []);
});

test("parseScriptArgs: defaults are resync mode, 500 ms, accepted and exhausted variants skipped", () => {
  assert.deepEqual(parseScriptArgs(["a.com,b.com"]), {
    mode: "resync",
    delayMs: 500,
    includeSynced: false,
    includeExhausted: false,
    domains: ["a.com", "b.com"],
  });
  assert.equal(parseScriptArgs(["a.com"]).delayMs, PRODUCT_RETRY_DEFAULT_DELAY_MS);
  assert.deepEqual(parseScriptArgs(["--mode=resync", "a.com"]).mode, "resync");
});

test("parseScriptArgs: retry mode with its flags; domains from several arguments", () => {
  assert.deepEqual(
    parseScriptArgs(["--mode=retry", "a.com,", "--delay-ms=0", "B.com", "--include-synced"]),
    {
      mode: "retry",
      delayMs: 0,
      includeSynced: true,
      includeExhausted: false,
      domains: ["a.com", "b.com"],
    },
  );
  assert.deepEqual(parseScriptArgs(["--mode=retry", "--delay-ms=1500", "a.com"]).delayMs, 1500);
  assert.equal(
    parseScriptArgs(["--mode=retry", "--include-exhausted", "a.com"]).includeExhausted,
    true,
  );
});

test("parseScriptArgs: unknown flags, invalid values and retry flags in resync mode throw", () => {
  for (const argv of [
    ["--mode=full", "a.com"],
    ["--force", "a.com"],
    ["--mode=retry", "--delay-ms=-1", "a.com"],
    ["--mode=retry", "--delay-ms=1.5", "a.com"],
    ["--mode=retry", "--delay-ms=", "a.com"],
    ["--mode=retry", "--delay-ms=abc", "a.com"],
    ["--delay-ms=500", "a.com"],
    ["--include-synced", "a.com"],
    ["--mode=resync", "--include-synced", "a.com"],
    ["--include-exhausted", "a.com"],
    ["--mode=resync", "--include-exhausted", "a.com"],
  ]) {
    assert.throws(() => parseScriptArgs(argv), Error, argv.join(" "));
  }
});

const RETRY_OPTIONS = { delayMs: 500, includeSynced: false, includeExhausted: false };
const retries = () => events.filter(([kind]) => kind === "retry");

test("queueProductRetry: queues one job with the shop, its id and the options", async () => {
  shopByUrl = null;
  shopByDomain = okShop();

  const result = await queueProductRetry("newbornk.com", {
    delayMs: 750,
    includeSynced: true,
    includeExhausted: true,
  });

  assert.deepEqual(result, { shopUrl: SHOP_URL, status: "enqueued" });
  assert.deepEqual(events, [
    [
      "retry",
      { shop: SHOP_URL, shopId: 7, delayMs: 750, includeSynced: true, includeExhausted: true },
    ],
  ]);
});

test("queueProductRetry: skipped shops queue nothing", async () => {
  // A minute ago: a sync that is still running.
  const updatedAt = new Date(Date.now() - 60_000);
  const cases: [() => void, Record<string, unknown>][] = [
    [() => (shopByUrl = null), { status: "not_found" }],
    [() => (shopByUrl!.active = false), { shopUrl: SHOP_URL, status: "inactive" }],
    [
      () => (shopByUrl!.isProductVariantSyncEnabled = false),
      { shopUrl: SHOP_URL, status: "sync_disabled" },
    ],
    [() => (shopByUrl!.apiKey = null), { shopUrl: SHOP_URL, status: "no_api_key" }],
    [
      () => (log = { status: "IN_PROGRESS", updatedAt }),
      { shopUrl: SHOP_URL, status: "in_progress", logUpdatedAt: updatedAt },
    ],
  ];

  for (const [arrange, expected] of cases) {
    shopByUrl = okShop();
    log = null;
    arrange();

    assert.deepEqual(await queueProductRetry(SHOP_URL, RETRY_OPTIONS), expected);
  }
  assert.deepEqual(events, []);
});

for (const state of ["waiting", "delayed", "active", "waiting-children"]) {
  test(`queueProductRetry: a ${state} job of the shop is already_queued with its own options, even with an IN_PROGRESS log`, async () => {
    retryJobs = {
      "product-retry-7": {
        state,
        data: {
          shop: SHOP_URL,
          shopId: 7,
          delayMs: 1000,
          includeSynced: true,
          includeExhausted: true,
        },
      },
    };
    log = { status: "IN_PROGRESS", updatedAt: null };

    assert.deepEqual(await queueProductRetry(SHOP_URL, RETRY_OPTIONS), {
      shopUrl: SHOP_URL,
      status: "already_queued",
      queued: { delayMs: 1000, includeSynced: true, includeExhausted: true },
    });
    assert.deepEqual(retries(), []);
  });
}

test("queueProductRetry: an already_queued job without includeExhausted (queued before it existed) reports false", async () => {
  retryJobs = {
    "product-retry-7": {
      state: "waiting",
      data: { shop: SHOP_URL, shopId: 7, delayMs: 500, includeSynced: false },
    },
  };

  assert.deepEqual((await queueProductRetry(SHOP_URL, RETRY_OPTIONS)).queued, {
    delayMs: 500,
    includeSynced: false,
    includeExhausted: false,
  });
});

test("queueProductRetry: a finished job of the shop does not block a new one", async () => {
  retryJobs = { "product-retry-7": { state: "completed", data: {} } };

  assert.equal((await queueProductRetry(SHOP_URL, RETRY_OPTIONS)).status, "enqueued");
  assert.equal(retries().length, 1);
});

test("queueProductRetry: the same shop by two domains in one run gives one job", async () => {
  shopByDomain = okShop();

  const first = await queueProductRetry(SHOP_URL, RETRY_OPTIONS);
  const second = await queueProductRetry("demo.com", RETRY_OPTIONS);

  assert.equal(first.status, "enqueued");
  assert.equal(second.status, "already_queued");
  assert.equal(retries().length, 1);
});

test("queueProductRetry: an IN_PROGRESS log written exactly 24 h ago blocks, an older one is stale and queues", async (t) => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  const day = 24 * 60 * 60 * 1000;

  log = { status: "IN_PROGRESS", updatedAt: new Date(now - day) };
  assert.equal((await queueProductRetry(SHOP_URL, RETRY_OPTIONS)).status, "in_progress");
  assert.deepEqual(retries(), []);

  log = { status: "IN_PROGRESS", updatedAt: new Date(now - day - 1) };
  assert.equal((await queueProductRetry(SHOP_URL, RETRY_OPTIONS)).status, "enqueued");
  assert.equal(retries().length, 1);
});
