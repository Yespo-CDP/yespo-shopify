import assert from "node:assert/strict";
import { mock, test } from "node:test";
import type { Prisma, PrismaClient } from "@prisma/client";

import ProductVariantSyncRepositoryImpl from "../../../../app/repositories/productVariantSync/productVariantSyncRepositoryImpl.server";

const createRepository = () => {
  const productVariantSync = {
    findFirst: mock.fn(async () => null),
    findMany: mock.fn(async () => []),
    upsert: mock.fn(async () => ({})),
    updateMany: mock.fn(async () => ({ count: 0 })),
  };
  const repository = new ProductVariantSyncRepositoryImpl({
    productVariantSync,
  } as unknown as PrismaClient);
  return { repository, productVariantSync };
};

test("upserts by (shopId, variantId) with a scalar shopId", async () => {
  const { repository, productVariantSync } = createRepository();
  const updatedAt = new Date("2026-01-02T00:00:00Z");

  await repository.createOrUpdateProductVariantSync({
    variantId: "gid://shopify/ProductVariant/1",
    productId: "gid://shopify/Product/1",
    syncedTagKeys: ["color"],
    syncFailed: true,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt,
    shop: { connect: { id: 7 } },
  });

  assert.equal(productVariantSync.findFirst.mock.callCount(), 0);
  const [args] = productVariantSync.upsert.mock.calls[0]
    .arguments as unknown as [Prisma.ProductVariantSyncUpsertArgs];
  const fields = {
    variantId: "gid://shopify/ProductVariant/1",
    productId: "gid://shopify/Product/1",
    syncedTagKeys: ["color"],
    syncFailed: true,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt,
  };
  assert.deepEqual(args, {
    where: {
      shopId_variantId: {
        shopId: 7,
        variantId: "gid://shopify/ProductVariant/1",
      },
    },
    create: { ...fields, shopId: 7 },
    update: fields,
  });
});

test("looks up variant syncs of one shop only", async () => {
  const { repository, productVariantSync } = createRepository();

  await repository.getProductVariantSyncByVariantIds(7, ["a", "b"]);

  assert.deepEqual(productVariantSync.findMany.mock.calls[0].arguments, [
    { where: { shopId: 7, variantId: { in: ["a", "b"] } } },
  ]);
});

test("variant ids of a shop: all rows, or only rows created before a time", async () => {
  const { repository, productVariantSync } = createRepository();
  const createdBefore = new Date("2026-12-01T00:00:00Z");

  await repository.getVariantIdsByShop(7);
  await repository.getVariantIdsByShop(7, createdBefore);

  assert.deepEqual(
    productVariantSync.findMany.mock.calls.map((call) => call.arguments),
    [
      [{ where: { shopId: 7 }, select: { variantId: true } }],
      [
        {
          where: { shopId: 7, createdAt: { lt: createdBefore } },
          select: { variantId: true },
        },
      ],
    ],
  );
});

test("setSyncFailed: false also resets retriesCount, true leaves it", async () => {
  const { repository, productVariantSync } = createRepository();

  await repository.setSyncFailed(7, ["a"], false);
  await repository.setSyncFailed(7, ["b"], true);

  assert.deepEqual(
    productVariantSync.updateMany.mock.calls.map((call) => call.arguments),
    [
      [{ where: { shopId: 7, variantId: { in: ["a"] } }, data: { syncFailed: false, retriesCount: 0 } }],
      [{ where: { shopId: 7, variantId: { in: ["b"] } }, data: { syncFailed: true } }],
    ],
  );
});

test("markRetryFailed: marks failed and adds 1 to retriesCount; an empty list writes nothing", async () => {
  const { repository, productVariantSync } = createRepository();

  await repository.markRetryFailed(7, []);
  await repository.markRetryFailed(7, ["a", "b"]);

  assert.deepEqual(
    productVariantSync.updateMany.mock.calls.map((call) => call.arguments),
    [
      [
        {
          where: { shopId: 7, variantId: { in: ["a", "b"] } },
          data: { syncFailed: true, retriesCount: { increment: 1 } },
        },
      ],
    ],
  );
});

test("markProductSyncFailed: marks the product's rows of one shop failed, retriesCount untouched", async () => {
  const { repository, productVariantSync } = createRepository();

  await repository.markProductSyncFailed(7, "gid://shopify/Product/10");

  assert.deepEqual(productVariantSync.updateMany.mock.calls[0].arguments, [
    { where: { shopId: 7, productId: "gid://shopify/Product/10" }, data: { syncFailed: true } },
  ]);
});
