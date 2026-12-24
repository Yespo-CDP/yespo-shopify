import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";

const SHOP = "demo.myshopify.com";
const DOMAIN = "demo.example";
const START = Date.parse("2026-01-01T00:00:00Z");
const MINUTE = 60 * 1000;

interface ShopRow {
  id: number;
  shopUrl: string;
  domain: string | null;
  active: boolean;
  apiKey: string | null;
  orgId: number | null;
  yespoTokenExpires: Date | null;
  createdAt: Date;
  updatedAt: Date | null;
}
interface SessionRow {
  id: string;
  accessToken: string;
  refreshToken: string;
  expires?: Date;
}

let shop: ShopRow | null;
let session: SessionRow | undefined;
/** What Shopify answers to a refresh request. */
let refreshAnswer: "new" | "same" | "error";
let refreshRequests: number;
let issuedTokens: number;
let yespoAccepts: boolean;
/** Runs while the token is on its way to Yespo. */
let onSend: () => void;
/** Runs right after the refreshed session is stored. */
let onStore: () => void;
let sent: Record<string, unknown>[];
let logEvents: Record<string, unknown>[];
let consoleLines: unknown[][] = [];
const redis = new Map<string, number>();
const redisCalls: unknown[][] = [];

const minutesFromNow = (minutes: number) => new Date(Date.now() + minutes * MINUTE);
const advance = (minutes: number) => mock.timers.tick(minutes * MINUTE);

mock.module("../../../../app/config/redis", {
  namedExports: {
    redisConnection: {
      exists: async (key: string) => {
        redisCalls.push(["exists", key]);
        return (redis.get(key) ?? 0) > Date.now() ? 1 : 0;
      },
      set: async (key: string, value: string, px: string, ttl: number, nx?: string) => {
        redisCalls.push(["set", key, value, px, ttl, nx]);
        assert.equal(px, "PX");
        if (nx === "NX" && (redis.get(key) ?? 0) > Date.now()) return null;
        redis.set(key, Date.now() + ttl);
        return "OK";
      },
    },
  },
});
mock.module("../../../../app/repositories/repositories.server", {
  namedExports: {
    shopRepository: {
      getShop: async () => (shop ? { ...shop } : null),
      // As the real one: only while the row has not changed; Prisma bumps updatedAt.
      saveYespoTokenExpires: async (id: number, updatedAt: Date | null, expires: Date) => {
        if (shop?.id !== id || shop.updatedAt?.getTime() !== updatedAt?.getTime()) return;
        shop = { ...shop, yespoTokenExpires: expires, updatedAt: new Date() };
      },
    },
  },
});
mock.module("../../../../app/shopify.server", {
  namedExports: {
    sessionStorage: {
      loadSession: async () => session && { ...session },
      storeSession: async (stored: SessionRow) => {
        session = { ...stored };
        onStore();
        return true;
      },
    },
  },
});
// The SDK refreshes a token with less than 5 minutes left, and fails if it can't.
mock.module("../../../../app/services/get-offline-session.server", {
  namedExports: {
    getOfflineAccessToken: async () => {
      if (!session?.expires) return null;
      if (session.expires.getTime() - Date.now() < 5 * MINUTE) {
        refreshRequests++;
        if (refreshAnswer === "error") return null;
        session = newSession(refreshAnswer === "same" ? session.accessToken : undefined);
      }
      return session.accessToken;
    },
  },
});
mock.module("../../../../app/api/send-access-token.server", {
  namedExports: {
    sendAccessToken: async (args: Record<string, unknown>) => {
      sent.push(args);
      onSend();
      return yespoAccepts;
    },
  },
});
mock.module("../../../../app/api/send-log-event", {
  namedExports: {
    sendLogEvent: async (event: Record<string, unknown>) => {
      logEvents.push(event);
    },
  },
});
// The token manager is the real one; this is its request to Shopify.
mock.method(globalThis, "fetch", async () => {
  refreshRequests++;
  if (refreshAnswer === "error") return new Response(null, { status: 400 });
  return Response.json({
    access_token:
      refreshAnswer === "same" ? session?.accessToken : `shpat_${++issuedTokens}`,
    expires_in: 3600,
    refresh_token: `shprt_${issuedTokens}`,
    refresh_token_expires_in: 7776000,
  });
});
for (const method of ["log", "warn", "error"] as const) {
  mock.method(console, method, (...args: unknown[]) => {
    consoleLines.push(args);
  });
}

const { yespoTokenHandler } = await import(
  "../../../../app/worker/handlers/yespo-token-handler"
);

/** A pair issued now, as after a refresh or a token exchange. */
function newSession(accessToken = `shpat_${++issuedTokens}`): SessionRow {
  return {
    id: `offline_${SHOP}`,
    accessToken,
    refreshToken: `shprt_${issuedTokens}`,
    expires: minutesFromNow(60),
  };
}

const run = () => yespoTokenHandler({ shop: SHOP });
/** Runs the job every 5 minutes; returns the minutes from the start at which each result came. */
const runTicks = async (minutes: number) => {
  const results: Record<string, number[]> = {};
  for (let minute = 0; minute < minutes; minute += 5) {
    (results[await run()] ??= []).push(minute);
    advance(5);
  }
  return results;
};
const sentTokens = () => sent.map((args) => args.accessToken);
const errorEvents = () => logEvents.filter((event) => event.logLevel === "ERROR");
const pauses = () => redisCalls.filter(([, key]) => String(key).includes(":pause:"));
const update = (data: Partial<ShopRow>) => {
  shop = { ...shop!, ...data, updatedAt: new Date() };
};

beforeEach(() => {
  mock.timers.enable({ apis: ["Date"], now: START });
  issuedTokens = 0;
  session = newSession();
  shop = {
    id: 1,
    shopUrl: SHOP,
    domain: DOMAIN,
    active: true,
    apiKey: "key",
    orgId: 5,
    yespoTokenExpires: session.expires!,
    createdAt: new Date(START),
    updatedAt: new Date(START),
  };
  refreshAnswer = "new";
  refreshRequests = 0;
  yespoAccepts = true;
  onSend = () => {};
  onStore = () => {};
  sent = [];
  logEvents = [];
  consoleLines = [];
  redis.clear();
  redisCalls.length = 0;
});

afterEach(() => {
  mock.timers.reset();
  // Holds for every scenario: tokens go only to sendAccessToken, which gets no orgId
  // (with it, it would write the token to the remote log).
  assert.doesNotMatch(JSON.stringify([redisCalls, logEvents, consoleLines]), /shpat_|shprt_/);
  for (const args of sent) {
    assert.deepEqual(Object.keys(args).sort(), ["accessToken", "apiKey", "domain"]);
  }
});

for (const [label, change] of [
  ["without a row", () => (shop = null)],
  ["uninstalled", () => update({ active: false })],
  ["disconnected (empty key)", () => update({ apiKey: "" })],
  ["never connected", () => update({ apiKey: null })],
] as [string, () => void][]) {
  test(`not_connected: a shop ${label}, no refresh and nothing sent`, async () => {
    change();
    advance(50);

    assert.equal(await run(), "not_connected");
    assert.equal(refreshRequests, 0);
    assert.deepEqual(sent, []);
  });
}

for (const [label, change] of [
  ["no offline session", () => (session = undefined)],
  ["a non-expiring token", () => delete session!.expires],
] as [string, () => void][]) {
  test(`no_session: ${label}, nothing sent`, async () => {
    change();

    assert.equal(await run(), "no_session");
    assert.deepEqual(sent, []);
  });
}

test("up_to_date: a token Yespo has with 20 minutes left is neither refreshed nor sent", async () => {
  advance(40);

  assert.equal(await run(), "up_to_date");
  assert.equal(refreshRequests, 0);
  assert.deepEqual(sent, []);
});

test("sent: a fresh token Yespo does not have is sent without a refresh and its expiry is saved", async () => {
  update({ yespoTokenExpires: null });

  assert.equal(await run(), "sent");
  assert.equal(refreshRequests, 0);
  assert.deepEqual(sent, [{ apiKey: "key", domain: SHOP, accessToken: "shpat_1" }]);
  assert.deepEqual(shop!.yespoTokenExpires, session!.expires);
  assert.equal(await run(), "up_to_date");
  // Reported once, only for the run that sent the token.
  assert.deepEqual(logEvents, [
    {
      orgId: 5,
      errorMessage: "",
      data: { domain: DOMAIN, yespoTokenExpires: session!.expires },
      message: "CUSTOM_LOG_SEND_ACCESS_TOKEN_SUCCESS",
      logLevel: "INFO",
    },
  ]);
});

test("sent: with less than 20 minutes left the token is refreshed and the new one is sent", async () => {
  advance(41);

  assert.equal(await run(), "sent");
  assert.equal(refreshRequests, 1);
  assert.deepEqual(sentTokens(), ["shpat_2"]);
  assert.deepEqual(shop!.yespoTokenExpires, minutesFromNow(60));
});

test("sent: an expired token with a working refresh token is replaced and sent", async () => {
  advance(90);

  assert.equal(await run(), "sent");
  assert.deepEqual(sentTokens(), ["shpat_2"]);
});

test("a whole day without failures: Yespo always has a valid token", async () => {
  for (let minute = 0; minute < 24 * 60; minute += 5) {
    await run();
    assert.ok(shop!.yespoTokenExpires!.getTime() > Date.now() + 5 * MINUTE);
    assert.equal(sent.at(-1)?.accessToken ?? "shpat_1", session!.accessToken);
    advance(5);
  }
  assert.deepEqual(errorEvents(), []);
});

test("same_token: a token Yespo already has is not sent again, twice in a row; the next new one is sent", async () => {
  advance(45);
  refreshAnswer = "same";

  assert.equal(await run(), "same_token");
  assert.deepEqual(shop!.yespoTokenExpires, minutesFromNow(60));
  advance(45);
  assert.equal(await run(), "same_token");
  assert.deepEqual(shop!.yespoTokenExpires, minutesFromNow(60));
  assert.deepEqual(sent, []);
  assert.equal(refreshRequests, 2);
  const warning = [`[yespo-token] ${SHOP}: Shopify returned the same access token`];
  assert.deepEqual(consoleLines, [warning, warning]);

  advance(45);
  refreshAnswer = "new";
  assert.equal(await run(), "sent");
  assert.deepEqual(sentTokens(), ["shpat_2"]);
});

test("the same token, but the merchant opened the app meanwhile: the new session's token is sent", async () => {
  advance(45);
  refreshAnswer = "same";
  onStore = () => {
    session = newSession();
  };

  assert.equal(await run(), "sent");
  assert.deepEqual(sentTokens(), ["shpat_2"]);
  assert.deepEqual(shop!.yespoTokenExpires, session!.expires);
});

test("the same token after a refresh is sent when Yespo does not have it", async () => {
  update({ yespoTokenExpires: null });
  advance(45);
  refreshAnswer = "same";

  assert.equal(await run(), "sent");
  assert.deepEqual(sentTokens(), ["shpat_1"]);
  assert.deepEqual(shop!.yespoTokenExpires, minutesFromNow(60));
});

test("the refresh failed, the token is still valid: sent only if Yespo does not have it, no report", async () => {
  refreshAnswer = "error";
  advance(45);

  assert.equal(await run(), "up_to_date");
  assert.deepEqual(sent, []);

  update({ yespoTokenExpires: null });
  assert.equal(await run(), "sent");
  assert.deepEqual(sentTokens(), ["shpat_1"]);
  assert.deepEqual(errorEvents(), []);
  assert.deepEqual(pauses(), []);
});

test("refresh_failed: an expired token is not sent; tried every tick for an hour, then hourly, reported once a day", async () => {
  refreshAnswer = "error";
  const expires = session!.expires!;

  const results = await runTicks(26 * 60);

  assert.deepEqual(sent, []);
  // The token expires at minute 60; from 60 minutes later (125) one try per hour.
  assert.deepEqual(results.refresh_failed.slice(0, 16), [
    60, 65, 70, 75, 80, 85, 90, 95, 100, 105, 110, 115, 120, 125, 185, 245,
  ]);
  assert.deepEqual(Object.keys(results).sort(), ["paused", "refresh_failed", "up_to_date"]);
  assert.deepEqual(
    errorEvents(),
    Array.from({ length: 2 }, () => ({
      orgId: 5,
      errorMessage: "Access token in Yespo is not updated: Shopify did not refresh it",
      data: { domain: DOMAIN, yespoTokenExpires: expires },
      message: "CUSTOM_LOG_SEND_ACCESS_TOKEN_ERROR",
      logLevel: "ERROR",
    })),
  );
});

test("refresh_failed: a session with a blank token (invalidated by the SDK) sends nothing", async () => {
  session!.accessToken = "";
  update({ yespoTokenExpires: null });

  assert.equal(await run(), "refresh_failed");
  assert.deepEqual(sent, []);
});

test("send_failed: not reported while the old token in Yespo is valid; the refreshed token gets one try per hour", async () => {
  yespoAccepts = false;
  const oldExpires = session!.expires;

  const results = await runTicks(6 * 60);

  // Tries: every tick from the first refresh to an hour after the old token expired, then hourly.
  assert.deepEqual(results.send_failed.slice(0, 4), [45, 50, 55, 60]);
  assert.deepEqual(
    results.send_failed.filter((minute) => minute > 120),
    [125, 185, 245, 305],
  );
  assert.equal(sent.length, results.send_failed.length);
  assert.ok(sentTokens().every((token) => token !== "shpat_1"));
  assert.deepEqual(shop!.yespoTokenExpires, oldExpires);
  assert.deepEqual(
    errorEvents().map((event) => event.errorMessage),
    ["Access token in Yespo is not updated: Yespo did not accept it"],
  );

  // Yespo works again: the shop is tried once the pause ends.
  yespoAccepts = true;
  assert.deepEqual((await runTicks(30)).sent, [5]);
  assert.deepEqual(shop!.yespoTokenExpires, session!.expires);
});

test("send_failed while the old token in Yespo is valid: neither a report nor a pause", async () => {
  yespoAccepts = false;
  advance(45);

  assert.equal(await run(), "send_failed");
  assert.deepEqual(redisCalls, []);
  assert.deepEqual(errorEvents(), []);
});

/** Yespo has had no valid token for over an hour and the last try failed. */
const pauseShop = async () => {
  refreshAnswer = "error";
  advance(125);
  assert.equal(await run(), "refresh_failed");
  assert.equal(await run(), "paused");
};

test("paused: no request to Shopify or Yespo until the hour ends", async () => {
  await pauseShop();
  refreshAnswer = "new";
  refreshRequests = 0;

  advance(59);
  assert.equal(await run(), "paused");
  assert.equal(refreshRequests, 0);
  assert.deepEqual(sent, []);

  advance(1);
  assert.equal(await run(), "sent");
});

test("a pause does not apply to a new session (the merchant opened the app)", async () => {
  await pauseShop();

  session = newSession();

  assert.equal(await run(), "sent");
  assert.deepEqual(sentTokens(), ["shpat_2"]);
});

test("a pause does not apply to a shop connected again", async () => {
  await pauseShop();
  refreshAnswer = "new";

  update({ apiKey: "new-key", yespoTokenExpires: null });

  assert.equal(await run(), "sent");
  assert.deepEqual(sent, [{ apiKey: "new-key", domain: SHOP, accessToken: "shpat_2" }]);
});

test("the shop is read again before sending: disconnected during the refresh, nothing is sent", async () => {
  advance(45);
  const fetchMock = mock.method(globalThis, "fetch", async () => {
    update({ apiKey: "" });
    return Response.json({ access_token: "shpat_2", expires_in: 3600 });
  });

  const result = await run();
  fetchMock.mock.restore();

  assert.equal(result, "not_connected");
  assert.deepEqual(sent, []);
});

test("the key changed while the token was being sent: the expiry is not saved, the new account gets the token", async () => {
  update({ yespoTokenExpires: null });
  onSend = () => {
    advance(1);
    update({ apiKey: "new-key", yespoTokenExpires: null });
  };

  await run();
  assert.equal(shop!.yespoTokenExpires, null);

  onSend = () => {};
  assert.equal(await run(), "sent");
  assert.deepEqual(sent.at(-1), { apiKey: "new-key", domain: SHOP, accessToken: "shpat_1" });
});
