/*
 * Gift box builder – storefront runtime (no dependencies).
 *
 * - Reads the builder payload published by the app (JSON script tag rendered by Liquid).
 * - Loads products through the tokenless Storefront API (manual IDs, tag search or collection),
 *   contextualised to the buyer's country/language so prices follow Shopify Markets.
 * - Adds the box with the Cart AJAX API as ONE parent line + nested child lines
 *   (`parent_id`), so themes/checkout/orders show the products grouped under the box.
 */
(function () {
  "use strict";

  if (window.__giftBuilderLoaded) return;
  window.__giftBuilderLoaded = true;

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------
  var esc = function (value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  };

  var numericId = function (gid) {
    return Number(String(gid).split("/").pop());
  };

  var uid = function () {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  };

  function formatMoney(amount, format) {
    var cents = Math.round(Number(amount || 0) * 100);
    var fmt = String(format || "${{amount}}").replace(/<[^>]*>/g, "");
    var withDelimiters = function (num, precision, thousands, decimal) {
      var fixed = (num / 100).toFixed(precision);
      var parts = fixed.split(".");
      var whole = parts[0].replace(/(\d)(?=(\d{3})+(?!\d))/g, "$1" + thousands);
      return parts[1] ? whole + decimal + parts[1] : whole;
    };
    return fmt.replace(/\{\{\s*(\w+)\s*\}\}/, function (_, key) {
      switch (key) {
        case "amount_no_decimals": return withDelimiters(cents, 0, ",", ".");
        case "amount_with_comma_separator": return withDelimiters(cents, 2, ".", ",");
        case "amount_no_decimals_with_comma_separator": return withDelimiters(cents, 0, ".", ",");
        case "amount_with_apostrophe_separator": return withDelimiters(cents, 2, "'", ".");
        case "amount_no_decimals_with_space_separator": return withDelimiters(cents, 0, " ", ",");
        case "amount_with_space_separator": return withDelimiters(cents, 2, " ", ",");
        default: return withDelimiters(cents, 2, ",", ".");
      }
    });
  }

  var PRODUCT_FIELDS =
    "fragment GBProduct on Product {" +
    "  id title handle availableForSale" +
    "  featuredImage { url(transform: { maxWidth: 600 }) altText }" +
    "  options { name optionValues { name } }" +
    "  variants(first: 30) { nodes {" +
    "    id title availableForSale" +
    "    price { amount } compareAtPrice { amount }" +
    "    image { url(transform: { maxWidth: 600 }) altText }" +
    "    selectedOptions { name value }" +
    "  } }" +
    "}";

  var MAX_PRODUCTS_PER_STEP = 250;
  var PAGE_SIZE = 50; // ~450 query cost, below the 1,000 tokenless limit

  // ---------------------------------------------------------------------------
  // Builder
  // ---------------------------------------------------------------------------
  function GiftBuilder(root) {
    this.root = root;
    this.config = JSON.parse(root.querySelector("[data-gb-config]").textContent);
    this.ctx = JSON.parse(root.querySelector("[data-gb-context]").textContent);
    this.steps = this.config.steps || [];
    this.t = this.config.texts || {};
    this.storageKey = "gift-builder:" + this.config.handle;
    this.products = {}; // stepId -> { status, items, error }
    this.tagSets = {}; // stepId -> { tag: Set(productId) | "loading" }
    this.parentVariant = null; // fixed parent variant data (variant mode)
    this.state = this.restore() || this.emptyState();
    this.view = { search: "", sort: null, filter: "", sheet: false, error: "", adding: false };
    this.modal = null;

    this.stretchWrapper();
    this.detectThemeFonts();
    this.applyStyle();
    this.renderShell();
    this.bind();
    this.goTo(Math.min(this.state.step, this.steps.length - 1), true);
    if (this.config.parent && this.config.parent.mode === "variant") this.loadParentVariant();
  }

  GiftBuilder.prototype.emptyState = function () {
    return { step: 0, maxStep: 0, selections: {}, messages: {} };
  };

  GiftBuilder.prototype.restore = function () {
    try {
      var raw = sessionStorage.getItem(this.storageKey);
      if (!raw) return null;
      var s = JSON.parse(raw);
      return s && s.selections ? s : null;
    } catch (e) {
      return null;
    }
  };

  GiftBuilder.prototype.persist = function () {
    try {
      sessionStorage.setItem(this.storageKey, JSON.stringify(this.state));
    } catch (e) {
      /* storage unavailable (private mode) – builder still works */
    }
  };

  // Fallback for browsers without :has() – see .shopify-app-block rule in the CSS.
  GiftBuilder.prototype.stretchWrapper = function () {
    var wrapper = this.root.parentElement;
    if (wrapper && wrapper.classList.contains("shopify-app-block")) {
      wrapper.style.alignSelf = "stretch";
      wrapper.style.width = "100%";
      wrapper.style.maxWidth = "100%";
    }
  };

  // Use the theme's own typography: measure a hidden heading placed inside the builder
  // (so the theme's h1-h6 rules apply, whatever variables or custom fonts it uses) and the
  // inherited body font, and expose them as CSS variables.
  GiftBuilder.prototype.detectThemeFonts = function () {
    var root = this.root;
    var probe = document.createElement("h2");
    probe.textContent = "Aa";
    probe.setAttribute("aria-hidden", "true");
    probe.style.cssText =
      "position:absolute;visibility:hidden;pointer-events:none;left:-9999px;top:0;margin:0;";
    root.appendChild(probe);
    var h = getComputedStyle(probe);
    var b = getComputedStyle(root.parentElement || document.body);
    var vars = {
      "--gb-font-heading": h.fontFamily,
      "--gb-font-heading-weight": h.fontWeight,
      "--gb-font-heading-style": h.fontStyle,
      "--gb-font-heading-transform": h.textTransform,
      "--gb-font-heading-spacing": h.letterSpacing,
      "--gb-font-body": b.fontFamily,
      "--gb-font-body-weight": b.fontWeight,
      "--gb-font-body-style": b.fontStyle,
    };
    probe.remove();
    for (var k in vars) if (vars[k]) root.style.setProperty(k, vars[k]);
  };

  GiftBuilder.prototype.titleFontClass = function () {
    return (this.config.style || {}).productTitleFont === "heading" ? "gb-font-heading" : "gb-font-body";
  };

  GiftBuilder.prototype.applyStyle = function () {
    var s = this.config.style || {};
    var ratio = { square: "1 / 1", portrait: "4 / 5", landscape: "4 / 3" }[s.imageRatio] || "1 / 1";
    var vars = {
      "--gb-primary": s.primaryColor,
      "--gb-primary-text": s.primaryTextColor,
      "--gb-secondary": s.secondaryColor,
      "--gb-secondary-text": s.secondaryTextColor,
      "--gb-bg": s.backgroundColor,
      "--gb-panel": s.panelColor,
      "--gb-text": s.textColor,
      "--gb-muted": s.mutedTextColor,
      "--gb-border": s.borderColor,
      "--gb-badge": s.saleBadgeColor,
      "--gb-error": s.errorColor,
      "--gb-radius": s.borderRadius + "px",
      "--gb-btn-h": s.buttonHeight + "px",
      "--gb-btn-fs": s.buttonFontSize + "px",
      "--gb-heading-fs": s.headingSize + "px",
      "--gb-step-fs": s.stepTitleSize + "px",
      "--gb-title-fs": s.productTitleSize + "px",
      "--gb-price-fs": s.priceSize + "px",
      "--gb-cols": s.columnsDesktop,
      "--gb-cols-m": s.columnsMobile,
      "--gb-ratio": ratio,
      "--gb-fit": s.imageFit,
      "--gb-max": s.maxWidth + "px",
      "--gb-steps": this.steps.length,
    };
    for (var k in vars) {
      if (vars[k] !== undefined && vars[k] !== null && vars[k] !== "" && String(vars[k]).indexOf("undefined") === -1) {
        this.root.style.setProperty(k, vars[k]);
      }
    }
  };

  // ---------------------------------------------------------------------------
  // Storefront API
  // ---------------------------------------------------------------------------
  GiftBuilder.prototype.sf = function (query, variables) {
    var ctx = this.ctx;
    var directive = "@inContext(country: " + ctx.country + ", language: " + ctx.language + ")";
    query = query.replace("@CTX", directive);
    return fetch("/api/" + ctx.apiVersion + "/graphql.json", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ query: query, variables: variables || {} }),
    })
      .then(function (r) { return r.json(); })
      .then(function (json) {
        if (json.errors && json.errors.length) throw new Error(json.errors[0].message);
        return json.data;
      });
  };

  // Product tags aren't readable with the tokenless Storefront API, but `tag:` searches
  // are. For each filter button we fetch the IDs of products having that tag and
  // intersect them with the step's products.
  GiftBuilder.prototype.loadFilterSets = function (step) {
    var self = this;
    var filters = step.filters || [];
    if (!filters.length || this.tagSets[step.id]) return;
    var sets = (this.tagSets[step.id] = {});
    filters.forEach(function (f) {
      if (sets[f.tag]) return;
      sets[f.tag] = "loading";
      var ids = new Set();
      var page = function (after, count) {
        return self
          .sf("query GBTagIds($q: String!, $after: String) @CTX {" +
            " products(first: 250, after: $after, query: $q) {" +
            " pageInfo { hasNextPage endCursor } nodes { id } } }",
            { q: 'tag:"' + String(f.tag).replace(/"/g, '\\"') + '"', after: after })
          .then(function (d) {
            d.products.nodes.forEach(function (n) { ids.add(n.id); });
            if (d.products.pageInfo.hasNextPage && count < 4) {
              return page(d.products.pageInfo.endCursor, count + 1);
            }
          });
      };
      page(null, 1)
        .catch(function (e) { console.error("[gift-builder] filter " + f.tag, e); })
        .then(function () {
          sets[f.tag] = ids;
          if (self.currentStep().id === step.id) self.renderGrid();
        });
    });
  };

  GiftBuilder.prototype.loadStep = function (step) {
    var self = this;
    if (step.type === "products") this.loadFilterSets(step);
    if (step.type !== "products" || this.products[step.id]) return Promise.resolve();
    this.products[step.id] = { status: "loading", items: [] };

    var collect = function (fetchPage) {
      var all = [];
      var next = function (after) {
        return fetchPage(after).then(function (conn) {
          all = all.concat(conn.nodes);
          if (conn.pageInfo.hasNextPage && all.length < MAX_PRODUCTS_PER_STEP) {
            return next(conn.pageInfo.endCursor);
          }
          return all;
        });
      };
      return next(null);
    };

    var promise;
    if (step.source === "tag") {
      var q = (step.tags || [])
        .map(function (t) { return 'tag:"' + String(t).replace(/"/g, '\\"') + '"'; })
        .join(" OR ");
      promise = collect(function (after) {
        return self
          .sf(PRODUCT_FIELDS + " query GBTag($q: String!, $after: String) @CTX {" +
            " products(first: " + PAGE_SIZE + ", after: $after, query: $q) {" +
            " pageInfo { hasNextPage endCursor } nodes { ...GBProduct } } }",
            { q: q, after: after })
          .then(function (d) { return d.products; });
      });
    } else if (step.source === "collection") {
      promise = collect(function (after) {
        return self
          .sf(PRODUCT_FIELDS + " query GBCollection($id: ID!, $after: String) @CTX {" +
            " collection(id: $id) { products(first: " + PAGE_SIZE + ", after: $after) {" +
            " pageInfo { hasNextPage endCursor } nodes { ...GBProduct } } } }",
            { id: step.collectionId, after: after })
          .then(function (d) {
            return d.collection ? d.collection.products : { nodes: [], pageInfo: {} };
          });
      });
    } else {
      var ids = (step.productIds || []).slice(0, MAX_PRODUCTS_PER_STEP);
      var chunks = [];
      for (var i = 0; i < ids.length; i += PAGE_SIZE) chunks.push(ids.slice(i, i + PAGE_SIZE));
      promise = Promise.all(
        chunks.map(function (chunk) {
          return self
            .sf(PRODUCT_FIELDS + " query GBNodes($ids: [ID!]!) @CTX { nodes(ids: $ids) { ...GBProduct } }",
              { ids: chunk })
            .then(function (d) { return d.nodes; });
        })
      ).then(function (parts) {
        // nodes() keeps the merchant's order; unpublished products come back as null.
        return [].concat.apply([], parts).filter(Boolean);
      });
    }

    return promise
      .then(function (items) {
        self.products[step.id] = { status: "ready", items: items.map(self.normalizeProduct) };
      })
      .catch(function (err) {
        console.error("[gift-builder]", err);
        self.products[step.id] = { status: "error", items: [], error: err.message };
      })
      .then(function () {
        if (self.currentStep().id === step.id) self.renderMain();
      });
  };

  GiftBuilder.prototype.normalizeProduct = function (p) {
    var variants = (p.variants && p.variants.nodes) || [];
    var prices = variants.map(function (v) { return Number(v.price.amount); });
    var min = prices.length ? Math.min.apply(null, prices) : 0;
    var max = prices.length ? Math.max.apply(null, prices) : 0;
    var first = variants[0] || {};
    return {
      id: p.id,
      title: p.title,
      handle: p.handle,
      available: p.availableForSale,
      image: (p.featuredImage && p.featuredImage.url) || (first.image && first.image.url) || "",
      imageAlt: (p.featuredImage && p.featuredImage.altText) || p.title,
      options: p.options || [],
      variants: variants,
      single: variants.length === 1,
      minPrice: min,
      maxPrice: max,
      compareAt: first.compareAtPrice ? Number(first.compareAtPrice.amount) : 0,
    };
  };

  GiftBuilder.prototype.loadParentVariant = function () {
    var self = this;
    var id = this.config.parent.variantId;
    if (!id) return;
    this.sf(
      "query GBParent($id: ID!) @CTX { node(id: $id) { ... on ProductVariant {" +
        " id title availableForSale price { amount } image { url(transform: { maxWidth: 200 }) }" +
        " product { title featuredImage { url(transform: { maxWidth: 200 }) } } } } }",
      { id: id }
    )
      .then(function (d) {
        self.parentVariant = d.node;
        self.renderSummary();
      })
      .catch(function (e) { console.error("[gift-builder] parent variant", e); });
  };

  // ---------------------------------------------------------------------------
  // State helpers
  // ---------------------------------------------------------------------------
  GiftBuilder.prototype.currentStep = function () {
    return this.steps[this.state.step];
  };

  GiftBuilder.prototype.lines = function (stepId) {
    return this.state.selections[stepId] || (this.state.selections[stepId] = []);
  };

  GiftBuilder.prototype.stepQty = function (step) {
    return this.lines(step.id).reduce(function (n, l) { return n + l.qty; }, 0);
  };

  GiftBuilder.prototype.room = function (step) {
    if (!step.max) return Infinity;
    return Math.max(0, step.max - this.stepQty(step));
  };

  GiftBuilder.prototype.isStepValid = function (step) {
    if (step.type === "message") {
      var m = this.state.messages[step.id] || {};
      return !(step.message && step.message.required) || !!(m.message && m.message.trim());
    }
    return this.stepQty(step) >= (step.min || 0);
  };

  GiftBuilder.prototype.firstInvalid = function () {
    for (var i = 0; i < this.steps.length; i++) if (!this.isStepValid(this.steps[i])) return i;
    return this.steps.length;
  };

  // Going back is always allowed; going forward only if every step being left behind is valid.
  GiftBuilder.prototype.canReach = function (index) {
    if (index <= this.state.step) return true;
    for (var i = this.state.step; i < index; i++) {
      if (!this.isStepValid(this.steps[i])) return false;
    }
    return true;
  };

  // A step BEFORE the current one that no longer meets its requirements, e.g. the buyer
  // removed the packaging from the box while on a later step. Steps ahead of the current
  // one are never flagged: the buyer will go through them again.
  GiftBuilder.prototype.hasError = function (i) {
    return i < this.state.step && !this.isStepValid(this.steps[i]);
  };

  GiftBuilder.prototype.allLines = function () {
    var out = [];
    var self = this;
    this.steps.forEach(function (step) {
      if (step.type !== "products") return;
      self.lines(step.id).forEach(function (l) { out.push({ step: step, line: l }); });
    });
    return out;
  };

  GiftBuilder.prototype.totals = function () {
    var count = 0;
    var total = 0;
    this.allLines().forEach(function (e) {
      count += e.line.qty;
      total += e.line.price * e.line.qty;
    });
    if (this.parentVariant) total += Number(this.parentVariant.price.amount);
    return { count: count, total: total };
  };

  GiftBuilder.prototype.addLine = function (step, product, variant, qty) {
    qty = Math.max(1, qty || 1);
    var lines = this.lines(step.id);
    // Max 1 behaves like a radio: picking another product replaces the previous one.
    if (step.max === 1) lines.length = 0;
    var room = this.room(step);
    if (room <= 0) return false;
    qty = Math.min(qty, room);
    var existing = lines.find(function (l) { return l.variantId === variant.id; });
    if (existing) {
      existing.qty += qty;
    } else {
      lines.push({
        variantId: variant.id,
        productId: product.id,
        title: product.title,
        variantTitle: product.variants.length > 1 ? variant.title : "",
        image: (variant.image && variant.image.url) || product.image,
        price: Number(variant.price.amount),
        qty: qty,
      });
    }
    this.changed();
    return true;
  };

  GiftBuilder.prototype.setLineQty = function (stepId, variantId, qty) {
    var step = this.steps.find(function (s) { return s.id === stepId; });
    var lines = this.lines(stepId);
    var line = lines.find(function (l) { return l.variantId === variantId; });
    if (!line || !step) return;
    if (qty <= 0) {
      lines.splice(lines.indexOf(line), 1);
    } else {
      var maxForLine = step.max ? step.max - (this.stepQty(step) - line.qty) : Infinity;
      line.qty = Math.min(qty, maxForLine);
    }
    this.changed();
  };

  GiftBuilder.prototype.changed = function () {
    this.persist();
    this.renderSummary();
    if (this.currentStep().type === "products") this.renderGrid();
  };

  // ---------------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------------
  GiftBuilder.prototype.renderShell = function () {
    var t = this.t;
    this.root.innerHTML =
      '<div class="gb__inner">' +
      '  <h2 class="gb__heading gb-font-heading" data-ref="heading"></h2>' +
      '  <ol class="gb-progress" data-ref="progress"></ol>' +
      '  <div class="gb-mhead" data-ref="mhead"></div>' +
      '  <div class="gb-alert" data-ref="alert" role="alert" hidden></div>' +
      '  <div class="gb-body">' +
      '    <section class="gb-panel" aria-label="' + esc(t.boxSummary) + '">' +
      '      <div class="gb-panel__col">' +
      '        <h3 class="gb-panel__title gb-font-heading">' + esc(t.boxContents) + "</h3>" +
      '        <ul class="gb-contents" data-ref="contents"></ul>' +
      "      </div>" +
      '      <div class="gb-panel__col">' +
      '        <h3 class="gb-panel__title gb-font-heading">' + esc(t.boxSummary) + "</h3>" +
      '        <div class="gb-summary" data-ref="summary"></div>' +
      "      </div>" +
      "    </section>" +
      '    <div class="gb-main" data-ref="main"></div>' +
      "  </div>" +
      "</div>" +
      '<div class="gb-backdrop" data-action="close-sheet"></div>' +
      '<div class="gb-sheet" role="dialog" aria-label="' + esc(t.boxSummary) + '">' +
      '  <p class="gb-sheet__title gb-font-heading">' + esc(t.boxContents) + "</p>" +
      '  <ul class="gb-contents" data-ref="sheet-contents"></ul>' +
      '  <div class="gb-sheet__total" data-ref="sheet-total"></div>' +
      "</div>" +
      '<div class="gb-mbar" data-ref="mbar"></div>';

    this.refs = {};
    var self = this;
    this.root.querySelectorAll("[data-ref]").forEach(function (el) {
      self.refs[el.getAttribute("data-ref")] = el;
    });
  };

  GiftBuilder.prototype.renderHeader = function () {
    var self = this;
    var step = this.currentStep();
    var idx = this.state.step;

    this.refs.heading.textContent = step.subtitle || this.t.heading || "";

    this.refs.progress.innerHTML = this.steps
      .map(function (s, i) {
        var cls = i === idx ? "is-active" : i < idx ? "is-done" : "";
        if (self.hasError(i)) cls += " is-error";
        if (!self.canReach(i)) cls += " is-locked";
        return (
          '<li class="gb-progress__step ' + cls + '">' +
          '<button type="button" data-action="goto" data-index="' + i + '"' +
          (i === idx ? ' aria-current="step"' : "") + ">" +
          '<span class="gb-progress__dot"></span>' +
          "<span>" + esc(self.t.stepLabel || "Step") + " " + (i + 1) + " | " + esc(s.title) + "</span></button></li>"
        );
      })
      .join("");

    var limits = "";
    if (step.type === "products") {
      if (step.min) limits += esc(this.t.minLabel) + ": " + step.min;
      if (step.max) limits += (limits ? "<br>" : "") + esc(this.t.maxLabel) + ": " + step.max;
    }
    this.refs.mhead.innerHTML =
      '<p class="gb-mhead__title gb-font-heading">' + esc(this.t.heading) + "</p>" +
      '<p class="gb-mhead__step">' + esc(this.t.stepLabel || "Step") + " " + (idx + 1) + " | " + esc(step.title) + "</p>" +
      (step.subtitle ? '<p class="gb-mhead__sub">' + esc(step.subtitle) + "</p>" : "") +
      (limits ? '<p class="gb-mhead__limits">' + limits + "</p>" : "");
    self.renderAlert();
  };

  GiftBuilder.prototype.renderAlert = function () {
    var message = this.view.error;
    if (!message) {
      var self = this;
      var pending = this.steps
        .map(function (s, i) { return self.hasError(i) ? (self.t.stepLabel || "Step") + " " + (i + 1) + " | " + s.title : null; })
        .filter(Boolean);
      if (pending.length) message = (this.t.incompleteStep || "Please complete") + ": " + pending.join(", ");
    }
    this.refs.alert.hidden = !message;
    this.refs.alert.textContent = message || "";
  };

  GiftBuilder.prototype.renderMain = function () {
    var step = this.currentStep();
    if (step.type === "message") return this.renderMessage(step);

    var t = this.t;
    var behavior = this.config.behavior || {};
    var sort = this.view.sort || step.sort || "manual";
    var limits = [];
    if (step.min) limits.push("<span>" + esc(t.minLabel) + ": " + step.min + "</span>");
    if (step.max) limits.push("<span>" + esc(t.maxLabel) + ": " + step.max + "</span>");

    var tools = "";
    if (behavior.showSearch) {
      tools += '<input class="gb-input" type="search" data-ref-search placeholder="' + esc(t.search) +
        '" aria-label="' + esc(t.search) + '" value="' + esc(this.view.search) + '">';
    }
    if (behavior.showSort) {
      var opts = [
        ["manual", "Featured"],
        ["price-asc", "Price, low to high"],
        ["price-desc", "Price, high to low"],
        ["title-asc", "Alphabetically, A-Z"],
      ];
      tools += '<select class="gb-select" data-ref-sort aria-label="Sort">' +
        opts.map(function (o) {
          return '<option value="' + o[0] + '"' + (o[0] === sort ? " selected" : "") + ">" + o[1] + "</option>";
        }).join("") + "</select>";
    }

    var filters = step.filters || [];
    var filtersHtml = "";
    if (filters.length) {
      var active = this.view.filter;
      var btn = function (tag, label) {
        var on = active === tag;
        return '<button type="button" class="gb-filter' + (on ? " is-active" : "") +
          '" data-action="filter" data-tag="' + esc(tag) + '" aria-pressed="' + on + '">' +
          esc(label) + "</button>";
      };
      filtersHtml = '<div class="gb-filters" role="group" aria-label="Filter">' +
        (step.showAllFilter !== false ? btn("", step.allFilterLabel || "All") : "") +
        filters.map(function (f) { return btn(f.tag, f.label); }).join("") +
        "</div>";
    }

    this.refs.main.innerHTML =
      '<div class="gb-toolbar">' + filtersHtml +
      (tools ? '<div class="gb-toolbar__tools">' + tools + "</div>" : "") +
      '<div class="gb-toolbar__limits">' + limits.join("") + "</div>" +
      "</div>" +
      '<div class="gb-grid" data-ref-grid></div>';
    this.renderGrid();
  };

  GiftBuilder.prototype.visibleProducts = function (step) {
    var data = this.products[step.id];
    if (!data || data.status !== "ready") return [];
    var items = data.items.slice();
    if (this.view.filter) {
      var set = (this.tagSets[step.id] || {})[this.view.filter];
      if (!(set instanceof Set)) return null; // still loading
      items = items.filter(function (p) { return set.has(p.id); });
    }
    var q = this.view.search.trim().toLowerCase();
    if (q) items = items.filter(function (p) { return p.title.toLowerCase().indexOf(q) !== -1; });
    var sort = this.view.sort || step.sort || "manual";
    if (sort === "price-asc") items.sort(function (a, b) { return a.minPrice - b.minPrice; });
    if (sort === "price-desc") items.sort(function (a, b) { return b.minPrice - a.minPrice; });
    if (sort === "title-asc") items.sort(function (a, b) { return a.title.localeCompare(b.title); });
    return items;
  };

  GiftBuilder.prototype.renderGrid = function () {
    var grid = this.refs.main.querySelector("[data-ref-grid]");
    if (!grid) return;
    var self = this;
    var step = this.currentStep();
    var data = this.products[step.id];
    var t = this.t;

    if (!data || data.status === "loading") {
      grid.innerHTML = '<div class="gb-grid__status">…</div>';
      return;
    }
    if (data.status === "error") {
      grid.innerHTML = '<div class="gb-grid__status"><strong>' + esc(t.noProducts) + "</strong>" + esc(data.error) + "</div>";
      return;
    }
    var items = this.visibleProducts(step);
    if (items === null) {
      grid.innerHTML = '<div class="gb-grid__status">…</div>';
      return;
    }
    if (!items.length) {
      grid.innerHTML = '<div class="gb-grid__status"><strong>' + esc(t.noProducts) + "</strong></div>";
      return;
    }
    var lines = this.lines(step.id);
    var room = this.room(step);
    var money = function (a) { return esc(formatMoney(a, self.ctx.moneyFormat)); };
    var titleClass = this.titleFontClass();

    grid.innerHTML = items
      .map(function (p) {
        var inBox = lines.filter(function (l) { return l.productId === p.id; });
        var inBoxQty = inBox.reduce(function (n, l) { return n + l.qty; }, 0);
        var onSale = p.compareAt > p.minPrice;
        var priceHtml =
          (onSale ? "<s>" + money(p.compareAt) + "</s>" : "") +
          "<span>" + (p.single || p.minPrice === p.maxPrice ? "" : esc(t.fromPrice || "From") + " ") + money(p.minPrice) + "</span>";

        var qtyHtml = "";
        var button;
        if (!p.available) {
          button = '<button type="button" class="gb-btn gb-btn--secondary" disabled>' + esc(t.soldOut) + "</button>";
        } else if (!p.single) {
          button =
            '<button type="button" class="gb-btn ' + (inBoxQty ? "gb-btn--selected" : "gb-btn--primary") +
            '" data-action="options" data-product="' + esc(p.id) + '"' +
            (!inBoxQty && room <= 0 && step.max !== 1 ? " disabled" : "") + ">" +
            (inBoxQty ? "&#10003; " + esc(t.added) + (inBoxQty > 1 ? " (" + inBoxQty + ")" : "") : esc(t.selectOptions)) +
            "</button>";
        } else if (inBoxQty) {
          if (step.allowQuantity) {
            qtyHtml = self.stepperHtml("card", step.id, p.variants[0].id, inBoxQty, room > 0);
          }
          button =
            '<button type="button" class="gb-btn gb-btn--selected" data-action="remove" data-step="' + esc(step.id) +
            '" data-variant="' + esc(p.variants[0].id) + '">&#10003; ' + esc(t.added) + "</button>";
        } else {
          var full = room <= 0 && step.max !== 1;
          if (step.allowQuantity) {
            qtyHtml =
              '<div class="gb-qty" data-pending="' + esc(p.id) + '">' +
              '<button type="button" data-action="pending-dec" aria-label="-">&minus;</button>' +
              '<input type="number" min="1" value="1" aria-label="Quantity" data-pending-input>' +
              '<button type="button" data-action="pending-inc" aria-label="+">+</button></div>';
          }
          button =
            '<button type="button" class="gb-btn gb-btn--primary" data-action="add" data-product="' + esc(p.id) + '"' +
            (full ? " disabled" : "") + ">" + esc(t.addToBox) + "</button>";
        }

        return (
          '<article class="gb-card">' +
          '<button type="button" class="gb-card__media" data-action="options" data-product="' + esc(p.id) +
          '" aria-label="' + esc(p.title) + '">' +
          (p.image ? '<img src="' + esc(p.image) + '" alt="' + esc(p.imageAlt) + '" loading="lazy" width="300" height="300">' : "") +
          (onSale ? '<span class="gb-card__badge">' + esc(t.saleBadge || "Sale") + "</span>" : "") +
          "</button>" +
          '<h3 class="gb-card__title ' + titleClass + '">' + esc(p.title) + "</h3>" +
          '<div class="gb-card__row"><div class="gb-price">' + priceHtml + "</div>" + qtyHtml + "</div>" +
          button +
          "</article>"
        );
      })
      .join("");
  };

  GiftBuilder.prototype.stepperHtml = function (scope, stepId, variantId, qty, canIncrease) {
    return (
      '<div class="gb-qty" data-scope="' + scope + '">' +
      '<button type="button" data-action="dec" data-step="' + esc(stepId) + '" data-variant="' + esc(variantId) +
      '" aria-label="-">&minus;</button>' +
      '<input type="number" min="0" value="' + qty + '" aria-label="Quantity" data-action-input="qty" data-step="' +
      esc(stepId) + '" data-variant="' + esc(variantId) + '">' +
      '<button type="button" data-action="inc" data-step="' + esc(stepId) + '" data-variant="' + esc(variantId) +
      '" aria-label="+"' + (canIncrease ? "" : " disabled") + ">+</button></div>"
    );
  };

  GiftBuilder.prototype.renderMessage = function (step) {
    var m = step.message || {};
    var v = this.state.messages[step.id] || {};
    var max = m.maxChars || 250;
    this.refs.main.innerHTML =
      (step.subtitle ? '<p class="gb-step-intro">' + esc(step.subtitle) + "</p>" : "") +
      '<form class="gb-message" data-ref-message novalidate>' +
      (m.showTo ? '<label class="gb-field"><span>' + esc(m.toLabel) + '</span><input name="to" maxlength="100" value="' + esc(v.to) + '"></label>' : "") +
      (m.showFrom ? '<label class="gb-field"><span>' + esc(m.fromLabel) + '</span><input name="from" maxlength="100" value="' + esc(v.from) + '"></label>' : "") +
      '<label class="gb-field gb-field--full"><span>' + esc(m.messageLabel) + (m.required ? " *" : "") + "</span>" +
      '<textarea name="message" maxlength="' + max + '" placeholder="' + esc(m.placeholder) + '">' + esc(v.message) + "</textarea>" +
      '<span class="gb-field__hint" data-ref-count>' + (v.message || "").length + " / " + max + "</span></label>" +
      "</form>";
  };

  GiftBuilder.prototype.contentsHtml = function () {
    var self = this;
    var entries = this.allLines();
    var parent = this.parentVariant;
    var html = "";
    if (parent) {
      html +=
        '<li class="gb-line"><img class="gb-line__img" src="' +
        esc((parent.image && parent.image.url) || (parent.product.featuredImage && parent.product.featuredImage.url) || "") +
        '" alt=""><div><p class="gb-line__title">' + esc(parent.product.title) + '</p><p class="gb-line__meta"><span>' +
        esc(formatMoney(parent.price.amount, this.ctx.moneyFormat)) + "</span></p></div><span></span><span></span></li>";
    }
    if (!entries.length) {
      return html + '<li class="gb-contents__empty">' + esc(this.t.emptyBox) + "</li>";
    }
    return (
      html +
      entries
        .map(function (e) {
          var l = e.line;
          var canEditQty = e.step.allowQuantity && !e.step.isContainer;
          return (
            '<li class="gb-line">' +
            (l.image ? '<img class="gb-line__img" src="' + esc(l.image) + '" alt="" loading="lazy">' : '<span class="gb-line__img"></span>') +
            '<div><p class="gb-line__title">' + esc(l.title) + '</p><p class="gb-line__meta"><span>' +
            esc(formatMoney(l.price, self.ctx.moneyFormat)) + "</span>" +
            (l.variantTitle ? "<span>" + esc(l.variantTitle) + "</span>" : "") +
            (!canEditQty && l.qty > 1 ? "<span>&times; " + l.qty + "</span>" : "") + "</p></div>" +
            (canEditQty ? self.stepperHtml("box", e.step.id, l.variantId, l.qty, self.room(e.step) > 0) : "<span></span>") +
            '<button type="button" class="gb-icon-btn" data-action="remove" data-step="' + esc(e.step.id) +
            '" data-variant="' + esc(l.variantId) + '" aria-label="Remove ' + esc(l.title) + '">&times;</button>' +
            "</li>"
          );
        })
        .join("")
    );
  };

  GiftBuilder.prototype.navHtml = function (variant) {
    var t = this.t;
    var idx = this.state.step;
    var isLast = idx === this.steps.length - 1;
    var valid = this.isStepValid(this.currentStep());
    var next = isLast
      ? '<button type="button" class="gb-btn gb-btn--primary' + (this.view.adding ? " is-loading" : "") +
        '" data-action="add-to-cart"' + (this.firstInvalid() < this.steps.length ? " disabled" : "") + ">" +
        esc(this.view.adding ? t.adding : t.addToCart) + "</button>"
      : '<button type="button" class="gb-btn gb-btn--primary" data-action="next"' + (valid ? "" : " disabled") + ">" +
        esc(t.next) + "</button>";
    var prev = idx > 0
      ? '<button type="button" class="gb-btn ' + (variant === "mobile" ? "gb-btn--outline" : "gb-btn--secondary") +
        '" data-action="prev">' + esc(t.previous) + "</button>"
      : "";
    return '<div class="gb-nav' + (prev ? "" : " gb-nav--single") + '">' + prev + next + "</div>";
  };

  GiftBuilder.prototype.dotsHtml = function () {
    var idx = this.state.step;
    var self = this;
    return '<div class="gb-dots" aria-hidden="true">' +
      this.steps.map(function (_, i) {
        var cls = i === idx ? "is-active" : i < idx ? "is-done" : "";
        if (self.hasError(i)) cls += " is-error";
        return '<span class="' + cls + '"></span>';
      }).join("") + "</div>";
  };

  GiftBuilder.prototype.renderSummary = function () {
    var totals = this.totals();
    var money = formatMoney(totals.total, this.ctx.moneyFormat);
    var contents = this.contentsHtml();
    this.refs.contents.innerHTML = contents;
    this.refs["sheet-contents"].innerHTML = contents;
    this.refs["sheet-total"].textContent = this.t.total + ": " + money;
    this.refs.summary.innerHTML =
      '<div class="gb-summary__count">' + totals.count + " item" + (totals.count === 1 ? "" : "s") + "</div>" +
      '<div class="gb-summary__total">' + esc(this.t.total) + ": " + esc(money) + "</div>" +
      this.dotsHtml() +
      this.navHtml("desktop");
    this.refs.mbar.innerHTML =
      '<button type="button" class="gb-mbar__toggle" data-action="toggle-sheet" aria-expanded="' + this.view.sheet + '">' +
      '<span class="gb-chev">&#9650;</span>' + esc(this.t.boxSummary) + " (" + totals.count + ") · " + esc(money) +
      "</button>" + this.dotsHtml() + this.navHtml("mobile");
    this.renderHeader();
  };

  // ---------------------------------------------------------------------------
  // Variant / details modal
  // ---------------------------------------------------------------------------
  GiftBuilder.prototype.findProduct = function (productId) {
    var data = this.products[this.currentStep().id];
    return data && data.items.find(function (p) { return p.id === productId; });
  };

  GiftBuilder.prototype.openModal = function (productId) {
    var p = this.findProduct(productId);
    if (!p) return;
    var first = p.variants.find(function (v) { return v.availableForSale; }) || p.variants[0];
    var selected = {};
    (first.selectedOptions || []).forEach(function (o) { selected[o.name] = o.value; });
    this.modal = { product: p, selected: selected, qty: 1, images: [], description: "" };
    this.renderModal();
    document.body.classList.add("gb-lock");

    var self = this;
    this.sf(
      "query GBDetails($id: ID!) @CTX { product(id: $id) { descriptionHtml images(first: 8) { nodes { url(transform: { maxWidth: 900 }) altText } } } }",
      { id: p.id }
    ).then(function (d) {
      if (!self.modal || self.modal.product.id !== p.id || !d.product) return;
      self.modal.description = d.product.descriptionHtml || "";
      self.modal.images = d.product.images.nodes || [];
      self.renderModal();
    }).catch(function () { /* details are optional */ });
  };

  GiftBuilder.prototype.modalVariant = function () {
    var m = this.modal;
    return m.product.variants.find(function (v) {
      return v.selectedOptions.every(function (o) { return m.selected[o.name] === o.value; });
    });
  };

  GiftBuilder.prototype.renderModal = function () {
    var m = this.modal;
    var self = this;
    if (!m) return;
    var p = m.product;
    var step = this.currentStep();
    var variant = this.modalVariant();
    var room = step.max === 1 ? 1 : this.room(step);
    var t = this.t;
    var image = (variant && variant.image && variant.image.url) || p.image;
    if (m.activeImage) image = m.activeImage;
    var showOptions = !(p.single && p.options.length <= 1);

    var optionsHtml = showOptions
      ? p.options.map(function (opt) {
          return '<fieldset class="gb-option"><legend>' + esc(opt.name) + '</legend><div class="gb-option__values">' +
            opt.optionValues.map(function (val) {
              // A value is unavailable if no in-stock variant has it together with the other selections.
              var possible = p.variants.some(function (v) {
                return v.availableForSale && v.selectedOptions.every(function (o) {
                  return o.name === opt.name ? o.value === val.name : m.selected[o.name] === o.value;
                });
              });
              return '<label class="' + (possible ? "" : "is-unavailable") + '"><input type="radio" name="gb-opt-' +
                esc(opt.name) + '" value="' + esc(val.name) + '" data-option="' + esc(opt.name) + '"' +
                (m.selected[opt.name] === val.name ? " checked" : "") + "><span>" + esc(val.name) + "</span></label>";
            }).join("") + "</div></fieldset>";
        }).join("")
      : "";

    var available = variant && variant.availableForSale;
    var canAdd = available && room > 0;
    var qtyHtml = step.allowQuantity && step.max !== 1
      ? '<div class="gb-modal__qty"><span>Quantity</span><div class="gb-qty">' +
        '<button type="button" data-action="modal-dec">&minus;</button>' +
        '<input type="number" min="1" value="' + m.qty + '" data-modal-qty aria-label="Quantity">' +
        '<button type="button" data-action="modal-inc"' + (m.qty >= room ? " disabled" : "") + ">+</button></div></div>"
      : "";

    var thumbs = m.images.length > 1
      ? '<div class="gb-modal__thumbs">' + m.images.map(function (img) {
          return '<button type="button" data-action="modal-image" data-src="' + esc(img.url) + '"><img src="' +
            esc(img.url) + '" alt="' + esc(img.altText || "") + '" loading="lazy"></button>';
        }).join("") + "</div>"
      : "";

    var html =
      '<div class="gb-modal__overlay" data-action="close-modal"></div>' +
      '<div class="gb-modal__dialog" role="dialog" aria-modal="true" aria-label="' + esc(p.title) + '">' +
      '<button type="button" class="gb-modal__close" data-action="close-modal" aria-label="Close">&times;</button>' +
      '<div class="gb-modal__media">' + (image ? '<img src="' + esc(image) + '" alt="' + esc(p.title) + '">' : "") + thumbs + "</div>" +
      "<div>" +
      '<h2 class="gb-modal__title ' + this.titleFontClass() + '">' + esc(p.title) + "</h2>" +
      '<div class="gb-modal__price">' + (variant ? esc(formatMoney(variant.price.amount, self.ctx.moneyFormat)) : "") + "</div>" +
      (m.description ? '<div class="gb-modal__desc">' + m.description + "</div>" : "") +
      optionsHtml + qtyHtml +
      '<button type="button" class="gb-btn gb-btn--primary" data-action="modal-add"' + (canAdd ? "" : " disabled") + ">" +
      esc(!variant || !available ? t.soldOut : t.addToBox) + "</button>" +
      "</div></div>";

    var el = this.root.querySelector(".gb-modal");
    if (!el) {
      el = document.createElement("div");
      el.className = "gb-modal";
      this.root.appendChild(el);
    }
    el.innerHTML = html;
  };

  GiftBuilder.prototype.closeModal = function () {
    this.modal = null;
    var el = this.root.querySelector(".gb-modal");
    if (el) el.remove();
    if (!this.view.sheet) document.body.classList.remove("gb-lock");
  };

  // ---------------------------------------------------------------------------
  // Navigation
  // ---------------------------------------------------------------------------
  GiftBuilder.prototype.goTo = function (index, initial) {
    index = Math.max(0, Math.min(index, this.steps.length - 1));
    if (!initial && !this.canReach(index)) return;
    this.state.step = index;
    this.state.maxStep = Math.max(this.state.maxStep || 0, index);
    this.view.search = "";
    this.view.sort = null;
    this.view.filter = "";
    this.view.error = "";
    this.persist();
    var step = this.currentStep();
    this.renderMain();
    this.renderSummary();
    this.loadStep(step);
    // Prefetch the next step so it opens instantly.
    var nextStep = this.steps[index + 1];
    if (nextStep) this.loadStep(nextStep);
    if (!initial) {
      var top = this.root.getBoundingClientRect().top + window.scrollY - 20;
      if (window.scrollY > top) window.scrollTo({ top: top, behavior: "smooth" });
    }
  };

  GiftBuilder.prototype.setSheet = function (open) {
    this.view.sheet = open;
    this.root.classList.toggle("is-sheet-open", open);
    document.body.classList.toggle("gb-lock", open || !!this.modal);
    var toggle = this.root.querySelector("[data-action='toggle-sheet']");
    if (toggle) toggle.setAttribute("aria-expanded", String(open));
  };

  // ---------------------------------------------------------------------------
  // Cart
  // ---------------------------------------------------------------------------
  GiftBuilder.prototype.buildCartItems = function () {
    var self = this;
    var boxId = uid();
    var parentMode = (this.config.parent && this.config.parent.mode) || "step";
    var parentVariantGid = null;

    if (parentMode === "variant") {
      parentVariantGid = this.config.parent.variantId;
    } else {
      var containerStep = this.steps.find(function (s) { return s.isContainer; });
      var containerLine = containerStep && this.lines(containerStep.id)[0];
      parentVariantGid = containerLine && containerLine.variantId;
    }
    if (!parentVariantGid) throw new Error("Please choose your box first.");
    var parentId = numericId(parentVariantGid);

    var parentProps = { _gift_box: boxId, _gift_builder: this.config.handle };
    this.steps.forEach(function (step) {
      if (step.type !== "message") return;
      var m = step.message || {};
      var v = self.state.messages[step.id] || {};
      if (m.showTo && v.to && v.to.trim()) parentProps[m.toLabel || "To"] = v.to.trim();
      if (m.showFrom && v.from && v.from.trim()) parentProps[m.fromLabel || "From"] = v.from.trim();
      if (v.message && v.message.trim()) parentProps[m.messageLabel || "Gift message"] = v.message.trim();
    });

    var items = [{ id: parentId, quantity: 1, properties: parentProps }];
    this.allLines().forEach(function (e) {
      if (e.step.isContainer && parentMode === "step") return;
      items.push({
        id: numericId(e.line.variantId),
        quantity: e.line.qty,
        parent_id: parentId,
        properties: { _gift_box: boxId },
      });
    });
    return items;
  };

  GiftBuilder.prototype.addToCart = function () {
    var self = this;
    if (this.view.adding) return;
    var items;
    try {
      items = this.buildCartItems();
    } catch (e) {
      this.view.error = e.message;
      return this.renderAlert();
    }
    this.view.adding = true;
    this.view.error = "";
    this.renderSummary();

    fetch(this.ctx.routes.cartAdd + ".js", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ items: items }),
    })
      .then(function (r) {
        return r.json().then(function (json) {
          if (!r.ok) throw new Error(json.description || json.message || "Could not add to cart");
          return json;
        });
      })
      .then(function (json) {
        document.dispatchEvent(new CustomEvent("gift-builder:added", { detail: { items: json.items, builder: self.config.handle } }));
        try { sessionStorage.removeItem(self.storageKey); } catch (e) { /* ignore */ }
        if ((self.config.behavior || {}).afterAdd === "stay") {
          self.state = self.emptyState();
          self.view.adding = false;
          self.goTo(0, true);
        } else {
          window.location.href = self.ctx.routes.cart;
        }
      })
      .catch(function (err) {
        self.view.adding = false;
        self.view.error = err.message;
        self.renderSummary();
      });
  };

  // ---------------------------------------------------------------------------
  // Events
  // ---------------------------------------------------------------------------
  GiftBuilder.prototype.bind = function () {
    var self = this;
    var root = this.root;

    root.addEventListener("click", function (ev) {
      var btn = ev.target.closest("[data-action]");
      if (!btn || !root.contains(btn) || btn.disabled) return;
      var action = btn.getAttribute("data-action");
      var step = self.currentStep();
      var stepId = btn.getAttribute("data-step");
      var variantId = btn.getAttribute("data-variant");

      switch (action) {
        case "goto": return self.goTo(Number(btn.getAttribute("data-index")));
        case "filter": {
          var tag = btn.getAttribute("data-tag");
          // Clicking the active button again clears the filter.
          self.view.filter = self.view.filter === tag ? "" : tag;
          return self.renderMain();
        }
        case "next": return self.goTo(self.state.step + 1);
        case "prev": return self.goTo(self.state.step - 1);
        case "add-to-cart": return self.addToCart();
        case "toggle-sheet": return self.setSheet(!self.view.sheet);
        case "close-sheet": return self.setSheet(false);
        case "options": return self.openModal(btn.getAttribute("data-product"));
        case "close-modal": return self.closeModal();
        case "remove": return self.setLineQty(stepId, variantId, 0);
        case "inc":
        case "dec": {
          var lines = self.lines(stepId);
          var line = lines.find(function (l) { return l.variantId === variantId; });
          if (line) self.setLineQty(stepId, variantId, line.qty + (action === "inc" ? 1 : -1));
          return;
        }
        case "pending-inc":
        case "pending-dec": {
          var input = btn.parentNode.querySelector("[data-pending-input]");
          var val = Math.max(1, Number(input.value || 1) + (action === "pending-inc" ? 1 : -1));
          input.value = Math.min(val, self.room(step) === Infinity ? val : Math.max(1, self.room(step)));
          return;
        }
        case "add": {
          var product = self.findProduct(btn.getAttribute("data-product"));
          if (!product) return;
          var pending = btn.closest(".gb-card").querySelector("[data-pending-input]");
          self.addLine(step, product, product.variants[0], pending ? Number(pending.value) || 1 : 1);
          return;
        }
        case "modal-inc":
        case "modal-dec":
          self.modal.qty = Math.max(1, self.modal.qty + (action === "modal-inc" ? 1 : -1));
          return self.renderModal();
        case "modal-image":
          self.modal.activeImage = btn.getAttribute("data-src");
          return self.renderModal();
        case "modal-add": {
          var v = self.modalVariant();
          if (v && self.addLine(step, self.modal.product, v, self.modal.qty)) self.closeModal();
          return;
        }
      }
    });

    root.addEventListener("change", function (ev) {
      var el = ev.target;
      if (el.matches("[data-option]") && self.modal) {
        self.modal.selected[el.getAttribute("data-option")] = el.value;
        self.modal.activeImage = null;
        return self.renderModal();
      }
      if (el.matches("[data-ref-sort]")) {
        self.view.sort = el.value;
        return self.renderGrid();
      }
      if (el.matches("[data-action-input='qty']")) {
        return self.setLineQty(el.getAttribute("data-step"), el.getAttribute("data-variant"), Math.max(0, Number(el.value) || 0));
      }
      if (el.matches("[data-modal-qty]") && self.modal) {
        self.modal.qty = Math.max(1, Number(el.value) || 1);
        return self.renderModal();
      }
    });

    root.addEventListener("input", function (ev) {
      var el = ev.target;
      if (el.matches("[data-ref-search]")) {
        self.view.search = el.value;
        return self.renderGrid();
      }
      var form = el.closest("[data-ref-message]");
      if (form) {
        var step = self.currentStep();
        var msg = self.state.messages[step.id] || (self.state.messages[step.id] = {});
        msg[el.name] = el.value;
        if (el.name === "message") {
          var counter = form.querySelector("[data-ref-count]");
          if (counter) counter.textContent = el.value.length + " / " + ((step.message && step.message.maxChars) || 250);
        }
        self.persist();
        // Only refresh navigation (validity) – re-rendering the form would lose focus.
        self.renderSummary();
      }
    });

    document.addEventListener("keydown", function (ev) {
      if (ev.key !== "Escape") return;
      if (self.modal) self.closeModal();
      else if (self.view.sheet) self.setSheet(false);
    });
  };

  // ---------------------------------------------------------------------------
  // Boot
  // ---------------------------------------------------------------------------
  function init(scope) {
    (scope || document).querySelectorAll("[data-gift-builder]").forEach(function (root) {
      if (root.__giftBuilder) return;
      try {
        root.__giftBuilder = new GiftBuilder(root);
      } catch (e) {
        console.error("[gift-builder] init failed", e);
      }
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function () { init(); });
  } else {
    init();
  }
  // Theme editor: re-init when the section/block is re-rendered.
  document.addEventListener("shopify:section:load", function (e) { init(e.target); });
  document.addEventListener("shopify:block:select", function (e) { init(e.target); });
})();
