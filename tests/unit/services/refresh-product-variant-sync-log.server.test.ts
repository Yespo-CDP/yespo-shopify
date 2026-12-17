import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";

let calls: [string, ...unknown[]][] = [];

mock.module("../../../app/repositories/repositories.server", {
  namedExports: {
    productVariantSyncRepository: {
      setSyncFailed: async (...args: unknown[]) => {
        calls.push(["setSyncFailed", ...args]);
      },
      markRetryFailed: async (...args: unknown[]) => {
        calls.push(["markRetryFailed", ...args]);
      },
    },
    productVariantSyncLogRepository: {},
  },
});

const { markProductVariantSyncResults } = await import(
  "../../../app/services/refresh-product-variant-sync-log.server"
);

const gid = (id: string) => `gid://shopify/ProductVariant/${id}`;
// "1" accepted, "2" rejected, "3" missing from items.
const RESPONSE = {
  items: [
    { productId: "1", status: "accepted" },
    { productId: "2", status: "rejected" },
  ],
};

beforeEach(() => {
  calls = [];
});

test("countRetries: rejected and missing variants get markRetryFailed, accepted ones setSyncFailed(false)", async () => {
  await markProductVariantSyncResults(7, ["1", "2", "3"], RESPONSE, {
    countRetries: true,
  });

  assert.deepEqual(calls, [
    ["setSyncFailed", 7, [gid("1")], false],
    ["markRetryFailed", 7, [gid("2"), gid("3")]],
  ]);
});

test("without countRetries: rejected and missing variants get setSyncFailed(true) as before", async () => {
  await markProductVariantSyncResults(7, ["1", "2", "3"], RESPONSE);

  assert.deepEqual(calls, [
    ["setSyncFailed", 7, [gid("1")], false],
    ["setSyncFailed", 7, [gid("2"), gid("3")], true],
  ]);
});
