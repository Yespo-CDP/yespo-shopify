import type { GraphQLClient } from "@shopify/graphql-client";

/**
 * Shopify Admin API rejects input arrays larger than 250, including `nodes(ids:)`.
 * @see https://shopify.dev/docs/api/usage/limits#input-limits
 */
const VARIANT_IDS_CHUNK_SIZE = 250;

const VARIANTS_EXIST_QUERY = `query variantsExist($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on ProductVariant { id }
  }
}`;

/**
 * Returns the variant GIDs Shopify no longer has: `nodes(ids:)` answers
 * `null` for them, in the order of the ids. Throws when a request fails or
 * the answer is not a list of the same length, so the caller deletes nothing.
 */
export async function getMissingVariantIds({
  client,
  variantIds,
}: {
  client: GraphQLClient;
  variantIds: string[];
}): Promise<string[]> {
  const missingIds: string[] = [];

  for (let index = 0; index < variantIds.length; index += VARIANT_IDS_CHUNK_SIZE) {
    const ids = variantIds.slice(index, index + VARIANT_IDS_CHUNK_SIZE);
    const response = await client.request(VARIANTS_EXIST_QUERY, {
      variables: { ids },
    });
    if (response.errors) {
      throw new Error(
        `Failed to check variants in Shopify: ${JSON.stringify(response.errors)}`,
      );
    }

    const nodes = (response.data as { nodes?: unknown[] } | undefined)?.nodes;
    if (!Array.isArray(nodes) || nodes.length !== ids.length) {
      throw new Error("Failed to check variants in Shopify: unexpected nodes");
    }
    ids.forEach((id, position) => {
      if (nodes[position] === null) missingIds.push(id);
    });
  }

  return missingIds;
}
