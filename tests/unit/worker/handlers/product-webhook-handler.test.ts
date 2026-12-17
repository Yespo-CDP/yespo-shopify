import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";

const SHOP = "demo.myshopify.com";
const SHOPIFY_UPDATED_AT = "2026-01-02T00:00:00Z";
const product = {
  id: "gid://shopify/Product/10",
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: SHOPIFY_UPDATED_AT,
};
const variant = {
  id: "gid://shopify/ProductVariant/1",
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: SHOPIFY_UPDATED_AT,
};

const calls: string[] = [];
// Arguments of every markProductVariantSyncResults call.
const marks: unknown[][] = [];
let defaultLanguageCode: string | null = null;
let syncRows: unknown[] = [];
let sendError: Error | null = null;

const updateShop = mock.fn<(shop: string, data: unknown) => Promise<void>>(
  async () => {
    calls.push("updateShop");
  },
);
const updateProductVariants = mock.fn<
  (args: { languageCode: string }) => Promise<unknown>
>(async () => {
  calls.push("updateProductVariants");
  if (sendError) throw sendError;
  return {};
});
const getProductTranslations = mock.fn<
  (args: { locales: string[] }) => Promise<unknown>
>(async () => ({ product: {}, variants: {} }));
// `shop.primaryLocale` does not exist in the Admin API: anything but
// `shopLocales` answers with errors, as Shopify does.
const request = async (query: string) =>
  query.includes("shopLocales")
    ? {
        data: {
          shopLocales: [
            { locale: "uk", primary: true, published: true },
            { locale: "en", primary: false, published: true },
          ],
        },
      }
    : { errors: { message: "Field doesn't exist" } };

const markProductSyncFailed = mock.fn<
  (shopId: number, productId: string) => Promise<void>
>(async () => {});

mock.module("../../../../app/repositories/repositories.server", {
  namedExports: {
    shopRepository: {
      getShop: async () => ({
        id: 1,
        apiKey: "key",
        siteId: "site",
        domain: "demo.com",
        defaultLanguageCode,
        isProductVariantSyncEnabled: true,
      }),
      updateShop,
    },
    marketSyncRepository: {},
    productVariantSyncRepository: {
      getProductVariantSyncByVariantIds: async () => syncRows,
      createOrUpdateProductVariantSync: async () => ({}),
      getVariantIdsByProductId: async () => [variant.id],
      markProductSyncFailed,
    },
  },
});
mock.module("../../../../app/api/update-product-variants", {
  namedExports: { updateProductVariants },
});
mock.module("../../../../app/api/delete-product-variants", {
  namedExports: { deleteProductVariants: async () => [] },
});
mock.module("../../../../app/services/delete-product-variant.service", {
  namedExports: { deleteProductVariantService: async () => {} },
});
mock.module("../../../../app/services/refresh-product-variant-sync-log.server", {
  namedExports: {
    markProductVariantSyncResults: async (...args: unknown[]) => {
      calls.push("markProductVariantSyncResults");
      marks.push(args);
    },
    refreshProductVariantSyncLog: async () => {},
  },
});
const updateMarketFromWebhook = mock.fn<
  (args: { tokenManager?: unknown }) => Promise<void>
>(async () => {});
mock.module("../../../../app/services/update-market-from-webhook.server", {
  namedExports: { updateMarketFromWebhook },
});
mock.module("../../../../app/worker/services/create-client", {
  namedExports: { createClient: () => ({ request }) },
});
const tokenManager = { getAccessToken: async () => "token" };
mock.module("../../../../app/worker/services/offline-token-manager", {
  namedExports: { createOfflineTokenManager: () => tokenManager },
});
mock.module("../../../../app/worker/services/create-product-variant-payload", {
  namedExports: {
    createProductVariantPayload: (_p: unknown, v: { id: string }) => ({
      productId: v.id.split("/").pop(),
    }),
  },
});
mock.module("../../../../app/worker/services/fetch-shop-markets-config", {
  namedExports: { fetchShopMarketsConfig: async () => ({ countries: [] }) },
});
mock.module("../../../../app/worker/services/get-product-market-publication", {
  namedExports: { getPublishedInAnyMarket: async () => new Map() },
});
mock.module("../../../../app/worker/services/get-product-variants", {
  namedExports: { fetchAllProductVariants: async () => [variant] },
});
mock.module("../../../../app/worker/services/get-products", {
  namedExports: {
    getProductById: async () => ({ product: { ...product }, shopCurrency: "UAH" }),
  },
});
mock.module("../../../../app/worker/services/get-product-translations", {
  namedExports: { getProductTranslations },
});

const { onProductWebhookJobFailed, productWebhookHandler } = await import(
  "../../../../app/worker/handlers/product-webhook-handler"
);

const run = () =>
  productWebhookHandler({
    shop: SHOP,
    topic: "PRODUCTS_UPDATE",
    productGid: product.id,
  } as Parameters<typeof productWebhookHandler>[0]);

beforeEach(() => {
  calls.length = 0;
  marks.length = 0;
  defaultLanguageCode = null;
  syncRows = [];
  sendError = null;
  updateShop.mock.resetCalls();
  updateProductVariants.mock.resetCalls();
  getProductTranslations.mock.resetCalls();
  updateMarketFromWebhook.mock.resetCalls();
});

test("passes the job's token manager to the market update", async () => {
  await run();

  assert.equal(updateMarketFromWebhook.mock.callCount(), 1);
  assert.equal(
    updateMarketFromWebhook.mock.calls[0].arguments[0].tokenManager,
    tokenManager,
  );
});

for (const stored of [null, ""]) {
  test(`stored language ${JSON.stringify(stored)}: sends the shop primary locale and stores it after Yespo accepts`, async () => {
    defaultLanguageCode = stored;

    await run();

    assert.equal(updateProductVariants.mock.calls[0].arguments[0].languageCode, "uk");
    assert.deepEqual(getProductTranslations.mock.calls[0].arguments[0].locales, ["en"]);
    assert.deepEqual(calls, [
      "updateProductVariants",
      "updateShop",
      "markProductVariantSyncResults",
    ]);
    // R4: a webhook never counts retries (no options argument).
    assert.equal(marks.at(-1)!.length, 3);
    assert.deepEqual(updateShop.mock.calls[0].arguments, [
      SHOP,
      { defaultLanguageCode: "uk", defaultCurrency: "UAH" },
    ]);
  });
}

test("does not store the language when the request to Yespo throws", async () => {
  sendError = new Error("409");

  await assert.rejects(run(), /409/);

  assert.equal(updateProductVariants.mock.callCount(), 1);
  assert.equal(updateShop.mock.callCount(), 0);
});

test("does not store the language when there is nothing to send", async () => {
  syncRows = [
    {
      variantId: variant.id,
      syncFailed: false,
      syncedTagKeys: [],
      updatedAt: new Date(SHOPIFY_UPDATED_AT),
    },
  ];

  await run();

  assert.equal(updateProductVariants.mock.callCount(), 0);
  assert.equal(updateShop.mock.callCount(), 0);
});

test("replaces a stored language that differs from the primary", async () => {
  defaultLanguageCode = "en";

  await run();

  assert.equal(updateProductVariants.mock.calls[0].arguments[0].languageCode, "uk");
  assert.deepEqual(getProductTranslations.mock.calls[0].arguments[0].locales, ["en"]);
  assert.deepEqual(updateShop.mock.calls[0].arguments, [
    SHOP,
    { defaultLanguageCode: "uk", defaultCurrency: "UAH" },
  ]);
});

// --- failed listener ---------------------------------------------------------

const failedJob = (topic: string, attemptsMade: number) =>
  ({
    id: "product-webhook-1-10",
    data: { shop: SHOP, shopId: 1, topic, productGid: product.id },
    attemptsMade,
    opts: { attempts: 5 },
  }) as unknown as Parameters<typeof onProductWebhookJobFailed>[0];

test("failed listener: a create or update that used up its attempts marks the product's rows failed", async (t) => {
  t.mock.method(console, "error", () => {});
  markProductSyncFailed.mock.resetCalls();

  await onProductWebhookJobFailed(failedJob("PRODUCTS_UPDATE", 5), new Error("THROTTLED"));
  await onProductWebhookJobFailed(failedJob("PRODUCTS_CREATE", 5), new Error("THROTTLED"));

  assert.deepEqual(
    markProductSyncFailed.mock.calls.map((call) => call.arguments),
    [
      [1, product.id],
      [1, product.id],
    ],
  );
});

test("failed listener: no job, an attempt that will be retried or a delete marks nothing", async (t) => {
  t.mock.method(console, "error", () => {});
  markProductSyncFailed.mock.resetCalls();

  await onProductWebhookJobFailed(undefined, new Error("stalled"));
  await onProductWebhookJobFailed(failedJob("PRODUCTS_UPDATE", 4), new Error("THROTTLED"));
  await onProductWebhookJobFailed(failedJob("PRODUCTS_DELETE", 5), new Error("Yespo 503"));

  assert.equal(markProductSyncFailed.mock.callCount(), 0);
});

test("failed listener: a failed write is logged, not thrown", async (t) => {
  t.mock.method(console, "error", () => {});
  markProductSyncFailed.mock.mockImplementationOnce(async () => {
    throw new Error("DB down");
  });

  await onProductWebhookJobFailed(failedJob("PRODUCTS_UPDATE", 5), new Error("THROTTLED"));
});
