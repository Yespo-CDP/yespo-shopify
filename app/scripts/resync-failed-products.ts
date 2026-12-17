import { redisConnection } from "~/config/redis";
import {
  parseScriptArgs,
  queueProductRetry,
  resyncFailedProducts,
  type ScriptArgs,
} from "~/services/resync-failed-products.server";

/**
 * Two modes, both only queue jobs for the running worker (npm run worker):
 *
 * - `resync` (default): re-sends to Yespo the products of the listed shops that
 *   have variants Yespo did not accept (ProductVariantSync.syncFailed). Each
 *   product is queued like a products/update webhook ("product-webhooks"
 *   queue). Safe to re-run — products already queued are skipped.
 * - `retry`: queues one full product sync per shop ("product-retry" queue),
 *   the same sync as enabling it, with a pause between Shopify Admin requests
 *   (`--delay-ms`, default 500). Variants Yespo already accepted are skipped
 *   unless `--include-synced`; variants Yespo rejected 3 times
 *   (ProductVariantSync.retriesCount) are skipped unless `--include-exhausted`.
 *
 * Usage: npm run resync:failed-products -- [--mode=resync|retry] [--delay-ms=500] [--include-synced] [--include-exhausted] shop-a.myshopify.com,shop-b.com
 */
const USAGE =
  "Usage: npm run resync:failed-products -- [--mode=resync|retry] [--delay-ms=500] [--include-synced] [--include-exhausted] shop-a.myshopify.com,shop-b.com";

// Without Redis the queue waits forever (maxRetriesPerRequest: null), so give up.
setTimeout(() => {
  console.error("resync:failed-products timed out after 5 min");
  process.exit(1);
}, 300_000).unref();

let args: ScriptArgs;
try {
  args = parseScriptArgs(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  console.error(USAGE);
  process.exit(1);
}
const { domains } = args;
if (domains.length === 0) {
  console.error(USAGE);
  process.exit(1);
}

await redisConnection.ping();

if (args.mode === "retry") {
  let failedShops = 0;
  let queuedShops = 0;
  for (const domain of domains) {
    try {
      const result = await queueProductRetry(domain, args);
      let line = `${domain}${result.shopUrl ? ` (${result.shopUrl})` : ""}: ${result.status}`;
      if (result.queued) {
        line += `, kept the queued job's --delay-ms=${result.queued.delayMs}${result.queued.includeSynced ? " --include-synced" : ""}${result.queued.includeExhausted ? " --include-exhausted" : ""}`;
      }
      if (result.status === "in_progress") {
        line += `, log updated ${result.logUpdatedAt?.toISOString() ?? "never"}`;
      }
      console.log(line);
      if (result.status === "enqueued") queuedShops++;
      else if (result.status !== "already_queued") failedShops++;
    } catch (error) {
      console.error(
        `${domain}: error ${error instanceof Error ? error.message : String(error)}`,
      );
      failedShops++;
    }
  }

  console.log(
    `Queued ${queuedShops} shop(s) for product retry; ${failedShops} not processed. ` +
      "Progress: worker logs ([product-retry]) and the admin sync counters.",
  );
  process.exit(failedShops === 0 ? 0 : 1);
}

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
