import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";

import type { Account } from "~/@types/account";
import { getAccountInfo } from "~/api/get-account-info.server";
import {
  shopRepository,
  customerSyncLogRepository,
  orderSyncLogRepository,
  productVariantSyncLogRepository,
  marketSyncLogRepository,
} from "~/repositories/repositories.server";
import { connectAccountService } from "~/services/connect-account.server";
import { disconnectAccountService } from "~/services/disconnect-account.server";
import { connectGeneralScriptService } from "~/services/connect-general-script.server";
import { connectWebPushScriptService } from "~/services/connect-webpush-script.server";
import checkScriptConnectionService from "~/services/check-script-connection.server";
import checkThemeExtensionService from "~/services/check-theme-extension.server";
import { authenticate } from "~/shopify.server";
import afterAuth from "~/services/afterAuth.server";
import i18n from "~/i18n.server";
import { toggleWebTrackingServer } from "~/services/toggle-web-tracking.server";
import { createGeneralDomain } from "~/api/create-general-domain.server";
import { getProductVariantSyncLogView } from "~/services/get-product-variant-sync-log.server";
import {
  enqueueDataSyncTasks,
  enqueueMarketSyncTaskForShopUrl,
} from "~/services/queue";
import { sendAccessTokenService } from "~/services/send-access-token.server";
import { deleteAccessTokenService } from "~/services/delete-access-token.server";
import { sendLogEvent } from "~/api/send-log-event";
import { EVENT_MESSAGES } from "~/config/constants";
import switchAppInboxScriptServer from "~/services/switch-app-inbox-script-mode.server";
import { enableProductSyncForRollout } from "~/services/enable-product-sync-for-rollout.server";
import { ensureWebPushMultiDomain } from "~/services/ensure-web-push-multi-domain.server";
import { shouldEnableMarketSync } from "~/services/market-tracking";
import { countEnabledMarkets } from "~/services/sync-market-tracking-metafield.server";

/**
 * Loader function for initializing data needed on the page.
 *
 * This function authenticates the admin, retrieves shop information,
 * verifies script connection status,
 * and fetches account info from an external API if an API key exists.
 *
 * @param {LoaderFunctionArgs} args - The arguments containing the request.
 * @returns {Promise<{
 *   shop: { apiKey (fully masked with "*"), isAppInboxEnabled, isWebTrackingEnabled, productSyncNoticePending, isContactSyncEnabled, isOrderSyncEnabled, isProductVariantSyncEnabled } | null,
 *   account: Account | null,
 *   scriptConnectionStatus: any,
 *   customersSyncLog: CustomerSyncLog[],
 *   orderSyncLog: OrderSyncLog[],
 *   productVariantSyncLog: ProductVariantSyncLog[],
 *   ENV: {
 *     DOCK_URL: string,
 *     PLATFORM_URL: string
 *   }
 * }>} - The data needed by the page.
 */

export const loaderHandler = async ({ request }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  let shop = await shopRepository.getShop(session.shop);
  if (!shop) {
    await afterAuth({ session, admin });
    shop = await shopRepository.getShop(session.shop);
  }
  if (shop?.productSyncAutoEnable) {
    const enableMarketSync = await readMarketSyncEnabled(admin);
    const rollout = await enableProductSyncForRollout({
      shopUrl: session.shop,
      scopes: session.scope,
      isMarketSyncEnabled: enableMarketSync,
    });
    if (rollout === "enabled") {
      shop = await shopRepository.getShop(session.shop);
    }
  }
  if (
    shop?.isProductVariantSyncEnabled &&
    shop.apiKey &&
    !shop.isMarketSyncEnabled
  ) {
    const enableMarketSync = await readMarketSyncEnabled(admin);
    if (enableMarketSync) {
      await shopRepository.updateShop(session.shop, {
        isMarketSyncEnabled: true,
      });
      await enqueueMarketSyncTaskForShopUrl(session.shop);
      shop = await shopRepository.getShop(session.shop);
    }
  }
  if (shop) {
    await ensureWebPushMultiDomain({
      admin,
      shopUrl: session.shop,
      scopes: session.scope,
    });
  }
  const customersSyncLog =
    await customerSyncLogRepository.getCustomerSyncLogByShop(session.shop);
  const orderSyncLog = await orderSyncLogRepository.getOrderSyncLogByShop(
    session.shop,
  );
  const productVariantSyncLog = await getProductVariantSyncLogView(
    session.shop,
  );
  const marketSyncLogs = await marketSyncLogRepository.getByShop(session.shop);
  const logDomain = shop?.domain || session.shop;
  const scriptConnectionStatus = await checkScriptConnectionService({
    admin,
    domain: logDomain,
    orgId: shop?.orgId,
  });

  let account: Account | null = null;
  if (shop?.apiKey) {
    try {
      account = await getAccountInfo({
        apiKey: shop.apiKey,
        domain: logDomain,
        orgId: shop.orgId,
      });
    } catch (error) {
      console.error(error);
      account = null;
    }
  }
  return {
    shop: shop && {
      apiKey: maskApiKey(shop.apiKey ?? ""),
      isAppInboxEnabled: shop.isAppInboxEnabled,
      isWebTrackingEnabled: shop.isWebTrackingEnabled,
      productSyncNoticePending: shop.productSyncNoticePending,
      isContactSyncEnabled: shop.isContactSyncEnabled,
      isOrderSyncEnabled: shop.isOrderSyncEnabled,
      isProductVariantSyncEnabled: shop.isProductVariantSyncEnabled,
    },
    account,
    scriptConnectionStatus: {
      isThemeExtensionActive: scriptConnectionStatus.isThemeExtensionActive,
      isGeneralScriptExist:
        shop?.isGeneralScriptInstalled ||
        scriptConnectionStatus.isGeneralScriptExist,
      isWebPushScriptExist:
        shop?.isWebPushScriptInstalled ||
        scriptConnectionStatus.isWebPushScriptExist,
    },
    customersSyncLog,
    orderSyncLog,
    productVariantSyncLog,
    marketSyncLogs,
    ENV: {
      DOCK_URL: process.env.DOCK_URL ?? "https://docs.yespo.io",
      PLATFORM_URL: process.env.PLATFORM_URL ?? "https://my.yespo.io",
    },
  };
};

/**
 * Action handler for processing form submissions related to account and script connections.
 *
 * Handles different `intent` types:
 * - "account-connection": Connects an account using the provided API key.
 * - "account-disconnection": Disconnects the currently connected account.
 * - "connection-status": Verifies the status of scripts and theme extension.
 *
 * @param {ActionFunctionArgs} args - The arguments containing the request.
 * @returns {Promise<{
 *   success: {
 *     apiKey?: boolean;
 *     connection?: {
 *       ok?: boolean;
 *       isGeneralScriptExist?: boolean;
 *       isWebPushScriptExist?: boolean;
 *       isThemeExtensionActive?: boolean;
 *     };
 *   };
 *   errors: {
 *     apiKey?: string;
 *     script?: string;
 *   };
 * }>} - The result of the action including success flags and error messages.
 */

export const actionHandler = async ({ request }: ActionFunctionArgs) => {
  const { session, admin } = await authenticate.admin(request);
  const t = await i18n.getFixedT(request);
  const formData = await request.formData();
  const intent = formData.get("intent");
  const errors: {
    apiKey?: string;
    script?: string;
    webTracking?: string;
    dataSync?: string;
    productSync?: string;
    appInbox?: string;
  } = {};
  const success: {
    apiKey?: boolean;
    connection?: {
      ok?: boolean;
      isGeneralScriptExist?: boolean;
      isWebPushScriptExist?: boolean;
      isThemeExtensionActive?: boolean;
    };
  } = {};

  if (intent === "account-disconnection") {
    const shop = await shopRepository.getShop(session.shop);
    try {
      await disconnectAccountService({ session, admin });

      if (shop?.apiKey) {
        await deleteAccessTokenService({
          apiKey: shop.apiKey,
          domain: shop.domain || shop.shopUrl,
          orgId: shop.orgId,
        });
      }
    } catch (error: any) {
      errors.apiKey = t(`AccountConnectionSection.errors.${error.message}`);

      await sendLogEvent({
        orgId: shop?.orgId,
        errorMessage: `Account is not disconnected`,
        data: {
          domain: shop?.domain || session.shop,
          requestBody: {},
          responseBody: error,
          statusCode: error?.status ?? 500,
        },
        message: EVENT_MESSAGES.CUSTOM_LOG_DISCONNECT_ACCOUNT_ERROR,
        logLevel: "ERROR",
      });

      return { success, errors };
    }
  }

  if (intent === "account-connection") {
    const apiKey = formData.get("apiKey")?.toString().trim();
    if (!apiKey) {
      errors.apiKey = t("AccountConnectionSection.errors.emptyApiKey");
      return { success, errors };
    }

    // The field holds the masked stored key: nothing to connect.
    const storedApiKey = (await shopRepository.getShop(session.shop))?.apiKey;
    if (storedApiKey && /^\*+$/.test(apiKey)) {
      return { success, errors };
    }

    try {
      await connectAccountService({ session, apiKey, admin });
      success.apiKey = true;

      //install general script
      const shop = await shopRepository.getShop(session.shop);
      if (!shop || !shop?.apiKey) {
        errors.script = t("AccountConnectionSection.errors.emptyApiKey");
        return { success, errors };
      }

      const isGeneralScriptInstalled = await connectGeneralScriptService({
        orgId: shop.orgId,
        apiKey: shop.apiKey,
        shopUrl: shop.shopUrl,
        shopId: shop.shopId,
        domain: shop.domain,
        admin,
      });

      //install web push script
      const isWebPushScriptInstalled = await connectWebPushScriptService({
        orgId: shop.orgId,
        apiKey: shop.apiKey,
        shopId: shop.shopId,
        domain: shop.domain,
        admin,
      });

      await shopRepository.updateShop(session.shop, {
        isGeneralScriptInstalled,
        isWebPushScriptInstalled,
      });

      if (session.accessToken) {
        //Send access token to Yespo
        await sendAccessTokenService({
          apiKey: shop.apiKey,
          domain: session.shop,
          logDomain: shop.domain || session.shop,
          accessToken: session.accessToken,
        });
        // The token cron may have sent a newer token meanwhile: let the next tick send the current one.
        await shopRepository.updateShop(session.shop, {
          yespoTokenExpires: null,
        });
      }
    } catch (error: any) {
      errors.apiKey = t([
        `AccountConnectionSection.errors.${error.message}`,
        "AccountConnectionSection.errors.unknownError",
      ]);
      return { success, errors };
    }
  }

  if (intent === "connection-status") {
    try {
      const shop = await shopRepository.getShop(session.shop);
      const isThemeExtensionActive = await checkThemeExtensionService({
        admin,
        domain: shop?.domain || session.shop,
        orgId: shop?.orgId,
      });

      success.connection = {
        ...success.connection,
        isThemeExtensionActive,
        ok: true,
      };
    } catch (error: any) {
      errors.script = t(`ConnectionStatusSection.errors.${error.message}`);
      return { success, errors };
    }
  }

  if (intent === "tracking-enable") {
    try {
      const shop = await shopRepository.getShop(session.shop);
      if (!shop) {
        errors.webTracking = t("General.errors.shopNotFound");
        return { success, errors };
      }

      if (!shop.siteId && shop.apiKey) {
        const connectedData = await createGeneralDomain({
          apiKey: shop.apiKey,
          domain: shop.domain,
          orgId: shop.orgId,
        });

        await shopRepository.updateShop(shop.domain, {
          siteId: connectedData.siteId,
        });
      }

      await toggleWebTrackingServer({
        shopId: shop.shopId,
        domain: shop.domain || shop.shopUrl,
        enabled: true,
        admin,
      });
    } catch (error: any) {
      errors.webTracking = t("WebTrackingSection.errors.notEnabled");
      return { success, errors };
    }
  }

  if (intent === "tracking-disable") {
    try {
      const shop = await shopRepository.getShop(session.shop);
      if (!shop) {
        errors.webTracking = t("General.errors.shopNotFound");
        return { success, errors };
      }

      await toggleWebTrackingServer({
        shopId: shop.shopId,
        domain: shop.domain || shop.shopUrl,
        enabled: false,
        admin,
      });
    } catch (error: any) {
      errors.webTracking = t("WebTrackingSection.errors.notDisabled");
      return { success, errors };
    }
  }

  if (intent === "customers-orders-sync-enable") {
    const shop = await shopRepository.getShop(session.shop);
    try {
      if (!shop) {
        errors.dataSync = t("General.errors.shopNotFound");
        return { success, errors };
      }

      await shopRepository.updateShop(shop.domain, {
        isContactSyncEnabled: true,
        isOrderSyncEnabled: true,
      });

      await customerSyncLogRepository.createOrUpdateCustomerSyncLog({
        status: "NOT_STARTED",
        skippedCount: 0,
        syncedCount: 0,
        failedCount: 0,
        totalCount: 0,
        shop: {
          connect: {
            id: shop.id,
          },
        },
      });

      await orderSyncLogRepository.createOrUpdateOrderSyncLog({
        status: "NOT_STARTED",
        skippedCount: 0,
        syncedCount: 0,
        failedCount: 0,
        totalCount: 0,
        shop: {
          connect: {
            id: shop.id,
          },
        },
      });

      await enqueueDataSyncTasks({
        session,
        shop,
        kinds: ["customer", "order"],
      });

      await sendLogEvent({
        orgId: shop.orgId,
        errorMessage: "",
        data: JSON.stringify({ domain: shop?.domain || session.shop }),
        message: EVENT_MESSAGES.DATA_SYNC_ENABLED,
        logLevel: "INFO",
      });
    } catch (error: any) {
      errors.dataSync = t("DataSyncSection.errors.notEnabled");

      await sendLogEvent({
        orgId: shop?.orgId,
        errorMessage: error?.message,
        data: JSON.stringify({ domain: shop?.domain || session.shop }),
        message: EVENT_MESSAGES.DATA_SYNC_FAILED,
        logLevel: "ERROR",
      });

      return { success, errors };
    }
  }

  if (intent === "customers-orders-sync-disable") {
    const shop = await shopRepository.getShop(session.shop);
    try {
      if (!shop) {
        errors.dataSync = t("General.errors.shopNotFound");
        return { success, errors };
      }

      await shopRepository.updateShop(shop.domain, {
        isContactSyncEnabled: false,
        isOrderSyncEnabled: false,
      });

      await sendLogEvent({
        orgId: shop?.orgId,
        errorMessage: "",
        data: JSON.stringify({ domain: shop?.domain || session.shop }),
        message: EVENT_MESSAGES.DATA_SYNC_DISABLED,
        logLevel: "INFO",
      });
    } catch (error: any) {
      errors.dataSync = t("DataSyncSection.errors.notDisabled");

      await sendLogEvent({
        orgId: shop?.orgId,
        errorMessage: error?.message,
        data: JSON.stringify({ domain: shop?.domain || session.shop }),
        message: EVENT_MESSAGES.DATA_SYNC_FAILED,
        logLevel: "ERROR",
      });
      return { success, errors };
    }
  }

  if (intent === "products-sync-enable") {
    const shop = await shopRepository.getShop(session.shop);
    try {
      if (!shop) {
        errors.productSync = t("General.errors.shopNotFound");
        return { success, errors };
      }

      const enableMarketSync = await readMarketSyncEnabled(admin);
      await shopRepository.updateShop(shop.domain, {
        isProductVariantSyncEnabled: true,
        isMarketSyncEnabled: enableMarketSync,
      });

      await productVariantSyncLogRepository.createOrUpdateProductVariantSyncLog(
        {
          status: "NOT_STARTED",
          skippedCount: 0,
          syncedCount: 0,
          failedCount: 0,
          totalCount: 0,
          shop: {
            connect: {
              id: shop.id,
            },
          },
        },
      );

      await enqueueDataSyncTasks({
        session,
        shop,
        kinds: ["product"],
      });

      await sendLogEvent({
        orgId: shop.orgId,
        errorMessage: "",
        data: JSON.stringify({ domain: shop?.domain || session.shop }),
        message: EVENT_MESSAGES.PRODUCT_SYNC_ENABLED,
        logLevel: "INFO",
      });
    } catch (error: any) {
      errors.productSync = t("DataSyncSection.errors.productSyncNotEnabled");

      await sendLogEvent({
        orgId: shop?.orgId,
        errorMessage: error?.message,
        data: JSON.stringify({ domain: shop?.domain || session.shop }),
        message: EVENT_MESSAGES.PRODUCT_SYNC_FAILED,
        logLevel: "ERROR",
      });

      return { success, errors };
    }
  }

  if (intent === "dismiss-product-sync-notice") {
    const shop = await shopRepository.getShop(session.shop);
    if (!shop) {
      errors.productSync = t("General.errors.shopNotFound");
      return { success, errors };
    }

    await shopRepository.updateShop(session.shop, {
      productSyncNoticePending: false,
    });
  }

  if (intent === "products-sync-disable") {
    const shop = await shopRepository.getShop(session.shop);
    try {
      if (!shop) {
        errors.productSync = t("General.errors.shopNotFound");
        return { success, errors };
      }

      await shopRepository.updateShop(shop.domain, {
        isProductVariantSyncEnabled: false,
        isMarketSyncEnabled: false,
        productSyncNoticePending: false,
        productSyncAutoEnable: false,
      });

      await sendLogEvent({
        orgId: shop?.orgId,
        errorMessage: "",
        data: JSON.stringify({ domain: shop?.domain || session.shop }),
        message: EVENT_MESSAGES.PRODUCT_SYNC_DISABLED,
        logLevel: "INFO",
      });
    } catch (error: any) {
      errors.productSync = t("DataSyncSection.errors.productSyncNotDisabled");

      await sendLogEvent({
        orgId: shop?.orgId,
        errorMessage: error?.message,
        data: JSON.stringify({ domain: shop?.domain || session.shop }),
        message: EVENT_MESSAGES.PRODUCT_SYNC_FAILED,
        logLevel: "ERROR",
      });
      return { success, errors };
    }
  }

  if (intent === "retry-install-general-script") {
    const shop = await shopRepository.getShop(session.shop);

    if (!shop || !shop?.apiKey) {
      errors.script = t("General.errors.shopNotFound");
      return { success, errors };
    }
    const isGeneralScriptInstalled = await connectGeneralScriptService({
      orgId: shop.orgId,
      apiKey: shop.apiKey,
      shopUrl: shop.shopUrl,
      shopId: shop.shopId,
      domain: shop.domain,
      admin,
    });

    await shopRepository.updateShop(session.shop, {
      isGeneralScriptInstalled,
    });
  }

  if (intent === "retry-install-webpush-script") {
    const shop = await shopRepository.getShop(session.shop);

    if (!shop || !shop?.apiKey) {
      errors.script = t("General.errors.shopNotFound");
      return { success, errors };
    }
    const isWebPushScriptInstalled = await connectWebPushScriptService({
      orgId: shop.orgId,
      apiKey: shop.apiKey,
      shopId: shop.shopId,
      domain: shop.domain,
      admin,
    });

    await shopRepository.updateShop(session.shop, {
      isWebPushScriptInstalled,
    });
  }

  if (intent === "app-inbox-enable") {
    const shop = await shopRepository.getShop(session.shop);
    try {
      if (!shop) {
        errors.appInbox = t("General.errors.shopNotFound");
        return { success, errors };
      }

      await switchAppInboxScriptServer({
        enabled: true,
        admin,
        shopId: shop.shopId,
      });

      await shopRepository.updateShop(shop.domain, {
        isAppInboxEnabled: true,
      });
    } catch (error: any) {
      errors.dataSync = t("DataSyncSection.errors.notEnabled");

      await sendLogEvent({
        orgId: shop?.orgId,
        errorMessage: `App inbox mode not enabled: ${error.message}`,
        data: JSON.stringify({
          domain: shop?.domain,
        }),
        message: EVENT_MESSAGES.CUSTOM_LOG_APP_INBOX_MODE_ENABLED_ERROR,
        logLevel: "ERROR",
      });

      return { success, errors };
    }
  }
  if (intent === "app-inbox-disable") {
    const shop = await shopRepository.getShop(session.shop);
    try {
      if (!shop) {
        errors.appInbox = t("General.errors.shopNotFound");
        return { success, errors };
      }

      await switchAppInboxScriptServer({
        enabled: false,
        admin,
        shopId: shop.shopId,
      });

      await shopRepository.updateShop(shop.domain, {
        isAppInboxEnabled: false,
      });
    } catch (error: any) {
      errors.dataSync = t("DataSyncSection.errors.notDisabled");

      await sendLogEvent({
        orgId: shop?.orgId,
        errorMessage: `App inbox mode not disabled: ${error.message}`,
        data: JSON.stringify({
          domain: shop?.domain,
        }),
        message: EVENT_MESSAGES.CUSTOM_LOG_APP_INBOX_MODE_DISABLED_ERROR,
        logLevel: "ERROR",
      });

      return { success, errors };
    }
  }

  return { success, errors };
};

// Same length as the key, no character of it stays visible.
function maskApiKey(apiKey: string): string {
  return "*".repeat(apiKey.length);
}

async function readMarketSyncEnabled(admin: any): Promise<boolean> {
  try {
    return shouldEnableMarketSync(await countEnabledMarkets(admin));
  } catch (error) {
    console.error("Failed to read shop markets for product sync", error);
    return false;
  }
}
