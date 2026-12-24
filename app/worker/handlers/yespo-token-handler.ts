import { sendAccessToken } from "~/api/send-access-token.server";
import { sendLogEvent } from "~/api/send-log-event";
import {
  EVENT_MESSAGES,
  YESPO_TOKEN_LOG_INTERVAL_MS,
  YESPO_TOKEN_REFRESH_BEFORE_MS,
  YESPO_TOKEN_RETRY_PAUSE_MS,
} from "~/config/constants";
import { redisConnection } from "~/config/redis";
import { shopRepository } from "~/repositories/repositories.server";
import type { YespoTokenJobData } from "~/services/queue";
import { sessionStorage } from "~/shopify.server";
import type { Shop } from "~/@types/shop";
import { createOfflineTokenManager } from "../services/offline-token-manager";

export type YespoTokenResult =
  | "sent"
  | "up_to_date"
  | "paused"
  | "no_session"
  | "not_connected"
  | "same_token"
  | "refresh_failed"
  | "send_failed";

/** Since when Yespo has no valid token; in the future while the last accepted one is valid. */
function outdatedSince(shop: Shop): number {
  return (shop.yespoTokenExpires ?? shop.updatedAt ?? shop.createdAt).getTime();
}

/** Holds the session expiry, so a new session (the merchant opened the app) is tried at once. */
function pauseKey(shopUrl: string, expires: Date): string {
  return `yespo-token:pause:${shopUrl}:${expires.getTime()}`;
}

/**
 * Pauses the shop once Yespo has had no valid token for longer than the pause,
 * and reports it to the Yespo log. Does nothing while the token in Yespo is valid.
 */
async function onFailure(
  shop: Shop,
  expires: Date,
  reason: string,
): Promise<void> {
  const since = outdatedSince(shop);
  if (since > Date.now()) return;

  if (Date.now() - since > YESPO_TOKEN_RETRY_PAUSE_MS) {
    await redisConnection.set(
      pauseKey(shop.shopUrl, expires),
      "1",
      "PX",
      YESPO_TOKEN_RETRY_PAUSE_MS,
    );
  }

  const firstReport = await redisConnection.set(
    `yespo-token:logged:${shop.shopUrl}`,
    "1",
    "PX",
    YESPO_TOKEN_LOG_INTERVAL_MS,
    "NX",
  );
  if (firstReport === "OK") {
    await sendLogEvent({
      orgId: shop.orgId,
      errorMessage: `Access token in Yespo is not updated: ${reason}`,
      data: {
        domain: shop.domain || shop.shopUrl,
        yespoTokenExpires: shop.yespoTokenExpires,
      },
      message: EVENT_MESSAGES.CUSTOM_LOG_SEND_ACCESS_TOKEN_ERROR,
      logLevel: "ERROR",
    });
  }
}

/**
 * Keeps the access token of one shop valid in Yespo: refreshes it before it
 * expires and sends it when Yespo does not have it yet. Refresh and send
 * failures are returned, not thrown; the next cron tick tries the shop again.
 */
export async function yespoTokenHandler({
  shop: shopUrl,
}: YespoTokenJobData): Promise<YespoTokenResult> {
  const sessionId = `offline_${shopUrl}`;
  let shop = await shopRepository.getShop(shopUrl);
  if (!shop?.active || !shop.apiKey) return "not_connected";

  let session = await sessionStorage.loadSession(sessionId);
  if (!session?.expires) return "no_session";

  // A shop connected again has a fresh `updatedAt` and no `yespoTokenExpires`: an old pause is ignored.
  if (
    Date.now() - outdatedSince(shop) > YESPO_TOKEN_RETRY_PAUSE_MS &&
    (await redisConnection.exists(pauseKey(shopUrl, session.expires)))
  ) {
    return "paused";
  }

  const manager = createOfflineTokenManager(shopUrl);
  const token = await manager.getAccessToken(); // the SDK refreshes a token with < 5 min left
  session = await sessionStorage.loadSession(sessionId);
  if (
    token &&
    session?.expires &&
    session.expires.getTime() - Date.now() < YESPO_TOKEN_REFRESH_BEFORE_MS
  ) {
    const previousExpires = session.expires.getTime();
    const refreshed = await manager.refreshAccessToken(token);
    session = await sessionStorage.loadSession(sessionId);
    if (refreshed === token) {
      console.warn(
        `[yespo-token] ${shopUrl}: Shopify returned the same access token`,
      );
      // Yespo already has it: nothing to send, the next tick tries again. The refresh
      // recalculated `expires`, so save the new value or the next tick takes the token for a new one.
      // A session replaced meanwhile (token exchange) has another token, which is sent below.
      if (
        previousExpires === shop.yespoTokenExpires?.getTime() &&
        session?.expires &&
        session.accessToken === token
      ) {
        await shopRepository.saveYespoTokenExpires(
          shop.id,
          shop.updatedAt,
          session.expires,
        );
        return "same_token";
      }
    }
  }

  // Read again right before sending: the merchant may have disconnected or uninstalled.
  shop = await shopRepository.getShop(shopUrl);
  if (!shop?.active || !shop.apiKey) return "not_connected";
  if (!session?.expires) return "no_session";

  if (!session.accessToken || session.expires.getTime() <= Date.now()) {
    await onFailure(shop, session.expires, "Shopify did not refresh it");
    return "refresh_failed";
  }
  if (session.expires.getTime() === shop.yespoTokenExpires?.getTime()) {
    return "up_to_date";
  }

  // No `orgId`: with it `sendAccessToken` would write the token to the remote log.
  const accepted = await sendAccessToken({
    apiKey: shop.apiKey,
    domain: shopUrl,
    accessToken: session.accessToken,
  });
  if (!accepted) {
    await onFailure(shop, session.expires, "Yespo did not accept it");
    return "send_failed";
  }

  await shopRepository.saveYespoTokenExpires(
    shop.id,
    shop.updatedAt,
    session.expires,
  );
  await sendLogEvent({
    orgId: shop.orgId,
    errorMessage: "",
    data: {
      domain: shop.domain || shop.shopUrl,
      yespoTokenExpires: session.expires,
    },
    message: EVENT_MESSAGES.CUSTOM_LOG_SEND_ACCESS_TOKEN_SUCCESS,
    logLevel: "INFO",
  });
  return "sent";
}
