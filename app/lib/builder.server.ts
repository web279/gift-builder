/* eslint-disable @typescript-eslint/no-explicit-any */
// Admin GraphQL operations for gift builders.
// Source of truth: app-owned metaobject "$app:gift_box_builder".
// Storefront mirror: app-data metafields on the AppInstallation (read by the theme block via
// `app.metafields.gift_builder.*`). App-owned metaobjects are not reliably readable from
// theme app extension Liquid, app-data metafields are.
import type { AdminApiContext } from "@shopify/shopify-app-react-router/server";
import {
  APP_METAFIELD_NAMESPACE,
  METAOBJECT_TYPE,
  builderMetafieldKey,
  normalizeBuilder,
  toStorefrontPayload,
  type BuilderRecord,
} from "./builder";

type Admin = AdminApiContext;

async function gql<T = any>(
  admin: Admin,
  query: string,
  variables?: Record<string, unknown>,
): Promise<T> {
  const res = await admin.graphql(query, { variables });
  const json: any = await res.json();
  if (json.errors?.length) {
    throw new Error(json.errors.map((e: any) => e.message).join("; "));
  }
  return json.data as T;
}

const BUILDER_FIELDS = `#graphql
  fragment GiftBuilderFields on Metaobject {
    id
    handle
    updatedAt
    title: field(key: "title") { value }
    status: field(key: "status") { value }
    config: field(key: "config") { value }
    style: field(key: "style") { value }
  }
`;

/**
 * Self-heal for the app-owned definition declared in shopify.app.toml.
 * `shopify app dev clean` (or a flaky dev resync) can leave the shop without the
 * definition. If it's missing we create it with the same type/fields; Shopify adopts an
 * existing definition into TOML management when the type matches.
 */
const definitionChecked = new Set<string>();

export async function ensureDefinition(admin: Admin, shop: string) {
  if (definitionChecked.has(shop)) return;
  const data = await gql(
    admin,
    `#graphql
    query GiftBuilderDefinition($type: String!) {
      metaobjectDefinitionByType(type: $type) { id }
    }`,
    { type: METAOBJECT_TYPE },
  );
  if (!data.metaobjectDefinitionByType) {
    const created = await gql(
      admin,
      `#graphql
      mutation GiftBuilderCreateDefinition($definition: MetaobjectDefinitionCreateInput!) {
        metaobjectDefinitionCreate(definition: $definition) {
          metaobjectDefinition { id }
          userErrors { field message code }
        }
      }`,
      {
        definition: {
          type: METAOBJECT_TYPE,
          name: "Gift Builder",
          description:
            "Step-by-step gift box builder configuration (managed by the Gift Box Builder app)",
          displayNameKey: "title",
          access: { admin: "MERCHANT_READ", storefront: "PUBLIC_READ" },
          fieldDefinitions: [
            { key: "title", name: "Title", type: "single_line_text_field", required: true },
            {
              key: "status",
              name: "Status",
              type: "single_line_text_field",
              validations: [{ name: "choices", value: JSON.stringify(["active", "draft"]) }],
            },
            { key: "config", name: "Configuration (steps, container, texts)", type: "json" },
            { key: "style", name: "Style (colors and sizes)", type: "json" },
          ],
        },
      },
    );
    const errors = created.metaobjectDefinitionCreate.userErrors;
    // TAKEN = it was created in the meantime (e.g. by the CLI sync) – that's fine.
    if (errors.length && !errors.every((e: any) => e.code === "TAKEN")) {
      throw new Error(
        "Could not create the Gift Builder metaobject definition: " +
          errors.map((e: any) => e.message).join("; "),
      );
    }
  }
  definitionChecked.add(shop);
}

/** Reset the cache (e.g. after an error suggesting the definition disappeared). */
export function forgetDefinition(shop: string) {
  definitionChecked.delete(shop);
}

function parseJson(value: string | null | undefined) {
  if (!value) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function fromNode(node: any): BuilderRecord {
  return normalizeBuilder({
    id: node.id,
    handle: node.handle,
    updatedAt: node.updatedAt,
    title: node.title?.value ?? "",
    status: node.status?.value === "active" ? "active" : "draft",
    config: parseJson(node.config?.value),
    style: parseJson(node.style?.value),
  });
}

export async function listBuilders(admin: Admin): Promise<BuilderRecord[]> {
  const data = await gql(
    admin,
    `#graphql
    ${BUILDER_FIELDS}
    query GiftBuilders($type: String!) {
      metaobjects(type: $type, first: 100, sortKey: "updated_at", reverse: true) {
        nodes { ...GiftBuilderFields }
      }
    }`,
    { type: METAOBJECT_TYPE },
  );
  return data.metaobjects.nodes.map(fromNode);
}

export async function getBuilder(
  admin: Admin,
  id: string,
): Promise<BuilderRecord | null> {
  const data = await gql(
    admin,
    `#graphql
    ${BUILDER_FIELDS}
    query GiftBuilder($id: ID!) {
      metaobject(id: $id) { ...GiftBuilderFields }
    }`,
    { id },
  );
  return data.metaobject ? fromNode(data.metaobject) : null;
}

export async function saveBuilder(
  admin: Admin,
  builder: BuilderRecord,
): Promise<{ builder?: BuilderRecord; errors: string[] }> {
  const fields = [
    { key: "title", value: builder.title },
    { key: "status", value: builder.status },
    { key: "config", value: JSON.stringify(builder.config) },
    { key: "style", value: JSON.stringify(builder.style) },
  ];

  const data = await gql(
    admin,
    `#graphql
    ${BUILDER_FIELDS}
    mutation UpsertGiftBuilder($handle: MetaobjectHandleInput!, $metaobject: MetaobjectUpsertInput!) {
      metaobjectUpsert(handle: $handle, metaobject: $metaobject) {
        metaobject { ...GiftBuilderFields }
        userErrors { field message code }
      }
    }`,
    {
      handle: { type: METAOBJECT_TYPE, handle: builder.handle },
      metaobject: { fields },
    },
  );

  const errors: string[] = data.metaobjectUpsert.userErrors.map(
    (e: any) => e.message,
  );
  if (errors.length) return { errors };

  const saved = fromNode(data.metaobjectUpsert.metaobject);
  await publishBuilder(admin, saved);
  return { builder: saved, errors: [] };
}

export async function deleteBuilder(admin: Admin, builder: BuilderRecord) {
  if (builder.id) {
    await gql(
      admin,
      `#graphql
      mutation DeleteGiftBuilder($id: ID!) {
        metaobjectDelete(id: $id) { deletedId userErrors { message } }
      }`,
      { id: builder.id },
    );
  }
  const installationId = await getInstallationId(admin);
  await gql(
    admin,
    `#graphql
    mutation DeleteGiftBuilderMirror($metafields: [MetafieldIdentifierInput!]!) {
      metafieldsDelete(metafields: $metafields) { userErrors { message } }
    }`,
    {
      metafields: [
        {
          ownerId: installationId,
          namespace: APP_METAFIELD_NAMESPACE,
          key: builderMetafieldKey(builder.handle),
        },
      ],
    },
  );
  await writeIndex(admin, installationId);
}

async function getInstallationId(admin: Admin): Promise<string> {
  const data = await gql(
    admin,
    `#graphql
    query GiftBuilderInstallation { currentAppInstallation { id } }`,
  );
  return data.currentAppInstallation.id;
}

async function writeIndex(admin: Admin, installationId: string) {
  const builders = await listBuilders(admin);
  await setAppMetafields(admin, installationId, [
    {
      key: "index",
      type: "json",
      value: JSON.stringify(
        builders
          .filter((b) => b.status === "active")
          .map((b) => ({ handle: b.handle, key: builderMetafieldKey(b.handle) })),
      ),
    },
  ]);
}

async function setAppMetafields(
  admin: Admin,
  ownerId: string,
  items: { key: string; type: string; value: string }[],
) {
  const data = await gql(
    admin,
    `#graphql
    mutation GiftBuilderSetAppMetafields($metafields: [MetafieldsSetInput!]!) {
      metafieldsSet(metafields: $metafields) { userErrors { field message } }
    }`,
    {
      metafields: items.map((i) => ({
        ownerId,
        namespace: APP_METAFIELD_NAMESPACE,
        ...i,
      })),
    },
  );
  const errs = data.metafieldsSet.userErrors;
  if (errs.length) throw new Error(errs.map((e: any) => e.message).join("; "));
}

/** Mirror one builder into an app-data metafield read by the theme block. */
export async function publishBuilder(admin: Admin, builder: BuilderRecord) {
  const installationId = await getInstallationId(admin);
  await setAppMetafields(admin, installationId, [
    {
      key: builderMetafieldKey(builder.handle),
      type: "json",
      value: JSON.stringify(toStorefrontPayload(builder)),
    },
  ]);
  await writeIndex(admin, installationId);
}

/** Validates tag / collection sources so the merchant sees how many products match. */
export async function countProductsForTags(
  admin: Admin,
  tags: string[],
): Promise<number> {
  if (!tags.length) return 0;
  const query = tags
    .map((t) => `tag:"${t.replace(/"/g, '\\"')}"`)
    .join(" OR ");
  const data = await gql(
    admin,
    `#graphql
    query GiftBuilderTagCount($query: String!) {
      productsCount(query: $query, limit: 1000) { count }
    }`,
    { query: `(${query}) AND status:active` },
  );
  return data.productsCount.count;
}
