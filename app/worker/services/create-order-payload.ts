import type {
  Order,
  OrderData,
  OrderDisplayFulfillmentStatus,
} from "~/@types/order";
import { convertDateToUTC } from "~/utils/convert-date-to-utc";
import { buildOrderItemLink } from "~/services/build-order-item-link";
import { orderMarketIdCandidate } from "~/services/resolve-order-market-id";
import { presentmentMoneyAmount } from "~/services/presentment-money";

/**
 * Convert Shopify Order data to Yespo order data.
 *
 * This function maps Shopify `OrderData` fields into Yespo `Order` format.
 *
 * **Shopify Orders API (GraphQL):**  
 * https://shopify.dev/docs/api/admin-graphql/latest/queries/orders
 *
 * **Yespo Orders Bulk Insert API:**  
 * https://docs.esputnik.com/reference/ordersbulkinsert-1
 * 
 * **Field Mapping:**
 * - `order.id` → `externalOrderId`
 * - `order.customer.id` → `externalCustomerId`
 * - `order.customer.firstName` → `firstName`
 * - `order.customer.lastName` → `lastName`
 * - `order.customer.defaultEmailAddress.emailAddress` → `email`
 * - `order.customer.defaultPhoneNumber.phoneNumber` → `phone`
 * - `order.totalPriceSet.presentmentMoney.amount` → `totalCost`
 * - `order.totalDiscountsSet.presentmentMoney.amount` → `discount`
 * - `order.totalShippingPriceSet.presentmentMoney.amount` → `shipping`
 * - `order.totalTaxSet.presentmentMoney.amount` → `taxes`
 * - `order.presentmentCurrencyCode` → `currency`
 * - shipping, else billing, else customer country → `marketId`
 * - `order.createdAt` (converted to UTC) → `date`
 * - `order.displayFulfillmentStatus` (+ cancelledAt check) → `status`
 * - `order.shippingAddress` (formatted string) → `deliveryAddress`
 * - `order.lineItems.nodes[]`:
 *    - `lineItem.variant.id` → `externalItemId`
 *    - `lineItem.name` → `name`
 *    - `lineItem.quantity` → `quantity`
 *    - `lineItem.discountedUnitPriceAfterAllDiscountsSet.presentmentMoney.amount`
 *      (unit price after all discounts) → `cost`
 *    - variant storefront URL (`?variant=<id>`) → `url`
 *    - variant image, else product featured image → `imageUrl`
 *
 * @param {OrderData} order - Shopify order data.
 * @param {string} shopDomain - Storefront domain used when `onlineStoreUrl` is absent.
 * @returns {Order} Yespo order payload.
 *
 * @example
 * const orderPayload = await createOrderPayload(order);
 * console.log(orderPayload);
 */

export const createOrderPayload = (
  order: OrderData,
  shopDomain = "",
): Order => {
  const customerFirstName = order?.customer?.firstName ?? "";
  const customerLastName = order?.customer?.lastName ?? "";
  const customerEmail = order?.customer?.defaultEmailAddress?.emailAddress;
  const customerPhone = order?.customer?.defaultPhoneNumber?.phoneNumber;
  const externalOrderId = order.id?.split("/").pop() ?? "";
  const externalCustomerId = order?.customer?.id?.split("/").pop() ?? "";

  const formatAddress = (address: OrderData["shippingAddress"]) =>
    [
      address?.firstName && address?.lastName
        ? `${address?.firstName} ${address?.lastName}`
        : address?.firstName || address?.lastName,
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
    status: OrderDisplayFulfillmentStatus,
  ): Order["status"] => {
    if (order?.cancelledAt) {
      return "CANCELLED";
    }

    switch (status) {
      case "REQUEST_DECLINED":
        return "CANCELLED";
      case "IN_PROGRESS":
      case "PARTIALLY_FULFILLED":
      case "PENDING_FULFILLMENT":
        return "IN_PROGRESS";
      case "FULFILLED":
        return "DELIVERED";
      default:
        return "INITIALIZED";
    }
  };

  const marketId = orderMarketIdCandidate({
    shippingCountryCode: order.shippingAddress?.countryCodeV2,
    billingCountryCode: order.billingAddress?.countryCodeV2,
    customerCountryCode: order.customer?.defaultAddress?.countryCodeV2,
  });

  const orderPayload: Order = {
    externalCustomerId,
    externalOrderId,
    firstName: customerFirstName,
    lastName: customerLastName,
    email: customerEmail,
    phone: customerPhone,
    totalCost: presentmentMoneyAmount(order?.totalPriceSet),
    discount: presentmentMoneyAmount(order?.totalDiscountsSet),
    shipping: presentmentMoneyAmount(order?.totalShippingPriceSet),
    taxes: presentmentMoneyAmount(order?.totalTaxSet),
    currency: order.presentmentCurrencyCode || order.currencyCode,
    ...(marketId ? { marketId } : {}),
    date: convertDateToUTC(order.processedAt || order.createdAt),
    status: statusMap(order.displayFulfillmentStatus),
    deliveryAddress: formatAddress(order?.shippingAddress),
    items: order?.lineItems?.nodes?.map((lineItem) => {
      const variantId = lineItem.variant?.id?.split("/").pop() || undefined;
      const link = buildOrderItemLink({
        shopDomain,
        handle: lineItem.variant?.product?.handle,
        onlineStoreUrl: lineItem.variant?.product?.onlineStoreUrl,
        variantImageUrl: lineItem.variant?.image?.url,
        featuredImageUrl: lineItem.variant?.product?.featuredImage?.url,
        variantId,
      });
      return {
        externalItemId: variantId || (lineItem.id?.split("/").pop() ?? ""),
        name: lineItem.name,
        quantity: lineItem.quantity,
        cost: presentmentMoneyAmount(
          lineItem?.discountedUnitPriceAfterAllDiscountsSet,
        ),
        ...(link?.url ? { url: link.url } : {}),
        ...(link?.imageUrl ? { imageUrl: link.imageUrl } : {}),
      };
    }),
  };

  return orderPayload;
};
