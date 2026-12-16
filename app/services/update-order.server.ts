import { createOrders } from "~/api/create-orders";
import { convertDateToUTC } from "~/utils/convert-date-to-utc";
import { isPermanentYespoError } from "~/utils/is-permanent-yespo-error";
import { normalizeYespoItems } from "~/utils/normalize-yespo-items";
import {
  eventDataRepository,
  orderSyncRepository,
} from "~/repositories/repositories.server";
import { getOrderItemProducts } from "~/services/get-order-item-products.server";
import {
  orderMarketIdCandidate,
  readOrderCartToken,
} from "~/services/resolve-order-market-id";
import type { Order, OrderCreatePayload } from "~/@types/order";
import {
  lineItemNetUnitPrice,
  presentmentAmount,
} from "~/services/presentment-money";

/**
 * Updates a order using the provided payload and API key.
 *
 * Nothing is sent when the stored `OrderSync.updatedAt` is newer than
 * `payload.updated_at`: a retried or late webhook must not overwrite newer data.
 * The order of an orders/create job is its oldest state and `updated_at` has
 * seconds only, so it is not sent when the stored date is the same either.
 *
 * A permanent Yespo error (4xx except 429) is logged and the order is not
 * marked as synced. Any other error is thrown so the webhook job is retried.
 *
 * **Shopify Order Webhook (REST):**
 * https://shopify.dev/docs/api/admin-rest/latest/resources/order#resource-object
 *
 * **Yespo Orders Bulk Insert API:**
 * https://docs.esputnik.com/reference/ordersbulkinsert-1
 *
 * **Field Mapping:**
 * - `payload.id` → `externalOrderId`
 * - `payload.customer.id` → `externalCustomerId`
 * - `payload.customer.first_name` → `firstName`
 * - `payload.customer.last_name` → `lastName`
 * - `payload.email` → `email`
 * - `payload.phone` → `phone`
 * - `payload.current_total_price_set.presentment_money` → `totalCost`
 * - `payload.total_discounts_set.presentment_money` → `discount`
 * - `payload.total_shipping_price_set.presentment_money` → `shipping`
 * - `payload.current_total_tax_set.presentment_money` → `taxes`
 * - `payload.presentment_currency` → `currency`
 * - visit `marketId`, else address country code → `marketId`
 * - `payload.created_at` (converted to UTC) → `date`
 * - `payload.fulfillment_status` (+ cancelled_at check) → `status`
 * - `payload.shipping_address` (formatted string) → `deliveryAddress`
 * - `payload.line_items[]`:
 *    - `lineItem.variant_id` → `externalItemId`
 *    - `lineItem.name` → `name`
 *    - `lineItem.quantity` → `quantity`
 *    - `lineItem.price_set.presentment_money` minus the sum of
 *      `lineItem.discount_allocations` divided by `quantity`
 *      (unit price after all discounts) → `cost`
 *    - variant storefront URL → `url`
 *    - variant image, else product featured image → `imageUrl`
 * - `payload.admin_graphql_api_id` → `orderId` (for db sync log)
 * - `payload.created_at` → `createdAt` (for db sync log)
 * - `payload.updated_at` → `updatedAt` (for db sync log)
 *
 * @param {OrderCreatePayload} payload - The order data payload containing order info.
 * @param {string} apiKey - The API key used for authentication with the contact service.
 * @param {string} shopId - The shop id for connect order sync log to shop.
 * @param domain
 * @param orgId
 * @param shopUrl - myshopify domain used to load variant URL and image
 * @param fromOrderCreate - the payload comes from an orders/create webhook
 * @returns {Promise<void>} A promise that resolves when the order creation completes.
 */
export const updateOrderService = async (
  payload: OrderCreatePayload,
  apiKey: string,
  shopId: number,
  domain: string,
  orgId?: number | null,
  shopUrl?: string,
  fromOrderCreate?: boolean,
) => {
  try {
    const [orderSync] = await orderSyncRepository.getOrderSyncByOrderIds(
      shopId,
      [payload.admin_graphql_api_id],
    );
    if (orderSync?.updatedAt) {
      const storedAt = orderSync.updatedAt.getTime();
      // A missing or unparsable updated_at gives NaN, so the order is sent.
      const updatedAt = Date.parse(String(payload.updated_at));
      if (fromOrderCreate ? storedAt >= updatedAt : storedAt > updatedAt) {
        console.log(
          `Order ${payload.id} not sent: newer or the same data was already synced`,
        );
        return;
      }
    }

    const formatAddress = (address: OrderCreatePayload["shipping_address"]) =>
      [
        address?.first_name && address?.last_name
          ? `${address?.first_name} ${address?.last_name}`
          : address?.first_name || address?.last_name,
        address?.address1,
        address?.address2,
        address?.city,
        address?.province,
        address?.zip,
        address?.country,
      ]
        .filter(Boolean)
        .join(", ");

    const statusMap = (
      status: OrderCreatePayload["fulfillment_status"],
    ): Order["status"] => {
      if (payload?.cancelled_at) {
        return "CANCELLED";
      }

      switch (status) {
        case "restocked":
          return "CANCELLED";
        case "partial":
          return "IN_PROGRESS";
        case "fulfilled":
          return "DELIVERED";
        default:
          return "INITIALIZED";
      }
    };

    const variantIds = (payload?.line_items ?? [])
      .map((lineItem) => lineItem.variant_id)
      .filter((variantId): variantId is number => variantId != null)
      .map(String);
    const itemLinks = await getOrderItemProducts({
      shopUrl: shopUrl || domain,
      shopDomain: domain,
      variantIds,
    }).catch((error) => {
      console.error("Failed to load order item products:", error);
      return new Map<string, { url: string; imageUrl: string }>();
    });

    const cartToken = readOrderCartToken(payload);
    const eventData = cartToken
      ? await eventDataRepository.getEventData(shopId, cartToken)
      : null;
    const marketId = orderMarketIdCandidate({
      storedMarketId: eventData?.marketId,
      shippingCountryCode: payload.shipping_address?.country_code,
      billingCountryCode: payload.billing_address?.country_code,
      customerCountryCode: payload.customer?.default_address?.country_code,
    });

    const order: Order = {
      firstName: payload?.customer?.first_name ?? "",
      lastName: payload?.customer?.last_name ?? "",
      email: payload?.email ?? "",
      phone: payload?.phone ?? "",
      externalOrderId: payload.id.toString(),
      externalCustomerId: payload?.customer?.id?.toString(),
      totalCost: presentmentAmount(
        payload?.current_total_price_set,
        payload?.current_total_price,
      ),
      discount: presentmentAmount(
        payload?.total_discounts_set,
        payload?.total_discounts,
      ),
      shipping: presentmentAmount(payload?.total_shipping_price_set, "0"),
      taxes: presentmentAmount(
        payload?.current_total_tax_set,
        payload?.current_total_tax,
      ),
      currency: payload.presentment_currency || payload.currency,
      ...(marketId ? { marketId } : {}),
      date: convertDateToUTC(payload.processed_at || payload.created_at),
      status: statusMap(payload?.fulfillment_status),
      deliveryAddress: formatAddress(payload?.shipping_address ?? {}),
      items: payload?.line_items?.map((lineItem) => {
        const variantId = lineItem.variant_id?.toString();
        const link = variantId ? itemLinks.get(variantId) : undefined;
        return {
          externalItemId: variantId || lineItem.id.toString(),
          name: lineItem.name,
          quantity: lineItem.quantity,
          cost: Number(lineItemNetUnitPrice(lineItem).amount),
          ...(link?.url ? { url: link.url } : {}),
          ...(link?.imageUrl ? { imageUrl: link.imageUrl } : {}),
        };
      }),
    };

    const response = await createOrders({
      apiKey,
      orders: [order],
      domain,
      orgId
    });

    // One order per request, so any failedOrders entry is this order.
    // Skip OrderSync so the historical import sends it again.
    if (normalizeYespoItems(response?.failedOrders).length > 0) {
      console.error(`Yespo rejected order ${order.externalOrderId}`);
      return;
    }

    await orderSyncRepository.createOrUpdateOrderSync({
      orderId: payload.admin_graphql_api_id,
      createdAt: payload.created_at,
      updatedAt: payload.updated_at,
      shop: {
        connect: {
          id: shopId,
        },
      },
    });
  } catch (error: any) {
    if (!isPermanentYespoError(error)) throw error;
    console.error(
      `Yespo rejected order ${payload.id} with HTTP ${error.status}`,
    );
  }
};
