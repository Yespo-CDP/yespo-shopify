import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";

let fetchError: Error | null = null;
const requests: { url: string; options: RequestInit }[] = [];
const sendLogEvent = mock.fn<
  (event: Record<string, unknown>) => Promise<void>
>(async () => {});

mock.module("../../../app/utils/fetchWithErrorHandling", {
  namedExports: {
    fetchWithErrorHandling: async (url: string, options: RequestInit) => {
      requests.push({ url, options });
      if (fetchError) throw fetchError;
      return { responseData: {}, status: 200 };
    },
  },
});
mock.module("../../../app/api/send-log-event", {
  namedExports: { sendLogEvent },
});

const { sendAccessToken } = await import(
  "../../../app/api/send-access-token.server"
);

const run = () =>
  sendAccessToken({
    apiKey: "key",
    domain: "demo.myshopify.com",
    accessToken: "shpat_secret",
  });

mock.method(console, "error", () => {});

beforeEach(() => {
  fetchError = null;
  requests.length = 0;
  sendLogEvent.mock.resetCalls();
});

test("an accepted token: true, one request with the domain and the token", async () => {
  assert.equal(await run(), true);

  assert.equal(requests.length, 1);
  assert.match(requests[0].url, /\/shopify\/token$/);
  assert.equal(requests[0].options.method, "POST");
  assert.deepEqual(JSON.parse(requests[0].options.body as string), {
    domain: "demo.myshopify.com",
    accessToken: "shpat_secret",
  });
  assert.equal(sendLogEvent.mock.callCount(), 0);
});

test("a failed request: false, the error is logged and not thrown", async () => {
  fetchError = Object.assign(new Error("HTTP 503"), { status: 503 });

  assert.equal(await run(), false);

  assert.equal(sendLogEvent.mock.callCount(), 1);
  const event = sendLogEvent.mock.calls[0].arguments[0];
  assert.equal(event.logLevel, "ERROR");
  // sendLogEvent sends nothing without an orgId, so this data (it holds the token) stays local.
  assert.equal(event.orgId, undefined);
});
