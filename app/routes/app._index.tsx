import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useLoaderData, useNavigate } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import { ensureDefinition, listBuilders } from "../lib/builder.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  await ensureDefinition(admin, session.shop);
  const builders = await listBuilders(admin);
  return {
    shop: session.shop,
    apiKey: process.env.SHOPIFY_API_KEY || "",
    builders: builders.map((b) => ({
      id: b.id!,
      handle: b.handle,
      title: b.title,
      status: b.status,
      steps: b.config.steps.length,
      updatedAt: b.updatedAt,
    })),
  };
};

export default function Index() {
  const { builders, shop, apiKey } = useLoaderData<typeof loader>();
  const navigate = useNavigate();
  const storeHandle = shop.replace(".myshopify.com", "");
  // Deep link that opens the theme editor on a page template with our app block ready to add.
  const themeEditorUrl = `https://admin.shopify.com/store/${storeHandle}/themes/current/editor?template=page&addAppBlockId=${apiKey}/gift-builder&target=newAppsSection`;

  return (
    <s-page heading="Gift box builders">
      <s-button
        slot="primary-action"
        variant="primary"
        onClick={() => navigate("/app/builders/new")}
      >
        Create builder
      </s-button>

      <s-section padding="none">
        {builders.length === 0 ? (
          <s-box padding="large">
            <s-stack direction="block" gap="base" alignItems="center">
              <s-heading>No builders yet</s-heading>
              <s-paragraph>
                Create a step-by-step gift box builder. Steps, products and
                styles are stored in Shopify metaobjects (no external database).
              </s-paragraph>
              <s-button
                variant="primary"
                onClick={() => navigate("/app/builders/new")}
              >
                Create builder
              </s-button>
            </s-stack>
          </s-box>
        ) : (
          <s-table>
            <s-table-header-row>
              <s-table-header listSlot="primary">Builder</s-table-header>
              <s-table-header>Handle</s-table-header>
              <s-table-header>Steps</s-table-header>
              <s-table-header listSlot="secondary">Status</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {builders.map((b) => (
                <s-table-row key={b.id}>
                  <s-table-cell>
                    <s-link
                      href={`/app/builders/${encodeURIComponent(b.id)}`}
                    >
                      {b.title}
                    </s-link>
                  </s-table-cell>
                  <s-table-cell>
                    <s-text>{b.handle}</s-text>
                  </s-table-cell>
                  <s-table-cell>{b.steps}</s-table-cell>
                  <s-table-cell>
                    <s-badge tone={b.status === "active" ? "success" : "neutral"}>
                      {b.status === "active" ? "Active" : "Draft"}
                    </s-badge>
                  </s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
        )}
      </s-section>

      <s-section slot="aside" heading="Add the builder to your store">
        <s-ordered-list>
          <s-list-item>
            Create a page (Online Store → Pages), e.g. “Build a box”, and
            assign it a new page template.
          </s-list-item>
          <s-list-item>
            In the theme editor add the <s-text type="strong">Gift box builder</s-text>{" "}
            app block to that template and paste the builder handle.
          </s-list-item>
          <s-list-item>Set the builder status to Active and save.</s-list-item>
        </s-ordered-list>
        <s-button href={themeEditorUrl} target="_top">
          Open theme editor
        </s-button>
      </s-section>

      <s-section slot="aside" heading="How it shows in the cart">
        <s-paragraph>
          The packaging (or a fixed “gift box” product) is added as the parent
          line and every product chosen is added as a nested line under it.
          The gift message is saved as line item properties on the parent.
        </s-paragraph>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
