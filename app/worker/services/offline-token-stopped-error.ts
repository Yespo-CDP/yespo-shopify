/** A job stopped after more than `maxFailedRequests` requests failed with a rejected token. */
export class OfflineTokenStoppedError extends Error {
  constructor(shop: string, maxFailedRequests: number) {
    super(
      `Shopify rejected the access token for ${shop} in more than ${maxFailedRequests} requests; job stopped`,
    );
    this.name = "OfflineTokenStoppedError";
  }
}
