import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";
import { SYNC_MIN_REQUEST_INTERVAL_MS } from "../../../../app/config/constants";
import { format } from "node:util";

const orders = [1, 2, 3].map((id) => ({
  id: `gid://shopify/Order/${id}`,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-02T00:00:00Z",
}));

const CLIENT = { client: true };
// The paced client is a separate marker: the services must get it, not CLIENT.
const PACED = { paced: true };
const withRequestPacing = mock.fn<(client: unknown, options: unknown) => unknown>(
  () => PACED,
);
// Clients the Shopify services received.
const shopifyClients: unknown[] = [];
const createOrUpdateOrderSync = mock.fn(async (_data: unknown) => ({}));
let createOrders = mock.fn(async (_args: unknown): Promise<unknown> => ({}));

mock.module("../../../../app/repositories/repositories.server", {
  namedExports: {
    shopRepository: {
      getShop: async () => ({ domain: "demo.com", isOrderSyncEnabled: true }),
    },
    orderSyncRepository: {
      getOrderSyncByOrderIds: async () => [],
      createOrUpdateOrderSync,
    },
    orderSyncLogRepository: { createOrUpdateOrderSyncLog: async () => ({}) },
  },
});
mock.module("../../../../app/api/create-orders", {
  namedExports: { createOrders: (args: unknown) => createOrders(args) },
});
mock.module("../../../../app/worker/services/create-client", {
  namedExports: { createClient: () => CLIENT },
});
mock.module("../../../../app/worker/services/shopify-request-pacing", {
  namedExports: { withRequestPacing },
});
mock.module("../../../../app/worker/services/get-orders", {
  namedExports: {
    getOrders: async ({ client }: { client: unknown }) => {
      shopifyClients.push(client);
      return { orders, cursor: null };
    },
  },
});
mock.module("../../../../app/worker/services/get-orders-count", {
  namedExports: {
    getOrdersCount: async ({ client }: { client: unknown }) => {
      shopifyClients.push(client);
      return orders.length;
    },
  },
});
mock.module("../../../../app/worker/services/create-order-payload", {
  namedExports: {
    createOrderPayload: (order: { id: string }) => ({
      externalOrderId: order.id.split("/").pop(),
    }),
  },
});
mock.module("../../../../app/api/send-log-event", {
  namedExports: { sendLogEvent: async () => {} },
});

const { orderSyncHandler } = await import(
  "../../../../app/worker/handlers/order-sync-handler"
);

const markedIds = () =>
  createOrUpdateOrderSync.mock.calls.map(
    (call) => (call.arguments[0] as { orderId: string }).orderId,
  );

beforeEach(() => {
  createOrUpdateOrderSync.mock.resetCalls();
});

test("rejected order gets no sync marker", async () => {
  createOrders = mock.fn(async () => ({
    failedOrders: [{ order: { externalOrderId: "2" }, error: "x" }],
  }));

  await orderSyncHandler("demo.myshopify.com", "token", "key", 1);

  assert.deepEqual(markedIds(), ["gid://shopify/Order/1", "gid://shopify/Order/3"]);
});

test("no sync marker when Yespo request throws", async () => {
  createOrders = mock.fn(async () => {
    throw new Error("502");
  });

  await orderSyncHandler("demo.myshopify.com", "token", "key", 1);

  assert.equal(createOrders.mock.callCount(), 1);
  assert.equal(createOrUpdateOrderSync.mock.callCount(), 0);
});

test("Yespo response body is not printed when the request throws", async (t) => {
  const consoleError = t.mock.method(console, "error", () => {});
  createOrders = mock.fn(async () => {
    throw Object.assign(new Error("HTTP 400: Bad Request"), {
      status: 400,
      responseData: { email: "a@b.c" },
    });
  });

  await orderSyncHandler("demo.myshopify.com", "token", "key", 1);

  const printed = consoleError.mock.calls
    .map((call) => format(...call.arguments))
    .join("\n");
  assert.match(printed, /Error orders sync in chunk.*HTTP 400: Bad Request/);
  assert.doesNotMatch(printed, /a@b\.c/);
});

test("the order sync paces its Shopify client with SYNC_MIN_REQUEST_INTERVAL_MS", async () => {
  withRequestPacing.mock.resetCalls();
  shopifyClients.length = 0;

  await orderSyncHandler("demo.myshopify.com", "token", "key", 1);

  assert.deepEqual(
    withRequestPacing.mock.calls.map((call) => call.arguments),
    [[CLIENT, { minIntervalMs: SYNC_MIN_REQUEST_INTERVAL_MS }]],
  );
  assert.ok(shopifyClients.length > 0);
  assert.ok(shopifyClients.every((client) => client === PACED));
});
