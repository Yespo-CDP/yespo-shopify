import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";
import type { GraphQLClient } from "@shopify/graphql-client";

mock.module("../../../../app/shopify.server", {
  namedExports: { apiVersion: "2026-04" },
});

const { attachLocalizedTaxonomyCategories } =
  await import("../../../../app/worker/services/get-localized-taxonomy-category");
const { ShopifyThrottledError } =
  await import("../../../../app/worker/services/shopify-throttled-error");
const { OfflineTokenStoppedError } =
  await import("../../../../app/worker/services/offline-token-stopped-error");

const logError = mock.method(console, "error", () => {});
const queries: string[] = [];
beforeEach(() => {
  logError.mock.resetCalls();
  queries.length = 0;
});

// Tokens are cached per shop, so every test uses its own shop: each check
// runs on the first token request of that shop.
let shopNumber = 0;

/** The Storefront token list answers with `listed` (thrown if an Error). */
const run = (listed: unknown) => {
  const request = async (query: string) => {
    queries.push(query);
    if (listed instanceof Error) throw listed;
    return listed;
  };
  const productResult: Record<string, { categories?: unknown[] }> = {
    uk: {},
  };
  const done = attachLocalizedTaxonomyCategories({
    client: { request } as unknown as GraphQLClient,
    shop: `taxonomy-${++shopNumber}.myshopify.com`,
    productId: "gid://shopify/Product/1",
    categoryId: "gid://shopify/TaxonomyCategory/aa-1",
    productResult: productResult as never,
  });
  return { done, productResult };
};

const createsToken = () =>
  queries.some((query) => query.includes("storefrontAccessTokenCreate"));

for (const error of [
  new ShopifyThrottledError("demo.myshopify.com", 3),
  new OfflineTokenStoppedError("demo.myshopify.com", 10),
]) {
  test(`${error.name} from the token list is thrown and creates no token`, async () => {
    await assert.rejects(run(error).done, (thrown) => thrown === error);
    assert.equal(createsToken(), false);
  });
}

for (const [name, listed] of [
  [
    "errors in the token list response",
    {
      errors: {
        graphQLErrors: [
          { message: "Access denied for storefrontAccessTokens" },
        ],
      },
    },
  ],
  ["another thrown error", new Error("network down")],
] as const) {
  test(`${name}: logged, no token created, no taxonomy`, async () => {
    const { done, productResult } = run(listed);
    await done;

    assert.equal(createsToken(), false);
    assert.equal(queries.length, 1);
    assert.deepEqual(productResult, { uk: {} });
    assert.equal(logError.mock.callCount(), 1);
  });
}
