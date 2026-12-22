import type { ProductData, ProductVariantData } from "~/@types/product";
import type {
  ProductRemovePatch,
  ProductVariant,
} from "~/@types/productVariant";
import {
  mapShopifyCategories,
  withDefaultCategory,
} from "~/worker/services/map-yespo-categories";
import { appendVariantParam } from "~/worker/services/append-variant-param";
import { buildYespoVariantTranslations } from "~/worker/services/build-yespo-variant-translations";
import { toRfc3339Utc } from "~/utils/convert-date-to-utc";
import { resolveVariantIsInStock } from "~/worker/services/resolve-variant-is-in-stock";

/** Title/option value Shopify gives the only variant of a product without options. */
const SHOPIFY_DEFAULT_VARIANT_TITLE = "Default Title";

/** Option names (trimmed, lowercased) sent to Yespo as tags; everything else is ignored. */
const SYNCED_OPTION_TAG_KEYS = new Set(["color", "size"]);

/**
 * Builds Yespo tags from variant selectedOptions.
 *
 * Only options whose name (trimmed, lowercased) is "color" or "size" are kept; the key is
 * the normalized name, the value is the variant's value as a single-element array.
 *
 * Example: selectedOptions = [{ name: "Color", value: "Black" }, { name: "Size", value: "M" },
 *   { name: "Material", value: "Cotton" }] → { color: ["Black"], size: ["M"] }
 */
function mapSelectedOptions(
  selectedOptions: Array<{ name: string; value: string }>,
): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  for (const { name, value } of selectedOptions) {
    const key = name?.trim().toLowerCase();
    if (
      key &&
      SYNCED_OPTION_TAG_KEYS.has(key) &&
      value &&
      value !== SHOPIFY_DEFAULT_VARIANT_TITLE
    ) {
      result[key] = [value];
    }
  }
  return result;
}

/**
 * Converts Shopify product and variant data into a Yespo product payload.
 *
 * @param product - Shopify product node from GraphQL
 * @param variant - Shopify variant node from GraphQL
 * @param shopCurrency - Fallback ISO 4217 currency code from shop settings
 * @param shopDomain - Shop domain used to construct product URL when onlineStoreUrl is null
 * @param action - "create" for new variants, "update" for previously synced ones
 * @param previousTagKeys - Tag keys that were sent in the previous sync (from ProductVariantSync.syncedTagKeys)
 * @param publishedInAnyMarket - True when the product is published in at least one enabled market
 */
export const createProductVariantPayload = (
  product: ProductData,
  variant: ProductVariantData,
  shopCurrency = "",
  shopDomain = "",
  action: "create" | "update" = "create",
  previousTagKeys: string[] = [],
  publishedInAnyMarket = false,
): ProductVariant => {
  const variantTitle =
    variant.title === SHOPIFY_DEFAULT_VARIANT_TITLE ? "" : variant.title.trim();
  const name = variantTitle
    ? `${product.title} - ${variantTitle}`
    : product.title;

  const imageUrl =
    variant.image?.url ?? product.featuredImage?.url ?? "";

  const productId = variant.id.split("/").pop() ?? variant.id;

  const baseUrl =
    product.onlineStoreUrl ??
    (shopDomain && product.handle
      ? `https://${shopDomain}/products/${product.handle}`
      : "");
  const url = appendVariantParam(baseUrl, productId);

  const currency =
    variant.contextualPricing?.price?.currencyCode ?? shopCurrency;

  const isInStock = resolveVariantIsInStock(
    variant.inventoryQuantity,
    publishedInAnyMarket,
  );

  const mappedCategories = mapShopifyCategories({
    collections: product.collections?.nodes,
    category: product.category,
  });
  if (mappedCategories.length === 0) {
    console.warn(
      `Product ${productId} has no collections or taxonomy category; falling back to default "Uncategorized" category`,
    );
  }
  const categories = withDefaultCategory(mappedCategories);

  const itemGroupId = product.id.split("/").pop() ?? product.id;

  const payload: ProductVariant = {
    action,
    productId,
    updatedDate: toRfc3339Utc(variant.updatedAt),
    name,
    imageUrl,
    url,
    isInStock,
    price: parseFloat(variant.price ?? "0"),
    currency,
    categories,
    itemGroupId,
  };

  if (product.vendor) {
    payload.brand = product.vendor;
  }

  if (product.description) {
    payload.description = product.description.substring(0, 10000);
  }

  const compareAtPrice = parseFloat(variant.compareAtPrice ?? "0");
  const price = parseFloat(variant.price ?? "0");
  if (compareAtPrice > price) {
    payload.oldPrice = compareAtPrice;
  }

  const tags = mapSelectedOptions(variant.selectedOptions ?? []);
  if (Object.keys(tags).length > 0) {
    payload.tags = tags;
  }

  const translations = buildYespoVariantTranslations({
    productTranslations: product.translations,
    variantTranslationsByLocale: product.variantTranslations?.[productId],
    variantId: productId,
    variantTitle,
    primaryCategories: categories,
  });
  if (translations) {
    payload.translations = translations;
  }

  // For update operations: explicitly remove fields/keys no longer present in Shopify.
  // Yespo ignores null — only `remove` clears values.
  if (action === "update") {
    const remove: ProductRemovePatch = {};

    // Scalar fields: absence in current Shopify data means "remove from Yespo".
    const removeFields: ProductRemovePatch["fields"] = [];
    if (!payload.oldPrice) removeFields.push("oldPrice");
    if (!payload.description) removeFields.push("description");
    if (!payload.brand) removeFields.push("brand");
    if (removeFields.length > 0) remove.fields = removeFields;

    // Tags: keys present in previous sync but absent in current tags.
    const currentTagKeys = Object.keys(payload.tags ?? {});
    const removedTagKeys = previousTagKeys.filter(
      (k) => !currentTagKeys.includes(k),
    );
    if (removedTagKeys.length > 0) remove.tags = removedTagKeys;

    if (remove.fields?.length || remove.tags?.length) {
      payload.remove = remove;
    }
  }

  return payload;
};
