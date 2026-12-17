import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";
import type { GraphQLClient } from "@shopify/graphql-client";

// The taxonomy module reads `apiVersion` from it.
mock.module("../../../../app/shopify.server", {
  namedExports: { apiVersion: "2026-04" },
});

const { getProductTranslations } =
  await import("../../../../app/worker/services/get-product-translations");
const { ShopifyThrottledError } =
  await import("../../../../app/worker/services/shopify-throttled-error");
const { OfflineTokenStoppedError } =
  await import("../../../../app/worker/services/offline-token-stopped-error");

const logError = mock.method(console, "error", () => {});
beforeEach(() => logError.mock.resetCalls());

const responses: Record<string, unknown> = {
  getProductTranslations: {
    data: { product: { p_uk: [{ key: "title", value: "Сорочка" }] } },
  },
  getCollectionTranslations: { data: {} },
  getStorefrontAccessTokens: {
    data: { shop: { storefrontAccessTokens: { nodes: [] } } },
  },
  getVariantTranslations: { data: {} },
};

// The taxonomy module caches tokens per shop, so every test uses its own shop.
let shopNumber = 0;

/** Every request answers normally except `failing`, which throws `error`. */
const run = (failing: string, error: Error) => {
  const request = async (query: string) => {
    const name = Object.keys(responses).find((key) => query.includes(key));
    if (name === failing) throw error;
    return name ? responses[name] : { data: {} };
  };
  return getProductTranslations({
    client: { request } as unknown as GraphQLClient,
    productId: "gid://shopify/Product/1",
    variantGids: ["gid://shopify/ProductVariant/1"],
    locales: ["uk"],
    shopDomain: "shop.example",
    productHandle: "shirt",
    collections: [{ id: "10", name: "Shirts" }],
    shop: `translations-${++shopNumber}.myshopify.com`,
    categoryId: "gid://shopify/TaxonomyCategory/aa-1",
  });
};

for (const failing of Object.keys(responses)) {
  for (const error of [
    new ShopifyThrottledError("demo.myshopify.com", 3),
    new OfflineTokenStoppedError("demo.myshopify.com", 10),
  ]) {
    test(`${error.name} from ${failing} is thrown`, async () => {
      await assert.rejects(run(failing, error), (thrown) => thrown === error);
    });
  }
}

test("another error still gives no translations", async () => {
  const result = await run("getVariantTranslations", new Error("network down"));

  assert.deepEqual(result, { product: {}, variants: {} });
  assert.ok(
    logError.mock.calls.some(
      (call) =>
        call.arguments[0] ===
        "[translations] Failed to fetch product translations:",
    ),
  );
});
