#!/usr/bin/env python3
"""Apply the Gift Builder "fixed-price bundle" mode to the Little Imports theme.

Usage:  python theme-patches/apply_bundle_mode.py "<path to downloaded theme folder>"

Requires the theme to already contain the fixed-bundle section with sibling support
(fixed-bundle-sibling-group snippet). Safe to run once per theme copy: each step asserts
the original code is still there and stops if the theme was already patched.
Code comments in the theme are in English on purpose.
"""
import json, os, re, sys

THEME = sys.argv[1] if len(sys.argv) > 1 else "."
os.chdir(THEME)

def edit(path, fn):
    raw = open(path, "rb").read().decode()
    crlf = "\r\n" in raw
    s = fn(raw.replace("\r\n", "\n"))
    open(path, "wb").write((s.replace("\n", "\r\n") if crlf else s).encode())
    print("patched", path)

# ---------------------------------------------------------------- section ----
SECTION_PATCH = r'''
import re
p='sections/fixed-bundle.liquid'
raw=open(p,'rb').read().decode(); crlf='\r\n' in raw; s=raw.replace('\r\n','\n')
assert 'bundle_mode' not in s, 'already patched'
schema_at=s.index('{% schema %}')
body,schema=s[:schema_at],s[schema_at:]

# 0. oos behavior through a variable (bundle mode forces 'lock')
n=body.count('section.settings.oos_behavior'); assert n==13, n
body=body.replace('section.settings.oos_behavior','oos_behavior')

# 1. bundle mode detection
old="""  assign product_blocks = section.blocks | where: 'type', 'product'
"""
assert body.count(old)==1
body=body.replace(old, old+"""
  # Fixed-price bundle product (Gift Builder app): on a product that has gift_bundle.slots,
  # the slots come from that metafield instead of the section blocks, the price is the fixed
  # bundle price, and "Add to cart" adds the pre-generated bundle variant ("Set #XXXXXXXX")
  # that matches the customer's selection.
  assign bundle_mode = false
  assign bundle_price = 0
  assign bundle_handle = ''
  assign loop_items = product_blocks
  if product != blank and product.metafields.gift_bundle.slots.value != blank
    assign bundle_mode = true
    assign bundle_handle = product.handle
    assign bundle_config = product.metafields.gift_bundle.config.value
    assign loop_items = product.metafields.gift_bundle.slots.value
    if bundle_config.price != blank
      assign bundle_price = bundle_config.price | times: 100 | round
    else
      assign bundle_price = product.price
    endif
  endif
  assign oos_behavior = section.settings.oos_behavior
  if bundle_mode
    # A bundle can only be bought complete.
    assign oos_behavior = 'lock'
  endif
""")
old="""  assign bundle_qty = 0
  for product_block in product_blocks
"""
assert body.count(old)==1
body=body.replace(old,"""  assign bundle_qty = 0
  for product_block in product_blocks
    # The bundle is a single cart item, so no "(N)" counter on the button.
    if bundle_mode
      break
    endif
""")

# 2. loops over blocks or bundle slots
pat=re.compile(r'(?P<i>[ ]*)\{%- for block in product_blocks -%\}\n(?P<j>[ ]*)\{% assign product = block\.settings\.product %\}\n')
def rep(m):
    i,j=m.group('i'),m.group('j')
    return (f"{i}{{%- for loop_item in loop_items -%}}\n"
            f"{j}{{%- liquid\n"
            f"{j}  if bundle_mode\n"
            f"{j}    assign product = loop_item\n"
            f"{j}    assign block = nil\n"
            f"{j}    assign item_block_id = 'slot-' | append: forloop.index\n"
            f"{j}  else\n"
            f"{j}    assign block = loop_item\n"
            f"{j}    assign product = block.settings.product\n"
            f"{j}    assign item_block_id = block.id\n"
            f"{j}  endif\n"
            f"{j}-%}}\n")
body,n=pat.subn(rep,body); assert n==3, n
n=body.count('block_id: block.id,'); assert n==3,n
body=body.replace('block_id: block.id,','block_id: item_block_id,')
pat=re.compile(r'(?P<i>[ ]*)assign qty = block\.settings\.quantity \| default: 1 \| at_least: 1\n')
def rep2(m):
    i=m.group('i')
    return (m.group(0)+f"{i}if bundle_mode\n"
            f"{i}  assign qty = bundle_config.slots[forloop.index0].quantity | default: 1 | at_least: 1\n"
            f"{i}endif\n")
body,n=pat.subn(rep2,body); assert n==3,n

# 3. totals: fixed bundle price
pat=re.compile(r'(?P<i>[ ]*)assign total = subtotal \| minus: saving\n(?P=i)if total < 0\n(?P=i)  assign total = 0\n(?P=i)endif\n')
def rep3(m):
    i=m.group('i')
    return (m.group(0)+f"{i}if bundle_mode\n"
            f"{i}  assign total = bundle_price\n"
            f"{i}  assign saving = subtotal | minus: bundle_price | at_least: 0\n"
            f"{i}endif\n")
body,n=pat.subn(rep3,body); assert n==3,n

# 4. save badge shows the amount in bundle mode
n=body.count("{%- if section.settings.unit == 'percentage' -%}"); assert n==3,n
body=body.replace("{%- if section.settings.unit == 'percentage' -%}","{%- if section.settings.unit == 'percentage' and bundle_mode == false -%}")

# 5. xFixedBundle gets the bundle price + handle
old="{{ bundle_qty }}, '{{ sold_out_label_js }}')"
n=body.count(old); assert n==3,n
body=body.replace(old,"{{ bundle_qty }}, '{{ sold_out_label_js }}', {{ bundle_price }}, '{{ bundle_handle }}')")

# 6. add to cart: resolve the bundle variant first
old="""@click.prevent="handleAddToCart($el, '.x-products-list-container-{{ section.id }}', '.product-form:not(.oos):not(.fb-sib-off)', '{{ settings.name_edt | default: "Note" }}')\""""
n=body.count(old); assert n==3,n
new="""{%- if bundle_mode -%}
                  @click.prevent="resolveBundleVariant().then((ok) => ok && handleAddToCart($el, '.x-products-list-container-{{ section.id }}', '.fb-bundle-form', '{{ settings.name_edt | default: "Note" }}'))"
                {%- else -%}
                  """+old+"""
                {%- endif -%}"""
body=body.replace(old,new)
n=body.count(""":class="loading && 'invisible'\""""); assert n==3,n
body=body.replace(""":class="loading && 'invisible'\"""",""":class="(loading || resolving) && 'invisible'\"""")
n=body.count('x-cloak x-show="loading" class="w-4 h-4 absolute'); assert n==3,n
body=body.replace('x-cloak x-show="loading" class="w-4 h-4 absolute','x-cloak x-show="loading || resolving" class="w-4 h-4 absolute')

# 7. hidden bundle form + error message after each add-all button
parts=body.split('id="add-all-button-{{ section.id }}"')
assert len(parts)==4
for k in range(1,4):
    seg=parts[k]
    i=seg.index('</button>')+len('</button>')
    seg=seg[:i]+"""
          {%- if bundle_mode -%}
            {%- # Filled by resolveBundleVariant() with the bundle variant that matches the selection -%}
            <form class="fb-bundle-form hidden" aria-hidden="true">
              <input type="hidden" class="product-id" value="">
              <input type="hidden" class="product-qty" value="1">
            </form>
            <p x-cloak x-show="bundleError" x-text="bundleError" class="fb-bundle-error w-full text-center text-[rgba(var(--color-error))]" role="alert"></p>
          {%- endif -%}"""+seg[i:]
    parts[k]=seg
body='id="add-all-button-{{ section.id }}"'.join(parts)

old="""    assign bundle_config = product.metafields.gift_bundle.config.value
"""
assert body.count(old)==1
body=body.replace(old, old+"""    # Draft bundles are shown but can't be added to cart.
    if bundle_config.status == 'draft'
      assign bundle_draft = true
    endif
""")
old="""  assign bundle_mode = false
"""
assert body.count(old)==1
body=body.replace(old, old+"""  assign bundle_draft = false
""")
pat=re.compile(r'(?P<i>[ ]*)  assign saving = subtotal \| minus: bundle_price \| at_least: 0\n')
body,n=pat.subn(lambda m: m.group(0)+f"{m.group('i')}  if bundle_draft\n{m.group('i')}    assign can_add_all = false\n{m.group('i')}  endif\n", body)
assert n==3, n
s=body+schema
open(p,'wb').write((s.replace('\n','\r\n') if crlf else s).encode())
print('section ok')
'''

# ------------------------------------------------------------ javascript ----
JS_PATCH = r'''
import sys
for p in ['assets/fixed-bundle.js','assets/theme-editor-alpine-custom.js']:
    raw=open(p,'rb').read().decode(); crlf='\r\n' in raw; s=raw.replace('\r\n','\n')
    st=s.index("Alpine.data('xFixedBundle'"); en=s.index("}));",st); blk=s[st:en]
    assert 'resolveBundleVariant' not in blk
    old="""        initialBundleQty,
        soldOutLabel
      ) => ({"""
    assert blk.count(old)==1, p
    blk=blk.replace(old,"""        initialBundleQty,
        soldOutLabel,
        bundlePrice = 0,
        bundleHandle = ''
      ) => ({""")
    old="""        soldOut: false,"""
    assert blk.count(old)==1
    blk=blk.replace(old,"""        soldOut: false,
        // Fixed-price bundle product mode (Gift Builder app)
        resolving: false,
        bundleError: '',""",1)
    # fixed bundle price overrides the computed discount
    old="""          const discountedTotal = Math.max(sellingSubtotal - saving, 0);"""
    assert blk.count(old)==1
    blk=blk.replace(old,"""          let discountedTotal = Math.max(sellingSubtotal - saving, 0);
          if (Number(bundlePrice) > 0) discountedTotal = Number(bundlePrice);""")
    old="""          if (discountType == 'fixed_amounts') {
            const savedAmount"""
    assert blk.count(old)==1
    blk=blk.replace(old,"""          if (discountType == 'fixed_amounts' || Number(bundlePrice) > 0) {
            const savedAmount""")
    # helpers
    old="""        _getCards() {"""
    assert blk.count(old)==1
    blk=blk.replace(old,"""        /**
         * Bundle combo key, identical to the Gift Builder app (app/lib/bundles.server.ts):
         * merge by variant id, sort by numeric id, "id:qty" joined with "|",
         * SHA-256 hex, first 8 chars upper case -> option value "Set #XXXXXXXX".
         */
        async _bundleComboValue(components) {
          const merged = new Map();
          components.forEach(({ id, qty }) => merged.set(id, (merged.get(id) || 0) + qty));
          const canonical = [...merged.entries()]
            .sort((a, b) => a[0] - b[0])
            .map(([id, qty]) => `${id}:${qty}`)
            .join('|');
          const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
          const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
          return `Set #${hex.slice(0, 8).toUpperCase()}`;
        },
        /**
         * Find the bundle variant for the current selection and put its id in the hidden
         * .fb-bundle-form, so handleAddToCart() adds that single bundle line.
         * Resolves to true when the bundle can be added.
         */
        async resolveBundleVariant() {
          if (!bundleHandle || this.resolving) return false;
          this.bundleError = '';

          const components = [];
          let incomplete = false;
          this._getCards().forEach((card) => {
            const form = card.querySelector('.product-form');
            const id = Number(form?.querySelector('.product-id')?.value);
            if (!id) {
              incomplete = true;
              return;
            }
            components.push({ id, qty: Number(form.querySelector('.product-qty')?.value) || 1 });
          });
          if (incomplete || !components.length) {
            this.bundleError = 'Please choose an option for every product.';
            return false;
          }

          this.resolving = true;
          try {
            const value = await this._bundleComboValue(components);
            const response = await fetch('/api/2026-10/graphql.json', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
              body: JSON.stringify({
                query: `query BundleVariant($handle: String!, $value: String!) {
                  product(handle: $handle) {
                    variantBySelectedOptions(selectedOptions: [{ name: "Bundle", value: $value }]) {
                      id
                      availableForSale
                    }
                  }
                }`,
                variables: { handle: bundleHandle, value }
              })
            });
            const json = await response.json();
            const variant = json?.data?.product?.variantBySelectedOptions;
            if (!variant) {
              this.bundleError = 'This combination is not available right now.';
              return false;
            }
            if (!variant.availableForSale) {
              this.bundleError = soldOutLabel;
              return false;
            }
            const bundleForm = this.sectionEl?.querySelector('.fb-bundle-form');
            if (!bundleForm) return false;
            bundleForm.querySelector('.product-id').value = variant.id.split('/').pop();
            return true;
          } catch (error) {
            console.error('[fixed-bundle] could not resolve the bundle variant', error);
            this.bundleError = 'Something went wrong, please try again.';
            return false;
          } finally {
            this.resolving = false;
          }
        },
        _getCards() {""")
    s=s[:st]+blk+s[en:]
    open(p,'wb').write((s.replace('\n','\r\n') if crlf else s).encode())
    print('ok',p)
'''

def _section():
    exec(SECTION_PATCH, {})

def _js():
    exec(JS_PATCH, {})

# ------------------------------------------------------------------ cart ----
def _cart():
    def cart(s):
        old = "{%- if item.product.has_only_default_variant == false -%}"
        assert s.count(old) == 2, s.count(old)
        return s.replace(old, "{%- if item.product.has_only_default_variant == false and item.product.metafields.gift_bundle.slots == blank -%}")
    edit("snippets/cart-drawer.liquid", cart)
    edit("sections/main-cart-items.liquid", cart)

    def drawer(s):
        old = "child-item pt-3 flex relative{% if is_rtl %}"
        assert s.count(old) == 1
        return s.replace(old, "child-item{% if is_component %} fb-bundle-component{% endif %} pt-3 flex relative{% if is_rtl %}")
    edit("snippets/drawer-child-item.liquid", drawer)

    def cartchild(s):
        old = "cart-item child-cart-item{% if is_last %}"
        assert s.count(old) == 1
        return s.replace(old, "cart-item child-cart-item{% if is_component %} fb-bundle-component{% endif %}{% if is_last %}")
    edit("snippets/cart-child-item.liquid", cartchild)

    def css(s):
        assert "fb-bundle-component" not in s
        return s.rstrip("\n") + """

/* Native bundle components (Shopify bundles / Gift Builder fixed-price bundles):
   the price is the bundle's, so hide the prorated component prices, and components
   can only be removed together with the bundle. */
.fb-bundle-component .price,
.fb-bundle-component [id^="remove-"],
.fb-bundle-component [id^="loading-"] {
  display: none !important;
}
"""
    edit("assets/theme.css.liquid", css)

# ---------------------------------------------------------- slot siblings ----
def _slot_siblings():
    """Bundle slots with includeSiblings == false only show the slot product (no sibling swatches)."""
    def fn(s):
        assert "item_siblings_key" not in s
        pat = re.compile(r"^( *)assign qty = bundle_config\.slots\[forloop\.index0\]\.quantity \| default: 1 \| at_least: 1\n( *)endif\n", re.M)
        found = pat.findall(s)
        assert len(found) == 3, len(found)

        def add(m):
            i, e = m.group(1), m.group(2)
            return (m.group(0)
                    + f"{e}# Siblings are offered unless the bundle slot turns them off (includeSiblings: false).\n"
                    + f"{e}assign item_siblings_key = siblings_key\n"
                    + f"{e}if bundle_mode and bundle_config.slots[forloop.index0].includeSiblings == false\n"
                    + f"{i}assign item_siblings_key = blank\n"
                    + f"{e}endif\n")
        s = pat.sub(add, s)
        assert s.count("siblings_key: siblings_key,") == 3
        return s.replace("siblings_key: siblings_key,", "siblings_key: item_siblings_key,")
    edit("sections/fixed-bundle.liquid", fn)

# ------------------------------------------------------- bundle compare-at ----
def _bundle_compare_at():
    """Bundle price display: no sum of the products and no saved amount. When the bundle has a
    compare-at price (gift_bundle.config.compareAtPrice), only a "Save N%" badge is shown."""
    def rep(s, old, new):
        assert s.count(old) == 1, old[:80]
        return s.replace(old, new)

    def fn(s):
        assert "bundle_pct" not in s
        # 1. Percentage from the bundle compare-at price (computed once, with the bundle config).
        s = rep(s, '''    if bundle_config.price != blank
      assign bundle_price = bundle_config.price | times: 100 | round
    else
      assign bundle_price = product.price
    endif
''', '''    if bundle_config.price != blank
      assign bundle_price = bundle_config.price | times: 100 | round
    else
      assign bundle_price = product.price
    endif
    # Sale badge: percentage off the bundle compare-at price (no compare-at = no badge).
    assign bundle_pct = 0
    if bundle_config.compareAtPrice != blank
      assign bundle_compare = bundle_config.compareAtPrice | times: 100 | round
      if bundle_compare > bundle_price
        assign bundle_pct = bundle_compare | minus: bundle_price | times: 100.0 | divided_by: bundle_compare | round
      endif
    endif
''')
        # 2. In each layout: "saving" only drives the badge, and the badge shows the percentage.
        old = "assign saving = subtotal | minus: bundle_price | at_least: 0"
        assert s.count(old) == 3
        s = s.replace(old, "assign saving = bundle_pct\n          assign pct = bundle_pct")
        old = "{%- if section.settings.unit == 'percentage' and bundle_mode == false -%}"
        assert s.count(old) == 3
        s = s.replace(old, "{%- if bundle_mode or section.settings.unit == 'percentage' -%}")
        # 3. Never show the crossed-out sum of the products for a bundle.
        s = rep(s, '''  .fixed-bundle-{{ section.id }} .fb-was {
    color: rgba(var(--colors-price-sale), 0.5);
    font-size: {{ text_size | times: 0.875 }}rem;
    text-decoration: line-through;
  }
''', '''  .fixed-bundle-{{ section.id }} .fb-was {
    color: rgba(var(--colors-price-sale), 0.5);
    font-size: {{ text_size | times: 0.875 }}rem;
    text-decoration: line-through;
  }
  {%- if bundle_mode %}
  /* Bundles show their fixed price only (plus the % badge when on sale), not the products' sum. */
  .fixed-bundle-{{ section.id }} .fb-was { display: none !important; }
  {%- endif %}
''')
        return s
    edit("sections/fixed-bundle.liquid", fn)

# ---------------------------------------------------------------- cards ----
def _cards():
    """Bundles are bought from their own page: no quick add / quick view on product cards
    (they would open the generic product form with the internal "Bundle: Set #..." option)."""
    guard = (
        "{indent}# Fixed-price bundles (Gift Builder) are bought from their own page:\n"
        "{indent}# no quick add / quick view on the card.\n"
        "{indent}if card_product.metafields.gift_bundle.slots != blank\n"
        "{indent}  assign disable_quickview = true\n"
        "{indent}endif\n"
    )

    def add_guard(s):
        assert "gift_bundle.slots" not in s
        m = re.search(r"^( *)assign first_variant = card_product\.selected_or_first_available_variant\n", s, re.M)
        assert m
        return s[: m.end()] + guard.format(indent=m.group(1)) + s[m.end():]

    for f in ("snippets/card-product.liquid", "snippets/card-product-list-layout.liquid",
              "snippets/card-product-shop-the-look.liquid"):
        edit(f, add_guard)

    def complementary(s):
        old = '{% unless card_product.has_only_default_variant %}\n        <div x-show="$store.xQuickView.enabled"'
        assert s.count(old) == 1
        return s.replace(old, '{% unless card_product.has_only_default_variant or card_product.metafields.gift_bundle.slots != blank %}\n        <div x-show="$store.xQuickView.enabled"')
    edit("snippets/card-product-complementary.liquid", complementary)

# -------------------------------------------------------------- template ----
def _template(source="templates/page.build-your-box-2.json", section_key="fixed_bundle_zypLUB"):
    raw = open(source, encoding="utf-8").read()
    data = json.loads(re.sub(r"^\s*/\*[\s\S]*?\*/", "", raw))
    settings = dict(data["sections"][section_key]["settings"])
    settings["discount_amount"] = ""
    tpl = {"sections": {"fixed_bundle": {"type": "fixed-bundle", "blocks": {}, "block_order": [], "settings": settings}},
           "order": ["fixed_bundle"]}
    open("templates/product.custom-bundle.json", "w", encoding="utf-8").write(json.dumps(tpl, indent=2, ensure_ascii=False) + "\n")
    print("created templates/product.custom-bundle.json")

if __name__ == "__main__":
    _section()
    _slot_siblings()
    _bundle_compare_at()
    _js()
    _cart()
    _cards()
    _template()
    print("done")
