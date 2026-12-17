import type { GraphQLClient } from "@shopify/graphql-client";

/** The most a single Admin GraphQL query can cost. */
const MAX_QUERY_COST = 1_000;

export interface RequestPacingOptions {
  /** Minimum ms between the end of one request and the start of the next. */
  minIntervalMs: number;
  /** Points the bucket must hold before a request. Default 1 000 (max cost of one query). */
  reservePoints?: number;
  /** For tests. */
  sleep?: (ms: number) => Promise<void>;
  /** For tests. */
  now?: () => number;
}

interface ThrottleStatus {
  maximumAvailable: number;
  currentlyAvailable: number;
  restoreRate: number;
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

function readThrottleStatus(extensions: unknown): ThrottleStatus | null {
  const status = (
    extensions as {
      cost?: { throttleStatus?: Partial<Record<keyof ThrottleStatus, unknown>> };
    } | null
  )?.cost?.throttleStatus;
  const maximumAvailable = Number(status?.maximumAvailable);
  const currentlyAvailable = Number(status?.currentlyAvailable);
  const restoreRate = Number(status?.restoreRate);
  if (
    !Number.isFinite(maximumAvailable) ||
    !Number.isFinite(currentlyAvailable) ||
    !Number.isFinite(restoreRate) ||
    restoreRate <= 0
  ) {
    return null;
  }
  return { maximumAvailable, currentlyAvailable, restoreRate };
}

/**
 * Returns a client whose `request` waits before every request: at least
 * `minIntervalMs` after the previous one ended, and until the shop's bucket
 * (from the last response's `extensions.cost.throttleStatus`) is expected to
 * hold `reservePoints`. The first request of a client never waits.
 * Responses and errors pass through unchanged.
 * `fetch` and `requestStream` are not paced (the syncs do not use them).
 * Requests are not serialized: the caller is expected to make them one by one.
 * Used by product retry and by the customer, order, product and market syncs;
 * webhook jobs are not paced.
 *
 * @example
 * const client = withRequestPacing(
 *   createClient({ shop, accessToken, tokenManager }),
 *   { minIntervalMs: 500 },
 * );
 */
export function withRequestPacing(
  client: GraphQLClient,
  {
    minIntervalMs,
    reservePoints = MAX_QUERY_COST,
    sleep = defaultSleep,
    now = Date.now,
  }: RequestPacingOptions,
): GraphQLClient {
  let lastFinishedAt: number | null = null;
  let throttleStatus: ThrottleStatus | null = null;

  const waitMs = (): number => {
    if (lastFinishedAt === null) return 0;
    const elapsedMs = now() - lastFinishedAt;
    const waitInterval = minIntervalMs - elapsedMs;
    let waitBucket = 0;
    if (throttleStatus) {
      const { maximumAvailable, currentlyAvailable, restoreRate } =
        throttleStatus;
      const estimated = Math.min(
        maximumAvailable,
        currentlyAvailable + (elapsedMs / 1000) * restoreRate,
      );
      const reserve = Math.min(reservePoints, maximumAvailable);
      if (estimated < reserve) {
        waitBucket = Math.ceil(((reserve - estimated) / restoreRate) * 1000);
      }
    }
    return Math.max(waitInterval, waitBucket);
  };

  const request: GraphQLClient["request"] = async (...args) => {
    const wait = waitMs();
    if (wait > 0) await sleep(wait);
    try {
      const response = await client.request(...args);
      throttleStatus = readThrottleStatus(response?.extensions) ?? throttleStatus;
      return response;
    } finally {
      lastFinishedAt = now();
    }
  };

  return { ...client, request };
}
