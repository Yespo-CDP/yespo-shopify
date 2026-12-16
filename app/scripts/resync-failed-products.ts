import { redisConnection } from "~/config/redis";
import {
  parseShopDomains,
  resyncFailedProducts,
} from "~/services/resync-failed-products.server";

/**
 * Re-sends to Yespo the products of the listed shops that have variants Yespo
 * did not accept (ProductVariantSync.syncFailed). Each product is queued like a
 * products/update webhook; the running worker (npm run worker) processes the
 * "product-webhooks" queue. Safe to re-run — products already queued are skipped.
 *
 * Usage: npm run resync:failed-products -- shop-a.myshopify.com,shop-b.com
 */
// Without Redis the queue waits forever (maxRetriesPerRequest: null), so give up.
setTimeout(() => {
  console.error("resync:failed-products timed out after 5 min");
  process.exit(1);
}, 300_000).unref();

const domains = parseShopDomains(process.argv.slice(2).join(","));
if (domains.length === 0) {
  console.error(
    "Usage: npm run resync:failed-products -- shop-a.myshopify.com,shop-b.com",
  );
  process.exit(1);
}

await redisConnection.ping();

let failedShops = 0;
let products = 0;
for (const domain of domains) {
  try {
    const result = await resyncFailedProducts(domain, (count) =>
      console.log(
        `${domain}: ${count} product(s) with failed variants, queueing...`,
      ),
    );
    let line = `${domain}${result.shopUrl ? ` (${result.shopUrl})` : ""}: ${result.status}`;
    if (result.productCount !== undefined) {
      line += `, ${result.productCount} queued`;
    }
    if (result.alreadyQueued) {
      line += `, ${result.alreadyQueued} already queued`;
    }
    if (result.status === "in_progress") {
      line += `, log updated ${result.logUpdatedAt?.toISOString() ?? "never"}`;
    }
    console.log(line);
    products += result.productCount ?? 0;
    if (result.status !== "enqueued" && result.status !== "nothing_failed") {
      failedShops++;
    }
  } catch (error) {
    console.error(
      `${domain}: error ${error instanceof Error ? error.message : String(error)}`,
    );
    failedShops++;
  }
}

console.log(
  `Queued ${products} product(s); ${failedShops} of ${domains.length} shop(s) not processed`,
);
process.exit(failedShops === 0 ? 0 : 1);
