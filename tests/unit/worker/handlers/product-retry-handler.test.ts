import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";
import { SYNC_MIN_REQUEST_INTERVAL_MS } from "../../../../app/config/constants";

const SHOP_URL = "demo.myshopify.com";
const SHOPIFY_UPDATED_AT = "2026-01-02T00:00:00Z";
const OLDER = new Date("2025-06-01T00:00:00Z");
const V1 = "gid://shopify/ProductVariant/1";
const V2 = "gid://shopify/ProductVariant/2";
const V3 = "gid://shopify/ProductVariant/3";

const variant = (id: string) => ({
  id,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: SHOPIFY_UPDATED_AT,
});
const product = (id: number, variantIds: string[], hasNextPage = false) => ({
  id: `gid://shopify/Product/${id}`,
  handle: `p-${id}`,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: SHOPIFY_UPDATED_AT,
  category: { id: "gid://shopify/TaxonomyCategory/1" },
  collections: { nodes: [{ id: "gid://shopify/Collection/5", title: "Sale", handle: "sale" }] },
  variants: {
    nodes: variantIds.map(variant),
    pageInfo: { hasNextPage, endCursor: hasNextPage ? "v" : undefined },
  },
});
type Product = ReturnType<typeof product>;
type Row = {
  variantId: string;
  syncFailed: boolean;
  retriesCount: number;
  syncedTagKeys: string[];
  updatedAt: Date;
};
const row = (
  variantId: string,
  syncFailed: boolean,
  updatedAt = OLDER,
  retriesCount = 0,
): Row => ({
  variantId,
  syncFailed,
  retriesCount,
  syncedTagKeys: ["old"],
  updatedAt,
});

type Shop = {
  id: number;
  shopUrl: string;
  domain: string;
  active: boolean | null;
  isProductVariantSyncEnabled: boolean;
  apiKey: string | null;
  orgId: number | null;
  siteId: string;
  defaultLanguageCode: string | null;
};
const okShop = (): Shop => ({
  id: 1,
  shopUrl: SHOP_URL,
  domain: "demo.com",
  active: true,
  isProductVariantSyncEnabled: true,
  apiKey: "key",
  orgId: null,
  siteId: "site",
  defaultLanguageCode: "en",
});

// Every write and outgoing request, in order, for the parity checks.
let calls: [string, unknown][] = [];
const record =
  (name: string) =>
  async (...args: unknown[]) => {
    calls.push([name, structuredClone(args)]);
  };
// Every request to Shopify (service calls without the client), in order.
let shopifyCalls: [string, unknown][] = [];
const recordShopify = (name: string, args: object) => {
  shopifyCalls.push([name, structuredClone({ ...args, client: undefined })]);
};

let shop: Shop | null = okShop();
// getShop answers from here first (one per read), then `shop`.
let shopReads: (Shop | null)[] = [];
// getShop throws this when set.
let shopReadError: Error | null = null;
let log: { status: string; updatedAt?: Date } | null = null;
let rows: Row[] = [];
let pages: Product[][] = [];
let pageError: Error | null = null;
let extraVariants: Record<string, string[]> = {};
let trackedVariantIds: string[] = [];
// Creation time of tracked rows; rows not listed are old.
let trackedCreatedAt: Record<string, Date> = {};
const getVariantIdsByShop = mock.fn(async (_shopId: number, createdBefore?: Date) =>
  trackedVariantIds.filter(
    (id) => !createdBefore || (trackedCreatedAt[id] ?? OLDER) < createdBefore,
  ),
);
let acceptedDeleteIds: string[] = [];
// Shopify's answer to the retry's orphan check: by default every candidate is
// gone, as productSyncHandler assumes.
const getMissingVariantIds = mock.fn(
  async (args: { client: unknown; variantIds: string[] }) => args.variantIds,
);
let updateResponse: () => Promise<unknown> = async () => ({});
let variantsCount: () => Promise<number> = async () => 2;
let accessToken: string | null = "token";
let shopLocales = [{ locale: "en", primary: true, published: true }];
let translations: unknown = { product: {}, variants: {} };

const getRows = mock.fn(async (_shopId: number, ids: string[]) =>
  rows.filter((r) => ids.includes(r.variantId)),
);
const getProductTranslations = mock.fn<
  (args: { variantGids: string[] }) => Promise<unknown>
>(async (args) => {
  recordShopify("getProductTranslations", args);
  return structuredClone(translations);
});
const fetchAllProductVariants = mock.fn(
  async (args: { product: Product }) => {
    recordShopify("fetchAllProductVariants", args);
    const p = args.product;
    return [...p.variants.nodes, ...(extraVariants[p.id] ?? []).map(variant)];
  },
);
const getProducts = mock.fn(async (args: { client: unknown; cursor: unknown }) => {
  recordShopify("getProducts", args);
  const index = Number(args.cursor ?? 0);
  if (index > 0 && pageError) throw pageError;
  return {
    // Fresh objects: the handlers write translations into the products.
    products: structuredClone(pages[index] ?? []),
    cursor: index + 1 < pages.length ? String(index + 1) : null,
    shopCurrency: "USD",
  };
});
const request = async (query: string, options?: unknown) => {
  // getShopLanguages is not mocked: its query comes here.
  recordShopify("request", { query, options });
  return query.includes("shopLocales")
    ? { data: { shopLocales } }
    : { errors: { message: "Shopify failed" } };
};
const BASE_CLIENT = { request, base: true };
const PACED_CLIENT = { request, paced: true };
const createClient = mock.fn<(args: unknown) => unknown>(() => BASE_CLIENT);
const withRequestPacing = mock.fn<(client: unknown, options: unknown) => unknown>(
  () => PACED_CLIENT,
);
const TOKEN_MANAGER = { getAccessToken: async () => accessToken };
const enqueueMarketSyncTaskForShopUrl = mock.fn(async () => 0);

mock.module("../../../../app/repositories/repositories.server", {
  namedExports: {
    shopRepository: {
      getShop: async () => {
        if (shopReadError) throw shopReadError;
        return shopReads.length ? shopReads.shift()! : shop;
      },
      updateShop: record("updateShop"),
    },
    marketSyncRepository: { deleteByVariantIds: record("deleteMarketSyncs") },
    productVariantSyncRepository: {
      getProductVariantSyncByVariantIds: getRows,
      // Also stored, so the retry's read before the send sees its own rows.
      createOrUpdateProductVariantSync: async (data: Row & { productId: string }) => {
        calls.push(["createOrUpdateProductVariantSync", [structuredClone(data)]]);
        const current = rows.find((r) => r.variantId === data.variantId);
        rows = [
          ...rows.filter((r) => r !== current),
          {
            variantId: data.variantId,
            syncFailed: data.syncFailed,
            retriesCount: current?.retriesCount ?? 0,
            syncedTagKeys: data.syncedTagKeys,
            updatedAt: data.updatedAt,
          },
        ];
      },
      getVariantIdsByShop,
      deleteByVariantIds: record("deleteVariantSyncs"),
    },
    productVariantSyncLogRepository: {
      getProductVariantSyncLogByShopId: async () => log,
      createOrUpdateProductVariantSyncLog: async (data: { status: string }) => {
        calls.push(["writeSyncLog", [data]]);
        log = { status: data.status };
      },
    },
  },
});
mock.module("../../../../app/api/update-product-variants", {
  namedExports: {
    updateProductVariants: async (args: unknown) => {
      calls.push(["updateProductVariants", [structuredClone(args)]]);
      return updateResponse();
    },
  },
});
mock.module("../../../../app/api/delete-product-variants", {
  namedExports: {
    deleteProductVariants: async (args: unknown) => {
      calls.push(["deleteProductVariants", [args]]);
      return acceptedDeleteIds;
    },
  },
});
mock.module("../../../../app/api/send-log-event", {
  namedExports: { sendLogEvent: record("sendLogEvent") },
});
mock.module("../../../../app/services/refresh-product-variant-sync-log.server", {
  namedExports: { markProductVariantSyncResults: record("markProductVariantSyncResults") },
});
mock.module("../../../../app/services/queue", {
  namedExports: { enqueueMarketSyncTaskForShopUrl },
});
mock.module("../../../../app/worker/services/create-client", {
  namedExports: { createClient },
});
mock.module("../../../../app/worker/services/offline-token-manager", {
  namedExports: { createOfflineTokenManager: () => TOKEN_MANAGER },
});
mock.module("../../../../app/worker/services/shopify-request-pacing", {
  namedExports: { withRequestPacing },
});
mock.module("../../../../app/worker/services/get-products", {
  namedExports: { getProducts },
});
mock.module("../../../../app/worker/services/get-product-variants-count", {
  namedExports: {
    getProductVariantsCount: (args: object) => {
      recordShopify("getProductVariantsCount", args);
      return variantsCount();
    },
  },
});
mock.module("../../../../app/worker/services/get-product-variants", {
  namedExports: { fetchAllProductVariants },
});
mock.module("../../../../app/worker/services/create-product-variant-payload", {
  namedExports: {
    // Echoes what the handlers pass, so the payload comparison sees it.
    createProductVariantPayload: (
      p: Product & { translations?: unknown; variantTranslations?: unknown },
      v: { id: string },
      currency: string,
      domain: string,
      action: string,
      previousTagKeys: string[],
      published: boolean,
    ) => ({
      productId: v.id.split("/").pop(),
      translations: p.translations,
      variantTranslations: p.variantTranslations,
      currency,
      domain,
      action,
      previousTagKeys,
      published,
      tags: { t: "1" },
    }),
  },
});
mock.module("../../../../app/worker/services/fetch-shop-markets-config", {
  namedExports: {
    fetchShopMarketsConfig: async (args: object) => {
      recordShopify("fetchShopMarketsConfig", args);
      return { countries: ["UA", "PL"] };
    },
  },
});
mock.module("../../../../app/worker/services/get-product-market-publication", {
  namedExports: {
    getPublishedInAnyMarket: async (args: object) => {
      recordShopify("getPublishedInAnyMarket", args);
      return new Map();
    },
  },
});
mock.module("../../../../app/worker/services/get-product-translations", {
  namedExports: { getProductTranslations },
});
mock.module("../../../../app/worker/services/get-missing-variant-ids", {
  namedExports: { getMissingVariantIds },
});

mock.method(console, "log", () => {});
mock.method(console, "error", () => {});

const { productSyncHandler } = await import(
  "../../../../app/worker/handlers/product-sync-handler"
);
const { markProductRetryLogAsError, onProductRetryJobFailed, productRetryHandler } =
  await import("../../../../app/worker/handlers/product-retry-handler");

const retry = (
  options: {
    resumed?: boolean;
    includeSynced?: boolean;
    includeExhausted?: boolean;
    delayMs?: number;
  } = {},
) =>
  productRetryHandler(
    {
      shop: SHOP_URL,
      shopId: 1,
      delayMs: options.delayMs ?? 0,
      includeSynced: options.includeSynced ?? false,
      includeExhausted: options.includeExhausted ?? false,
    },
    { resumed: options.resumed ?? false },
  );
const runHandler = () =>
  productSyncHandler(SHOP_URL, "token", "key", 1, null, "site", TOKEN_MANAGER as never);

const sent = () =>
  calls
    .filter(([name]) => name === "updateProductVariants")
    .flatMap(([, args]) =>
      (args as [{ productVariants: { productId: string; action: string }[] }])[0].productVariants,
    );
const logStatuses = () =>
  calls
    .filter(([name]) => name === "writeSyncLog")
    .map(([, args]) => (args as [{ status: string }])[0].status);

// The state every test starts from; also used between two runs of a test.
function resetState() {
  calls = [];
  shopifyCalls = [];
  trackedCreatedAt = {};
  shop = okShop();
  shopReads = [];
  shopReadError = null;
  log = null;
  rows = [];
  pages = [[product(10, [V1, V2])]];
  pageError = null;
  extraVariants = {};
  trackedVariantIds = [];
  acceptedDeleteIds = [];
  updateResponse = async () => ({});
  variantsCount = async () => 2;
  accessToken = "token";
  shopLocales = [{ locale: "en", primary: true, published: true }];
  translations = { product: {}, variants: {} };
}

beforeEach(() => {
  resetState();
  for (const fn of [
    getRows,
    getProductTranslations,
    fetchAllProductVariants,
    getProducts,
    createClient,
    withRequestPacing,
    enqueueMarketSyncTaskForShopUrl,
    getVariantIdsByShop,
    getMissingVariantIds,
  ]) {
    fn.mock.resetCalls();
  }
});

// --- Early exits -------------------------------------------------------------

const earlyCases: [string, () => void, string][] = [
  ["no shop row", () => (shop = null), "not_found"],
  ["inactive shop", () => (shop!.active = null), "inactive"],
  ["sync disabled", () => (shop!.isProductVariantSyncEnabled = false), "sync_disabled"],
  ["no API key", () => (shop!.apiKey = null), "no_api_key"],
  ["no offline session", () => (accessToken = null), "no_session"],
];

for (const [label, arrange, status] of earlyCases) {
  test(`${label}: returns ${status}, writes and sends nothing`, async () => {
    arrange();
    log = { status: "COMPLETE" };

    assert.deepEqual(await retry(), { status });
    assert.deepEqual(calls, []);
    assert.equal(withRequestPacing.mock.callCount(), 0);
  });

  test(`${label} on a resumed job: its IN_PROGRESS log becomes ERROR`, async () => {
    arrange();
    log = { status: "IN_PROGRESS" };

    assert.deepEqual(await retry({ resumed: true }), { status });
    assert.deepEqual(calls, [
      ["writeSyncLog", [{ status: "ERROR", shop: { connect: { id: 1 } } }]],
    ]);
  });
}

const DAY = 24 * 60 * 60 * 1000;

test("an IN_PROGRESS log written exactly 24 h ago is still another sync's: in_progress", async (t) => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  log = { status: "IN_PROGRESS", updatedAt: new Date(now - DAY) };

  assert.deepEqual(await retry(), { status: "in_progress" });
  assert.deepEqual(calls, []);
});

test("an IN_PROGRESS log older than 24 h is stale: the retry goes on", async (t) => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  log = { status: "IN_PROGRESS", updatedAt: new Date(now - DAY - 1) };

  const result = await retry();

  assert.equal(result.status, "complete");
  assert.deepEqual(logStatuses(), ["IN_PROGRESS", "IN_PROGRESS", "COMPLETE"]);
});

test("another sync's IN_PROGRESS log: in_progress, nothing written", async () => {
  log = { status: "IN_PROGRESS" };

  assert.deepEqual(await retry(), { status: "in_progress" });
  assert.deepEqual(calls, []);
  assert.equal(createClient.mock.callCount(), 0);
});

test("resumed job with its own IN_PROGRESS log goes on with the sync", async () => {
  log = { status: "IN_PROGRESS" };

  const result = await retry({ resumed: true });

  assert.equal(result.status, "complete");
  assert.deepEqual(logStatuses(), ["IN_PROGRESS", "IN_PROGRESS", "COMPLETE"]);
  assert.equal(sent().length, 2);
});

// --- Run ---------------------------------------------------------------------

test("resets the log, then syncs with a paced client; no market sync, no flags, no PRODUCT_SYNC_ENABLED", async () => {
  shop!.defaultLanguageCode = null;

  const result = await retry({ delayMs: 750 });

  assert.deepEqual(calls[0], [
    "writeSyncLog",
    [
      {
        status: "IN_PROGRESS",
        skippedCount: 0,
        syncedCount: 0,
        failedCount: 0,
        totalCount: 0,
        shop: { connect: { id: 1 } },
      },
    ],
  ]);
  assert.deepEqual(result, {
    status: "complete",
    totalCount: 2,
    syncedCount: 2,
    failedCount: 0,
    skippedCount: 0,
    exhaustedCount: 0,
    deletedCount: 0,
  });

  assert.deepEqual(createClient.mock.calls[0].arguments, [
    { shop: SHOP_URL, accessToken: "token", tokenManager: TOKEN_MANAGER },
  ]);
  assert.deepEqual(withRequestPacing.mock.calls[0].arguments, [
    BASE_CLIENT,
    { minIntervalMs: 750 },
  ]);
  assert.ok(getProducts.mock.calls.every((call) => call.arguments[0].client === PACED_CLIENT));

  assert.equal(enqueueMarketSyncTaskForShopUrl.mock.callCount(), 0);
  assert.deepEqual(calls.filter(([name]) => name === "sendLogEvent"), []);
  assert.deepEqual(
    calls.filter(([name]) => name === "updateShop").map(([, args]) => args),
    [[SHOP_URL, { defaultLanguageCode: "en", defaultCurrency: "USD" }]],
  );
});

test("an error outside the sync's own try: log becomes ERROR, status error", async () => {
  variantsCount = async () => {
    throw new Error("DB down");
  };

  const result = await retry();

  assert.deepEqual(result, { status: "error", errorMessage: "DB down" });
  assert.deepEqual(logStatuses(), ["IN_PROGRESS", "ERROR"]);
});

test("a chunk error: ERROR log and the Yespo error event, status error with counts", async () => {
  pages = [[product(10, [V1])], [product(11, [V2])]];
  pageError = new Error("Failed to fetch products");

  const result = await retry();

  assert.equal(result.status, "error");
  assert.equal(result.syncedCount, 1);
  assert.deepEqual(logStatuses(), ["IN_PROGRESS", "IN_PROGRESS", "ERROR"]);
  assert.equal(calls.filter(([name]) => name === "sendLogEvent").length, 1);
});

test("orphans: an unseen row created after the run started is kept, an old one is deleted", async () => {
  const V4 = "gid://shopify/ProductVariant/4";
  const V5 = "gid://shopify/ProductVariant/5";
  trackedVariantIds = [V1, V2, V4, V5];
  // V5: a variant a product webhook added while the run was going on.
  trackedCreatedAt = { [V5]: new Date("2099-01-01T00:00:00Z") };
  acceptedDeleteIds = ["4"];

  const before = Date.now();
  const result = await retry();
  const after = Date.now();

  const createdBefore = getVariantIdsByShop.mock.calls[0].arguments[1]!;
  assert.ok(createdBefore.getTime() >= before && createdBefore.getTime() <= after);
  // Only the old unseen row is checked in Shopify, with the paced client.
  assert.deepEqual(getMissingVariantIds.mock.calls.map((call) => call.arguments), [
    [{ client: PACED_CLIENT, variantIds: [V4] }],
  ]);
  assert.deepEqual(
    calls
      .filter(([name]) => name === "deleteProductVariants")
      .map(([, args]) => (args as [{ externalVariantIds: string[] }])[0].externalVariantIds),
    [["4"]],
  );
  assert.deepEqual(
    calls.filter(([name]) => name === "deleteVariantSyncs").map(([, args]) => args),
    [[1, [V4]]],
  );
  assert.equal(result.deletedCount, 1);
});

const deletes = () =>
  calls.filter(([name]) =>
    ["deleteProductVariants", "deleteVariantSyncs", "deleteMarketSyncs"].includes(name),
  );

test("orphans: only variants Shopify no longer has are deleted; a draft or unpublished one stays", async () => {
  const V4 = "gid://shopify/ProductVariant/4";
  trackedVariantIds = [V1, V2, V3, V4];
  // V3: a draft or a product not in the Online Store, synced by a webhook.
  getMissingVariantIds.mock.mockImplementationOnce(async () => [V4]);
  acceptedDeleteIds = ["4"];

  const result = await retry();

  assert.deepEqual(getMissingVariantIds.mock.calls[0].arguments[0].variantIds, [V3, V4]);
  assert.deepEqual(
    calls
      .filter(([name]) => name === "deleteProductVariants")
      .map(([, args]) => (args as [{ externalVariantIds: string[] }])[0].externalVariantIds),
    [["4"]],
  );
  assert.deepEqual(
    calls.filter(([name]) => name === "deleteVariantSyncs").map(([, args]) => args),
    [[1, [V4]]],
  );
  assert.deepEqual(
    calls.filter(([name]) => name === "deleteMarketSyncs").map(([, args]) => args),
    [[1, [V4]]],
  );
  assert.equal(result.deletedCount, 1);
});

test("orphans: no unseen row, no Shopify check", async () => {
  trackedVariantIds = [V1, V2];

  await retry();

  assert.equal(getMissingVariantIds.mock.callCount(), 0);
});

test("orphans: the Shopify check fails, nothing is deleted, no event, the run completes", async () => {
  trackedVariantIds = [V1, V2, V3];
  acceptedDeleteIds = ["3"];
  getMissingVariantIds.mock.mockImplementationOnce(async () => {
    throw new Error("Shopify THROTTLED");
  });

  const result = await retry();

  assert.equal(result.status, "complete");
  assert.equal(result.deletedCount, 0);
  assert.equal(result.syncedCount, 2);
  assert.deepEqual(deletes(), []);
  assert.equal(calls.some(([name]) => name === "sendLogEvent"), false);
  assert.deepEqual(logStatuses(), ["IN_PROGRESS", "IN_PROGRESS", "COMPLETE"]);
});

test("orphans: the check fails after an uninstall: nothing deleted, cancelled, the deleted log is not created again", async () => {
  trackedVariantIds = [V1, V2, V3];
  acceptedDeleteIds = ["3"];
  // Reads: the handler's checks, the sync's start, page 1 (start, before and
  // after its send); then the check's catch.
  shopReads = [okShop(), okShop(), okShop(), okShop(), okShop()];
  shop = { ...okShop(), apiKey: null, active: false };
  getMissingVariantIds.mock.mockImplementationOnce(async () => {
    // Uninstall deletes the log; the stopped token fails the check.
    log = null;
    throw new Error("Offline token stopped");
  });

  const result = await retry();

  assert.equal(result.status, "cancelled");
  assert.deepEqual(deletes(), []);
  assert.deepEqual(logStatuses(), ["IN_PROGRESS", "IN_PROGRESS"]);
  assert.equal(log, null);
  assert.equal(calls.some(([name]) => name === "sendLogEvent"), false);
});

test("an error before the job's own IN_PROGRESS leaves another sync's IN_PROGRESS log alone", async (t) => {
  t.mock.method(TOKEN_MANAGER, "getAccessToken", async () => {
    // A data-sync started after the log check, then the token read failed.
    log = { status: "IN_PROGRESS" };
    throw new Error("DB down");
  });

  const result = await retry({ resumed: false });

  assert.deepEqual(result, { status: "error", errorMessage: "DB down" });
  assert.deepEqual(calls, []);
  assert.deepEqual(log, { status: "IN_PROGRESS" });
});

test("an error before the sync on a resumed job: its own IN_PROGRESS log becomes ERROR", async (t) => {
  log = { status: "IN_PROGRESS" };
  t.mock.method(TOKEN_MANAGER, "getAccessToken", async () => {
    throw new Error("DB down");
  });

  const result = await retry({ resumed: true });

  assert.deepEqual(result, { status: "error", errorMessage: "DB down" });
  assert.deepEqual(calls, [
    ["writeSyncLog", [{ status: "ERROR", shop: { connect: { id: 1 } } }]],
  ]);
});

// --- What is sent (D9) -------------------------------------------------------

test("default: an accepted row is skipped even when Shopify is newer; no row or a failed row is sent", async () => {
  pages = [[product(10, [V1, V2, V3])]];
  rows = [row(V1, false, OLDER), row(V2, true)];

  const result = await retry();

  assert.deepEqual(
    sent().map((item) => [item.productId, item.action]),
    [
      ["2", "create"],
      ["3", "create"],
    ],
  );
  assert.equal(result.skippedCount, 1);
  assert.equal(result.syncedCount, 2);
});

test("a product whose variants Yespo all accepted: no translations, its variants are not orphans", async () => {
  shopLocales = [
    { locale: "uk", primary: true, published: true },
    { locale: "en", primary: false, published: true },
  ];
  shop!.defaultLanguageCode = "uk";
  rows = [row(V1, false), row(V2, false)];
  trackedVariantIds = [V1, V2];

  const result = await retry();

  assert.equal(getProductTranslations.mock.callCount(), 0);
  assert.deepEqual(sent(), []);
  assert.equal(calls.some(([name]) => name === "deleteProductVariants"), false);
  assert.equal(result.skippedCount, 2);
});

test("a product with more than one page of variants, all accepted: all variants fetched, no translations, no orphans", async () => {
  shopLocales = [
    { locale: "uk", primary: true, published: true },
    { locale: "en", primary: false, published: true },
  ];
  shop!.defaultLanguageCode = "uk";
  const p = product(10, [V1], true);
  pages = [[p]];
  extraVariants = { [p.id]: [V2] };
  rows = [row(V1, false), row(V2, false)];
  trackedVariantIds = [V1, V2];

  const result = await retry();

  assert.equal(fetchAllProductVariants.mock.callCount(), 1);
  assert.equal(getProductTranslations.mock.callCount(), 0);
  assert.equal(calls.some(([name]) => name === "deleteProductVariants"), false);
  assert.equal(result.skippedCount, 2);
});

test("includeSynced: every variant is sent, accepted rows as update", async () => {
  const fresh = new Date("2027-01-01T00:00:00Z");
  rows = [row(V1, false, fresh), row(V2, false, fresh)];

  const result = await retry({ includeSynced: true });

  assert.deepEqual(
    sent().map((item) => [item.productId, item.action]),
    [
      ["1", "update"],
      ["2", "update"],
    ],
  );
  assert.equal(result.skippedCount, 0);
});

test("ProductVariantSync rows are read once per product, then once per page for the variants to send", async () => {
  pages = [[product(10, [V1]), product(11, [V2, V3])], [product(12, [V1])]];
  rows = [row(V1, false)];

  await retry();

  assert.deepEqual(
    getRows.mock.calls.map((call) => call.arguments[1]),
    // Page 2 has nothing to send: no read before the send.
    [[V1], [V2, V3], [V2, V3], [V1]],
  );
});

// --- Retry limit (retriesCount) ---------------------------------------------

const marks = () =>
  calls.filter(([name]) => name === "markProductVariantSyncResults").map(([, args]) => args);
const lastLog = () =>
  calls.filter(([name]) => name === "writeSyncLog").at(-1)![1] as [Record<string, unknown>];

test("a failed row is sent below 3 failed attempts; at 3 it is not sent and counts as failed", async () => {
  rows = [row(V1, true, OLDER, 2), row(V2, true, OLDER, 3)];

  const result = await retry();

  assert.deepEqual(sent().map((item) => item.productId), ["1"]);
  assert.equal(result.failedCount, 1);
  assert.equal(result.exhaustedCount, 1);
  assert.equal(result.skippedCount, 0);
});

test("a product whose variants are all accepted or exhausted: no translations, not orphans, exact counters", async () => {
  translatedShop();
  pages = [[product(10, [V1, V2]), product(11, [V3])]];
  rows = [row(V1, false), row(V2, true, OLDER, 3), row(V3, true)];
  trackedVariantIds = [V1, V2, V3];
  variantsCount = async () => 3;
  updateResponse = async () => ({ failedVariants: [{ id: "3" }] });

  const result = await retry();

  assert.deepEqual(
    getProductTranslations.mock.calls.map((call) => call.arguments[0].variantGids),
    [[V3]],
  );
  assert.deepEqual(sent().map((item) => item.productId), ["3"]);
  assert.equal(calls.some(([name]) => name === "deleteProductVariants"), false);
  assert.deepEqual(lastLog(), [
    {
      status: "COMPLETE",
      skippedCount: 1,
      failedCount: 2,
      syncedCount: 0,
      totalCount: 3,
      shop: { connect: { id: 1 } },
    },
  ]);
  assert.deepEqual(result, {
    status: "complete",
    totalCount: 3,
    syncedCount: 0,
    failedCount: 2,
    skippedCount: 1,
    exhaustedCount: 1,
    deletedCount: 0,
  });
});

test("mixed product: one exhausted and one failed below the limit, translations requested, only the second sent", async () => {
  translatedShop();
  rows = [row(V1, true, OLDER, 3), row(V2, true)];

  await retry();

  assert.deepEqual(getProductTranslations.mock.calls[0].arguments[0].variantGids, [V1, V2]);
  assert.deepEqual(sent().map((item) => item.productId), ["2"]);
});

test("includeSynced also sends an exhausted row", async () => {
  rows = [row(V1, true, OLDER, 3), row(V2, false)];

  const result = await retry({ includeSynced: true });

  assert.deepEqual(sent().map((item) => item.productId), ["1", "2"]);
  assert.equal(result.exhaustedCount, 0);
});

test("includeExhausted sends an exhausted row but not an accepted one; the product is not skipped", async () => {
  translatedShop();
  rows = [row(V1, true, OLDER, 5), row(V2, false)];

  const result = await retry({ includeExhausted: true });

  assert.equal(getProductTranslations.mock.callCount(), 1);
  assert.deepEqual(sent().map((item) => item.productId), ["1"]);
  assert.equal(result.skippedCount, 1);
  assert.equal(result.exhaustedCount, 0);
  assert.equal(result.syncedCount, 1);
});

test("job data without includeExhausted (queued before it existed) leaves exhausted rows out", async () => {
  rows = [row(V1, true, OLDER, 3), row(V2, true)];

  await productRetryHandler(
    { shop: SHOP_URL, shopId: 1, delayMs: 0, includeSynced: false },
    { resumed: false },
  );

  assert.deepEqual(sent().map((item) => item.productId), ["2"]);
});

test("results are marked with countRetries; productSyncHandler marks without options", async () => {
  rows = [row(V1, true), row(V2, true)];

  await retry();
  assert.deepEqual(marks(), [[1, ["1", "2"], {}, { countRetries: true }]]);

  resetState();
  rows = [row(V1, true), row(V2, true)];
  await runHandler();
  assert.deepEqual(marks(), [[1, ["1", "2"], {}]]);
});

test("a run restarted after a stall marks without counting retries; acceptances still reset", async () => {
  log = { status: "IN_PROGRESS" };
  rows = [row(V1, true, OLDER, 1), row(V2, true)];

  await retry({ resumed: true });

  assert.deepEqual(marks(), [[1, ["1", "2"], {}, { countRetries: false }]]);
});

test("a thrown Yespo request marks nothing, so no attempt is counted", async () => {
  updateResponse = async () => {
    throw new Error("Yespo 503");
  };

  const result = await retry();

  assert.equal(result.status, "error");
  assert.deepEqual(marks(), []);
});

// --- Stop when the shop changes during the run --------------------------------

const stopCases: [string, (s: Shop) => Shop | null][] = [
  ["sync disabled", (s) => ({ ...s, isProductVariantSyncEnabled: false })],
  ["shop inactive", (s) => ({ ...s, active: false })],
  ["API key removed", (s) => ({ ...s, apiKey: null })],
  ["API key changed", (s) => ({ ...s, apiKey: "other-key" })],
  ["shop row gone", () => null],
];

for (const [label, change] of stopCases) {
  test(`${label} between pages: stops, COMPLETE with the counts so far, no orphans deleted, cancelled`, async () => {
    pages = [[product(10, [V1])], [product(11, [V2])]];
    trackedVariantIds = [V1, V2, V3];
    acceptedDeleteIds = ["3"];
    // Reads: the handler's checks, the sync's start, page 1 (start, before
    // and after its send); then page 2.
    shopReads = [okShop(), okShop(), okShop(), okShop(), okShop()];
    shop = change(okShop());

    const result = await retry();

    assert.equal(result.status, "cancelled");
    assert.deepEqual(sent().map((item) => item.productId), ["1"]);
    assert.equal(getProducts.mock.callCount(), 1);
    assert.deepEqual(logStatuses(), ["IN_PROGRESS", "IN_PROGRESS", "COMPLETE"]);
    assert.equal(lastLog()[0].syncedCount, 1);
    assert.equal(calls.some(([name]) => name === "deleteProductVariants"), false);
    assert.equal(calls.some(([name]) => name === "sendLogEvent"), false);
  });
}

for (const [label, change, logDeleted] of [
  ["account disconnected, log deleted", (s: Shop) => ({ ...s, apiKey: "", isProductVariantSyncEnabled: false }), true],
  ["app uninstalled, log deleted", (s: Shop) => ({ ...s, apiKey: null, active: false }), true],
  ["API key changed, log kept", (s: Shop) => ({ ...s, apiKey: "other-key" }), false],
] as [string, (s: Shop) => Shop, boolean][]) {
  test(`${label} while the page is read: nothing sent or deleted, cancelled, a deleted log is not created again`, async () => {
    trackedVariantIds = [V1, V2, V3];
    acceptedDeleteIds = ["3"];
    // Reads: the handler's checks, the sync's start, page 1; then its send.
    shopReads = [okShop(), okShop(), okShop()];
    shop = change(okShop());
    // Disconnect and uninstall delete the rows and the log mid-page.
    getRows.mock.mockImplementationOnce(async () => {
      if (logDeleted) log = null;
      return [];
    });

    const result = await retry();

    assert.equal(result.status, "cancelled");
    assert.deepEqual(sent(), []);
    assert.equal(calls.some(([name]) => name === "deleteProductVariants"), false);
    assert.equal(calls.some(([name]) => name === "sendLogEvent"), false);
    assert.deepEqual(logStatuses(), logDeleted ? ["IN_PROGRESS"] : ["IN_PROGRESS", "COMPLETE"]);
    if (logDeleted) assert.equal(log, null);
  });
}

test("account disconnected while the page is sent: the deleted log is not created again, cancelled", async () => {
  trackedVariantIds = [V1, V2, V3];
  acceptedDeleteIds = ["3"];
  // Reads: the handler's checks, the sync's start, page 1 and before its send;
  // then after the send.
  shopReads = [okShop(), okShop(), okShop(), okShop()];
  shop = { ...okShop(), apiKey: "", isProductVariantSyncEnabled: false };
  // Disconnect deletes the rows and the log while Yespo answers.
  updateResponse = async () => {
    log = null;
    return {};
  };

  const result = await retry();

  assert.equal(result.status, "cancelled");
  assert.deepEqual(sent().map((item) => item.productId), ["1", "2"]);
  assert.deepEqual(logStatuses(), ["IN_PROGRESS"]);
  assert.equal(log, null);
  assert.equal(calls.some(([name]) => name === "deleteProductVariants"), false);
  assert.equal(calls.some(([name]) => name === "sendLogEvent"), false);
});

test("app uninstalled while the page is read, then Shopify fails: no Yespo event, no ERROR log, cancelled", async () => {
  // Reads: the handler's checks, the sync's start, page 1; then the chunk error.
  shopReads = [okShop(), okShop(), okShop()];
  shop = { ...okShop(), apiKey: null, active: false };
  fetchAllProductVariants.mock.mockImplementationOnce(async () => {
    // Uninstall deletes the log; the revoked token fails the next request.
    log = null;
    throw new Error("No valid offline session");
  });

  const result = await retry();

  assert.equal(result.status, "cancelled");
  assert.deepEqual(sent(), []);
  assert.deepEqual(logStatuses(), ["IN_PROGRESS"]);
  assert.equal(log, null);
  assert.equal(calls.some(([name]) => name === "sendLogEvent"), false);
});

test("a chunk error while the shop is still connected: the Yespo event and the ERROR log as before", async () => {
  fetchAllProductVariants.mock.mockImplementationOnce(async () => {
    throw new Error("Shopify failed");
  });

  const result = await retry();

  assert.equal(result.status, "error");
  assert.deepEqual(logStatuses(), ["IN_PROGRESS", "ERROR"]);
  assert.equal(calls.filter(([name]) => name === "sendLogEvent").length, 1);
});

test("a chunk error and the shop read in its catch fails too: the usual Yespo event and ERROR log", async () => {
  // Reads: the handler's checks, the sync's start, page 1; then the catch.
  shopReads = [okShop(), okShop(), okShop()];
  fetchAllProductVariants.mock.mockImplementationOnce(async () => {
    // The next shop read (in the chunk catch) fails.
    shopReadError = new Error("DB down");
    throw new Error("Shopify failed");
  });

  const result = await retry();

  assert.equal(result.status, "error");
  assert.deepEqual(logStatuses(), ["IN_PROGRESS", "ERROR"]);
  assert.equal(calls.filter(([name]) => name === "sendLogEvent").length, 1);
});

// --- Rows read again before the send -----------------------------------------

/** Changes the rows right before the retry reads them again (the 2nd read of a one-product page). */
const beforeSendRead = (change: () => void) =>
  getRows.mock.mockImplementationOnce(async (_shopId, ids) => {
    change();
    return rows.filter((r) => ids.includes(r.variantId));
  }, 1);

test("before the send: a variant a webhook got accepted meanwhile is skipped, the others are sent", async () => {
  rows = [row(V1, true), row(V2, true)];
  // A product webhook sent V1's fresher data and Yespo accepted it.
  beforeSendRead(() => {
    rows = rows.map((r) => (r.variantId === V1 ? { ...r, syncFailed: false } : r));
  });

  const result = await retry();

  assert.deepEqual(getRows.mock.calls[1].arguments, [1, [V1, V2]]);
  assert.deepEqual(sent().map((item) => item.productId), ["2"]);
  assert.deepEqual(marks(), [[1, ["2"], {}, { countRetries: true }]]);
  assert.equal(result.syncedCount, 1);
  assert.equal(result.skippedCount, 1);
  assert.equal(result.failedCount, 0);
});

test("before the send: a product deleted meanwhile (rows gone) is not sent, so not created again", async () => {
  pages = [[product(10, [V1, V2]), product(11, [V3])]];
  variantsCount = async () => 3;
  // products/delete of product 10 removed its rows.
  getRows.mock.mockImplementationOnce(async (_shopId, ids) => {
    rows = rows.filter((r) => r.variantId === V3);
    return rows.filter((r) => ids.includes(r.variantId));
  }, 2);

  const result = await retry();

  assert.deepEqual(getRows.mock.calls[2].arguments, [1, [V1, V2, V3]]);
  assert.deepEqual(sent().map((item) => [item.productId, item.action]), [["3", "create"]]);
  assert.deepEqual(lastLog(), [
    {
      status: "COMPLETE",
      skippedCount: 2,
      failedCount: 0,
      syncedCount: 1,
      totalCount: 3,
      shop: { connect: { id: 1 } },
    },
  ]);
  assert.equal(result.skippedCount, 2);
});

test("before the send: nothing left to send, no Yespo request or event, the page's log as usual", async () => {
  beforeSendRead(() => {
    rows = [];
  });

  const result = await retry();

  assert.deepEqual(sent(), []);
  assert.deepEqual(marks(), []);
  assert.equal(calls.some(([name]) => name === "sendLogEvent"), false);
  assert.deepEqual(logStatuses(), ["IN_PROGRESS", "IN_PROGRESS", "COMPLETE"]);
  assert.deepEqual(result, {
    status: "complete",
    totalCount: 2,
    syncedCount: 0,
    failedCount: 0,
    skippedCount: 2,
    exhaustedCount: 0,
    deletedCount: 0,
  });
});

test("before the send: rows still failed are sent as usual, with the usual counts", async () => {
  rows = [row(V1, true, OLDER, 1)];
  updateResponse = async () => ({ failedVariants: [{ id: "2" }] });

  const result = await retry();

  assert.deepEqual(sent().map((item) => item.productId), ["1", "2"]);
  assert.equal(result.syncedCount, 1);
  assert.equal(result.failedCount, 1);
  assert.equal(result.skippedCount, 0);
});

test("before the send: the shop is checked first; after a stop the rows are not read again", async () => {
  // Reads: the handler's checks, the sync's start, page 1; then before its send.
  shopReads = [okShop(), okShop(), okShop()];
  shop = { ...okShop(), isProductVariantSyncEnabled: false };

  const result = await retry();

  assert.equal(result.status, "cancelled");
  assert.equal(getRows.mock.callCount(), 1);
  assert.deepEqual(sent(), []);
});

// --- Parity with productSyncHandler -----------------------------------------

/**
 * Runs both with the same mocks; returns their calls, without the retry's reset
 * write and without the retry's `{ countRetries: true }` (checked on its own).
 * The retry's extra getShop reads, its read of the rows before a send and its
 * orphan check in Shopify (getMissingVariantIds) are not recorded.
 */
async function bothCalls(arrange: () => void) {
  arrange();
  await runHandler();
  const handlerCalls = calls;
  const handlerShopifyCalls = shopifyCalls;

  resetState();
  arrange();
  await retry();
  return {
    handlerCalls,
    retryCalls: calls
      .slice(1)
      .map(([name, args]): [string, unknown] =>
        name === "markProductVariantSyncResults"
          ? [name, (args as unknown[]).slice(0, 3)]
          : [name, args],
      ),
    handlerShopifyCalls,
    retryShopifyCalls: shopifyCalls,
  };
}

const translatedShop = () => {
  shop!.defaultLanguageCode = null;
  shopLocales = [
    { locale: "uk", primary: true, published: true },
    { locale: "en", primary: false, published: true },
  ];
  translations = {
    product: { en: { title: "Title" } },
    variants: { "1": { en: "Variant" } },
  };
};

const parityCases: [string, () => void][] = [
  ["success with translations", translatedShop],
  [
    "rejected variants, failed rows",
    () => {
      rows = [row(V1, true), row(V2, true)];
      updateResponse = async () => ({ failedVariants: [{ id: "1" }] });
    },
  ],
  [
    "orphans",
    () => {
      trackedVariantIds = [V1, V2, V3, "gid://shopify/ProductVariant/4"];
      acceptedDeleteIds = ["3"];
    },
  ],
  [
    "a chunk error",
    () => {
      pages = [[product(10, [V1])], [product(11, [V2])]];
      pageError = new Error("Failed to fetch products");
      trackedVariantIds = [V1, V2, V3];
    },
  ],
  [
    "mixed product: one failed row, one accepted and not changed",
    () => {
      translatedShop();
      rows = [row(V1, true), row(V2, false, new Date(SHOPIFY_UPDATED_AT))];
    },
  ],
];

for (const [label, arrange] of parityCases) {
  test(`parity with productSyncHandler: ${label}`, async () => {
    const { handlerCalls, retryCalls, handlerShopifyCalls, retryShopifyCalls } =
      await bothCalls(arrange);

    assert.ok(handlerCalls.length > 0);
    assert.deepEqual(retryCalls, handlerCalls);
    assert.ok(handlerShopifyCalls.length > 0);
    assert.deepEqual(retryShopifyCalls, handlerShopifyCalls);
  });
}

test("parity with productSyncHandler: both pace the created client once and sync with the paced one", async () => {
  await runHandler();
  const handlerPacing = withRequestPacing.mock.calls.map((call) => call.arguments);
  const handlerClients = getProducts.mock.calls.map((call) => call.arguments[0].client);

  resetState();
  withRequestPacing.mock.resetCalls();
  getProducts.mock.resetCalls();
  await retry({ delayMs: 750 });

  assert.deepEqual(handlerPacing, [
    [BASE_CLIENT, { minIntervalMs: SYNC_MIN_REQUEST_INTERVAL_MS }],
  ]);
  assert.deepEqual(
    withRequestPacing.mock.calls.map((call) => call.arguments),
    [[BASE_CLIENT, { minIntervalMs: 750 }]],
  );
  assert.ok(handlerClients.length > 0);
  assert.ok(handlerClients.every((client) => client === PACED_CLIENT));
  assert.ok(getProducts.mock.calls.every((call) => call.arguments[0].client === PACED_CLIENT));
});

test("parity with productSyncHandler: sync disabled when the sync starts", async () => {
  shop!.isProductVariantSyncEnabled = false;
  await runHandler();
  const handlerCalls = calls;
  const handlerShopifyCalls = shopifyCalls;

  resetState();
  // The retry's own check still saw it enabled; the sync's read does not.
  shopReads = [okShop()];
  shop!.isProductVariantSyncEnabled = false;
  const result = await retry();

  assert.equal(result.status, "cancelled");
  assert.deepEqual(handlerCalls.map(([name]) => name), ["writeSyncLog"]);
  assert.deepEqual(calls.slice(1), handlerCalls);
  assert.deepEqual(shopifyCalls, handlerShopifyCalls);
});

test("parity: mixed product requests translations of all variants and sends only the failed one", async () => {
  translatedShop();
  rows = [row(V1, true), row(V2, false, new Date(SHOPIFY_UPDATED_AT))];

  await retry();

  assert.deepEqual(getProductTranslations.mock.calls[0].arguments[0].variantGids, [V1, V2]);
  assert.deepEqual(
    sent().map((item) => item.productId),
    ["1"],
  );
});

// --- Failed jobs -------------------------------------------------------------

test("markProductRetryLogAsError: only an IN_PROGRESS log becomes ERROR", async () => {
  log = { status: "COMPLETE" };
  await markProductRetryLogAsError(1);
  assert.deepEqual(calls, []);

  log = { status: "IN_PROGRESS" };
  await markProductRetryLogAsError(1);
  assert.deepEqual(logStatuses(), ["ERROR"]);
});

test("onProductRetryJobFailed: without a job only logs; with a job its IN_PROGRESS log becomes ERROR", async () => {
  log = { status: "IN_PROGRESS" };
  await onProductRetryJobFailed(undefined, new Error("stalled"));
  assert.deepEqual(calls, []);

  const job = {
    data: { shop: SHOP_URL, shopId: 1, delayMs: 500, includeSynced: false },
  } as Parameters<typeof onProductRetryJobFailed>[0];
  await onProductRetryJobFailed(job, new Error("job stalled more than allowable limit"));
  assert.deepEqual(calls, [
    ["writeSyncLog", [{ status: "ERROR", shop: { connect: { id: 1 } } }]],
  ]);

  calls = [];
  log = { status: "COMPLETE" };
  await onProductRetryJobFailed(job, new Error("x"));
  assert.deepEqual(calls, []);
});
