// Shared types, defaults and validation for gift builder configurations.
// Used by both the admin UI (client) and the save action (server).

export type StepSource = "manual" | "tag" | "collection";
export type StepType = "products" | "message";
export type StepSort = "manual" | "price-asc" | "price-desc" | "title-asc";

export interface PickedProduct {
  id: string; // gid://shopify/Product/123
  title: string;
  image?: string | null;
}

export interface MessageSettings {
  showTo: boolean;
  showFrom: boolean;
  toLabel: string;
  fromLabel: string;
  messageLabel: string;
  placeholder: string;
  maxChars: number;
  required: boolean;
}

export interface StepFilter {
  label: string; // button text shown to the buyer, e.g. "Boy"
  tag: string; // product tag it filters by, e.g. "boy"
}

export interface BuilderStep {
  id: string;
  type: StepType;
  title: string;
  subtitle: string;
  // Product steps
  source: StepSource;
  products: PickedProduct[]; // manual selection
  tags: string[]; // tag source: products having ANY of these tags
  collection: { id: string; title: string } | null;
  min: number; // minimum total quantity for the step (0 = optional)
  max: number; // maximum total quantity for the step (0 = unlimited)
  allowQuantity: boolean; // show +/- stepper on product cards
  isContainer: boolean; // the item picked here becomes the parent cart line
  sort: StepSort;
  filters: StepFilter[]; // tag filter buttons shown above the products
  showAllFilter: boolean; // show an "All" button to clear the filter
  allFilterLabel: string;
  // Message steps
  message: MessageSettings;
}

export interface ParentSettings {
  // "step": the item chosen in the container step is the parent line.
  // "variant": a fixed variant (e.g. a $0 "Gift Box" product) is the parent line.
  mode: "step" | "variant";
  variant: { id: string; title: string } | null;
}

export interface BuilderTexts {
  heading: string;
  addToBox: string;
  added: string;
  selectOptions: string;
  soldOut: string;
  next: string;
  previous: string;
  addToCart: string;
  adding: string;
  boxContents: string;
  boxSummary: string;
  emptyBox: string;
  total: string;
  minLabel: string;
  maxLabel: string;
  search: string;
  noProducts: string;
  stepLabel: string;
  saleBadge: string;
  fromPrice: string;
  incompleteStep: string;
}

export interface BuilderBehavior {
  afterAdd: "cart" | "stay";
  showSearch: boolean;
  showSort: boolean;
  layout: "stack" | "sidebar";
}

export interface BuilderConfig {
  steps: BuilderStep[];
  parent: ParentSettings;
  texts: BuilderTexts;
  behavior: BuilderBehavior;
}

export interface BuilderStyle {
  primaryColor: string; // buttons, active step
  primaryTextColor: string;
  secondaryColor: string; // secondary buttons, inactive dots
  secondaryTextColor: string;
  backgroundColor: string;
  panelColor: string; // summary panel / cards background
  textColor: string;
  mutedTextColor: string;
  borderColor: string;
  saleBadgeColor: string;
  errorColor: string; // incomplete steps (dot + notice)
  borderRadius: number; // px
  buttonHeight: number; // px
  buttonFontSize: number; // px
  headingSize: number; // px
  stepTitleSize: number; // px
  productTitleSize: number; // px
  priceSize: number; // px
  columnsDesktop: number;
  columnsMobile: number;
  productTitleFont: "body" | "heading"; // theme font used for product names
  imageRatio: "square" | "portrait" | "landscape";
  imageFit: "cover" | "contain";
  maxWidth: number; // px
}

export interface BuilderRecord {
  id: string | null; // metaobject gid
  handle: string;
  title: string;
  status: "active" | "draft";
  config: BuilderConfig;
  style: BuilderStyle;
  updatedAt?: string;
}

export const METAOBJECT_TYPE = "$app:gift_box_builder";
export const APP_METAFIELD_NAMESPACE = "gift_builder";

/** Key of the app-data metafield that mirrors a builder for the storefront. */
export function builderMetafieldKey(handle: string): string {
  return ("builder_" + handle.replace(/[^a-zA-Z0-9_]/g, "_")).slice(0, 64);
}

export function slugify(value: string): string {
  return (
    value
      .toLowerCase()
      .normalize("NFD")
      .replace(/[̀-ͯ]/g, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 50) || "gift-builder"
  );
}

export function uid(): string {
  return Math.random().toString(36).slice(2, 10);
}

export const defaultMessage = (): MessageSettings => ({
  showTo: true,
  showFrom: true,
  toLabel: "To",
  fromLabel: "From",
  messageLabel: "Gift message",
  placeholder: "Write your gift message",
  maxChars: 250,
  required: false,
});

export function newStep(type: StepType = "products", index = 0): BuilderStep {
  return {
    id: uid(),
    type,
    title: type === "message" ? "Add a gift message" : `Step ${index + 1}`,
    subtitle: "",
    source: "manual",
    products: [],
    tags: [],
    collection: null,
    min: type === "message" ? 0 : 1,
    max: 0,
    allowQuantity: true,
    isContainer: false,
    sort: "manual",
    filters: [],
    showAllFilter: true,
    allFilterLabel: "All",
    message: defaultMessage(),
  };
}

export const defaultTexts = (): BuilderTexts => ({
  heading: "Build your gift box",
  addToBox: "Add to box",
  added: "Added",
  selectOptions: "Select options",
  soldOut: "Sold out",
  next: "Next",
  previous: "Previous",
  addToCart: "Add to cart",
  adding: "Adding…",
  boxContents: "Box contents",
  boxSummary: "Box summary",
  emptyBox: "Your box is empty",
  total: "Total",
  minLabel: "Min selection",
  maxLabel: "Max selection",
  search: "Search",
  noProducts: "No products found",
  stepLabel: "Step",
  saleBadge: "Sale",
  fromPrice: "From",
  incompleteStep: "Please complete",
});

export const defaultStyle = (): BuilderStyle => ({
  primaryColor: "#00a98f",
  primaryTextColor: "#ffffff",
  secondaryColor: "#f1f1f1",
  secondaryTextColor: "#1a1a1a",
  backgroundColor: "#ffffff",
  panelColor: "#fafafa",
  textColor: "#1a1a1a",
  mutedTextColor: "#6b6b6b",
  borderColor: "#e5e5e5",
  saleBadgeColor: "#00a98f",
  errorColor: "#f4a3a3",
  borderRadius: 6,
  buttonHeight: 44,
  buttonFontSize: 14,
  headingSize: 28,
  stepTitleSize: 12,
  productTitleSize: 14,
  priceSize: 13,
  columnsDesktop: 4,
  columnsMobile: 2,
  productTitleFont: "body",
  imageRatio: "square",
  imageFit: "contain",
  maxWidth: 1200,
});

export function defaultBuilder(): BuilderRecord {
  const packaging = newStep("products", 0);
  packaging.title = "Packaging";
  packaging.subtitle = "Choose your gift box style";
  packaging.max = 1;
  packaging.allowQuantity = false;
  packaging.isContainer = true;

  const products = newStep("products", 1);
  products.title = "Choose your products";
  products.subtitle = "Pick the products you would like to add to your box";

  const card = newStep("products", 2);
  card.title = "Choose your gift card";
  card.min = 0;
  card.max = 1;
  card.allowQuantity = false;

  const message = newStep("message", 3);

  return {
    id: null,
    handle: "",
    title: "Gift box builder",
    status: "draft",
    config: {
      steps: [packaging, products, card, message],
      parent: { mode: "step", variant: null },
      texts: defaultTexts(),
      behavior: {
        afterAdd: "cart",
        showSearch: true,
        showSort: true,
        layout: "stack",
      },
    },
    style: defaultStyle(),
  };
}

/** Merge stored (possibly older) JSON with current defaults so new fields always exist. */
export function normalizeBuilder(raw: Partial<BuilderRecord>): BuilderRecord {
  const base = defaultBuilder();
  const cfg = (raw.config || {}) as Partial<BuilderConfig>;
  return {
    id: raw.id ?? null,
    handle: raw.handle ?? "",
    title: raw.title ?? base.title,
    status: raw.status === "active" ? "active" : "draft",
    updatedAt: raw.updatedAt,
    config: {
      steps: (cfg.steps || base.config.steps).map((s, i) => ({
        ...newStep(s.type || "products", i),
        ...s,
        message: { ...defaultMessage(), ...(s.message || {}) },
      })),
      parent: { ...base.config.parent, ...(cfg.parent || {}) },
      texts: { ...defaultTexts(), ...(cfg.texts || {}) },
      behavior: { ...base.config.behavior, ...(cfg.behavior || {}) },
    },
    style: { ...defaultStyle(), ...(raw.style || {}) },
  };
}

/** Returns a list of human readable problems; empty list means valid. */
export function validateBuilder(b: BuilderRecord): string[] {
  const errors: string[] = [];
  if (!b.title.trim()) errors.push("Title is required.");
  if (b.config.steps.length === 0) errors.push("Add at least one step.");

  const productSteps = b.config.steps.filter((s) => s.type === "products");
  if (productSteps.length === 0) errors.push("Add at least one product step.");

  const containers = b.config.steps.filter(
    (s) => s.type === "products" && s.isContainer,
  );
  if (b.config.parent.mode === "step") {
    if (containers.length !== 1) {
      errors.push(
        "Parent mode is “container step”: mark exactly one product step as the container (packaging) step.",
      );
    } else if (containers[0].min < 1) {
      errors.push("The container step must have a minimum selection of 1.");
    }
  } else if (!b.config.parent.variant) {
    errors.push("Parent mode is “fixed product”: pick the parent variant.");
  }

  b.config.steps.forEach((s, i) => {
    const label = `Step ${i + 1} (${s.title || "untitled"})`;
    if (!s.title.trim()) errors.push(`${label}: title is required.`);
    if (s.type !== "products") return;
    if (s.source === "manual" && s.products.length === 0)
      errors.push(`${label}: select at least one product.`);
    if (s.source === "tag" && s.tags.length === 0)
      errors.push(`${label}: enter at least one tag.`);
    if (s.source === "collection" && !s.collection)
      errors.push(`${label}: select a collection.`);
    if (s.max > 0 && s.min > s.max)
      errors.push(`${label}: minimum cannot be greater than maximum.`);
  });
  return errors;
}

/**
 * Compact payload published to the storefront (app-data metafield).
 * Product titles/images are dropped: the storefront fetches live data
 * (price, stock, market currency) from the Storefront API.
 */
export function toStorefrontPayload(b: BuilderRecord) {
  return {
    v: 1,
    handle: b.handle,
    title: b.title,
    status: b.status,
    parent: {
      mode: b.config.parent.mode,
      variantId: b.config.parent.variant?.id ?? null,
    },
    texts: b.config.texts,
    behavior: b.config.behavior,
    style: b.style,
    steps: b.config.steps.map((s) => ({
      id: s.id,
      type: s.type,
      title: s.title,
      subtitle: s.subtitle,
      source: s.source,
      productIds: s.products.map((p) => p.id),
      tags: s.tags,
      collectionId: s.collection?.id ?? null,
      min: s.min,
      max: s.max,
      allowQuantity: s.allowQuantity,
      isContainer: s.isContainer,
      sort: s.sort,
      filters: (s.filters || [])
        .map((f) => ({ label: f.label.trim(), tag: f.tag.trim() }))
        .filter((f) => f.label && f.tag),
      showAllFilter: s.showAllFilter,
      allFilterLabel: s.allFilterLabel,
      message: s.type === "message" ? s.message : undefined,
    })),
  };
}
