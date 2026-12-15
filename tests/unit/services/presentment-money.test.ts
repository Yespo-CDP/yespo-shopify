import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";
import {
  lineItemNetUnitPrice,
  type RestLineItemPrice,
} from "../../../app/services/presentment-money";

const warn = mock.method(console, "warn", () => {});

beforeEach(() => {
  warn.mock.resetCalls();
});

const money = (shop: string, presentment?: string) => ({
  shop_money: { amount: shop, currency_code: "USD" },
  ...(presentment === undefined
    ? {}
    : { presentment_money: { amount: presentment, currency_code: "EUR" } }),
});

const line = (
  price: string,
  quantity: number,
  discounts: string[],
): RestLineItemPrice => ({
  id: 1,
  price,
  price_set: money(price, price),
  quantity,
  discount_allocations: discounts.map((amount) => ({
    amount,
    amount_set: money(amount, amount),
  })),
});

test("keeps the price when the line has no discounts", () => {
  const item: RestLineItemPrice = {
    price: "100.00",
    price_set: money("100.00", "90.00"),
    quantity: 2,
    discount_allocations: [],
  };

  assert.deepEqual(lineItemNetUnitPrice(item), {
    amount: "90.00",
    currencyCode: "EUR",
  });
  assert.equal(warn.mock.callCount(), 0);
});

test("divides the line discount by the quantity", () => {
  assert.equal(lineItemNetUnitPrice(line("100.00", 2, ["30.00"])).amount, "85.00");
  assert.equal(warn.mock.callCount(), 0);
});

test("uses presentment price and discounts together", () => {
  const item: RestLineItemPrice = {
    price: "100.00",
    price_set: money("100.00", "90.00"),
    quantity: 2,
    discount_allocations: [{ amount: "30.00", amount_set: money("30.00", "27.00") }],
  };

  assert.deepEqual(lineItemNetUnitPrice(item), {
    amount: "76.50",
    currencyCode: "EUR",
  });
  assert.equal(warn.mock.callCount(), 0);
});

test("sums every allocation, including an order discount code", () => {
  // discount_applications[1] of such an order: { type: "discount_code",
  // allocation_method: "across", target_type: "line_item" }.
  // A webhook line item: extra fields such as discount_application_index are ignored.
  const item = {
    ...line("100.00", 1, []),
    discount_allocations: [
      {
        amount: "10.00",
        discount_application_index: 0,
        amount_set: money("10.00", "10.00"),
      },
      {
        amount: "5.00",
        discount_application_index: 1,
        amount_set: money("5.00", "5.00"),
      },
    ],
  };

  assert.equal(lineItemNetUnitPrice(item).amount, "85.00");
  assert.equal(warn.mock.callCount(), 0);
});

test("a 100% discount gives 0", () => {
  assert.equal(lineItemNetUnitPrice(line("50.00", 2, ["100.00"])).amount, "0.00");
  assert.equal(warn.mock.callCount(), 0);
});

test("an allocation without presentment money keeps the price without discounts", () => {
  const item: RestLineItemPrice = {
    id: 7,
    price: "100.00",
    price_set: money("100.00", "90.00"),
    quantity: 2,
    discount_allocations: [{ amount: "30.00", amount_set: money("30.00") }],
  };

  assert.deepEqual(lineItemNetUnitPrice(item), {
    amount: "90.00",
    currencyCode: "EUR",
  });
  assert.equal(warn.mock.callCount(), 1);
});

test("without price_set uses the shop price, discounts and currency", () => {
  const item: RestLineItemPrice = {
    price: "10.00",
    quantity: 1,
    discount_allocations: [{ amount: "2.00" }],
  };

  assert.deepEqual(lineItemNetUnitPrice(item, { presentment: "EUR", shop: "USD" }), {
    amount: "8.00",
    currencyCode: "USD",
  });
  assert.equal(warn.mock.callCount(), 0);
});

test("without presentment money reads the shop amounts of the allocations", () => {
  const item: RestLineItemPrice = {
    price: "10.00",
    price_set: money("10.00"),
    quantity: 1,
    discount_allocations: [{ amount_set: money("2.00") }],
  };

  assert.deepEqual(lineItemNetUnitPrice(item, { presentment: "EUR" }), {
    amount: "8.00",
    currencyCode: "USD",
  });
  assert.equal(warn.mock.callCount(), 0);
});

for (const quantity of [0, -1, 1.5, Number.NaN]) {
  test(`quantity ${quantity} keeps the price without discounts`, () => {
    assert.equal(lineItemNetUnitPrice(line("100.00", quantity, ["10.00"])).amount, "100.00");
    assert.equal(warn.mock.callCount(), 1);
  });
}

for (const [name, allocation] of [
  ["an invalid amount", { amount_set: money("abc", "abc") }],
  ["an empty amount", { amount_set: money("", "") }],
  ["no amount at all", {}],
] as const) {
  test(`${name} keeps the price without discounts`, () => {
    const item = { ...line("10.00", 1, []), discount_allocations: [allocation] };

    assert.equal(lineItemNetUnitPrice(item).amount, "10.00");
    assert.equal(warn.mock.callCount(), 1);
  });
}

test("an invalid price is not used in the calculation", () => {
  const item = { ...line("10.00", 1, ["1.00"]), price_set: money("abc", "abc") };

  assert.equal(lineItemNetUnitPrice(item).amount, "abc");
  assert.equal(warn.mock.callCount(), 1);
});

test("rounds a fractional unit discount to the amount precision", () => {
  assert.equal(lineItemNetUnitPrice(line("10.00", 3, ["1.00"])).amount, "9.67");
  assert.equal(warn.mock.callCount(), 0);
});

test("rounds exactly half a minor unit up", () => {
  assert.equal(lineItemNetUnitPrice(line("10.00", 2, ["0.01"])).amount, "10.00");
});

test("keeps a currency without minor units whole", () => {
  assert.equal(lineItemNetUnitPrice(line("1000", 3, ["100"])).amount, "967");
  assert.equal(warn.mock.callCount(), 0);
});

test("has no floating point artifacts", () => {
  assert.equal(lineItemNetUnitPrice(line("0.30", 1, ["0.10", "0.10"])).amount, "0.10");
  assert.equal(warn.mock.callCount(), 0);
});
