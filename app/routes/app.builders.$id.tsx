/* eslint-disable @typescript-eslint/no-explicit-any */
import { useEffect, useMemo, useState } from "react";
import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
} from "react-router";
import { useFetcher, useLoaderData, useNavigate } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import {
  countProductsForTags,
  deleteBuilder,
  ensureDefinition,
  forgetDefinition,
  getBuilder,
  listBuilders,
  saveBuilder,
} from "../lib/builder.server";
import {
  defaultBuilder,
  newStep,
  normalizeBuilder,
  slugify,
  validateBuilder,
  type BuilderRecord,
  type BuilderStep,
  type BuilderStyle,
  type BuilderTexts,
} from "../lib/builder";
import {
  Checkbox,
  ColorField,
  NumberField,
  SelectField,
  TextField,
} from "../components/fields";

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  await ensureDefinition(admin, session.shop);
  const id = decodeURIComponent(params.id || "new");
  if (id === "new") return { builder: defaultBuilder(), isNew: true };
  const builder = await getBuilder(admin, id);
  if (!builder) throw new Response("Builder not found", { status: 404 });
  return { builder, isNew: false };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const body = await request.json();

  if (body.intent === "tagCount") {
    const count = await countProductsForTags(admin, body.tags || []);
    return { intent: "tagCount", stepId: body.stepId, count };
  }

  const builder = normalizeBuilder(body.builder);

  if (body.intent === "delete") {
    await deleteBuilder(admin, builder);
    return { intent: "delete", ok: true };
  }

  // Save
  builder.handle = slugify(builder.handle || builder.title);
  // The container step always holds exactly one item.
  builder.config.steps.forEach((s) => {
    if (s.isContainer) {
      s.max = 1;
      s.min = Math.max(1, s.min);
      s.allowQuantity = false;
    }
  });

  const errors = validateBuilder(builder);
  if (!builder.id) {
    const existing = await listBuilders(admin);
    if (existing.some((b) => b.handle === builder.handle)) {
      errors.push(`A builder with the handle “${builder.handle}” already exists.`);
    }
  }
  if (errors.length) return { intent: "save", errors };

  try {
    await ensureDefinition(admin, session.shop);
    let result = await saveBuilder(admin, builder);
    // The definition can disappear while the app is running (dev preview clean/resync).
    if (result.errors.some((m) => m.includes("No metaobject definition exists"))) {
      forgetDefinition(session.shop);
      await ensureDefinition(admin, session.shop);
      result = await saveBuilder(admin, builder);
    }
    if (result.errors.length) return { intent: "save", errors: result.errors };
    return { intent: "save", errors: [], builder: result.builder };
  } catch (e: any) {
    return { intent: "save", errors: [e?.message || String(e)] };
  }
};

// ---------------------------------------------------------------------------
// UI
// ---------------------------------------------------------------------------

type ActionData = {
  intent: string;
  errors?: string[];
  builder?: BuilderRecord;
  ok?: boolean;
  stepId?: string;
  count?: number;
};

export default function BuilderEditor() {
  const { builder: initial, isNew } = useLoaderData<typeof loader>();
  const [b, setB] = useState<BuilderRecord>(initial as BuilderRecord);
  const [handleTouched, setHandleTouched] = useState(!isNew);
  const [tagCounts, setTagCounts] = useState<Record<string, number>>({});
  const fetcher = useFetcher<ActionData>();
  const shopify = useAppBridge();
  const navigate = useNavigate();
  const saving = fetcher.state !== "idle";

  const clientErrors = useMemo(() => validateBuilder(b), [b]);
  const serverErrors =
    fetcher.data?.intent === "save" ? fetcher.data.errors || [] : [];

  useEffect(() => {
    const data = fetcher.data;
    if (!data || fetcher.state !== "idle") return;
    if (data.intent === "save" && data.builder) {
      shopify.toast.show("Builder saved");
      if (isNew) {
        navigate(`/app/builders/${encodeURIComponent(data.builder.id!)}`, {
          replace: true,
        });
      } else {
        // eslint-disable-next-line react-hooks/set-state-in-effect
        setB(data.builder);
      }
    }
    if (data.intent === "delete" && data.ok) {
      shopify.toast.show("Builder deleted");
      navigate("/app");
    }
    if (data.intent === "tagCount" && data.stepId) {
      setTagCounts((c) => ({ ...c, [data.stepId!]: data.count ?? 0 }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetcher.data, fetcher.state]);

  // ---- state helpers -------------------------------------------------------
  const set = (patch: Partial<BuilderRecord>) => setB((p) => ({ ...p, ...patch }));
  const setConfig = (patch: Partial<BuilderRecord["config"]>) =>
    setB((p) => ({ ...p, config: { ...p.config, ...patch } }));
  const setTexts = (patch: Partial<BuilderTexts>) =>
    setB((p) => ({
      ...p,
      config: { ...p.config, texts: { ...p.config.texts, ...patch } },
    }));
  const setStyle = (patch: Partial<BuilderStyle>) =>
    setB((p) => ({ ...p, style: { ...p.style, ...patch } }));
  const updateStep = (id: string, patch: Partial<BuilderStep>) =>
    setB((p) => ({
      ...p,
      config: {
        ...p.config,
        steps: p.config.steps.map((s) => {
          if (s.id !== id) {
            // Only one container step allowed.
            return patch.isContainer ? { ...s, isContainer: false } : s;
          }
          const next = { ...s, ...patch };
          if (patch.isContainer) {
            next.max = 1;
            next.min = Math.max(1, next.min);
            next.allowQuantity = false;
          }
          return next;
        }),
      },
    }));
  const moveStep = (index: number, dir: -1 | 1) =>
    setB((p) => {
      const steps = [...p.config.steps];
      const target = index + dir;
      if (target < 0 || target >= steps.length) return p;
      [steps[index], steps[target]] = [steps[target], steps[index]];
      return { ...p, config: { ...p.config, steps } };
    });
  const removeStep = (id: string) =>
    setConfig({ steps: b.config.steps.filter((s) => s.id !== id) });
  const addStep = (type: "products" | "message") =>
    setConfig({ steps: [...b.config.steps, newStep(type, b.config.steps.length)] });

  // ---- pickers ---------------------------------------------------------------
  const pickProducts = async (step: BuilderStep) => {
    const selected: any = await shopify.resourcePicker({
      type: "product",
      multiple: true,
      action: "select",
      filter: { variants: false, draft: false, archived: false },
      selectionIds: step.products.map((p) => ({ id: p.id })),
    });
    if (!selected) return;
    updateStep(step.id, {
      products: selected.map((p: any) => ({
        id: p.id,
        title: p.title,
        image: p.images?.[0]?.originalSrc || p.images?.[0]?.url || null,
      })),
    });
  };

  const pickCollection = async (step: BuilderStep) => {
    const selected: any = await shopify.resourcePicker({
      type: "collection",
      multiple: false,
      action: "select",
    });
    if (!selected?.[0]) return;
    updateStep(step.id, {
      collection: { id: selected[0].id, title: selected[0].title },
    });
  };

  const pickParentVariant = async () => {
    const selected: any = await shopify.resourcePicker({
      type: "variant",
      multiple: false,
      action: "select",
    });
    if (!selected?.[0]) return;
    const v = selected[0];
    setConfig({
      parent: {
        mode: "variant",
        variant: {
          id: v.id,
          title: v.displayName || [v.product?.title, v.title].filter(Boolean).join(" – ") || v.title,
        },
      },
    });
  };

  const checkTags = (step: BuilderStep) =>
    fetcher.submit(
      { intent: "tagCount", stepId: step.id, tags: step.tags },
      { method: "POST", encType: "application/json" },
    );

  const save = () =>
    fetcher.submit({ intent: "save", builder: b } as any, {
      method: "POST",
      encType: "application/json",
    });

  const remove = () => {
    // eslint-disable-next-line no-alert
    if (!confirm(`Delete “${b.title}”? This cannot be undone.`)) return;
    fetcher.submit({ intent: "delete", builder: b } as any, {
      method: "POST",
      encType: "application/json",
    });
  };

  const t = b.config.texts;
  const st = b.style;

  return (
    <s-page heading={isNew ? "New gift builder" : b.title} inlineSize="large">
      <s-link slot="breadcrumb-actions" href="/app">
        Gift builders
      </s-link>
      <s-button
        slot="primary-action"
        variant="primary"
        onClick={save}
        {...(saving ? { loading: true } : {})}
      >
        Save
      </s-button>
      {!isNew && (
        <s-button slot="secondary-actions" tone="critical" onClick={remove}>
          Delete
        </s-button>
      )}

      {serverErrors.length > 0 && (
        <s-banner tone="critical" heading="The builder could not be saved">
          <s-unordered-list>
            {serverErrors.map((e) => (
              <s-list-item key={e}>{e}</s-list-item>
            ))}
          </s-unordered-list>
        </s-banner>
      )}
      {serverErrors.length === 0 && clientErrors.length > 0 && (
        <s-banner tone="warning" heading="Before saving">
          <s-unordered-list>
            {clientErrors.map((e) => (
              <s-list-item key={e}>{e}</s-list-item>
            ))}
          </s-unordered-list>
        </s-banner>
      )}

      {/* ---------------- General ---------------- */}
      <s-section heading="General">
        <s-stack direction="block" gap="base">
          <TextField
            label="Title"
            value={b.title}
            onChange={(v) =>
              set({ title: v, ...(handleTouched ? {} : { handle: slugify(v) }) })
            }
          />
          <TextField
            label="Handle"
            value={b.handle}
            disabled={!isNew}
            details="Paste this handle in the theme block. It can't be changed after creation."
            onChange={(v) => {
              setHandleTouched(true);
              set({ handle: v });
            }}
          />
          <s-grid gridTemplateColumns="1fr 1fr" gap="base">
            <SelectField
              label="Status"
              value={b.status}
              options={[
                { value: "draft", label: "Draft (hidden on storefront)" },
                { value: "active", label: "Active" },
              ]}
              onChange={(v) => set({ status: v as BuilderRecord["status"] })}
            />
            <SelectField
              label="Desktop layout"
              value={b.config.behavior.layout}
              options={[
                { value: "stack", label: "Stack – summary above products" },
                { value: "sidebar", label: "Sidebar – sticky summary on the right" },
              ]}
              onChange={(v) =>
                setConfig({
                  behavior: { ...b.config.behavior, layout: v as "stack" | "sidebar" },
                })
              }
            />
            <SelectField
              label="After adding to cart"
              value={b.config.behavior.afterAdd}
              options={[
                { value: "cart", label: "Go to cart page" },
                { value: "stay", label: "Stay and reset the builder" },
              ]}
              onChange={(v) =>
                setConfig({
                  behavior: { ...b.config.behavior, afterAdd: v as "cart" | "stay" },
                })
              }
            />
          </s-grid>
          <s-stack direction="inline" gap="large">
            <Checkbox
              label="Show search box"
              checked={b.config.behavior.showSearch}
              onChange={(v) =>
                setConfig({ behavior: { ...b.config.behavior, showSearch: v } })
              }
            />
            <Checkbox
              label="Show sort selector"
              checked={b.config.behavior.showSort}
              onChange={(v) =>
                setConfig({ behavior: { ...b.config.behavior, showSort: v } })
              }
            />
          </s-stack>
        </s-stack>
      </s-section>

      {/* ---------------- Steps ---------------- */}
      <s-section heading="Steps">
        <s-stack direction="block" gap="base">
          {b.config.steps.map((step, i) => (
            <s-box
              key={step.id}
              padding="base"
              borderWidth="base"
              borderRadius="base"
            >
              <s-stack direction="block" gap="base">
                <s-stack direction="inline" justifyContent="space-between" alignItems="center">
                  <s-stack direction="inline" gap="small-200" alignItems="center">
                    <s-heading>
                      {`${i + 1}. ${step.title || "Untitled step"}`}
                    </s-heading>
                    <s-badge>{step.type === "message" ? "Gift message" : "Products"}</s-badge>
                    {step.isContainer && <s-badge tone="info">Container (parent line)</s-badge>}
                  </s-stack>
                  <s-button-group>
                    <s-button
                      slot="secondary-actions"
                      icon="arrow-up"
                      accessibilityLabel="Move up"
                      onClick={() => moveStep(i, -1)}
                      {...(i === 0 ? { disabled: true } : {})}
                    />
                    <s-button
                      slot="secondary-actions"
                      icon="arrow-down"
                      accessibilityLabel="Move down"
                      onClick={() => moveStep(i, 1)}
                      {...(i === b.config.steps.length - 1 ? { disabled: true } : {})}
                    />
                    <s-button
                      slot="secondary-actions"
                      icon="delete"
                      tone="critical"
                      accessibilityLabel="Remove step"
                      onClick={() => removeStep(step.id)}
                    />
                  </s-button-group>
                </s-stack>

                <s-grid gridTemplateColumns="1fr 1fr" gap="base">
                  <TextField
                    label="Step title"
                    value={step.title}
                    onChange={(v) => updateStep(step.id, { title: v })}
                  />
                  <TextField
                    label="Subtitle / instructions"
                    value={step.subtitle}
                    onChange={(v) => updateStep(step.id, { subtitle: v })}
                  />
                </s-grid>

                {step.type === "products" ? (
                  <ProductStepFields
                    step={step}
                    tagCount={tagCounts[step.id]}
                    parentMode={b.config.parent.mode}
                    onChange={(patch) => updateStep(step.id, patch)}
                    onPickProducts={() => pickProducts(step)}
                    onPickCollection={() => pickCollection(step)}
                    onCheckTags={() => checkTags(step)}
                  />
                ) : (
                  <MessageStepFields
                    step={step}
                    onChange={(patch) => updateStep(step.id, patch)}
                  />
                )}
              </s-stack>
            </s-box>
          ))}

          <s-stack direction="inline" gap="base">
            <s-button icon="plus" onClick={() => addStep("products")}>
              Add product step
            </s-button>
            <s-button icon="plus" onClick={() => addStep("message")}>
              Add gift message step
            </s-button>
          </s-stack>
        </s-stack>
      </s-section>

      {/* ---------------- Cart structure ---------------- */}
      <s-section heading="Cart structure">
        <s-stack direction="block" gap="base">
          <s-paragraph>
            The box is added to the cart as one parent line with every selected
            product nested under it (Shopify nested cart lines). Removing the
            parent removes the whole box.
          </s-paragraph>
          <SelectField
            label="Parent line"
            value={b.config.parent.mode}
            options={[
              { value: "step", label: "Item chosen in the container step (e.g. packaging)" },
              { value: "variant", label: "A fixed product (e.g. a “Gift box” product)" },
            ]}
            onChange={(v) =>
              setConfig({
                parent: { ...b.config.parent, mode: v as "step" | "variant" },
              })
            }
          />
          {b.config.parent.mode === "variant" && (
            <s-stack direction="inline" gap="base" alignItems="center">
              <s-button onClick={pickParentVariant}>
                {b.config.parent.variant ? "Change product" : "Select product"}
              </s-button>
              <s-text>{b.config.parent.variant?.title || "No product selected"}</s-text>
            </s-stack>
          )}
          {b.config.parent.mode === "step" && (
            <s-text color="subdued">
              Mark one product step as “Container step” in the Steps section.
            </s-text>
          )}
        </s-stack>
      </s-section>

      {/* ---------------- Style ---------------- */}
      <s-section heading="Colors">
        <s-grid gridTemplateColumns="repeat(3, 1fr)" gap="base">
          <ColorField label="Primary (buttons, active step)" value={st.primaryColor} onChange={(v) => setStyle({ primaryColor: v })} />
          <ColorField label="Primary text" value={st.primaryTextColor} onChange={(v) => setStyle({ primaryTextColor: v })} />
          <ColorField label="Sale badge" value={st.saleBadgeColor} onChange={(v) => setStyle({ saleBadgeColor: v })} />
          <ColorField label="Incomplete step (dot + notice)" value={st.errorColor} onChange={(v) => setStyle({ errorColor: v })} />
          <ColorField label="Secondary buttons" value={st.secondaryColor} onChange={(v) => setStyle({ secondaryColor: v })} />
          <ColorField label="Secondary text" value={st.secondaryTextColor} onChange={(v) => setStyle({ secondaryTextColor: v })} />
          <ColorField label="Background" value={st.backgroundColor} onChange={(v) => setStyle({ backgroundColor: v })} />
          <ColorField label="Panels / summary" value={st.panelColor} onChange={(v) => setStyle({ panelColor: v })} />
          <ColorField label="Text" value={st.textColor} onChange={(v) => setStyle({ textColor: v })} />
          <ColorField label="Muted text" value={st.mutedTextColor} onChange={(v) => setStyle({ mutedTextColor: v })} />
          <ColorField label="Borders" value={st.borderColor} onChange={(v) => setStyle({ borderColor: v })} />
        </s-grid>
      </s-section>

      <s-section heading="Sizes and layout">
        <s-grid gridTemplateColumns="repeat(3, 1fr)" gap="base">
          <NumberField label="Heading size" suffix="px" min={14} max={64} value={st.headingSize} onChange={(v) => setStyle({ headingSize: v })} />
          <NumberField label="Step label size" suffix="px" min={9} max={24} value={st.stepTitleSize} onChange={(v) => setStyle({ stepTitleSize: v })} />
          <NumberField label="Product title size" suffix="px" min={10} max={28} value={st.productTitleSize} onChange={(v) => setStyle({ productTitleSize: v })} />
          <NumberField label="Price size" suffix="px" min={10} max={28} value={st.priceSize} onChange={(v) => setStyle({ priceSize: v })} />
          <NumberField label="Button height" suffix="px" min={32} max={72} value={st.buttonHeight} onChange={(v) => setStyle({ buttonHeight: v })} />
          <NumberField label="Button text size" suffix="px" min={10} max={24} value={st.buttonFontSize} onChange={(v) => setStyle({ buttonFontSize: v })} />
          <NumberField label="Corner radius" suffix="px" min={0} max={40} value={st.borderRadius} onChange={(v) => setStyle({ borderRadius: v })} />
          <NumberField label="Max width" suffix="px" min={600} max={2400} value={st.maxWidth} onChange={(v) => setStyle({ maxWidth: v })} />
          <NumberField label="Columns (desktop)" min={2} max={6} value={st.columnsDesktop} onChange={(v) => setStyle({ columnsDesktop: v })} />
          <NumberField label="Columns (mobile)" min={1} max={3} value={st.columnsMobile} onChange={(v) => setStyle({ columnsMobile: v })} />
          <SelectField
            label="Product name font"
            value={st.productTitleFont}
            details="Fonts always come from the theme"
            options={[
              { value: "body", label: "Theme body font" },
              { value: "heading", label: "Theme heading font" },
            ]}
            onChange={(v) => setStyle({ productTitleFont: v as BuilderStyle["productTitleFont"] })}
          />
          <SelectField
            label="Image ratio"
            value={st.imageRatio}
            options={[
              { value: "square", label: "Square" },
              { value: "portrait", label: "Portrait (4:5)" },
              { value: "landscape", label: "Landscape (4:3)" },
            ]}
            onChange={(v) => setStyle({ imageRatio: v as BuilderStyle["imageRatio"] })}
          />
          <SelectField
            label="Image fit"
            value={st.imageFit}
            options={[
              { value: "contain", label: "Show whole image" },
              { value: "cover", label: "Fill (crop)" },
            ]}
            onChange={(v) => setStyle({ imageFit: v as BuilderStyle["imageFit"] })}
          />
        </s-grid>
      </s-section>

      {/* ---------------- Texts ---------------- */}
      <s-section heading="Storefront texts">
        <s-grid gridTemplateColumns="repeat(3, 1fr)" gap="base">
          {(Object.keys(t) as (keyof BuilderTexts)[]).map((key) => (
            <TextField
              key={key}
              label={TEXT_LABELS[key]}
              value={t[key]}
              onChange={(v) => setTexts({ [key]: v } as Partial<BuilderTexts>)}
            />
          ))}
        </s-grid>
      </s-section>

      <s-section slot="aside" heading="Preview">
        <StylePreview style={st} texts={t} />
      </s-section>
      <s-section slot="aside" heading="Storage">
        <s-paragraph>
          Saved as a <s-text type="strong">$app:gift_box_builder</s-text> metaobject
          and published to the storefront through an app metafield. No external
          database is used for builder data.
        </s-paragraph>
      </s-section>
    </s-page>
  );
}

// ---------------------------------------------------------------------------

const TEXT_LABELS: Record<keyof BuilderTexts, string> = {
  heading: "Page heading",
  addToBox: "Add to box button",
  added: "Added state",
  selectOptions: "Select options button",
  soldOut: "Sold out",
  next: "Next button",
  previous: "Previous button",
  addToCart: "Add to cart button",
  adding: "Adding state",
  boxContents: "Box contents title",
  boxSummary: "Box summary title",
  emptyBox: "Empty box message",
  total: "Total label",
  minLabel: "Min selection label",
  maxLabel: "Max selection label",
  search: "Search placeholder",
  noProducts: "No products message",
  stepLabel: "“Step” word",
  saleBadge: "Sale badge",
  fromPrice: "“From” price prefix",
  incompleteStep: "Incomplete step notice",
};

function ProductStepFields(props: {
  step: BuilderStep;
  tagCount?: number;
  parentMode: "step" | "variant";
  onChange: (patch: Partial<BuilderStep>) => void;
  onPickProducts: () => void;
  onPickCollection: () => void;
  onCheckTags: () => void;
}) {
  const { step, onChange } = props;
  const [tagText, setTagText] = useState(step.tags.join(", "));

  return (
    <s-stack direction="block" gap="base">
      <SelectField
        label="Products source"
        value={step.source}
        options={[
          { value: "manual", label: "Select products manually" },
          { value: "tag", label: "Products with tag(s)" },
          { value: "collection", label: "Products in a collection" },
        ]}
        onChange={(v) => onChange({ source: v as BuilderStep["source"] })}
      />

      {step.source === "manual" && (
        <s-stack direction="block" gap="small">
          <s-stack direction="inline" gap="base" alignItems="center">
            <s-button onClick={props.onPickProducts}>
              {step.products.length ? "Edit products" : "Select products"}
            </s-button>
            <s-text color="subdued">{`${step.products.length} selected`}</s-text>
          </s-stack>
          {step.products.length > 0 && (
            <s-stack direction="block" gap="small-200">
              {step.products.map((p) => (
                <s-stack
                  key={p.id}
                  direction="inline"
                  gap="small"
                  alignItems="center"
                  justifyContent="space-between"
                >
                  <s-stack direction="inline" gap="small" alignItems="center">
                    <s-thumbnail
                      size="small-200"
                      src={p.image || undefined}
                      alt={p.title}
                    />
                    <s-text>{p.title}</s-text>
                  </s-stack>
                  <s-button
                    variant="tertiary"
                    icon="x"
                    accessibilityLabel={`Remove ${p.title}`}
                    onClick={() =>
                      onChange({
                        products: step.products.filter((x) => x.id !== p.id),
                      })
                    }
                  />
                </s-stack>
              ))}
            </s-stack>
          )}
        </s-stack>
      )}

      {step.source === "tag" && (
        <s-stack direction="block" gap="small">
          <TextField
            label="Tags"
            value={tagText}
            details="Comma separated. Products with ANY of these tags are shown (active and published to Online Store)."
            onChange={(v) => {
              setTagText(v);
              onChange({
                tags: v.split(",").map((x) => x.trim()).filter(Boolean),
              });
            }}
          />
          <s-stack direction="inline" gap="base" alignItems="center">
            <s-button onClick={props.onCheckTags} {...(!step.tags.length ? { disabled: true } : {})}>
              Check matching products
            </s-button>
            {props.tagCount !== undefined && (
              <s-text color="subdued">{`${props.tagCount} active products match`}</s-text>
            )}
          </s-stack>
        </s-stack>
      )}

      {step.source === "collection" && (
        <s-stack direction="inline" gap="base" alignItems="center">
          <s-button onClick={props.onPickCollection}>
            {step.collection ? "Change collection" : "Select collection"}
          </s-button>
          <s-text>{step.collection?.title || "No collection selected"}</s-text>
        </s-stack>
      )}

      <s-grid gridTemplateColumns="1fr 1fr 1fr" gap="base">
        <NumberField
          label="Min selection"
          min={0}
          value={step.min}
          details="Total quantity required to continue"
          onChange={(v) => onChange({ min: Math.max(0, v) })}
        />
        <NumberField
          label="Max selection"
          min={0}
          value={step.max}
          details="0 = unlimited"
          onChange={(v) => onChange({ max: Math.max(0, v) })}
        />
        <SelectField
          label="Sort"
          value={step.sort}
          options={[
            { value: "manual", label: "As selected / collection order" },
            { value: "price-asc", label: "Price, low to high" },
            { value: "price-desc", label: "Price, high to low" },
            { value: "title-asc", label: "Alphabetical" },
          ]}
          onChange={(v) => onChange({ sort: v as BuilderStep["sort"] })}
        />
      </s-grid>
      <s-divider />
      <s-stack direction="block" gap="small">
        <s-heading>Filter buttons (by product tag)</s-heading>
        <s-text color="subdued">
          Buttons shown above the products, e.g. “Boy” → tag “boy”. Only products of this
          step that have the tag are shown when a button is selected.
        </s-text>
        {step.filters.map((f, idx) => (
          <s-grid key={idx} gridTemplateColumns="1fr 1fr auto" gap="base" alignItems="end">
            <TextField
              label="Button label"
              value={f.label}
              placeholder="Boy"
              onChange={(v) =>
                onChange({
                  filters: step.filters.map((x, i) => (i === idx ? { ...x, label: v } : x)),
                })
              }
            />
            <TextField
              label="Product tag"
              value={f.tag}
              placeholder="boy"
              onChange={(v) =>
                onChange({
                  filters: step.filters.map((x, i) => (i === idx ? { ...x, tag: v } : x)),
                })
              }
            />
            <s-button
              icon="delete"
              tone="critical"
              accessibilityLabel="Remove filter"
              onClick={() => onChange({ filters: step.filters.filter((_, i) => i !== idx) })}
            />
          </s-grid>
        ))}
        <s-stack direction="inline" gap="base" alignItems="center">
          <s-button
            icon="plus"
            onClick={() => onChange({ filters: [...step.filters, { label: "", tag: "" }] })}
          >
            Add filter button
          </s-button>
          {step.filters.length > 0 && (
            <Checkbox
              label="Show “All” button"
              checked={step.showAllFilter}
              onChange={(v) => onChange({ showAllFilter: v })}
            />
          )}
        </s-stack>
        {step.filters.length > 0 && step.showAllFilter && (
          <TextField
            label="“All” button label"
            value={step.allFilterLabel}
            onChange={(v) => onChange({ allFilterLabel: v })}
          />
        )}
      </s-stack>
      <s-divider />

      <s-stack direction="inline" gap="large">
        <Checkbox
          label="Allow quantity selector"
          checked={step.allowQuantity}
          onChange={(v) => onChange({ allowQuantity: v })}
        />
        {props.parentMode === "step" && (
          <Checkbox
            label="Container step (its item becomes the parent cart line)"
            checked={step.isContainer}
            onChange={(v) => onChange({ isContainer: v })}
          />
        )}
      </s-stack>
    </s-stack>
  );
}

function MessageStepFields(props: {
  step: BuilderStep;
  onChange: (patch: Partial<BuilderStep>) => void;
}) {
  const m = props.step.message;
  const setM = (patch: Partial<typeof m>) =>
    props.onChange({ message: { ...m, ...patch } });
  return (
    <s-stack direction="block" gap="base">
      <s-stack direction="inline" gap="large">
        <Checkbox label="Show “To” field" checked={m.showTo} onChange={(v) => setM({ showTo: v })} />
        <Checkbox label="Show “From” field" checked={m.showFrom} onChange={(v) => setM({ showFrom: v })} />
        <Checkbox label="Message required" checked={m.required} onChange={(v) => setM({ required: v })} />
      </s-stack>
      <s-grid gridTemplateColumns="1fr 1fr 1fr" gap="base">
        <TextField label="“To” label" value={m.toLabel} onChange={(v) => setM({ toLabel: v })} />
        <TextField label="“From” label" value={m.fromLabel} onChange={(v) => setM({ fromLabel: v })} />
        <TextField label="Message label" value={m.messageLabel} onChange={(v) => setM({ messageLabel: v })} />
        <TextField label="Message placeholder" value={m.placeholder} onChange={(v) => setM({ placeholder: v })} />
        <NumberField label="Max characters" min={10} max={1000} value={m.maxChars} onChange={(v) => setM({ maxChars: v })} />
      </s-grid>
      <s-text color="subdued">
        The labels are used as the line item property names on the parent cart line.
      </s-text>
    </s-stack>
  );
}

function StylePreview({ style: s, texts }: { style: BuilderStyle; texts: BuilderTexts }) {
  const btn = (bg: string, fg: string) => ({
    background: bg,
    color: fg,
    height: s.buttonHeight,
    fontSize: s.buttonFontSize,
    borderRadius: s.borderRadius,
    border: 0,
    padding: "0 16px",
    width: "100%",
    fontWeight: 600,
  });
  return (
    <div
      style={{
        background: s.backgroundColor,
        color: s.textColor,
        padding: 12,
        border: `1px solid ${s.borderColor}`,
        borderRadius: s.borderRadius,
        fontFamily: "inherit",
      }}
    >
      <div style={{ display: "flex", gap: 6, justifyContent: "center", marginBottom: 10 }}>
        {[0, 1, 2].map((i) => (
          <span
            key={i}
            style={{
              width: 10,
              height: 10,
              borderRadius: 99,
              background: i === 0 ? s.primaryColor : s.borderColor,
            }}
          />
        ))}
      </div>
      <div
        style={{
          background: s.panelColor,
          border: `1px solid ${s.borderColor}`,
          borderRadius: s.borderRadius,
          padding: 10,
          marginBottom: 10,
        }}
      >
        <div style={{ position: "relative", aspectRatio: "1", background: "#fff", borderRadius: s.borderRadius, marginBottom: 8 }}>
          <span
            style={{
              position: "absolute",
              top: 6,
              right: 6,
              background: s.saleBadgeColor,
              color: s.primaryTextColor,
              fontSize: 11,
              padding: "2px 8px",
              borderRadius: 99,
            }}
          >
            Sale
          </span>
        </div>
        <div style={{ fontSize: s.productTitleSize, marginBottom: 4 }}>Sample product</div>
        <div style={{ fontSize: s.priceSize, color: s.mutedTextColor, marginBottom: 8 }}>
          $9.00
        </div>
        <button type="button" style={btn(s.primaryColor, s.primaryTextColor)}>
          {texts.addToBox}
        </button>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
        <button type="button" style={btn(s.secondaryColor, s.secondaryTextColor)}>
          {texts.previous}
        </button>
        <button type="button" style={btn(s.primaryColor, s.primaryTextColor)}>
          {texts.next}
        </button>
      </div>
    </div>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
