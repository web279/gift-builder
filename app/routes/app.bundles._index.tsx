// Fixed-price bundles: list of bundle products managed by the app.
import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useLoaderData, useNavigate } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import { listBundles } from "../lib/bundles.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin } = await authenticate.admin(request);
  return { bundles: await listBundles(admin) };
};

export default function BundlesIndex() {
  const { bundles } = useLoaderData<typeof loader>();
  const navigate = useNavigate();

  return (
    <s-page heading="Fixed-price bundles">
      <s-button slot="primary-action" variant="primary" onClick={() => navigate("/app/bundles/new")}>
        Create bundle
      </s-button>

      <s-section padding="none">
        {bundles.length === 0 ? (
          <s-box padding="large">
            <s-stack direction="block" gap="base" alignItems="center">
              <s-heading>No bundles yet</s-heading>
              <s-paragraph>
                A bundle is a product sold at a fixed price where the customer picks one item per
                slot (the product or one of its siblings, plus its size). Every combination is
                generated as a native Shopify bundle variant.
              </s-paragraph>
              <s-button variant="primary" onClick={() => navigate("/app/bundles/new")}>
                Create bundle
              </s-button>
            </s-stack>
          </s-box>
        ) : (
          <s-table>
            <s-table-header-row>
              <s-table-header listSlot="primary">Bundle</s-table-header>
              <s-table-header>Price</s-table-header>
              <s-table-header>Products</s-table-header>
              <s-table-header>Combinations</s-table-header>
              <s-table-header listSlot="secondary">Status</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {bundles.map((b) => (
                <s-table-row key={b.productId}>
                  <s-table-cell>
                    <s-stack direction="inline" gap="small-200" alignItems="center">
                      {b.image && <s-thumbnail src={b.image} alt={b.title} size="small" />}
                      <s-link href={`/app/bundles/${b.numericId}`}>{b.title}</s-link>
                    </s-stack>
                  </s-table-cell>
                  <s-table-cell>
                    {b.price ? `$${b.price}` : "—"}
                    {b.price && b.compareAtPrice ? ` (was $${b.compareAtPrice})` : ""}
                  </s-table-cell>
                  <s-table-cell>{b.slots}</s-table-cell>
                  <s-table-cell>{b.combinations}</s-table-cell>
                  <s-table-cell>
                    <s-badge tone={b.status === "active" && b.productStatus === "ACTIVE" ? "success" : "neutral"}>
                      {b.productStatus !== "ACTIVE" ? "Product not active" : b.status === "active" ? "Active" : "Draft"}
                    </s-badge>
                  </s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
        )}
      </s-section>

      <s-section slot="aside" heading="Show it on the store">
        <s-ordered-list>
          <s-list-item>Create the bundle here and generate its combinations.</s-list-item>
          <s-list-item>
            In the product admin, assign the bundle product the{" "}
            <s-text type="strong">custom-bundle</s-text> theme template.
          </s-list-item>
          <s-list-item>
            Keep the base variant with inventory tracked and 0 stock, so only the combinations
            can be bought.
          </s-list-item>
        </s-ordered-list>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
