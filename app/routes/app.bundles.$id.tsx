/* eslint-disable @typescript-eslint/no-explicit-any */
// Fixed-price bundle editor: bundle product, price, status and slots (+ quantity per slot).
// Siblings are read from each slot product's sibling metafield. After saving, the merchant
// generates the combination variants (batched) and sees the Shopify bundle limits.
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
} from "react-router";
import { useFetcher, useLoaderData, useNavigate, useRevalidator } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import { Checkbox, NumberField, SelectField, TextField } from "../components/fields";
import {
  BundleError,
  getBundleOverview,
  removeBundleBatch,
  saveBundle,
  syncBundleBatch,
  toNumericId,
  validateBundleInput,
  type BundleAnalysis,
  type BundleEditorData,
  type SaveBundleInput,
  type SyncResult,
} from "../lib/bundles.server";

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

type LoaderData = {
  isNew: boolean;
  editor: BundleEditorData | null;
  analysis: BundleAnalysis | null;
  error: string | null;
};

// Wait between batches while Shopify reports the product as busy (~5 minutes in total).
const BUSY_WAIT_MS = 5000;
const BUSY_MAX_RETRIES = 60;

export const loader = async ({ request, params }: LoaderFunctionArgs): Promise<LoaderData> => {
  const { admin } = await authenticate.admin(request);
  const id = params.id || "new";
  if (id === "new") return { isNew: true, editor: null, analysis: null, error: null };
  try {
    const { editor, analysis } = await getBundleOverview(admin, id);
    return { isNew: false, editor, analysis, error: null };
  } catch (error) {
    return { isNew: false, editor: null, analysis: null, error: (error as Error).message };
  }
};

type ActionData = {
  intent: string;
  errors?: string[];
  productId?: string;
  result?: SyncResult;
  removal?: { done: boolean; remaining: number; busy?: boolean };
  error?: string;
};

export const action = async ({ request }: ActionFunctionArgs): Promise<ActionData> => {
  const { admin } = await authenticate.admin(request);
  const body = await request.json();
  const intent = String(body.intent || "");

  try {
    if (intent === "save") {
      const input = body.bundle as SaveBundleInput;
      const errors = validateBundleInput(input);
      if (errors.length) return { intent, errors };
      await saveBundle(admin, input);
      return { intent, errors: [], productId: toNumericId(input.productId) };
    }
    if (intent === "sync") {
      return { intent, result: await syncBundleBatch(admin, String(body.productId)) };
    }
    if (intent === "remove") {
      const r = await removeBundleBatch(admin, String(body.productId));
      return { intent, removal: { done: r.done, remaining: r.remaining } };
    }
    return { intent, error: "Unknown action" };
  } catch (error) {
    if (!(error instanceof BundleError)) console.error(`[bundles ${intent}]`, error);
    const message = (error as Error).message;
    return intent === "save" ? { intent, errors: [message] } : { intent, error: message };
  }
};

// ---------------------------------------------------------------------------
// UI
// ---------------------------------------------------------------------------

interface FormSlot {
  productId: string;
  title: string;
  image: string | null;
  quantity: number;
  allowedVariantIds: string[];
  includeSiblings: boolean;
  siblings: { id: string; title: string }[] | null; // null = not saved yet
}

interface FormState {
  productId: string;
  title: string;
  image: string | null;
  price: string;
  compareAtPrice: string;
  status: "active" | "draft";
  siblingsMetafield: string;
  slots: FormSlot[];
}

function toForm(editor: BundleEditorData | null): FormState {
  if (!editor) {
    return {
      productId: "",
      title: "",
      image: null,
      price: "",
      compareAtPrice: "",
      status: "active",
      siblingsMetafield: "custom.sibling_products",
      slots: [],
    };
  }
  return {
    productId: editor.productId,
    title: editor.title,
    image: editor.image,
    price: editor.price,
    compareAtPrice: editor.compareAtPrice,
    status: editor.status,
    siblingsMetafield: editor.siblingsMetafield,
    slots: editor.slots.map((s) => ({
      productId: s.productId,
      title: s.title,
      image: s.image,
      quantity: s.quantity,
      allowedVariantIds: s.allowedVariantIds,
      includeSiblings: s.includeSiblings,
      siblings: s.siblings,
    })),
  };
}

export default function BundleEditor() {
  const { isNew, editor, analysis, error } = useLoaderData<typeof loader>();
  const shopify = useAppBridge();
  const navigate = useNavigate();
  const revalidator = useRevalidator();
  const saveFetcher = useFetcher<ActionData>();
  const jobFetcher = useFetcher<ActionData>();

  const [form, setForm] = useState<FormState>(() => toForm(editor));
  const [dirty, setDirty] = useState(isNew);
  // Re-sync the form when the loader data changes (after save / revalidate).
  const [loaded, setLoaded] = useState(editor);
  if (loaded !== editor) {
    setLoaded(editor);
    setForm(toForm(editor));
    setDirty(false);
  }

  const update = (patch: Partial<FormState>) => {
    setForm((f) => ({ ...f, ...patch }));
    setDirty(true);
  };
  const updateSlot = (index: number, patch: Partial<FormSlot>) =>
    update({ slots: form.slots.map((s, i) => (i === index ? { ...s, ...patch } : s)) });
  const moveSlot = (index: number, delta: number) => {
    const slots = [...form.slots];
    const target = index + delta;
    if (target < 0 || target >= slots.length) return;
    [slots[index], slots[target]] = [slots[target], slots[index]];
    update({ slots });
  };
  const removeSlot = (index: number) => update({ slots: form.slots.filter((_, i) => i !== index) });

  // ---- pickers ---------------------------------------------------------------
  const pickBundleProduct = async () => {
    const selected: any = await shopify.resourcePicker({
      type: "product",
      multiple: false,
      action: "select",
      filter: { variants: false },
    });
    if (!selected?.[0]) return;
    const p = selected[0];
    update({
      productId: p.id,
      title: p.title,
      image: p.images?.[0]?.originalSrc || p.images?.[0]?.url || null,
    });
  };

  const addProducts = async () => {
    const selected: any = await shopify.resourcePicker({
      type: "product",
      multiple: true,
      action: "add",
      filter: { variants: false, draft: false, archived: false },
    });
    if (!selected?.length) return;
    const existing = new Set(form.slots.map((s) => s.productId));
    const added: FormSlot[] = selected
      .filter((p: any) => !existing.has(p.id))
      .map((p: any) => ({
        productId: p.id,
        title: p.title,
        image: p.images?.[0]?.originalSrc || p.images?.[0]?.url || null,
        quantity: 1,
        allowedVariantIds: [],
        includeSiblings: true,
        siblings: null,
      }));
    update({ slots: [...form.slots, ...added] });
  };

  // ---- save ------------------------------------------------------------------
  const save = () => {
    const bundle: SaveBundleInput = {
      productId: form.productId,
      price: form.price,
      compareAtPrice: form.compareAtPrice,
      status: form.status,
      siblingsMetafield: form.siblingsMetafield,
      slots: form.slots.map((s) => ({
        productId: s.productId,
        quantity: s.quantity,
        allowedVariantIds: s.allowedVariantIds,
        includeSiblings: s.includeSiblings,
      })),
    };
    saveFetcher.submit({ intent: "save", bundle } as any, {
      method: "post",
      encType: "application/json",
    });
  };
  const saveErrors = saveFetcher.data?.errors || [];
  const saving = saveFetcher.state !== "idle";

  useEffect(() => {
    if (saveFetcher.state !== "idle" || !saveFetcher.data) return;
    const d = saveFetcher.data;
    if (d.intent !== "save" || d.errors?.length) return;
    shopify.toast.show("Bundle saved");
    if (isNew && d.productId) navigate(`/app/bundles/${d.productId}`);
    else revalidator.revalidate();
    // Runs once per finished save.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saveFetcher.state, saveFetcher.data]);

  // ---- batched jobs: generate combinations / remove bundle ----------------------
  const [job, setJob] = useState<null | "sync" | "remove">(null);
  const [jobTotal, setJobTotal] = useState(0);
  const [confirmRemove, setConfirmRemove] = useState(false);
  // While Shopify is still processing the product, wait and run the batch again.
  const busyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const busyStreak = useRef(0);
  useEffect(() => () => {
    if (busyTimer.current) clearTimeout(busyTimer.current);
  }, []);

  const runJob = useCallback(
    (intent: "sync" | "remove") => {
      if (!editor) return;
      jobFetcher.submit({ intent, productId: editor.productId } as any, {
        method: "post",
        encType: "application/json",
      });
    },
    [editor, jobFetcher],
  );

  const startSync = () => {
    if (!analysis) return;
    const p = analysis.plan;
    setJobTotal(p.toCreate + p.toDelete + p.toReprice);
    setJob("sync");
    runJob("sync");
  };
  const startRemove = () => {
    setConfirmRemove(false);
    setJobTotal(analysis ? analysis.plan.existing + analysis.plan.toDelete : 0);
    setJob("remove");
    runJob("remove");
  };

  const last = job ? jobFetcher.data : undefined;
  const jobError = last?.error || null;
  const jobDone =
    (job === "sync" && Boolean(last?.result?.done)) ||
    (job === "remove" && Boolean(last?.removal?.done));
  const jobRunning = Boolean(job) && !jobError && (jobFetcher.state !== "idle" || !jobDone);
  const remaining = last?.result
    ? last.result.remaining.toCreate + last.result.remaining.toDelete + last.result.remaining.toReprice
    : last?.removal
      ? last.removal.remaining
      : jobTotal;
  const progress = Math.max(jobTotal - remaining, 0);

  useEffect(() => {
    if (!job || jobFetcher.state !== "idle" || !jobFetcher.data) return;
    const d = jobFetcher.data;
    if (d.error) {
      revalidator.revalidate();
      return;
    }
    const busy = (job === "sync" && d.result?.busy) || (job === "remove" && d.removal?.busy);
    if (busy) {
      busyStreak.current += 1;
      busyTimer.current = setTimeout(() => {
        if (busyStreak.current > BUSY_MAX_RETRIES) {
          // Give up for now; running the job again continues from where it stopped.
          busyStreak.current = 0;
          setJob(null);
          shopify.toast.show("Shopify is still processing the product. Try again in a few minutes.", {
            isError: true,
          });
          revalidator.revalidate();
        } else runJob(job);
      }, BUSY_WAIT_MS);
      return;
    }
    busyStreak.current = 0;
    if (job === "sync" && d.result) {
      if (d.result.done) {
        shopify.toast.show("Bundle combinations are up to date");
        revalidator.revalidate();
      } else runJob("sync");
    }
    if (job === "remove" && d.removal) {
      if (d.removal.done) {
        shopify.toast.show("Bundle removed");
        navigate("/app/bundles");
      } else runJob("remove");
    }
    // Runs once per finished batch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobFetcher.state, jobFetcher.data]);

  const pending = analysis ? analysis.plan.toCreate + analysis.plan.toDelete + analysis.plan.toReprice : 0;
  const canSync = Boolean(analysis && !analysis.errors.length && pending > 0 && !jobRunning && !dirty);

  if (error) {
    return (
      <s-page heading="Bundle">
        <s-link slot="breadcrumb-actions" href="/app/bundles">
          Bundles
        </s-link>
        <s-banner tone="critical" heading="The bundle could not be read">
          <s-paragraph>{error}</s-paragraph>
        </s-banner>
      </s-page>
    );
  }

  return (
    <s-page heading={isNew ? "Create bundle" : form.title || "Bundle"}>
      <s-link slot="breadcrumb-actions" href="/app/bundles">
        Bundles
      </s-link>
      <s-button
        slot="primary-action"
        variant="primary"
        onClick={save}
        {...(saving ? { loading: true } : {})}
        {...(!dirty || jobRunning ? { disabled: true } : {})}
      >
        Save
      </s-button>

      {saveErrors.length > 0 && (
        <s-banner tone="critical" heading="The bundle could not be saved">
          <s-unordered-list>
            {saveErrors.map((e) => (
              <s-list-item key={e}>{e}</s-list-item>
            ))}
          </s-unordered-list>
        </s-banner>
      )}

      {/* Bundle product + price */}
      <s-section heading="Bundle product">
        <s-stack direction="block" gap="base">
          {form.productId ? (
            <s-stack direction="inline" gap="base" alignItems="center">
              {form.image && <s-thumbnail src={form.image} alt={form.title} size="small" />}
              <s-text type="strong">{form.title}</s-text>
              {isNew && <s-button onClick={pickBundleProduct}>Change</s-button>}
            </s-stack>
          ) : (
            <s-stack direction="block" gap="small-200">
              <s-paragraph>
                Choose the product that represents the bundle (e.g. “Premium Gift Bundle”). Its
                variants will be replaced by the generated combinations.
              </s-paragraph>
              <s-button onClick={pickBundleProduct}>Choose bundle product</s-button>
            </s-stack>
          )}
          <s-grid gridTemplateColumns="1fr 1fr 1fr" gap="base">
            <TextField
              label="Fixed price"
              value={form.price}
              placeholder="336.00"
              details="Customers pay this price whatever they choose."
              onChange={(price) => update({ price })}
            />
            <TextField
              label="Compare-at price"
              value={form.compareAtPrice}
              placeholder="Optional"
              details="Shown crossed out (sale). Leave empty for no sale."
              onChange={(compareAtPrice) => update({ compareAtPrice })}
            />
            <SelectField
              label="Status"
              value={form.status}
              options={[
                { value: "active", label: "Active" },
                { value: "draft", label: "Draft" },
              ]}
              onChange={(status) => update({ status: status === "draft" ? "draft" : "active" })}
            />
          </s-grid>
          <TextField
            label="Sibling products metafield"
            value={form.siblingsMetafield}
            details="Product list metafield that links each product to its color siblings."
            onChange={(siblingsMetafield) => update({ siblingsMetafield })}
          />
        </s-stack>
      </s-section>

      {/* Slots */}
      <s-section heading="Products in the bundle">
        <s-stack direction="block" gap="base">
          <s-paragraph>
            One product per slot. In each slot the customer picks this product (or one of its
            siblings, when &ldquo;Include siblings&rdquo; is on) and its size.
          </s-paragraph>
          {form.slots.map((slot, index) => (
            <s-box key={slot.productId} padding="base" border="base" borderRadius="base">
              <s-stack direction="inline" gap="base" alignItems="center" justifyContent="space-between">
                <s-stack direction="inline" gap="base" alignItems="center">
                  {slot.image && <s-thumbnail src={slot.image} alt={slot.title} size="small" />}
                  <s-stack direction="block" gap="small-300">
                    <s-text type="strong">
                      {index + 1}. {slot.title}
                    </s-text>
                    <s-text tone="neutral">
                      {slot.siblings === null
                        ? "Siblings appear after saving"
                        : slot.siblings.length
                          ? `Siblings: ${slot.siblings.map((s) => s.title).join(", ")}`
                          : "No siblings"}
                    </s-text>
                    {slot.siblings !== null && slot.siblings.length > 0 && (
                      <Checkbox
                        label="Include siblings"
                        details={
                          slot.includeSiblings
                            ? "The customer can pick this product or any of its siblings."
                            : "Only this product is offered (fewer combinations)."
                        }
                        checked={slot.includeSiblings}
                        onChange={(includeSiblings) => updateSlot(index, { includeSiblings })}
                      />
                    )}
                  </s-stack>
                </s-stack>
                <s-stack direction="inline" gap="small-200" alignItems="center">
                  <s-box inlineSize="90px">
                    <NumberField
                      label="Qty"
                      value={slot.quantity}
                      min={1}
                      onChange={(quantity) => updateSlot(index, { quantity: Math.max(1, quantity) })}
                    />
                  </s-box>
                  <s-button
                    variant="tertiary"
                    icon="arrow-up"
                    accessibilityLabel="Move up"
                    {...(index === 0 ? { disabled: true } : {})}
                    onClick={() => moveSlot(index, -1)}
                  />
                  <s-button
                    variant="tertiary"
                    icon="arrow-down"
                    accessibilityLabel="Move down"
                    {...(index === form.slots.length - 1 ? { disabled: true } : {})}
                    onClick={() => moveSlot(index, 1)}
                  />
                  <s-button
                    variant="tertiary"
                    tone="critical"
                    icon="delete"
                    accessibilityLabel="Remove"
                    onClick={() => removeSlot(index)}
                  />
                </s-stack>
              </s-stack>
            </s-box>
          ))}
          <s-button onClick={addProducts}>Add products</s-button>
        </s-stack>
      </s-section>

      {/* Combinations */}
      {analysis && (
        <s-section heading="Combinations">
          <s-stack direction="block" gap="base">
            {analysis.errors.length > 0 && (
              <s-banner tone="critical" heading="Fix these before generating">
                <s-unordered-list>
                  {analysis.errors.map((e) => (
                    <s-list-item key={e}>{e}</s-list-item>
                  ))}
                </s-unordered-list>
              </s-banner>
            )}
            {analysis.warnings.length > 0 && (
              <s-banner tone="warning" heading="Review">
                <s-unordered-list>
                  {analysis.warnings.map((w) => (
                    <s-list-item key={w}>{w}</s-list-item>
                  ))}
                </s-unordered-list>
              </s-banner>
            )}
            {jobError && (
              <s-banner tone="critical" heading="Stopped">
                <s-paragraph>{jobError}</s-paragraph>
                <s-paragraph>Run it again to continue from where it stopped.</s-paragraph>
              </s-banner>
            )}
            {dirty && <s-paragraph>Save your changes before generating the combinations.</s-paragraph>}
            {!dirty && !jobRunning && analysis.plan.toReprice > 0 && (
              <s-banner tone="warning" heading="Prices are out of date">
                <s-paragraph>
                  {analysis.plan.toReprice} variant{analysis.plan.toReprice === 1 ? "" : "s"} still
                  {analysis.plan.toReprice === 1 ? " has" : " have"} the old price or compare-at
                  price. Generate the combinations to apply the new prices.
                </s-paragraph>
              </s-banner>
            )}
            <s-paragraph>
              <s-text type="strong">{analysis.comboCount}</s-text> possible combinations ·{" "}
              {analysis.plan.existing} up to date · {analysis.plan.toCreate} to create ·{" "}
              {analysis.plan.toDelete} to delete · {analysis.plan.toReprice} to re-price
            </s-paragraph>
            {analysis.plan.toDelete > 0 && (
              <s-paragraph>
                Deleted combinations disappear from carts that already contain them.
              </s-paragraph>
            )}
            {jobRunning && job === "sync" && (
              <s-paragraph>
                Working… {progress} / {jobTotal}
                {last?.result?.busy ? " · Shopify is still processing the last batch, waiting…" : ""}
              </s-paragraph>
            )}
            <s-stack direction="inline" gap="base">
              <s-button
                variant="primary"
                onClick={startSync}
                {...(!canSync ? { disabled: true } : {})}
                {...(jobRunning && job === "sync" ? { loading: true } : {})}
              >
                {pending > 0 ? "Generate combinations" : "Up to date"}
              </s-button>
            </s-stack>
          </s-stack>
        </s-section>
      )}

      {/* Shopify limits */}
      {analysis && (
        <s-section slot="aside" heading="Components">
          <s-paragraph>Bundles can include up to 30 different products. Limits for bundle options and variants are the same as other products.</s-paragraph>
          <s-unordered-list>
            {analysis.limits.map((l) => (
              <s-list-item key={l.key}>
                <s-text tone={l.ok ? undefined : "critical"}>
                  {l.used}/{l.max} {l.label.toLowerCase()}
                </s-text>
              </s-list-item>
            ))}
          </s-unordered-list>
        </s-section>
      )}

      {/* Remove */}
      {!isNew && editor && (
        <s-section slot="aside" heading="Remove bundle">
          <s-stack direction="block" gap="base">
            <s-paragraph>
              Deletes the generated combinations and the bundle settings. The product itself is
              kept.
            </s-paragraph>
            {jobRunning && job === "remove" && (
              <s-paragraph>
                Removing… {progress} / {jobTotal}
              </s-paragraph>
            )}
            {confirmRemove ? (
              <s-stack direction="inline" gap="small-200">
                <s-button tone="critical" variant="primary" onClick={startRemove}>
                  Yes, remove
                </s-button>
                <s-button onClick={() => setConfirmRemove(false)}>Cancel</s-button>
              </s-stack>
            ) : (
              <s-button
                tone="critical"
                onClick={() => setConfirmRemove(true)}
                {...(jobRunning ? { disabled: true } : {})}
                {...(jobRunning && job === "remove" ? { loading: true } : {})}
              >
                Remove bundle
              </s-button>
            )}
          </s-stack>
        </s-section>
      )}
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
