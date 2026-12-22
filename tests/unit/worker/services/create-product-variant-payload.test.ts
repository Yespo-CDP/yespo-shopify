import assert from "node:assert/strict";
import test from "node:test";

import type {
  ProductData,
  ProductVariantData,
} from "../../../../app/@types/product";
import { createProductVariantPayload } from "../../../../app/worker/services/create-product-variant-payload";

const product = {
  id: "gid://shopify/Product/1",
  title: "Shirt",
  handle: "shirt",
  description: "",
  vendor: "",
  tags: [],
  collections: {
    nodes: [{ id: "gid://shopify/Collection/1", title: "Shirts", handle: "shirts" }],
  },
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  variants: { nodes: [], pageInfo: { hasNextPage: false } },
} as ProductData;

const variant = (
  selectedOptions: ProductVariantData["selectedOptions"],
): ProductVariantData => ({
  id: "gid://shopify/ProductVariant/10",
  title: "Variant",
  price: "10.00",
  inventoryQuantity: 1,
  selectedOptions,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
});

const build = (
  selectedOptions: ProductVariantData["selectedOptions"],
  action: "create" | "update" = "create",
  previousTagKeys: string[] = [],
) =>
  createProductVariantPayload(
    product,
    variant(selectedOptions),
    "USD",
    "shop.example",
    action,
    previousTagKeys,
  );

test("Color and Size options become lowercase color/size tags", () => {
  const payload = build([
    { name: "Color", value: "Black" },
    { name: "Size", value: "M" },
  ]);
  assert.deepEqual(payload.tags, { color: ["Black"], size: ["M"] });
});

test("option names are trimmed and compared case-insensitively", () => {
  const payload = build([
    { name: " COLOR ", value: "Red" },
    { name: "size ", value: "XL" },
  ]);
  assert.deepEqual(payload.tags, { color: ["Red"], size: ["XL"] });
});

test("options not named color/size are ignored", () => {
  const payload = build([
    { name: "Колір", value: "Червоний" },
    { name: "Material", value: "Cotton" },
    { name: "Colour", value: "Red" },
    { name: "Size (EU)", value: "42" },
  ]);
  assert.equal("tags" in payload, false);
});

test("Default Title option produces no tags", () => {
  const payload = build([{ name: "Title", value: "Default Title" }]);
  assert.equal("tags" in payload, false);
});

test("color/size option with the Default Title value produces no tags", () => {
  const payload = build([{ name: "Color", value: "Default Title" }]);
  assert.equal("tags" in payload, false);
});

test("Default Title variant uses the product title as name", () => {
  const payload = createProductVariantPayload(product, {
    ...variant([]),
    title: "Default Title",
  });
  assert.equal(payload.name, "Shirt");
});

test("update removes previous tag keys absent in current tags", () => {
  const payload = build(
    [{ name: "Color", value: "Black" }],
    "update",
    ["Material", "color"],
  );
  assert.deepEqual(payload.remove?.tags, ["Material"]);
});

test("update removes old capitalized key when the lowercase key replaces it", () => {
  const payload = build([{ name: "Color", value: "Black" }], "update", [
    "Color",
  ]);
  assert.deepEqual(payload.tags, { color: ["Black"] });
  assert.deepEqual(payload.remove?.tags, ["Color"]);
});

test("create never sends remove even with previous tag keys", () => {
  const payload = build([{ name: "Color", value: "Black" }], "create", [
    "Material",
  ]);
  assert.equal("remove" in payload, false);
});
