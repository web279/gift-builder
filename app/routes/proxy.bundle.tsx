// App proxy endpoint: POST https://<shop>/apps/gift-builder/bundle
// Shopify forwards it (signed) to <app_proxy url>/bundle = this route.
//
// Body: { "bundleProductId": "123", "items": [{ "slot": 0, "variantId": "456" }, ...] }
// Response: { "variantId": "789", "created": true } -> the theme adds it with /cart/add.js
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import {
  BundleError,
  resolveBundleVariant,
  toNumericId,
  type SelectionItem,
} from "../lib/bundles.server";

const MAX_ITEMS = 25;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  // Validates the proxy signature so the endpoint can be used as a health check.
  await authenticate.public.appProxy(request);
  return json({ ok: true });
};

export const action = async ({ request }: ActionFunctionArgs) => {
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);

  // Throws a 400/401 response if the request isn't a valid, signed proxy request.
  const { session, admin } = await authenticate.public.appProxy(request);
  if (!session || !admin) {
    return json({ error: "App is not installed on this store", code: "not_installed" }, 401);
  }

  let body: { bundleProductId?: unknown; items?: unknown } | null;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Invalid request", code: "bad_json" }, 400);
  }

  const bundleProductId = String(body?.bundleProductId || "");
  const items: SelectionItem[] = Array.isArray(body?.items) ? body.items.slice(0, MAX_ITEMS + 1) : [];
  if (!/^(\d+|gid:\/\/shopify\/Product\/\d+)$/.test(bundleProductId) || items.length > MAX_ITEMS) {
    return json({ error: "Invalid request", code: "bad_request" }, 400);
  }

  try {
    const result = await resolveBundleVariant(admin, session.shop, bundleProductId, items);
    return json({ variantId: toNumericId(result.variantId), created: result.created });
  } catch (error) {
    if (error instanceof BundleError) {
      return json({ error: error.message, code: error.code }, error.status);
    }
    console.error("[bundle proxy]", session.shop, error);
    return json({ error: "Something went wrong, please try again", code: "server_error" }, 500);
  }
};
