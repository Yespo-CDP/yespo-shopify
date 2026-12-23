import { getAccountInfo } from "~/api/get-account-info.server";
import { shopRepository } from "~/repositories/repositories.server";
import deleteMetafields from "~/shopify/mutations/delete-metafields.server";
import {sendLogEvent} from "~/api/send-log-event";
import {EVENT_MESSAGES} from "~/config/constants";
import afterAuth from "~/services/afterAuth.server";
import getShop from "~/shopify/queries/get-shop.server";

/**
 * Connects an account by verifying the API key, updating the shop record,
 * and deleting existing Yespo-related metafields from the Shopify store.
 * Before that, the stored primary domain is refreshed from Shopify
 * (a domain held by another shop row is freed first, as in `afterAuth`).
 *
 * @param {Object} params - The parameters object.
 * @param {any} params.session - The current session object containing shop info.
 * @param {string} params.apiKey - The API key to connect with the account.
 * @param {any} params.admin - Shopify Admin API client instance.
 *
 * @returns {Promise<void>} Resolves when the account connection process completes.
 *
 * @throws Will throw an error if `getAccountInfo` fails (e.g., invalid API key).
 *
 * @example
 * await connectAccountService({ session, apiKey, admin });
 */

const GENERAL_SCRIPT_HANDLE =
  process.env.GENERAL_SCRIPT_HANDLE ?? "yespo-script";
const WEB_PUSH_SCRIPT_HANDLE =
  process.env.WEB_PUSH_SCRIPT_HANDLE ?? "yespo-web-push-script";
const WEB_PUSH_MULTI_DOMAIN_HANDLE =
  process.env.WEB_PUSH_MULTI_DOMAIN_HANDLE ?? "yespo-web-push-multi-domain";
const HOST_URL =
  process.env.HOST_URL ?? "yespo-app-host";

export const connectAccountService = async ({
  session,
  apiKey,
  admin,
  orgId
}: {
  session: any;
  apiKey: string;
  admin: any;
  orgId?: number | null;
}) => {
  let shop = await shopRepository.getShop(session.shop);
  if (!shop) {
    await afterAuth({ session, admin });
    shop = await shopRepository.getShop(session.shop);
  } else {
    // The stored domain can be stale (reinstall, missed shop/update): take it from Shopify.
    const domain = (await getShop({ admin }))?.primaryDomain?.host;
    if (domain && domain !== shop.domain) {
      // A domain moved from another shop: give that row its own shopUrl back.
      const holder = await shopRepository.getShopByDomain(domain);
      if (holder && holder.shopUrl !== session.shop) {
        await shopRepository.updateShop(holder.shopUrl, { domain: holder.shopUrl });
      }
      shop = await shopRepository.updateShop(session.shop, { domain });
    }
  }
  const logDomain = shop?.domain || session.shop;
  const accountInfo = await getAccountInfo({ apiKey, domain: logDomain });
  // `yespoTokenExpires` is cleared so that the token cron sends the access token to the new account.
  await shopRepository.updateShop(session.shop, {
    apiKey,
    orgId: accountInfo.orgId,
    yespoTokenExpires: null,
  });
  shop = await shopRepository.getShop(session.shop);
  if (shop?.shopId) {
    await deleteMetafields({
      admin,
      ownerId: shop?.shopId,
      keys: [
        GENERAL_SCRIPT_HANDLE,
        WEB_PUSH_SCRIPT_HANDLE,
        WEB_PUSH_MULTI_DOMAIN_HANDLE,
        HOST_URL,
      ],
    });
  }

  if (!shop || !shop.apiKey) {
    await sendLogEvent({
      orgId: accountInfo.orgId,
      errorMessage: 'API key is empty',
      data: {domain: logDomain},
      message: EVENT_MESSAGES.ADD_API_KEY_FAILED,
      logLevel: 'ERROR'
    })
  } else {
    await sendLogEvent({
      orgId: accountInfo.orgId,
      errorMessage: '',
      data: {domain: logDomain},
      message: EVENT_MESSAGES.ADD_API_KEY_SUCCESS,
      logLevel: 'INFO'
    })
  }
};
