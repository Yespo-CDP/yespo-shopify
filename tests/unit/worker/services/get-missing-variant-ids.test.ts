import assert from "node:assert/strict";
import { mock, test } from "node:test";
import type { GraphQLClient } from "@shopify/graphql-client";

const { getMissingVariantIds } = await import(
  "../../../../app/worker/services/get-missing-variant-ids"
);

const gid = (id: number) => `gid://shopify/ProductVariant/${id}`;

function fakeClient(responses: object[]) {
  const request = mock.fn(
    async (_query: string, _options?: { variables: { ids: string[] } }) =>
      responses.shift(),
  );
  return { client: { request } as unknown as GraphQLClient, request };
}

test("asks nodes(ids:) in chunks of 250 and returns the ids Shopify answers null for", async () => {
  const ids = Array.from({ length: 251 }, (_, index) => gid(index + 1));
  const { client, request } = fakeClient([
    // Variant 2 is gone; the others exist.
    { data: { nodes: ids.slice(0, 250).map((id) => (id === gid(2) ? null : { id })) } },
    { data: { nodes: [null] } },
  ]);

  const missing = await getMissingVariantIds({ client, variantIds: ids });

  assert.deepEqual(missing, [gid(2), gid(251)]);
  assert.deepEqual(
    request.mock.calls.map((call) => call.arguments[1]?.variables.ids.length),
    [250, 1],
  );
  assert.match(request.mock.calls[0].arguments[0], /nodes\(ids: \$ids\)[\s\S]*on ProductVariant/);
});

test("no ids: no request", async () => {
  const { client, request } = fakeClient([]);

  assert.deepEqual(await getMissingVariantIds({ client, variantIds: [] }), []);
  assert.equal(request.mock.callCount(), 0);
});

test("throws on response errors, even with null nodes", async () => {
  const { client } = fakeClient([
    { data: { nodes: [null] }, errors: { message: "Internal error" } },
  ]);

  await assert.rejects(
    getMissingVariantIds({ client, variantIds: [gid(1)] }),
    /Failed to check variants in Shopify/,
  );
});

test("throws when the answer has no nodes or a different number of them", async () => {
  for (const response of [{ data: {} }, { data: { nodes: [] } }, {}]) {
    const { client } = fakeClient([response]);
    await assert.rejects(
      getMissingVariantIds({ client, variantIds: [gid(1)] }),
      /unexpected nodes/,
    );
  }
});
