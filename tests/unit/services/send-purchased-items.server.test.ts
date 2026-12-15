import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";
import type { Shop } from "../../../app/@types/shop";
import type { PurchasedItemsEvent } from "../../../app/@types/purchasedItems";

let eventData: unknown = null;
let eventResult: () => Promise<boolean> = async () => true;

const sendPurchasedItemsEvent = mock.fn(async (_args: unknown) => eventResult());

mock.module("../../../app/repositories/repositories.server", {
  namedExports: { eventDataRepository: { getEventData: async () => eventData } },
});
mock.module("../../../app/api/send-purchased-items-event", {
  namedExports: { sendPurchasedItemsEvent },
});

const productsOf = () =>
  (sendPurchasedItemsEvent.mock.calls[0].arguments[0] as {
    purchasedItemsData: PurchasedItemsEvent;
  }).purchasedItemsData.PurchasedItems.Products;

const { sendPurchasedItemsService } = await import(
  "../../../app/services/send-purchased-items.server"
);

const shop = { id: 1, apiKey: "key", siteId: "site", domain: "demo.com", orgId: 5 } as unknown as Shop;
const payload = {
  id: 10,
  cart_token: "cart-1",
  note_attributes: [],
  customer: null,
  currency: "USD",
  line_items: [{ variant_id: 2, price: "5.00", quantity: 1 }],
};

beforeEach(() => {
  eventData = { sc: "sc-1", marketId: null };
  eventResult = async () => true;
  sendPurchasedItemsEvent.mock.resetCalls();
});

test("returns false without a cart token", async () => {
  assert.equal(await sendPurchasedItemsService({ ...payload, cart_token: null }, shop), false);
  assert.equal(sendPurchasedItemsEvent.mock.callCount(), 0);
});

test("returns false without event data for the cart", async () => {
  eventData = null;

  assert.equal(await sendPurchasedItemsService(payload, shop), false);
  assert.equal(sendPurchasedItemsEvent.mock.callCount(), 0);
});

test("returns false when sending the event throws", async () => {
  eventResult = async () => {
    throw new Error("boom");
  };

  assert.equal(await sendPurchasedItemsService(payload, shop), false);
});

test("returns false when the event was not accepted", async () => {
  eventResult = async () => false;

  assert.equal(await sendPurchasedItemsService(payload, shop), false);
});

test("returns true after the event is sent", async () => {
  assert.equal(await sendPurchasedItemsService(payload, shop), true);
  assert.equal(sendPurchasedItemsEvent.mock.callCount(), 1);
});

test("uses the line item id as productKey for items without a variant", async () => {
  const lineItems = [
    { id: 1, variant_id: 11, price: "5.00", quantity: 1 },
    { id: 2, variant_id: null, price: "2.00", quantity: 1 },
  ];

  assert.equal(await sendPurchasedItemsService({ ...payload, line_items: lineItems }, shop), true);
  assert.equal(sendPurchasedItemsEvent.mock.callCount(), 1);
  const { purchasedItemsData } = sendPurchasedItemsEvent.mock.calls[0].arguments[0] as any;
  assert.deepEqual(
    purchasedItemsData.PurchasedItems.Products.map((p: any) => p.productKey),
    ["11", "2"],
  );
  assert.deepEqual(
    productsOf().map((product) => product.unit_price),
    ["5.00", "2.00"],
  );
});

test("sends the unit price after discount allocations in the presentment currency", async () => {
  const lineItem = {
    id: 1,
    variant_id: 11,
    quantity: 2,
    price: "100.00",
    price_set: {
      shop_money: { amount: "100.00", currency_code: "USD" },
      presentment_money: { amount: "90.00", currency_code: "EUR" },
    },
    discount_allocations: [
      {
        amount: "30.00",
        amount_set: {
          shop_money: { amount: "30.00", currency_code: "USD" },
          presentment_money: { amount: "27.00", currency_code: "EUR" },
        },
      },
    ],
  };

  assert.equal(
    await sendPurchasedItemsService(
      { ...payload, presentment_currency: "EUR", line_items: [lineItem] },
      shop,
    ),
    true,
  );
  const [product] = productsOf();
  assert.equal(product.unit_price, "76.50");
  assert.equal(product.price_currency_code, "EUR");
  assert.equal(product.quantity, 2);
});

test("a line without presentment money gets the shop currency code", async () => {
  assert.equal(
    await sendPurchasedItemsService({ ...payload, presentment_currency: "EUR" }, shop),
    true,
  );
  const [product] = productsOf();
  assert.equal(product.unit_price, "5.00");
  assert.equal(product.price_currency_code, "USD");
});
