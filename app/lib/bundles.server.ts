/* eslint-disable @typescript-eslint/no-explicit-any */
// Fixed-price bundles built from a customer selection (theme "fixed-bundle" section).
//
// A bundle is a Shopify product (e.g. "Premium Gift Bundle") with:
//   - metafield gift_bundle.slots  (list.product_reference): one product per slot.
//     The customer can pick that product or any of its siblings (custom.sibling_products).
//   - metafield gift_bundle.config (json): price, option name, per-slot quantity, siblings key.
//
// Every distinct selection becomes one variant of the bundle product, turned into a native
// Shopify bundle (components = the selected variants). Shopify then handles component
// inventory, checkout display and order line breakdown. Variants are reused for repeated
// selections through the BundleCombo table.
import { createHash } from "node:crypto";
import type { AdminApiContext } from "@shopify/shopify-app-react-router/server";
import prisma from "../db.server";

type Admin = AdminApiContext;

export const BUNDLE_NAMESPACE = "gift_bundle";
export const DEFAULT_SIBLINGS_METAFIELD = "custom.sibling_products";
export const DEFAULT_OPTION_NAME = "Bundle";
export const BASE_OPTION_VALUE = "Base";
// Shopify allows 2048 variants per product; keep some headroom.
const MAX_COMBO_VARIANTS = 2000;

export interface BundleSlotConfig {
  quantity?: number;
  // Optional whitelist of variant ids (gid) allowed for this slot. Empty = any variant.
  allowedVariantIds?: string[];
}

export interface BundleConfig {
  status?: "active" | "draft";
  price?: string; // fixed bundle price, e.g. "336.00"
  optionName?: string; // product option that holds the combo label
  siblingsMetafield?: string; // "namespace.key" of the sibling products list
  slots?: BundleSlotConfig[];
}

export interface SelectionItem {
  slot: number; // index in gift_bundle.slots
  variantId: string; // numeric id or gid
}

export class BundleError extends Error {
  constructor(
    message: string,
    public code: string,
    public status = 400,
  ) {
    super(message);
  }
}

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

function throwUserErrors(errors: any[] | undefined, context: string) {
  if (errors?.length) {
    throw new Error(`${context}: ${errors.map((e) => e.message).join("; ")}`);
  }
}

export function toGid(type: "Product" | "ProductVariant", id: string | number): string {
  const value = String(id);
  return value.startsWith("gid://") ? value : `gid://shopify/${type}/${value}`;
}

export function toNumericId(gid: string): string {
  return gid.split("/").pop() || gid;
}

function splitKey(fullKey: string) {
  const [namespace, ...rest] = fullKey.split(".");
  return { namespace, key: rest.join(".") };
}

// ---------------------------------------------------------------------------
// Read bundle definition
// ---------------------------------------------------------------------------

interface SlotProduct {
  id: string;
  status: string;
  siblingIds: string[];
}

interface BundleDefinition {
  productId: string;
  config: BundleConfig;
  price: string;
  optionName: string;
  slots: SlotProduct[];
  variantsCount: number;
  options: { id: string; name: string; optionValues: { id: string; name: string }[] }[];
}

const BUNDLE_QUERY = `#graphql
  query BundleDefinition($id: ID!, $ns: String!, $sibNs: String!, $sibKey: String!) {
    product(id: $id) {
      id
      status
      variantsCount { count }
      options { id name optionValues { id name } }
      variants(first: 1) { nodes { price } }
      config: metafield(namespace: $ns, key: "config") { value }
      slots: metafield(namespace: $ns, key: "slots") {
        references(first: 25) {
          nodes {
            ... on Product {
              id
              status
              siblings: metafield(namespace: $sibNs, key: $sibKey) {
                references(first: 25) { nodes { ... on Product { id } } }
              }
            }
          }
        }
      }
    }
  }
`;

async function readConfig(admin: Admin, productId: string): Promise<BundleConfig> {
  const data = await gql(
    admin,
    `#graphql
    query BundleConfig($id: ID!, $ns: String!) {
      product(id: $id) { config: metafield(namespace: $ns, key: "config") { value } }
    }`,
    { id: productId, ns: BUNDLE_NAMESPACE },
  );
  if (!data.product) throw new BundleError("Bundle not found", "not_found", 404);
  try {
    return JSON.parse(data.product.config?.value || "{}");
  } catch {
    return {};
  }
}

export async function getBundleDefinition(
  admin: Admin,
  productId: string,
): Promise<BundleDefinition> {
  // The siblings metafield key lives in the config, so read the config first.
  const config = await readConfig(admin, productId);
  const siblings = splitKey(config.siblingsMetafield || DEFAULT_SIBLINGS_METAFIELD);

  const data = await gql(admin, BUNDLE_QUERY, {
    id: productId,
    ns: BUNDLE_NAMESPACE,
    sibNs: siblings.namespace,
    sibKey: siblings.key,
  });
  const product = data.product;
  if (!product) throw new BundleError("Bundle not found", "not_found", 404);

  const slots: SlotProduct[] = (product.slots?.references?.nodes || []).map((p: any) => ({
    id: p.id,
    status: p.status,
    siblingIds: (p.siblings?.references?.nodes || []).map((s: any) => s.id).filter(Boolean),
  }));

  return {
    productId: product.id,
    config,
    price: config.price || product.variants.nodes[0]?.price || "0.00",
    optionName: config.optionName || DEFAULT_OPTION_NAME,
    slots,
    variantsCount: product.variantsCount?.count || 0,
    options: product.options || [],
  };
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

interface Component {
  variantId: string;
  quantity: number;
}

async function validateSelection(
  admin: Admin,
  bundle: BundleDefinition,
  items: SelectionItem[],
): Promise<Component[]> {
  if (bundle.config.status === "draft") {
    throw new BundleError("This bundle is not available", "draft", 409);
  }
  if (!bundle.slots.length) {
    throw new BundleError("This bundle has no products configured", "no_slots", 409);
  }
  if (!Array.isArray(items) || items.length !== bundle.slots.length) {
    throw new BundleError("Please choose an option for every product", "incomplete");
  }

  const bySlot = new Map<number, string>();
  for (const item of items) {
    const slot = Number(item?.slot);
    if (!Number.isInteger(slot) || slot < 0 || slot >= bundle.slots.length || bySlot.has(slot)) {
      throw new BundleError("Invalid selection", "invalid_slot");
    }
    bySlot.set(slot, toGid("ProductVariant", item.variantId));
  }

  const variantIds = [...bySlot.values()];
  const data = await gql(
    admin,
    `#graphql
    query SelectedVariants($ids: [ID!]!) {
      nodes(ids: $ids) {
        ... on ProductVariant {
          id
          availableForSale
          requiresComponents
          product { id status }
        }
      }
    }`,
    { ids: variantIds },
  );
  const variants = new Map<string, any>();
  for (const node of data.nodes || []) if (node?.id) variants.set(node.id, node);

  const components: Component[] = [];
  bundle.slots.forEach((slotProduct, slot) => {
    const variantId = bySlot.get(slot)!;
    const variant = variants.get(variantId);
    if (!variant) throw new BundleError("A selected product no longer exists", "missing_variant");

    // The variant must belong to the slot product or one of its siblings.
    const allowedProducts = new Set([slotProduct.id, ...slotProduct.siblingIds]);
    if (!allowedProducts.has(variant.product.id) || variant.product.status !== "ACTIVE") {
      throw new BundleError("Invalid selection", "not_allowed");
    }
    const allowedVariants = bundle.config.slots?.[slot]?.allowedVariantIds;
    if (allowedVariants?.length && !allowedVariants.includes(variantId)) {
      throw new BundleError("Invalid selection", "not_allowed");
    }
    // Nested bundles aren't supported by Shopify.
    if (variant.requiresComponents) throw new BundleError("Invalid selection", "nested_bundle");
    if (!variant.availableForSale) {
      throw new BundleError("One of the selected products is sold out", "sold_out", 409);
    }

    const quantity = Math.max(1, Math.floor(Number(bundle.config.slots?.[slot]?.quantity) || 1));
    components.push({ variantId, quantity });
  });

  return components;
}

// ---------------------------------------------------------------------------
// Combo variants
// ---------------------------------------------------------------------------

/** Stable key for a set of components (order independent, merges duplicates). */
export function comboKeyFor(components: Component[]): string {
  const merged = new Map<string, number>();
  for (const c of components) merged.set(c.variantId, (merged.get(c.variantId) || 0) + c.quantity);
  const canonical = [...merged.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, qty]) => `${toNumericId(id)}:${qty}`)
    .join("|");
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

function mergeComponents(components: Component[]): Component[] {
  const merged = new Map<string, number>();
  for (const c of components) merged.set(c.variantId, (merged.get(c.variantId) || 0) + c.quantity);
  return [...merged.entries()].map(([variantId, quantity]) => ({ variantId, quantity }));
}

/**
 * Make sure the bundle product has its combo option ("Bundle") instead of the default
 * "Title" option. The existing default variant becomes the non-purchasable "Base" variant.
 */
export async function ensureComboOption(admin: Admin, bundle: BundleDefinition) {
  if (bundle.options.some((o) => o.name === bundle.optionName)) return;

  const defaultOption = bundle.options.find((o) => o.name === "Title");
  if (!defaultOption || bundle.options.length !== 1) {
    throw new BundleError(
      `The bundle product needs a single option named "${bundle.optionName}"`,
      "bad_options",
      409,
    );
  }
  const data = await gql(
    admin,
    `#graphql
    mutation RenameBundleOption($productId: ID!, $option: OptionUpdateInput!, $values: [OptionValueUpdateInput!]) {
      productOptionUpdate(productId: $productId, option: $option, optionValuesToUpdate: $values) {
        userErrors { field message code }
      }
    }`,
    {
      productId: bundle.productId,
      option: { id: defaultOption.id, name: bundle.optionName },
      values: defaultOption.optionValues.map((v) => ({ id: v.id, name: BASE_OPTION_VALUE })),
    },
  );
  throwUserErrors(data.productOptionUpdate.userErrors, "Rename bundle option");
}

async function variantExists(admin: Admin, variantId: string): Promise<boolean> {
  const data = await gql(
    admin,
    `#graphql
    query ComboVariant($id: ID!) { node(id: $id) { ... on ProductVariant { id requiresComponents } } }`,
    { id: variantId },
  );
  return Boolean(data.node?.id && data.node.requiresComponents);
}

async function deleteVariant(admin: Admin, productId: string, variantId: string) {
  await gql(
    admin,
    `#graphql
    mutation DeleteComboVariant($productId: ID!, $ids: [ID!]!) {
      productVariantsBulkDelete(productId: $productId, variantsIds: $ids) { userErrors { message } }
    }`,
    { productId, ids: [variantId] },
  );
}

async function createComboVariant(
  admin: Admin,
  bundle: BundleDefinition,
  key: string,
  components: Component[],
): Promise<string> {
  // 1. Variant with a unique, customer-readable option value (shown in cart/checkout).
  const label = `Custom set #${key.slice(0, 8).toUpperCase()}`;
  const created = await gql(
    admin,
    `#graphql
    mutation CreateComboVariant($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
      productVariantsBulkCreate(productId: $productId, variants: $variants) {
        productVariants { id }
        userErrors { field message code }
      }
    }`,
    {
      productId: bundle.productId,
      variants: [
        {
          price: bundle.price,
          inventoryPolicy: "DENY",
          optionValues: [{ optionName: bundle.optionName, name: label }],
        },
      ],
    },
  );
  throwUserErrors(created.productVariantsBulkCreate.userErrors, "Create combo variant");
  const variantId: string = created.productVariantsBulkCreate.productVariants[0].id;

  try {
    // 2. Attach components. FIXED keeps our price instead of the components' sum.
    const related = await gql(
      admin,
      `#graphql
      mutation AttachComboComponents($input: [ProductVariantRelationshipUpdateInput!]!) {
        productVariantRelationshipBulkUpdate(input: $input) {
          userErrors { field message code }
        }
      }`,
      {
        input: [
          {
            parentProductVariantId: variantId,
            productVariantRelationshipsToCreate: components.map((c) => ({
              id: c.variantId,
              quantity: c.quantity,
            })),
            priceInput: { calculation: "FIXED", price: bundle.price },
          },
        ],
      },
    );
    throwUserErrors(related.productVariantRelationshipBulkUpdate.userErrors, "Attach components");

    // 3. Re-apply the fixed price (Shopify set the components' sum in our test) and make the
    //    variant sellable only as a bundle.
    const updated = await gql(
      admin,
      `#graphql
      mutation FinalizeComboVariant($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
        productVariantsBulkUpdate(productId: $productId, variants: $variants) {
          userErrors { field message code }
        }
      }`,
      {
        productId: bundle.productId,
        variants: [{ id: variantId, price: bundle.price, requiresComponents: true }],
      },
    );
    throwUserErrors(updated.productVariantsBulkUpdate.userErrors, "Finalize combo variant");
  } catch (error) {
    // Don't leave a half-built variant behind.
    await deleteVariant(admin, bundle.productId, variantId).catch(() => {});
    throw error;
  }

  return variantId;
}

/**
 * Validate a customer selection and return the bundle variant to add to cart,
 * reusing an existing combo variant when the same selection was made before.
 */
export async function resolveBundleVariant(
  admin: Admin,
  shop: string,
  bundleProductId: string,
  items: SelectionItem[],
): Promise<{ variantId: string; created: boolean }> {
  const productId = toGid("Product", bundleProductId);
  const bundle = await getBundleDefinition(admin, productId);
  const components = mergeComponents(await validateSelection(admin, bundle, items));
  const comboKey = comboKeyFor(components);

  const where = { shop_bundleProductId_comboKey: { shop, bundleProductId: productId, comboKey } };
  const existing = await prisma.bundleCombo.findUnique({ where });
  if (existing) {
    if (await variantExists(admin, existing.variantId)) {
      await prisma.bundleCombo.update({ where, data: { lastUsedAt: new Date() } });
      return { variantId: existing.variantId, created: false };
    }
    // Variant was deleted in Shopify: forget it and build it again.
    await prisma.bundleCombo.delete({ where });
  }

  if (bundle.variantsCount >= MAX_COMBO_VARIANTS) {
    throw new BundleError("This bundle is temporarily unavailable", "variant_limit", 503);
  }

  await ensureComboOption(admin, bundle);
  const variantId = await createComboVariant(admin, bundle, comboKey, components);

  try {
    await prisma.bundleCombo.create({
      data: {
        shop,
        bundleProductId: productId,
        comboKey,
        variantId,
        components: JSON.stringify(components),
      },
    });
  } catch (error: any) {
    // Another request created the same combo at the same time: keep theirs.
    if (error?.code === "P2002") {
      await deleteVariant(admin, productId, variantId).catch(() => {});
      const winner = await prisma.bundleCombo.findUnique({ where });
      if (winner) return { variantId: winner.variantId, created: false };
    }
    throw error;
  }

  return { variantId, created: true };
}
