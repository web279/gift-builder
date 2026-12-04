/* eslint-disable @typescript-eslint/no-explicit-any */
// Fixed-price bundles built from slots + sibling products (theme "fixed-bundle" section).
//
// A bundle is a Shopify product (e.g. "Premium Gift Bundle") with:
//   - metafield gift_bundle.slots  (list.product_reference): one product per slot. In each slot
//     the customer picks that product or one of its siblings (custom.sibling_products), plus a size.
//   - metafield gift_bundle.config (json): fixed price, per-slot quantity / allowed variants,
//     siblings metafield key.
//
// Every possible selection is generated AHEAD OF TIME as a variant of the bundle product and
// turned into a native Shopify bundle (components = the selected variants). This is the
// documented "fixed bundle" model: Shopify handles component inventory, checkout display and
// the order breakdown. The storefront never creates anything: it computes the combo key of the
// selection and looks up the variant whose option value is `Set #<KEY>`.
//
// The combo key algorithm is shared with the theme (assets/fixed-bundle.js) and must stay
// identical in both places:
//   1. merge components by variant id (sum quantities)
//   2. sort by numeric variant id, ascending
//   3. join as "<numericId>:<qty>" with "|"
//   4. SHA-256, hex, first 8 characters, upper case
import { createHash } from "node:crypto";
import type { AdminApiContext } from "@shopify/shopify-app-react-router/server";

type Admin = AdminApiContext;

export const BUNDLE_NAMESPACE = "gift_bundle";
export const DEFAULT_SIBLINGS_METAFIELD = "custom.sibling_products";
export const BUNDLE_OPTION_NAME = "Bundle";
export const BASE_OPTION_VALUE = "Base";
export const COMBO_VALUE_PREFIX = "Set #";

// Shopify limits for bundles (same numbers the Shopify Bundles app shows).
export const SHOPIFY_LIMITS = {
  products: 30, // different products a bundle can include
  options: 3, // options per product
  variants: 2048, // variants per product (combos + the base variant)
  componentsPerVariant: 30,
};

// Batch sizes per sync request, small enough to stay well inside a serverless timeout.
const CREATE_BATCH = 25;
const DELETE_BATCH = 100;
const UPDATE_BATCH = 100;
// Variants read per product when listing slot options (cost control).
const SLOT_VARIANTS_PAGE = 50;

export interface BundleSlotConfig {
  quantity?: number;
  // Optional whitelist of variant gids allowed for this slot. Empty = any variant.
  allowedVariantIds?: string[];
  // false = only the slot product itself (its siblings are not offered). Default true.
  includeSiblings?: boolean;
}

export interface BundleConfig {
  status?: "active" | "draft";
  price?: string; // fixed bundle price, e.g. "336.00"
  // Optional compare-at price for every combination (shown as a sale), e.g. "336.00".
  compareAtPrice?: string;
  siblingsMetafield?: string; // "namespace.key" of the sibling products list
  slots?: BundleSlotConfig[];
}

export interface Component {
  variantId: string; // gid
  quantity: number;
}

export class BundleError extends Error {
  constructor(
    message: string,
    public code: string,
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

// Shopify processes bundle components asynchronously; until it finishes, product
// mutations fail with "This product is currently being modified. Please try again later."
const BUSY_PATTERN = /currently being modified/i;
// Waits between attempts (ms). Kept short so one request stays inside a serverless timeout;
// the admin UI waits and runs the batch again if the product is still busy.
const BUSY_RETRY_DELAYS = [1000, 2000, 4000];

export function isProductBusyError(error: unknown): boolean {
  return BUSY_PATTERN.test((error as Error)?.message || "");
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Run a product mutation and return `data[field]`, throwing on userErrors.
 * Retries a few times while Shopify reports the product as busy.
 */
async function mutate<T = any>(
  admin: Admin,
  query: string,
  variables: Record<string, unknown>,
  field: string,
  context: string,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      const data: any = await gql(admin, query, variables);
      throwUserErrors(data[field]?.userErrors, context);
      return data[field] as T;
    } catch (error) {
      if (!isProductBusyError(error) || attempt >= BUSY_RETRY_DELAYS.length) throw error;
      await sleep(BUSY_RETRY_DELAYS[attempt]);
    }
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

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

// ---------------------------------------------------------------------------
// Combo key (shared algorithm with the theme)
// ---------------------------------------------------------------------------

export function mergeComponents(components: Component[]): Component[] {
  const merged = new Map<string, number>();
  for (const c of components) merged.set(c.variantId, (merged.get(c.variantId) || 0) + c.quantity);
  return [...merged.entries()].map(([variantId, quantity]) => ({ variantId, quantity }));
}

export function comboKey(components: Component[]): string {
  const canonical = mergeComponents(components)
    .map((c) => ({ id: Number(toNumericId(c.variantId)), qty: c.quantity }))
    .sort((a, b) => a.id - b.id)
    .map((c) => `${c.id}:${c.qty}`)
    .join("|");
  return createHash("sha256").update(canonical).digest("hex").slice(0, 8).toUpperCase();
}

export function comboValue(components: Component[]): string {
  return `${COMBO_VALUE_PREFIX}${comboKey(components)}`;
}

// ---------------------------------------------------------------------------
// Read the bundle definition
// ---------------------------------------------------------------------------

interface SlotProduct {
  id: string;
  title: string;
  status: string;
  image: string | null;
  hasMoreVariants: boolean;
  variants: { id: string; title: string; requiresComponents: boolean }[];
}

interface Slot {
  product: SlotProduct;
  siblings: SlotProduct[]; // every sibling, offered or not (see includeSiblings)
  includeSiblings: boolean;
  quantity: number;
  allowedVariantIds: string[];
}

interface ExistingVariant {
  id: string;
  price: string;
  compareAtPrice: string | null;
  value: string; // value of the bundle option
  requiresComponents: boolean;
  availableForSale: boolean;
}

export interface BundleDefinition {
  productId: string;
  title: string;
  status: string;
  image: string | null;
  config: BundleConfig;
  price: string | null;
  compareAtPrice: string | null; // null = no compare-at price
  options: { id: string; name: string; optionValues: { id: string; name: string }[] }[];
  slots: Slot[];
  variants: ExistingVariant[];
}

const PRODUCT_VARIANTS_FIELDS = `#graphql
  fragment SlotProductFields on Product {
    id
    title
    status
    featuredMedia { preview { image { url(transform: { maxWidth: 120 }) } } }
    variants(first: ${SLOT_VARIANTS_PAGE}) {
      nodes { id title requiresComponents }
      pageInfo { hasNextPage }
    }
  }
`;

async function readProducts(admin: Admin, ids: string[]): Promise<Map<string, SlotProduct>> {
  const map = new Map<string, SlotProduct>();
  // ~15 products x 50 variants keeps each query under the 1000 cost limit.
  for (const ids15 of chunk([...new Set(ids)], 15)) {
    const data = await gql(
      admin,
      `#graphql
      ${PRODUCT_VARIANTS_FIELDS}
      query BundleSlotProducts($ids: [ID!]!) {
        nodes(ids: $ids) { ... on Product { ...SlotProductFields } }
      }`,
      { ids: ids15 },
    );
    for (const p of data.nodes || []) {
      if (!p?.id) continue;
      map.set(p.id, {
        id: p.id,
        title: p.title,
        status: p.status,
        image: p.featuredMedia?.preview?.image?.url || null,
        hasMoreVariants: Boolean(p.variants.pageInfo.hasNextPage),
        variants: p.variants.nodes.map((v: any) => ({
          id: v.id,
          title: v.title,
          requiresComponents: Boolean(v.requiresComponents),
        })),
      });
    }
  }
  return map;
}

async function readBundleVariants(admin: Admin, productId: string): Promise<ExistingVariant[]> {
  const variants: ExistingVariant[] = [];
  let after: string | null = null;
  do {
    const data: any = await gql(
      admin,
      `#graphql
      query BundleVariants($id: ID!, $after: String) {
        product(id: $id) {
          variants(first: 250, after: $after) {
            nodes {
              id
              price
              compareAtPrice
              requiresComponents
              availableForSale
              selectedOptions { name value }
            }
            pageInfo { hasNextPage endCursor }
          }
        }
      }`,
      { id: productId, after },
    );
    const page = data.product?.variants;
    if (!page) break;
    for (const v of page.nodes) {
      variants.push({
        id: v.id,
        price: v.price,
        compareAtPrice: v.compareAtPrice ?? null,
        value: v.selectedOptions?.[0]?.value || "",
        requiresComponents: Boolean(v.requiresComponents),
        availableForSale: Boolean(v.availableForSale),
      });
    }
    after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (after);
  return variants;
}

export async function getBundleDefinition(
  admin: Admin,
  productId: string,
): Promise<BundleDefinition> {
  const id = toGid("Product", productId);

  // 1. Bundle product, config and the slot product ids.
  const head = await gql(
    admin,
    `#graphql
    query BundleHead($id: ID!, $ns: String!) {
      product(id: $id) {
        id
        title
        status
        featuredMedia { preview { image { url(transform: { maxWidth: 120 }) } } }
        options { id name optionValues { id name } }
        config: metafield(namespace: $ns, key: "config") { value }
        slots: metafield(namespace: $ns, key: "slots") {
          references(first: 50) { nodes { ... on Product { id } } }
        }
      }
    }`,
    { id, ns: BUNDLE_NAMESPACE },
  );
  const product = head.product;
  if (!product) throw new BundleError("Bundle product not found", "not_found");

  let config: BundleConfig = {};
  try {
    config = JSON.parse(product.config?.value || "{}");
  } catch {
    config = {};
  }
  const slotIds: string[] = (product.slots?.references?.nodes || [])
    .map((p: any) => p?.id)
    .filter(Boolean);

  // 2. Sibling ids of every slot product.
  const sib = splitKey(config.siblingsMetafield || DEFAULT_SIBLINGS_METAFIELD);
  const siblingsBySlot = new Map<string, string[]>();
  for (const ids of chunk(slotIds, 50)) {
    const data = await gql(
      admin,
      `#graphql
      query BundleSiblings($ids: [ID!]!, $ns: String!, $key: String!) {
        nodes(ids: $ids) {
          ... on Product {
            id
            siblings: metafield(namespace: $ns, key: $key) {
              references(first: 25) { nodes { ... on Product { id } } }
            }
          }
        }
      }`,
      { ids, ns: sib.namespace, key: sib.key },
    );
    for (const n of data.nodes || []) {
      if (!n?.id) continue;
      siblingsBySlot.set(
        n.id,
        (n.siblings?.references?.nodes || []).map((s: any) => s?.id).filter(Boolean),
      );
    }
  }

  // 3. Variants of every slot product and sibling.
  const allIds = [...slotIds, ...[...siblingsBySlot.values()].flat()];
  const products = await readProducts(admin, allIds);

  const slots: Slot[] = slotIds.map((slotId, index) => {
    const slotConfig = config.slots?.[index] || {};
    return {
      product: products.get(slotId)!,
      siblings: (siblingsBySlot.get(slotId) || [])
        .filter((sid) => sid !== slotId)
        .map((sid) => products.get(sid))
        .filter(Boolean) as SlotProduct[],
      includeSiblings: slotConfig.includeSiblings !== false,
      quantity: Math.max(1, Math.floor(Number(slotConfig.quantity) || 1)),
      allowedVariantIds: slotConfig.allowedVariantIds || [],
    };
  });

  return {
    productId: product.id,
    title: product.title,
    status: product.status,
    image: product.featuredMedia?.preview?.image?.url || null,
    config,
    price: config.price || null,
    compareAtPrice: Number(config.compareAtPrice) > 0 ? Number(config.compareAtPrice).toFixed(2) : null,
    options: product.options || [],
    slots: slots.filter((s) => s.product),
    variants: await readBundleVariants(admin, product.id),
  };
}

// ---------------------------------------------------------------------------
// Analysis: combinations, limits and the plan to sync them
// ---------------------------------------------------------------------------

export interface SlotSummary {
  title: string;
  quantity: number;
  products: { title: string; status: string; variants: number; usable: boolean }[];
  choices: number; // number of variants the customer can pick in this slot
}

export interface LimitCheck {
  key: "products" | "options" | "variants" | "componentsPerVariant";
  label: string;
  used: number;
  max: number;
  ok: boolean;
}

export interface BundleAnalysis {
  productId: string;
  title: string;
  status: string;
  price: string | null;
  compareAtPrice: string | null;
  slots: SlotSummary[];
  comboCount: number;
  limits: LimitCheck[];
  errors: string[];
  warnings: string[];
  plan: {
    toCreate: number;
    toDelete: number;
    toReprice: number;
    existing: number;
  };
}

interface Plan {
  combos: Map<string, Component[]>; // value -> components
  toCreate: string[]; // combo values
  toDelete: string[]; // variant gids
  toReprice: string[]; // variant gids
}

/** Products offered in a slot: the slot product, plus its siblings when included. */
function slotProducts(slot: Slot): SlotProduct[] {
  return slot.includeSiblings ? [slot.product, ...slot.siblings] : [slot.product];
}

/** Variants the customer can choose in a slot (offered products, active only). */
function slotChoices(slot: Slot): string[] {
  const allowed = new Set(slot.allowedVariantIds);
  return slotProducts(slot)
    .filter((p) => p.status === "ACTIVE")
    .flatMap((p) => p.variants)
    .filter((v) => !allowed.size || allowed.has(v.id))
    .map((v) => v.id);
}

function analyze(def: BundleDefinition): { analysis: BundleAnalysis; plan: Plan | null } {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!def.slots.length) errors.push("The bundle has no products (gift_bundle.slots is empty).");
  if (!def.price || !(Number(def.price) > 0)) {
    errors.push("The bundle has no fixed price (gift_bundle.config.price).");
  }

  const slotSummaries: SlotSummary[] = def.slots.map((slot) => {
    const choices = slotChoices(slot);
    if (!choices.length) errors.push(`"${slot.product.title}" has no active product to choose from.`);
    for (const p of slotProducts(slot)) {
      if (p.hasMoreVariants) {
        errors.push(`"${p.title}" has more than ${SLOT_VARIANTS_PAGE} variants (not supported).`);
      }
      if (p.variants.some((v) => v.requiresComponents)) {
        errors.push(`"${p.title}" is itself a bundle; bundles can't include other bundles.`);
      }
      if (p.status !== "ACTIVE") warnings.push(`"${p.title}" is not active and is left out.`);
    }
    return {
      title: slot.product.title,
      quantity: slot.quantity,
      products: slotProducts(slot).map((p) => ({
        title: p.title,
        status: p.status,
        variants: p.variants.length,
        usable: p.status === "ACTIVE",
      })),
      choices: choices.length,
    };
  });

  const comboCount = slotSummaries.reduce((total, s) => total * Math.max(s.choices, 0), 1);
  const distinctProducts = new Set(
    def.slots.flatMap((s) => slotProducts(s)).filter((p) => p.status === "ACTIVE").map((p) => p.id),
  ).size;
  const nonBundleOptions = def.options.filter(
    (o) => o.name !== BUNDLE_OPTION_NAME && o.name !== "Title",
  ).length;

  const limits: LimitCheck[] = [
    {
      key: "products",
      label: "Bundled products",
      used: distinctProducts,
      max: SHOPIFY_LIMITS.products,
      ok: distinctProducts <= SHOPIFY_LIMITS.products,
    },
    {
      key: "options",
      label: "Options",
      used: 1 + nonBundleOptions,
      max: SHOPIFY_LIMITS.options,
      ok: nonBundleOptions === 0,
    },
    {
      key: "variants",
      label: "Variants (combinations + base)",
      used: comboCount + 1,
      max: SHOPIFY_LIMITS.variants,
      ok: comboCount + 1 <= SHOPIFY_LIMITS.variants,
    },
    {
      key: "componentsPerVariant",
      label: "Products per combination",
      used: def.slots.length,
      max: SHOPIFY_LIMITS.componentsPerVariant,
      ok: def.slots.length <= SHOPIFY_LIMITS.componentsPerVariant,
    },
  ];
  for (const l of limits) {
    if (!l.ok) errors.push(`Shopify limit exceeded: ${l.label} ${l.used}/${l.max}.`);
  }
  if (nonBundleOptions > 0) {
    errors.push(`The bundle product must only have the "${BUNDLE_OPTION_NAME}" option.`);
  }

  const base = def.variants.find((v) => !v.value.startsWith(COMBO_VALUE_PREFIX));
  if (base?.availableForSale) {
    warnings.push(
      'The base variant can be purchased on its own. Track its inventory with 0 stock so only the combinations are sold.',
    );
  }

  const analysis: BundleAnalysis = {
    productId: def.productId,
    title: def.title,
    status: def.status,
    price: def.price,
    compareAtPrice: def.compareAtPrice,
    slots: slotSummaries,
    comboCount,
    limits,
    errors,
    warnings,
    plan: { toCreate: 0, toDelete: 0, toReprice: 0, existing: 0 },
  };
  if (errors.length) return { analysis, plan: null };

  // Enumerate every combination (cartesian product of the slot choices).
  const combos = new Map<string, Component[]>();
  let partial: Component[][] = [[]];
  def.slots.forEach((slot) => {
    const next: Component[][] = [];
    for (const prefix of partial) {
      for (const variantId of slotChoices(slot)) {
        next.push([...prefix, { variantId, quantity: slot.quantity }]);
      }
    }
    partial = next;
  });
  for (const components of partial) {
    const merged = mergeComponents(components);
    const value = comboValue(merged);
    const clash = combos.get(value);
    if (clash && comboKey(clash) === comboKey(merged)) continue; // same set of components
    if (clash) {
      analysis.errors.push(`Combination key collision on ${value}. Please report this.`);
      return { analysis, plan: null };
    }
    combos.set(value, merged);
  }

  // Compare with the variants that already exist on the bundle product.
  const existing = def.variants.filter((v) => v.value.startsWith(COMBO_VALUE_PREFIX));
  const existingByValue = new Map(existing.map((v) => [v.value, v]));
  const toDelete = existing
    // Combos that no longer apply, or half-built variants without components.
    .filter((v) => !combos.has(v.value) || !v.requiresComponents)
    .map((v) => v.id);
  const deleting = new Set(toDelete);
  const toCreate = [...combos.keys()].filter((value) => {
    const v = existingByValue.get(value);
    return !v || deleting.has(v.id);
  });
  // Re-price when the price or the compare-at price differs from the bundle config.
  const outdated = (v: ExistingVariant) =>
    Number(v.price) !== Number(def.price) ||
    Number(v.compareAtPrice || 0) !== Number(def.compareAtPrice || 0);
  const toReprice = existing.filter((v) => !deleting.has(v.id) && outdated(v)).map((v) => v.id);
  // The non-purchasable base variant gets the bundle prices too, so collection cards and
  // price ranges show the fixed price (and the sale) instead of "From $0.00".
  if (base && outdated(base)) toReprice.push(base.id);

  analysis.plan = {
    toCreate: toCreate.length,
    toDelete: toDelete.length,
    toReprice: toReprice.length,
    existing: existing.length - toDelete.length,
  };
  return { analysis, plan: { combos, toCreate, toDelete, toReprice } };
}

export async function analyzeBundle(admin: Admin, productId: string): Promise<BundleAnalysis> {
  return analyze(await getBundleDefinition(admin, productId)).analysis;
}

// ---------------------------------------------------------------------------
// Sync: one batch per call (the admin calls it repeatedly until `done`)
// ---------------------------------------------------------------------------

/**
 * Make sure the bundle product uses the "Bundle" option instead of the default "Title"
 * option. The original default variant becomes the non-purchasable "Base" variant.
 */
async function ensureBundleOption(admin: Admin, def: BundleDefinition) {
  if (def.options.some((o) => o.name === BUNDLE_OPTION_NAME)) return;
  const defaultOption = def.options.find((o) => o.name === "Title");
  if (!defaultOption || def.options.length !== 1) {
    throw new BundleError(
      `The bundle product must have a single option named "${BUNDLE_OPTION_NAME}".`,
      "bad_options",
    );
  }
  await mutate(
    admin,
    `#graphql
    mutation RenameBundleOption($productId: ID!, $option: OptionUpdateInput!, $values: [OptionValueUpdateInput!]) {
      productOptionUpdate(productId: $productId, option: $option, optionValuesToUpdate: $values) {
        userErrors { field message }
      }
    }`,
    {
      productId: def.productId,
      option: { id: defaultOption.id, name: BUNDLE_OPTION_NAME },
      values: defaultOption.optionValues.map((v) => ({ id: v.id, name: BASE_OPTION_VALUE })),
    },
    "productOptionUpdate",
    "Rename bundle option",
  );
}

async function deleteVariants(admin: Admin, productId: string, ids: string[]) {
  await mutate(
    admin,
    `#graphql
    mutation DeleteComboVariants($productId: ID!, $ids: [ID!]!) {
      productVariantsBulkDelete(productId: $productId, variantsIds: $ids) {
        userErrors { field message }
      }
    }`,
    { productId, ids },
    "productVariantsBulkDelete",
    "Delete combinations",
  );
}

async function updateVariants(admin: Admin, productId: string, variants: any[]) {
  await mutate(
    admin,
    `#graphql
    mutation UpdateComboVariants($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
      productVariantsBulkUpdate(productId: $productId, variants: $variants) {
        userErrors { field message }
      }
    }`,
    { productId, variants },
    "productVariantsBulkUpdate",
    "Update combinations",
  );
}

async function createCombos(
  admin: Admin,
  def: BundleDefinition,
  values: string[],
  combos: Map<string, Component[]>,
) {
  const price = def.price!;
  const compareAtPrice = def.compareAtPrice; // null clears it

  // 1. Variants with their combo value.
  const created = await mutate(
    admin,
    `#graphql
    mutation CreateComboVariants($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
      productVariantsBulkCreate(productId: $productId, variants: $variants) {
        productVariants { id selectedOptions { name value } }
        userErrors { field message }
      }
    }`,
    {
      productId: def.productId,
      variants: values.map((value) => ({
        price,
        compareAtPrice,
        inventoryPolicy: "DENY",
        optionValues: [{ optionName: BUNDLE_OPTION_NAME, name: value }],
      })),
    },
    "productVariantsBulkCreate",
    "Create combinations",
  );
  const idByValue = new Map<string, string>(
    created.productVariants.map((v: any) => [
      v.selectedOptions?.[0]?.value,
      v.id,
    ]),
  );

  // 2. Components. FIXED keeps our price instead of the components' sum.
  // A failure here leaves variants without components; the next sync deletes and rebuilds them.
  await mutate(
    admin,
    `#graphql
    mutation AttachComboComponents($input: [ProductVariantRelationshipUpdateInput!]!) {
      productVariantRelationshipBulkUpdate(input: $input) {
        userErrors { field message }
      }
    }`,
    {
      input: values
        .filter((value) => idByValue.has(value))
        .map((value) => ({
          parentProductVariantId: idByValue.get(value),
          productVariantRelationshipsToCreate: combos
            .get(value)!
            .map((c) => ({ id: c.variantId, quantity: c.quantity })),
          priceInput: { calculation: "FIXED", price },
        })),
    },
    "productVariantRelationshipBulkUpdate",
    "Attach components",
  );

  // 3. Re-apply the fixed price (in our test Shopify kept the components' sum) and make the
  //    variants sellable only as bundles.
  await updateVariants(
    admin,
    def.productId,
    [...idByValue.values()].map((id) => ({ id, price, compareAtPrice, requiresComponents: true })),
  );
}

export interface SyncResult {
  done: boolean;
  deleted: number;
  repriced: number;
  created: number;
  remaining: { toCreate: number; toDelete: number; toReprice: number };
  // Shopify was still processing the product; nothing failed, run the batch again later.
  busy?: boolean;
}

/**
 * Run one batch of the sync: delete obsolete combos first (frees variant slots), then
 * re-price, then create missing combos. Each call re-reads the product, so it is safe to
 * retry or to stop at any time.
 */
export async function syncBundleBatch(admin: Admin, productId: string): Promise<SyncResult> {
  const def = await getBundleDefinition(admin, productId);
  const { analysis, plan } = analyze(def);
  if (!plan) throw new BundleError(analysis.errors.join(" "), "invalid_bundle");

  const result: SyncResult = {
    done: false,
    deleted: 0,
    repriced: 0,
    created: 0,
    remaining: {
      toCreate: plan.toCreate.length,
      toDelete: plan.toDelete.length,
      toReprice: plan.toReprice.length,
    },
  };

  try {
    if (plan.toDelete.length) {
      const batch = plan.toDelete.slice(0, DELETE_BATCH);
      await deleteVariants(admin, def.productId, batch);
      result.deleted = batch.length;
      result.remaining.toDelete -= batch.length;
    } else if (plan.toReprice.length) {
      const batch = plan.toReprice.slice(0, UPDATE_BATCH);
      await updateVariants(
        admin,
        def.productId,
        batch.map((id) => ({ id, price: def.price, compareAtPrice: def.compareAtPrice })),
      );
      result.repriced = batch.length;
      result.remaining.toReprice -= batch.length;
    } else if (plan.toCreate.length) {
      await ensureBundleOption(admin, def);
      const batch = plan.toCreate.slice(0, CREATE_BATCH);
      await createCombos(admin, def, batch, plan.combos);
      result.created = batch.length;
      result.remaining.toCreate -= batch.length;
    }
  } catch (error) {
    // Still busy after the retries: report it so the caller waits and runs the next batch.
    // A half-built batch (variants without components) is cleaned up by the next run.
    if (!isProductBusyError(error)) throw error;
    return { ...result, busy: true };
  }

  const r = result.remaining;
  result.done = r.toCreate + r.toDelete + r.toReprice === 0;
  return result;
}

// ---------------------------------------------------------------------------
// Bundle registry, editor data, save and remove (admin UI)
// ---------------------------------------------------------------------------

// List of bundle product ids, kept in an app-data metafield on the app installation.
const INDEX_KEY = "index";

async function getInstallation(admin: Admin): Promise<{ id: string; ids: string[] }> {
  const data = await gql(
    admin,
    `#graphql
    query BundleIndex($ns: String!, $key: String!) {
      currentAppInstallation { id metafield(namespace: $ns, key: $key) { value } }
    }`,
    { ns: BUNDLE_NAMESPACE, key: INDEX_KEY },
  );
  let ids: string[] = [];
  try {
    ids = JSON.parse(data.currentAppInstallation.metafield?.value || "[]");
  } catch {
    ids = [];
  }
  return { id: data.currentAppInstallation.id, ids: Array.isArray(ids) ? ids : [] };
}

async function writeIndex(admin: Admin, ownerId: string, ids: string[]) {
  const data = await gql(
    admin,
    `#graphql
    mutation BundleIndexSet($metafields: [MetafieldsSetInput!]!) {
      metafieldsSet(metafields: $metafields) { userErrors { field message } }
    }`,
    {
      metafields: [
        {
          ownerId,
          namespace: BUNDLE_NAMESPACE,
          key: INDEX_KEY,
          type: "json",
          value: JSON.stringify([...new Set(ids)]),
        },
      ],
    },
  );
  throwUserErrors(data.metafieldsSet.userErrors, "Save bundle list");
}

export interface BundleListItem {
  productId: string;
  numericId: string;
  title: string;
  image: string | null;
  productStatus: string;
  status: "active" | "draft";
  price: string | null;
  compareAtPrice: string | null;
  slots: number;
  combinations: number; // existing "Set #" variants
}

// Finds bundle products that are not in the index yet (e.g. created before the
// index existed or set up manually): products with component variants and a
// gift_bundle.slots metafield. Failures are ignored; the index still works.
async function discoverBundleIds(admin: Admin): Promise<string[]> {
  const found: string[] = [];
  let after: string | null = null;
  try {
    for (let page = 0; page < 10; page++) {
      const data: any = await gql(
        admin,
        `#graphql
        query DiscoverBundles($after: String, $ns: String!) {
          products(first: 250, after: $after, query: "has_variant_with_components:true") {
            nodes { id slots: metafield(namespace: $ns, key: "slots") { id } }
            pageInfo { hasNextPage endCursor }
          }
        }`,
        { after, ns: BUNDLE_NAMESPACE },
      );
      for (const p of data.products.nodes) if (p.slots?.id) found.push(p.id);
      if (!data.products.pageInfo.hasNextPage) break;
      after = data.products.pageInfo.endCursor;
    }
  } catch (e) {
    console.warn("[bundles] discovery failed", e);
  }
  return found;
}

export async function listBundles(admin: Admin): Promise<BundleListItem[]> {
  const installation = await getInstallation(admin);
  const discovered = await discoverBundleIds(admin);
  const ids = [...new Set([...installation.ids, ...discovered])];
  // Self-heal: persist bundles found by discovery into the index.
  if (ids.length !== installation.ids.length) {
    await writeIndex(admin, installation.id, ids);
  }
  if (!ids.length) return [];
  const items: BundleListItem[] = [];
  for (const batch of chunk(ids, 50)) {
    const data = await gql(
      admin,
      `#graphql
      query BundleList($ids: [ID!]!, $ns: String!) {
        nodes(ids: $ids) {
          ... on Product {
            id
            title
            status
            featuredMedia { preview { image { url(transform: { maxWidth: 80 }) } } }
            variantsCount { count }
            config: metafield(namespace: $ns, key: "config") { value }
            slots: metafield(namespace: $ns, key: "slots") { value }
          }
        }
      }`,
      { ids: batch, ns: BUNDLE_NAMESPACE },
    );
    for (const p of data.nodes || []) {
      if (!p?.id || !p.slots?.value) continue;
      let config: BundleConfig = {};
      let slots: string[] = [];
      try {
        config = JSON.parse(p.config?.value || "{}");
        slots = JSON.parse(p.slots.value);
      } catch {
        /* keep defaults */
      }
      items.push({
        productId: p.id,
        numericId: toNumericId(p.id),
        title: p.title,
        image: p.featuredMedia?.preview?.image?.url || null,
        productStatus: p.status,
        status: config.status === "draft" ? "draft" : "active",
        price: config.price || null,
        compareAtPrice: Number(config.compareAtPrice) > 0 ? config.compareAtPrice! : null,
        slots: slots.length,
        combinations: Math.max((p.variantsCount?.count || 1) - 1, 0),
      });
    }
  }
  return items;
}

export interface EditorSlot {
  productId: string;
  title: string;
  image: string | null;
  quantity: number;
  allowedVariantIds: string[];
  includeSiblings: boolean;
  variants: { id: string; title: string }[];
  siblings: { id: string; title: string }[];
}

export interface BundleEditorData {
  productId: string;
  numericId: string;
  title: string;
  image: string | null;
  price: string;
  compareAtPrice: string;
  status: "active" | "draft";
  siblingsMetafield: string;
  slots: EditorSlot[];
}

export async function getBundleOverview(
  admin: Admin,
  productId: string,
): Promise<{ editor: BundleEditorData; analysis: BundleAnalysis }> {
  const def = await getBundleDefinition(admin, productId);
  const editor: BundleEditorData = {
    productId: def.productId,
    numericId: toNumericId(def.productId),
    title: def.title,
    image: def.image,
    price: def.config.price || "",
    compareAtPrice: def.compareAtPrice || "",
    status: def.config.status === "draft" ? "draft" : "active",
    siblingsMetafield: def.config.siblingsMetafield || DEFAULT_SIBLINGS_METAFIELD,
    slots: def.slots.map((slot) => ({
      productId: slot.product.id,
      title: slot.product.title,
      image: slot.product.image,
      quantity: slot.quantity,
      allowedVariantIds: slot.allowedVariantIds,
      includeSiblings: slot.includeSiblings,
      variants: slot.product.variants.map((v) => ({ id: v.id, title: v.title })),
      siblings: slot.siblings.map((s) => ({ id: s.id, title: s.title })),
    })),
  };
  return { editor, analysis: analyze(def).analysis };
}

export interface SaveBundleInput {
  productId: string;
  price: string;
  compareAtPrice?: string;
  status: "active" | "draft";
  siblingsMetafield?: string;
  slots: {
    productId: string;
    quantity: number;
    allowedVariantIds?: string[];
    includeSiblings?: boolean;
  }[];
}

export function validateBundleInput(input: SaveBundleInput): string[] {
  const errors: string[] = [];
  if (!input.productId) errors.push("Choose the bundle product.");
  if (!(Number(input.price) > 0)) errors.push("Enter the fixed bundle price.");
  if (input.compareAtPrice && Number(input.compareAtPrice) > 0) {
    if (Number(input.compareAtPrice) <= Number(input.price)) {
      errors.push("The compare-at price must be higher than the bundle price.");
    }
  }
  if (!input.slots.length) errors.push("Add at least one product to the bundle.");
  if (input.slots.length > SHOPIFY_LIMITS.componentsPerVariant) {
    errors.push(`A bundle can have up to ${SHOPIFY_LIMITS.componentsPerVariant} products.`);
  }
  if (input.slots.some((s) => s.productId === input.productId)) {
    errors.push("The bundle product can't be one of its own products.");
  }
  return errors;
}

/** Save slots + config on the bundle product and register it in the bundle list. */
export async function saveBundle(admin: Admin, input: SaveBundleInput) {
  const productId = toGid("Product", input.productId);
  const config: BundleConfig = {
    status: input.status === "draft" ? "draft" : "active",
    price: Number(input.price).toFixed(2),
    ...(Number(input.compareAtPrice) > 0
      ? { compareAtPrice: Number(input.compareAtPrice).toFixed(2) }
      : {}),
    siblingsMetafield: input.siblingsMetafield || DEFAULT_SIBLINGS_METAFIELD,
    slots: input.slots.map((s) => ({
      quantity: Math.max(1, Math.floor(Number(s.quantity) || 1)),
      allowedVariantIds: s.allowedVariantIds || [],
      includeSiblings: s.includeSiblings !== false,
    })),
  };
  const data = await gql(
    admin,
    `#graphql
    mutation BundleSave($metafields: [MetafieldsSetInput!]!) {
      metafieldsSet(metafields: $metafields) { userErrors { field message } }
    }`,
    {
      metafields: [
        {
          ownerId: productId,
          namespace: BUNDLE_NAMESPACE,
          key: "slots",
          type: "list.product_reference",
          value: JSON.stringify(input.slots.map((s) => toGid("Product", s.productId))),
        },
        {
          ownerId: productId,
          namespace: BUNDLE_NAMESPACE,
          key: "config",
          type: "json",
          value: JSON.stringify(config),
        },
      ],
    },
  );
  throwUserErrors(data.metafieldsSet.userErrors, "Save bundle");

  const installation = await getInstallation(admin);
  if (!installation.ids.includes(productId)) {
    await writeIndex(admin, installation.id, [...installation.ids, productId]);
  }
}

/**
 * Remove a bundle in batches: delete its combination variants first, then its metafields
 * and its entry in the bundle list. Call repeatedly until `done`.
 */
export async function removeBundleBatch(
  admin: Admin,
  productId: string,
): Promise<{ done: boolean; deleted: number; remaining: number; busy?: boolean }> {
  const id = toGid("Product", productId);
  const variants = await readBundleVariants(admin, id);
  const combos = variants.filter((v) => v.value.startsWith(COMBO_VALUE_PREFIX)).map((v) => v.id);
  if (combos.length) {
    const batch = combos.slice(0, DELETE_BATCH);
    try {
      await deleteVariants(admin, id, batch);
    } catch (error) {
      if (!isProductBusyError(error)) throw error;
      return { done: false, deleted: 0, remaining: combos.length, busy: true };
    }
    return { done: false, deleted: batch.length, remaining: combos.length - batch.length };
  }

  const data = await gql(
    admin,
    `#graphql
    mutation BundleRemove($metafields: [MetafieldIdentifierInput!]!) {
      metafieldsDelete(metafields: $metafields) { userErrors { field message } }
    }`,
    {
      metafields: ["slots", "config"].map((key) => ({
        ownerId: id,
        namespace: BUNDLE_NAMESPACE,
        key,
      })),
    },
  );
  throwUserErrors(data.metafieldsDelete.userErrors, "Remove bundle");

  const installation = await getInstallation(admin);
  await writeIndex(
    admin,
    installation.id,
    installation.ids.filter((x) => x !== id),
  );
  return { done: true, deleted: 0, remaining: 0 };
}
