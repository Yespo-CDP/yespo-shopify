import {fetchWithErrorHandling} from "~/utils/fetchWithErrorHandling";
import {getAuthHeader} from "~/utils/auth";
import {sendLogEvent} from "~/api/send-log-event";
import {EVENT_MESSAGES} from "~/config/constants";

/**
 * Sends a Shopify access token to the specified backend endpoint.
 *
 * This function constructs an authenticated POST request to send
 * the store's domain and access token to your API for secure storage or processing.
 *
 * @async
 * @function sendAccessToken
 * @param {Object} params - The parameters for sending the access token.
 * @param {string} params.apiKey - The API key used to generate the authorization header.
 * @param {string} params.domain - The Shopify store domain associated with the access token.
 * @param {string} params.accessToken - The Shopify access token to send to the API.
 * @returns {Promise<boolean>} True when the access token was sent, false when the request failed.
 * @throws {Error} Logs an error if the request fails.
 *
 * @example
 * await sendAccessToken({
 *   apiKey: "your-api-key",
 *   domain: "your-shop.myshopify.com",
 *   accessToken: "shpat_1234567890abcdef"
 * });
 */

export const sendAccessToken = async ({
  apiKey,
  domain,
  accessToken,
  orgId,
  logDomain,
}: {
  apiKey: string;
  domain: string;
  accessToken: string;
  orgId?: number | null;
  logDomain?: string;
}): Promise<boolean> => {
  const url = `${process.env.API_URL}/shopify/token`;
  const authHeader = getAuthHeader(apiKey);
  const requestBody = { domain, accessToken }
  const options = {
    method: "POST",
    headers: {
      "content-type": "application/json",
      Authorization: authHeader,
    },
    body: JSON.stringify(requestBody),
  };
  try {
    await fetchWithErrorHandling(url, options);
    return true;
  } catch (error: any) {
    console.error("Error sending access token:", error);
    await sendLogEvent({
      orgId,
      errorMessage: `Access token not sent: ${error.message}`,
      data: {
        domain: logDomain || domain,
        requestBody,
        responseBody: error,
        statusCode: error?.status ?? 500
      },
      message: EVENT_MESSAGES.CUSTOM_LOG_SEND_ACCESS_TOKEN_ERROR,
      logLevel: 'ERROR'
    })
    return false;
  }
}
