type RestMoney = { amount?: string | null };

/**
 * Buyer-facing amount from a Shopify REST money set.
 * Falls back to the shop-currency scalar when presentment money is absent.
 */
export const presentmentAmount = (
  moneySet: { presentment_money?: RestMoney } | null | undefined,
  fallback: string | null | undefined,
): number =>
  parseFloat(moneySet?.presentment_money?.amount ?? fallback ?? "0");

type GraphMoney = { amount?: string | null };

/**
 * Buyer-facing amount from a Shopify GraphQL money bag.
 * Falls back to shop money when presentment money is absent.
 */
export const presentmentMoneyAmount = (
  moneyBag:
    | { presentmentMoney?: GraphMoney | null; shopMoney?: GraphMoney | null }
    | null
    | undefined,
): number =>
  parseFloat(
    moneyBag?.presentmentMoney?.amount ?? moneyBag?.shopMoney?.amount ?? "0",
  );

type RestMoneyWithCode = {
  amount?: string | null;
  currency_code?: string | null;
};
type RestMoneySet = {
  shop_money?: RestMoneyWithCode | null;
  presentment_money?: RestMoneyWithCode | null;
};

export type RestLineItemPrice = {
  id?: number | string;
  price?: string | null;
  price_set?: RestMoneySet | null;
  quantity?: number | null;
  discount_allocations?:
    | { amount?: string | null; amount_set?: RestMoneySet | null }[]
    | null;
};

// A Shopify money amount such as "90.00" or "1000": not "", not a number.
const isAmount = (value: unknown): value is string =>
  typeof value === "string" && /^\d+(\.\d+)?$/.test(value);
const decimals = (value: string) => value.split(".")[1]?.length ?? 0;

/**
 * Unit price of a REST / webhook line item after all its discount allocations
 * (line, automatic, order-level and code discounts allocated to the line).
 * Allocations are for the whole line, so their sum is divided by the original
 * `quantity`, not `current_quantity`.
 *
 * The price picks the currency: presentment money when the line has it,
 * otherwise shop money. Discounts are read from the same side only.
 * The result keeps the decimal places of Shopify's amounts ("90.00" → 2,
 * "1000" → 0); this assumes Shopify REST sends amounts with the currency's
 * precision. It is rounded half up, so `amount × quantity` can differ from
 * the line total by up to half a minor unit per item.
 *
 * With a bad `quantity` or a missing or invalid discount amount, the price
 * without discounts is returned in the same currency and a warning is logged.
 */
export const lineItemNetUnitPrice = (
  item: RestLineItemPrice,
  currencies: { presentment?: string | null; shop?: string | null } = {},
): { amount: string; currencyCode?: string } => {
  const presentmentPrice = item.price_set?.presentment_money?.amount;
  const usePresentment = presentmentPrice != null;
  const price = usePresentment
    ? presentmentPrice
    : (item.price_set?.shop_money?.amount ?? item.price ?? "0");
  const currencyCode =
    (usePresentment
      ? (item.price_set?.presentment_money?.currency_code ??
        currencies.presentment)
      : (item.price_set?.shop_money?.currency_code ?? currencies.shop)) ??
    undefined;

  const allocations = item.discount_allocations ?? [];
  if (allocations.length === 0) return { amount: price, currencyCode };

  const discounts = allocations.map((allocation) =>
    usePresentment
      ? allocation.amount_set?.presentment_money?.amount
      : (allocation.amount_set?.shop_money?.amount ?? allocation.amount),
  );
  const quantity = item.quantity;
  if (
    typeof quantity !== "number" ||
    !Number.isInteger(quantity) ||
    quantity <= 0 ||
    !isAmount(price) ||
    !discounts.every(isAmount)
  ) {
    console.warn(
      `Line item ${item.id}: cannot apply discounts, sending the price without them`,
    );
    return { amount: price, currencyCode };
  }

  const places = Math.max(decimals(price), ...discounts.map(decimals));
  const scale = 10 ** places;
  const toMinor = (value: string) => Math.round(Number(value) * scale);
  const discountMinor = discounts.reduce(
    (sum, discount) => sum + toMinor(discount),
    0,
  );
  const netMinor = Math.round(toMinor(price) - discountMinor / quantity);

  return { amount: (netMinor / scale).toFixed(places), currencyCode };
};
