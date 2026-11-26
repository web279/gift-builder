/*
 * Gift box cart display (app embed).
 * Collapses each gift box (parent line + nested lines) into a single visual line:
 * nested rows are hidden and their contents are listed under the parent row.
 * Works with themes that render nested cart lines with `data-key` / `data-parent-key`
 * attributes on each line (Horizon cart page and cart drawer).
 */
(function () {
  "use strict";
  if (window.__giftCartLoaded) return;
  window.__giftCartLoaded = true;

  var settingsEl = document.getElementById("gb-cart-settings");
  var settings = {};
  try {
    settings = JSON.parse(settingsEl ? settingsEl.textContent : "{}");
  } catch (e) {
    settings = {};
  }

  var boxes = {}; // parent line key -> { item, children[], total }
  var childQty = 0;
  var itemCount = null;
  var fetching = null;

  var esc = function (v) {
    return String(v == null ? "" : v)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  };

  function money(cents) {
    try {
      return new Intl.NumberFormat(settings.locale || undefined, {
        style: "currency",
        currency: settings.currency || "USD",
      }).format(cents / 100);
    } catch (e) {
      return (cents / 100).toFixed(2);
    }
  }

  function buildFromCart(cart) {
    boxes = {};
    childQty = 0;
    itemCount = cart.item_count;
    (cart.items || []).forEach(function (it) {
      if (it.properties && it.properties._gift_box && !it.parent_relationship) {
        boxes[it.key] = { item: it, children: [], total: it.final_line_price };
      }
    });
    (cart.items || []).forEach(function (it) {
      var parentKey = it.parent_relationship && it.parent_relationship.parent_key;
      if (parentKey && boxes[parentKey]) {
        boxes[parentKey].children.push(it);
        boxes[parentKey].total += it.final_line_price;
        childQty += it.quantity;
      }
    });
  }

  function contentsHtml(box) {
    var rows = box.children
      .map(function (c) {
        var variant = c.variant_title && c.variant_title !== "Default Title" ? " – " + esc(c.variant_title) : "";
        return (
          '<li class="gb-cart-box__item">' +
          '<span class="gb-cart-box__qty">' + c.quantity + "&times;</span>" +
          '<span class="gb-cart-box__name">' + esc(c.product_title) + variant + "</span>" +
          (settings.showPrices ? '<span class="gb-cart-box__price">' + esc(money(c.final_line_price)) + "</span>" : "") +
          "</li>"
        );
      })
      .join("");
    return (
      (settings.label ? '<p class="gb-cart-box__label">' + esc(settings.label) + "</p>" : "") +
      '<ul class="gb-cart-box__list">' + rows + "</ul>" +
      (settings.showBoxTotal
        ? '<p class="gb-cart-box__total"><span>' + esc(settings.boxTotalLabel || "Box total") + "</span><span>" +
          esc(money(box.total)) + "</span></p>"
        : "")
    );
  }

  function apply() {
    var rows = document.querySelectorAll("[data-key]");
    rows.forEach(function (row) {
      var parentKey = row.getAttribute("data-parent-key");
      row.classList.toggle("gb-cart-hidden", !!(parentKey && boxes[parentKey]));

      var key = row.getAttribute("data-key");
      var box = boxes[key];
      var existing = row.querySelector(".gb-cart-box");
      row.classList.toggle("gb-cart-parent", !!box);
      row.classList.toggle("gb-cart-parent--no-qty", !!box && !!settings.hideParentQuantity);
      row.classList.toggle("gb-cart-parent--total", !!box && !!settings.lineShowsBoxTotal);

      // Show the whole box total as the parent line price (Horizon: .cart-items__price).
      if (box && settings.lineShowsBoxTotal) {
        var priceCell = row.querySelector(".cart-items__price");
        if (priceCell) {
          var target = priceCell.querySelector("bdi") || priceCell;
          var totalText = money(box.total);
          if (target.textContent !== totalText) target.textContent = totalText;
          var textComponent = priceCell.querySelector("text-component");
          if (textComponent && textComponent.getAttribute("value") !== totalText) {
            textComponent.setAttribute("value", totalText);
          }
        }
      }

      if (!box) {
        if (existing) existing.remove();
        return;
      }
      var html = contentsHtml(box);
      if (existing && existing.getAttribute("data-html") === html) return;
      if (!existing) {
        existing = document.createElement("div");
        existing.className = "gb-cart-box";
        var details = row.querySelector(".cart-items__details") || row.querySelector("td:nth-child(2)") || row;
        var anchor = details.querySelector(".cart-items__unit-price-wrapper");
        if (anchor) details.insertBefore(existing, anchor);
        else details.appendChild(existing);
      }
      existing.innerHTML = html;
      existing.setAttribute("data-html", html);
    });

    if (settings.countBoxAsOne && itemCount !== null) {
      var visibleCount = String(itemCount - childQty);
      document.querySelectorAll(".cart-bubble__text-count").forEach(function (el) {
        var current = el.textContent.trim();
        // Only rewrite the theme's raw count (avoid fighting with other scripts).
        if (current === String(itemCount) && current !== visibleCount) el.textContent = visibleCount;
      });
    }
  }

  var refreshAgain = false;
  function refresh() {
    if (fetching) {
      // A change happened while a request was in flight: fetch once more afterwards.
      refreshAgain = true;
      return fetching;
    }
    fetching = fetch((window.Shopify && window.Shopify.routes ? window.Shopify.routes.root : "/") + "cart.js", {
      headers: { Accept: "application/json" },
    })
      .then(function (r) { return r.json(); })
      .then(function (cart) {
        buildFromCart(cart);
        apply();
      })
      .catch(function (e) { console.error("[gift-cart]", e); })
      .then(function () {
        fetching = null;
        if (refreshAgain) {
          refreshAgain = false;
          refresh();
        }
      });
    return fetching;
  }

  // Re-apply whenever the theme re-renders cart rows or the cart count (page or drawer).
  // Hide/show immediately with the data we have, then re-read the cart (quantities and
  // the item count may have changed even when the rows are the same).
  var timer = null;
  var observer = new MutationObserver(function () {
    clearTimeout(timer);
    timer = setTimeout(function () {
      apply();
      refresh();
    }, 120);
  });

  function start() {
    refresh();
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  }

  // Horizon dispatches `cart:update` with the updated cart in detail.resource.
  document.addEventListener("cart:update", function (e) {
    var cart = e && e.detail && e.detail.resource;
    if (cart && cart.items) {
      buildFromCart(cart);
      apply();
    } else {
      refresh();
    }
  });
  // Gift builder (same app) – keep the icon count right after adding a box.
  document.addEventListener("gift-builder:added", function () { refresh(); });

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();
