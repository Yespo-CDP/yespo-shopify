import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";

const SHOP = "demo.myshopify.com";
const OTHER_SHOP = "old.myshopify.com";
const DOMAIN = "brand.example";
const API_KEY = "key";

type Row = { shopUrl: string; domain: string; shopId: string; apiKey?: string | null };

const calls: { name: string; args: unknown[] }[] = [];
let stored: Row | null = null;
let shopData: Record<string, unknown> | null = null;
let domainHolder: Row | null = null;

const record =
  <A extends unknown[], R>(name: string, result: (...args: A) => R) =>
  async (...args: A) => {
    calls.push({ name, args });
    return result(...args);
  };

mock.module("../../../app/repositories/repositories.server", {
  namedExports: {
    shopRepository: {
      getShop: async () => stored,
      getShopByDomain: record("getShopByDomain", () => domainHolder),
      updateShop: record(
        "updateShop",
        (shopUrl: string, data: Partial<Row>) => {
          if (stored && shopUrl === SHOP) stored = { ...stored, ...data };
          return stored;
        },
      ),
    },
  },
});
mock.module("../../../app/shopify/queries/get-shop.server", {
  defaultExport: record("getShop(graphql)", () => shopData),
});
mock.module("../../../app/services/afterAuth.server", {
  defaultExport: record("afterAuth", () => {
    stored = { shopUrl: SHOP, domain: DOMAIN, shopId: "gid://shopify/Shop/1" };
  }),
});
mock.module("../../../app/api/get-account-info.server", {
  namedExports: {
    getAccountInfo: record("getAccountInfo", () => ({ orgId: 5 })),
  },
});
mock.module("../../../app/shopify/mutations/delete-metafields.server", {
  defaultExport: async () => {},
});
mock.module("../../../app/api/send-log-event", {
  namedExports: { sendLogEvent: record("sendLogEvent", () => undefined) },
});

const { connectAccountService } = await import(
  "../../../app/services/connect-account.server"
);

const run = () =>
  connectAccountService({ session: { shop: SHOP }, apiKey: API_KEY, admin: {} });
const names = () => calls.map((c) => c.name);
const argsOf = (name: string) =>
  calls.filter((c) => c.name === name).map((c) => c.args);
const domainWrites = () =>
  argsOf("updateShop").filter(([, data]) => "domain" in (data as object));
const logEvent = () => argsOf("sendLogEvent")[0][0] as Record<string, unknown>;

beforeEach(() => {
  calls.length = 0;
  stored = { shopUrl: SHOP, domain: SHOP, shopId: "gid://shopify/Shop/1" };
  shopData = { myshopifyDomain: SHOP, primaryDomain: { host: DOMAIN } };
  domainHolder = null;
});

test("a stale stored domain is refreshed from Shopify before the first event", async () => {
  await run();

  assert.deepEqual(names(), [
    "getShop(graphql)",
    "getShopByDomain",
    "updateShop",
    "getAccountInfo",
    "updateShop",
    "sendLogEvent",
  ]);
  assert.deepEqual(argsOf("getShopByDomain"), [[DOMAIN]]);
  assert.deepEqual(argsOf("updateShop"), [
    [SHOP, { domain: DOMAIN }],
    [SHOP, { apiKey: API_KEY, orgId: 5, yespoTokenExpires: null }],
  ]);
  assert.deepEqual(argsOf("getAccountInfo"), [[{ apiKey: API_KEY, domain: DOMAIN }]]);
  assert.equal(logEvent().message, "ADD_API_KEY_SUCCESS");
  assert.deepEqual(logEvent().data, { domain: DOMAIN });
});

test("a domain held by another shop row is freed before it is saved", async () => {
  domainHolder = { shopUrl: OTHER_SHOP, domain: DOMAIN, shopId: "gid://shopify/Shop/2" };

  await run();

  assert.deepEqual(domainWrites(), [
    [OTHER_SHOP, { domain: OTHER_SHOP }],
    [SHOP, { domain: DOMAIN }],
  ]);
  assert.deepEqual(logEvent().data, { domain: DOMAIN });
});

test("an unchanged domain is not written again", async () => {
  stored = { shopUrl: SHOP, domain: DOMAIN, shopId: "gid://shopify/Shop/1" };

  await run();

  assert.equal(argsOf("getShopByDomain").length, 0);
  assert.deepEqual(domainWrites(), []);
  assert.deepEqual(argsOf("getAccountInfo"), [[{ apiKey: API_KEY, domain: DOMAIN }]]);
  assert.deepEqual(logEvent().data, { domain: DOMAIN });
});

test("without a domain from Shopify the stored one is used and the key is still connected", async () => {
  for (const data of [null, { myshopifyDomain: SHOP, primaryDomain: { host: "" } }]) {
    calls.length = 0;
    stored = { shopUrl: SHOP, domain: "stored.example", shopId: "gid://shopify/Shop/1" };
    shopData = data;

    await run();

    assert.equal(argsOf("getShopByDomain").length, 0);
    assert.deepEqual(domainWrites(), []);
    assert.deepEqual(argsOf("updateShop"), [
      [SHOP, { apiKey: API_KEY, orgId: 5, yespoTokenExpires: null }],
    ]);
    assert.deepEqual(argsOf("getAccountInfo"), [
      [{ apiKey: API_KEY, domain: "stored.example" }],
    ]);
    assert.equal(logEvent().message, "ADD_API_KEY_SUCCESS");
    assert.deepEqual(logEvent().data, { domain: "stored.example" });
  }
});

test("a shop row created by afterAuth is not read from Shopify a second time", async () => {
  stored = null;

  await run();

  assert.equal(argsOf("afterAuth").length, 1);
  assert.equal(argsOf("getShop(graphql)").length, 0);
  assert.equal(argsOf("getShopByDomain").length, 0);
  assert.deepEqual(argsOf("getAccountInfo"), [[{ apiKey: API_KEY, domain: DOMAIN }]]);
  assert.deepEqual(logEvent().data, { domain: DOMAIN });
});

test("the shop itself as the domain holder is not freed", async () => {
  domainHolder = { shopUrl: SHOP, domain: DOMAIN, shopId: "gid://shopify/Shop/1" };

  await run();

  assert.deepEqual(domainWrites(), [[SHOP, { domain: DOMAIN }]]);
  assert.deepEqual(argsOf("getAccountInfo"), [[{ apiKey: API_KEY, domain: DOMAIN }]]);
  assert.deepEqual(logEvent().data, { domain: DOMAIN });
});
