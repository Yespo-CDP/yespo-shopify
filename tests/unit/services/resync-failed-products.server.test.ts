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
  },
});

const { parseShopDomains, resyncFailedProducts } =
  await import("../../../app/services/resync-failed-products.server");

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
