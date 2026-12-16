import assert from "node:assert/strict";
import { test } from "node:test";
import type { GraphQLClient } from "@shopify/graphql-client";

import { withRequestPacing } from "../../../../app/worker/services/shopify-request-pacing";

const status = (
  currentlyAvailable: unknown,
  restoreRate: unknown = 100,
  maximumAvailable: unknown = 2000,
) => ({
  extensions: {
    cost: { throttleStatus: { maximumAvailable, currentlyAvailable, restoreRate } },
  },
});

/**
 * A paced client over a fake one. `responses` are returned in order (an Error
 * is thrown); every request takes `latencyMs` of the fake clock.
 */
function setup(
  responses: unknown[],
  options: { minIntervalMs?: number; reservePoints?: number; latencyMs?: number } = {},
) {
  let clock = 0;
  const events: string[] = [];
  const sleeps: number[] = [];
  const inner = {
    config: {},
    fetch: async () => new Response(),
    requestStream: async () => {
      throw new Error("not used");
    },
    request: async () => {
      events.push("request");
      clock += options.latencyMs ?? 0;
      const response = responses.shift();
      if (response instanceof Error) throw response;
      return response;
    },
  } as unknown as GraphQLClient;
  const client = withRequestPacing(inner, {
    minIntervalMs: options.minIntervalMs ?? 500,
    reservePoints: options.reservePoints,
    now: () => clock,
    sleep: async (ms) => {
      events.push(`sleep ${ms}`);
      sleeps.push(ms);
      clock += ms;
    },
  });
  return {
    client,
    events,
    sleeps,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

test("first request does not wait; the next waits the interval before it is sent", async () => {
  const { client, events } = setup([{ data: 1 }, { data: 2 }], { latencyMs: 300 });

  await client.request("q");
  await client.request("q");

  assert.deepEqual(events, ["request", "sleep 500", "request"]);
});

test("time spent since the last request counts toward the interval", async () => {
  const { client, sleeps, advance } = setup([{}, {}, {}]);

  await client.request("q");
  advance(200);
  await client.request("q");
  advance(600);
  await client.request("q");

  assert.deepEqual(sleeps, [300]);
});

test("without throttleStatus only the interval applies", async () => {
  const { client, sleeps } = setup([{ extensions: {} }, {}], { minIntervalMs: 0 });

  await client.request("q");
  await client.request("q");

  assert.deepEqual(sleeps, []);
});

test("bucket below the reserve: waits until it is restored, minus the time already passed", async () => {
  // 400 points left, 100 points/s, reserve 1000: 6 s.
  const { client, sleeps, advance } = setup([status(400), status(2000), status(400), {}], {
    minIntervalMs: 0,
  });

  await client.request("q");
  await client.request("q");
  assert.deepEqual(sleeps, [6000]);

  await client.request("q");
  advance(2000);
  await client.request("q");
  assert.deepEqual(sleeps, [6000, 4000]);
});

test("the longer of the interval and the bucket wait is used", async () => {
  const { client, sleeps } = setup([status(950), {}], { minIntervalMs: 1000 });

  await client.request("q");
  await client.request("q");

  // Bucket: (1000 - 950) / 100 = 0.5 s; interval: 1 s.
  assert.deepEqual(sleeps, [1000]);
});

test("a full enough bucket does not wait", async () => {
  const { client, sleeps } = setup([status(1500), {}], { minIntervalMs: 0 });

  await client.request("q");
  await client.request("q");

  assert.deepEqual(sleeps, []);
});

test("invalid throttleStatus is ignored and the last valid one is kept", async () => {
  for (const invalid of [
    status("x"),
    status(100, 0),
    status(100, -5),
    status(100, 100, null),
    status(undefined),
  ]) {
    const { client, sleeps } = setup([invalid, {}], { minIntervalMs: 0 });
    await client.request("q");
    await client.request("q");
    assert.deepEqual(sleeps, [], JSON.stringify(invalid));
  }

  const { client, sleeps } = setup([status(400), status("x"), {}], { minIntervalMs: 0 });
  await client.request("q");
  await client.request("q");
  await client.request("q");
  // 6 s, then 6 s again from the kept status.
  assert.deepEqual(sleeps, [6000, 6000]);
});

test("a reserve above the bucket size is cut to the bucket size", async () => {
  // Bucket of 500 points, 300 left, 50 points/s: (500 - 300) / 50 = 4 s.
  const { client, sleeps } = setup([status(300, 50, 500), {}], {
    minIntervalMs: 0,
    reservePoints: 1000,
  });

  await client.request("q");
  await client.request("q");

  assert.deepEqual(sleeps, [4000]);
});

test("responses and errors pass through unchanged; a failed request still counts for the interval", async () => {
  const response = { data: { shop: 1 }, errors: { message: "x" } };
  const failure = new Error("network");
  const { client, events } = setup([response, failure, {}]);

  assert.equal(await client.request("q"), response);
  await assert.rejects(client.request("q"), (error) => error === failure);
  await client.request("q");

  assert.deepEqual(events, ["request", "sleep 500", "request", "sleep 500", "request"]);
});

test("arguments reach the inner client", async () => {
  const calls: unknown[][] = [];
  const inner = {
    request: async (...args: unknown[]) => {
      calls.push(args);
      return {};
    },
  } as unknown as GraphQLClient;
  const client = withRequestPacing(inner, { minIntervalMs: 0 });

  await client.request("query q", { variables: { a: 1 } });

  assert.deepEqual(calls, [["query q", { variables: { a: 1 } }]]);
});
