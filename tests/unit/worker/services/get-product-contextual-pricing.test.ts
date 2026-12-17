import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";
import type { GraphQLClient } from "@shopify/graphql-client";
import type { ShopMarketsConfig } from "../../../../app/@types/shopMarketsConfig";

const { getProductContextualPricing } =
  await import("../../../../app/worker/services/get-product-contextual-pricing");
const { ShopifyThrottledError } =
  await import("../../../../app/worker/services/shopify-throttled-error");
const { OfflineTokenStoppedError } =
  await import("../../../../app/worker/services/offline-token-stopped-error");

const logError = mock.method(console, "error", () => {});
beforeEach(() => logError.mock.resetCalls());

const config = {
  markets: [
    {
      id: "gid://shopify/Market/1",
      name: "Germany",
      handle: "de",
      enabled: true,
      countries: ["DE"],
      locales: ["de"],
      rootUrls: {},
      catalogPublicationIds: [],
    },
  ],
  countries: ["DE"],
  locales: ["de"],
} as unknown as ShopMarketsConfig;

const run = (response: unknown) => {
  const request = async () => {
    if (response instanceof Error) throw response;
    return response;
  };
  return getProductContextualPricing({
    client: { request } as unknown as GraphQLClient,
    productGid: "gid://shopify/Product/1",
    config,
  });
};

for (const error of [
  new ShopifyThrottledError("demo.myshopify.com", 3),
  new OfflineTokenStoppedError("demo.myshopify.com", 10),
]) {
  test(`${error.name} is thrown`, async () => {
    await assert.rejects(run(error), (thrown) => thrown === error);
    assert.equal(logError.mock.callCount(), 0);
  });
}

test("another thrown error gives null", async () => {
  assert.equal(await run(new Error("network down")), null);
  assert.equal(logError.mock.callCount(), 1);
});

test("a missing product gives null", async () => {
  assert.equal(await run({ data: { product: null } }), null);
});
