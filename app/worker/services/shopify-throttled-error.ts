/** Shopify still answered THROTTLED after the client's repeats (background jobs only). */
export class ShopifyThrottledError extends Error {
  constructor(
    readonly shop: string,
    readonly repeats: number,
  ) {
    super(`Shopify THROTTLED for ${shop} after ${repeats} repeats`);
    this.name = "ShopifyThrottledError";
  }
}
