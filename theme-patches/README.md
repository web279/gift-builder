# Theme patches for fixed-price bundles

The bundle UI lives in the store theme (the `fixed-bundle` section), not in the app's theme
extension, so these theme changes have to be applied to every theme copy that should sell
bundles.

`apply_bundle_mode.py` applies them to a downloaded theme folder:

```
python theme-patches/apply_bundle_mode.py "C:\path\to\downloaded\theme"
```

What it changes:

- `sections/fixed-bundle.liquid`: "bundle mode" when the section is rendered on a product
  that has the `gift_bundle.slots` metafield (slots from the metafield, fixed price, adds the
  matching `Set #XXXXXXXX` bundle variant to the cart, draft bundles can't be added).
- `assets/fixed-bundle.js` and `assets/theme-editor-alpine-custom.js`: combo key (same
  algorithm as `app/lib/bundles.server.ts`), Storefront API lookup, fixed price totals.
- Cart drawer / cart page: hide the internal `Bundle: Set #...` option, and the prorated
  price and remove button of bundle components.
- `templates/product.custom-bundle.json`: product template with the `fixed-bundle` section,
  copied from `page.build-your-box-2`.

The script stops with an assertion error if the theme is already patched or the original
code changed; in that case patch by hand using the script as reference.
