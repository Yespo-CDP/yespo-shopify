import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";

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
type Row = { variantId: string; syncFailed: boolean; syncedTagKeys: string[]; updatedAt: Date };
const row = (variantId: string, syncFailed: boolean, updatedAt = OLDER): Row => ({
  variantId,
  syncFailed,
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
let log: { status: string } | null = null;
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
      getShop: async () => (shopReads.length ? shopReads.shift()! : shop),
      updateShop: record("updateShop"),
    },
    marketSyncRepository: { deleteByVariantIds: record("deleteMarketSyncs") },
    productVariantSyncRepository: {
      getProductVariantSyncByVariantIds: getRows,
      createOrUpdateProductVariantSync: record("createOrUpdateProductVariantSync"),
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

mock.method(console, "log", () => {});
mock.method(console, "error", () => {});

const { productSyncHandler } = await import(
  "../../../../app/worker/handlers/product-sync-handler"
);
const { markProductRetryLogAsError, onProductRetryJobFailed, productRetryHandler } =
  await import("../../../../app/worker/handlers/product-retry-handler");

const retry = (
  options: { resumed?: boolean; includeSynced?: boolean; delayMs?: number } = {},
) =>
  productRetryHandler(
    {
      shop: SHOP_URL,
      shopId: 1,
      delayMs: options.delayMs ?? 0,
      includeSynced: options.includeSynced ?? false,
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

test("ProductVariantSync rows are read once per product", async () => {
  pages = [[product(10, [V1]), product(11, [V2, V3])]];
  rows = [row(V1, false)];

  await retry();

  assert.deepEqual(
    getRows.mock.calls.map((call) => call.arguments[1]),
    [[V1], [V2, V3]],
  );
});

// --- Parity with productSyncHandler -----------------------------------------

/** Runs both with the same mocks; returns their calls, without the retry's reset write. */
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
    retryCalls: calls.slice(1),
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
