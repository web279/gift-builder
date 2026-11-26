# Gift Box Builder (Shopify custom app)

Step-by-step gift box builder inspired by Giftship's Box Builder (“Stack” theme):
packaging → products → gift card → gift message → add to cart. Upsells, date picker,
box-size pricing tiers and multi-ship are intentionally **not** included in this version.

## What's inside

| Part | Path | Purpose |
|---|---|---|
| Admin app (React Router + Polaris web components) | `app/` | Create/edit builders: steps, product sources, min/max, container, texts, colors and sizes |
| Builder storage | `shopify.app.toml` → `[metaobjects.app.gift_box_builder]` | One app-owned metaobject entry per builder (`$app:gift_box_builder`) |
| Theme app extension | `extensions/gift-builder/` | “Gift box builder” app block (Liquid + vanilla JS + CSS) |

### Storage decision (why metaobjects, and why also an app metafield)

* **Metaobject = source of truth.** Declared in `shopify.app.toml`, so it's created on deploy,
  versioned with the code and visible (read-only) in *Content → Metaobjects*. No external DB.
* **App-data metafield = published copy for the storefront.** App-owned metaobjects are not
  reliably readable from theme app extension Liquid, while `app.metafields.*` is. On every
  save the app writes `app.metafields.gift_builder.builder_<handle>` (+ an `index`).
* **Prisma/SQLite is only used for OAuth sessions** (template default). It stores no builder
  data. For production you can keep SQLite on a volume or swap to another session storage.

### Products per step

Each product step uses one source:

* **Manual** – resource picker (stores product IDs).
* **Tag(s)** – products with ANY of the tags.
* **Collection** – products of a collection.

The storefront loads products with the **tokenless Storefront API** (`/api/2026-10/graphql.json`)
using `@inContext(country, language)`, so prices/currency follow Shopify Markets and stock is
live. Tokenless access supports `products(query: "tag:…")` (verified), so no storefront token
or `unauthenticated_*` scopes are needed. Only products published to the Online Store appear.

### How the box looks in the cart

The box is added with the Cart AJAX API as **one parent line + nested lines** (`parent_id`,
[nested cart lines](https://shopify.dev/docs/apps/build/product-merchandising/nested-cart-lines)):

```
Wicker Basket            ← parent (container step item, or a fixed “Gift box” variant)
  To: Ana · From: Alvaro · Gift message: …   (line item properties)
  ↳ Dark Chocolate ×1    ← nested lines (parent_relationship.parent_key = basket line)
  ↳ Cookies – 4 pack ×2
```

* Removing the parent removes the whole box (Shopify behavior).
* Two boxes with the same packaging stay separate (each parent has a unique `_gift_box` id).
* Checkout and the order keep the nested structure. No Shopify Function is used, so it works
  on **any plan** (custom apps with Functions require Shopify Plus).
* Shopify does not let the Cart AJAX API lock nested lines (`can_remove` / `can_update_quantity`
  can't be set), and themes render them as normal rows. That's what the cart embed below fixes.

### Gift box cart display (app embed) – one line per box, like Giftship

Enable it in **Theme editor → App embeds → Gift box cart display**. On the cart page and the
cart drawer it:

* hides the nested rows of each gift box (rows with `data-parent-key` = a gift box parent),
* lists the contents under the box (`2× Product – Variant  $40.00`) and the box total,
* shows the box total as the line price (optional),
* hides the box quantity selector (the trash icon removes the whole box),
* counts each box as 1 item in the cart icon (optional).

First paint is done in Liquid (no flicker); `gift-cart.js` keeps it in sync when the theme
re-renders the cart. It relies on Horizon's markup (`[data-key]`, `[data-parent-key]`,
`.cart-items__details`, `.cart-items__price`, `.cart-bubble__text-count`). Other themes need
those selectors adjusted. Tested on Horizon 4.2 (cart page).

## Local development (development store)

Requirements: Node ≥ 22.12, Shopify CLI, a Partner/Dev Dashboard account and a dev store.

```bash
npm install
npm run config:link     # create/link the app in your Dev Dashboard (fills client_id)
npm run dev             # shopify app dev – tunnel, installs on the dev store, deploys
                        # the metaobject definition and the theme extension preview
```

1. Open the app → **Create builder**. The default template already has 4 steps
   (Packaging [container], Products, Gift card, Gift message). Choose products/tags,
   set **Status = Active** and **Save**. Copy the **handle**.
2. Online Store → Pages → create “Build a box” with a new page template.
3. Theme editor → that template → **Add block → Apps → Gift box builder** → paste the handle
   (empty = first active builder). The aside link “Open theme editor” deep-links there.
4. Test on desktop and mobile, then check the cart.

Deploy a version with `npm run deploy` when ready to install on the client store.

## Production hosting (Vercel + Neon) – same setup as the Retailers app

The admin runs on Vercel (deployed from GitHub); OAuth sessions live in Neon Postgres
(Prisma). Builder data stays in Shopify (metaobjects + app metafields). The storefront
block/embed don't use this server.

1. **Neon** (same account as Retailers): create a database for this app (e.g. `gift_builder`)
   – don't share the Retailers database, both apps use a `Session` table. Copy the **pooled**
   connection string into `.env` as `DATABASE_URL` (see `.env.example`).
2. **Create the table**: `npm run setup` (prisma generate + migrate deploy against Neon).
   Run it again whenever a new migration is added.
3. **Production Shopify app**: `shopify app config link` → create a new app → copy scopes,
   webhooks and `[metaobjects.app.gift_box_builder]` into the new `shopify.app.<name>.toml`.
4. **GitHub + Vercel**: push the project to a repo (e.g. `web279/gift-builder`), import it in
   Vercel (Framework: React Router; build script already runs `prisma generate`).
   Environment variables: `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET`, `SCOPES` (same as TOML),
   `SHOPIFY_APP_URL` (the Vercel URL), `DATABASE_URL`, `NODE_ENV=production`.
5. In the production TOML: `application_url = "<vercel url>"` and
   `[auth] redirect_urls = [ "<vercel url>/auth/callback" ]`; then `npm run deploy`.
6. **IP allowlist** (required for custom apps installed outside your org): ASN `14618`
   limited to United States, same as Retailers. Verify with the API logs after saving a builder.
7. Dev Dashboard → Distribution → **Custom distribution** → client store → install link.

## Gift box analytics (admin → Analytics)

Dashboard computed on the fly from orders (no database): boxes sold, box revenue, average
box value, orders with boxes, average items per box, % with gift message, boxes per day,
best-selling packaging, most included products and recent orders with boxes. Filters:
period (7–60 days), builder, and which orders to analyze.

How boxes are detected: every builder line has the `_gift_box` property; the parent line
also has `_gift_builder`. Cancelled and test orders are excluded.

**Optional Shopify Flow tag (recommended).** Shopify can't search orders by line item
property, so without a tag the app downloads every order of the period and inspects it.
With a tag it only downloads box orders:

1. Shopify Flow → Create workflow → trigger **Order created**.
2. Condition: **Order / Line items / Custom attributes / Key** *is equal to* `_gift_box`
   (“at least one of” line items).
3. Action: **Add order tags** → `gift-box`.

“Auto” mode uses the tag when at least one tagged order exists in the period, otherwise it
scans all orders. Note: orders placed before the workflow existed aren't tagged — use “All
orders” for those periods.

Scope: `read_orders` covers the last 60 days. Request `read_all_orders` in the Dev Dashboard
for older history.

## Other themes

The cart embed targets Horizon. For a Dawn-based theme, either adapt the selectors in
`extensions/gift-builder/assets/gift-cart.js` or edit the theme: in `main-cart-items.liquid` /
`cart-drawer.liquid` skip rows where `item.parent_relationship` is set and list
`item.parent_relationship`'s children under the parent line.

## Storefront events

`document` receives `gift-builder:added` (`detail: { items, builder }`) after a successful add,
useful to refresh a cart drawer when *After adding → Stay* is selected.

## Known limitations / next steps

* Parent quantity is not linked to children → the cart embed hides the box quantity selector.
* The checkout still lists the nested lines under the box (Shopify's native nested display).
* Up to 250 products per step; variants beyond 30 per product aren't loaded.
* Box price tiers/discounts, upsells, date picker and multi-ship are out of scope.
* If the client is on Shopify Plus, a Cart Transform `lineExpand`/`merge` could later replace
  nested lines with a single priced bundle line (Giftship's approach).
