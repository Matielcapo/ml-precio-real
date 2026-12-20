/**
 * Content Script exclusivo para el carrito de Mercado Libre (/gz/cart*).
 * Ejecuta eliminaciones seguras por DOM bajo demanda del Service Worker (CartGuard v1.4.4).
 *
 * Reglas de seguridad:
 * - Nunca selecciona botones globalmente ni hace clic en el primer icono disponible.
 * - Nunca usa títulos como identificador único.
 * - Nunca elimina productos preexistentes ni modifica cantidades del usuario.
 * - Solo hace clic en el contenedor interactivo de `svg.cl-item-card__remove-icon[data-testid="icon-delete_bin"]`
 *   cuando identifica inequívocamente la tarjeta del (itemId, variationId) consultado.
 */
(() => {
  if (window.__MLPR_CART_CLEANER_LOADED__) return;
  window.__MLPR_CART_CLEANER_LOADED__ = true;

  const REMOVE_ICON_SELECTOR =
    'svg.cl-item-card__remove-icon[data-testid="icon-delete_bin"], [data-testid="icon-delete_bin"]';

  function normalizeItemId(raw) {
    if (typeof raw !== 'string') return null;
    const m = raw.trim().toUpperCase().match(/^MLA\d+$/);
    return m ? m[0] : null;
  }

  function normalizeVariation(v) {
    if (v === null || v === undefined) return '';
    const s = String(v).trim();
    if (!s || s === 'not_apply' || s === 'null' || s === 'undefined') return '';
    return s;
  }

  function extractIdsFromHref(href) {
    if (typeof href !== 'string' || !href) return { itemId: null, productId: null, variationId: '' };
    let itemId = null;
    let productId = null;
    let variationId = '';

    const itemParam =
      href.match(/item_id(?:=|%3D|%3A)(MLA\d+)/i) ||
      href.match(/(?:[?&#]|%7C)wid(?:=|%3D)(MLA\d+)/i);
    if (itemParam) itemId = itemParam[1].toUpperCase();

    const pMatch = href.match(/\/p\/(MLA\d+)/i);
    if (pMatch) productId = pMatch[1].toUpperCase();

    if (!itemId) {
      const pathItem = href.match(/\/(MLA)-(\d+)/i);
      if (pathItem) itemId = `MLA${pathItem[2]}`.toUpperCase();
    }

    const varMatch =
      href.match(/variation(?:_id)?(?:=|%3D)(\d+)/i) ||
      href.match(/variation(?:_id)?(?:%3A|:)(\d+)/i);
    if (varMatch) variationId = normalizeVariation(varMatch[1]);

    return { itemId, productId, variationId };
  }

  function extractCardQuantity(card) {
    const qtyInput = card.querySelector(
      'input[type="number"], input[name*="quantity" i], input[aria-label*="cantidad" i], [data-testid*="quantity"] input'
    );
    if (qtyInput && /^\d+$/.test(String(qtyInput.value || '').trim())) {
      return Number(String(qtyInput.value).trim());
    }

    const qtyNode = card.querySelector(
      '[data-testid*="quantity"], [class*="quantity-selector"], [class*="stepper"]'
    );
    if (qtyNode) {
      const m = (qtyNode.textContent || '').match(/\b(\d{1,3})\s*(?:u\.?|unid)/i) ||
        (qtyNode.textContent || '').match(/^\s*(\d{1,3})\s*$/);
      if (m) return Number(m[1]);
    }
    return null;
  }

  /**
   * Encuentra el contenedor de tarjeta individual al que pertenece un icono de eliminar.
   */
  function findCardContainerForIcon(iconEl) {
    const explicit = iconEl.closest(
      '[class*="cl-item-card"], [data-testid*="item-card"], [data-testid*="cart-item"], article, li'
    );
    if (explicit) return explicit;

    // Fallback acotado: subir hasta encontrar un ancestro que tenga exactamente 1 icono de eliminar y al menos 1 link MLA
    let cur = iconEl.parentElement;
    let steps = 0;
    while (cur && cur !== document.body && steps < 8) {
      const icons = cur.querySelectorAll(REMOVE_ICON_SELECTOR);
      if (icons.length > 1) break;
      if (cur.querySelector('a[href*="MLA" i]')) {
        return cur;
      }
      cur = cur.parentElement;
      steps += 1;
    }
    return null;
  }

  function extractCardIdentity(card) {
    let itemId =
      normalizeItemId(card.getAttribute('data-item-id')) ||
      normalizeItemId(card.getAttribute('data-id')) ||
      null;
    let productId = normalizeItemId(card.getAttribute('data-product-id')) || null;
    let variationId = normalizeVariation(card.getAttribute('data-variation-id'));

    const links = card.querySelectorAll('a[href]');
    for (const a of links) {
      const parsed = extractIdsFromHref(a.getAttribute('href') || a.href || '');
      if (!itemId && parsed.itemId) itemId = parsed.itemId;
      if (!productId && parsed.productId) productId = parsed.productId;
      if (!variationId && parsed.variationId) variationId = parsed.variationId;
    }

    // Buscar también en atributos data-* internos de la tarjeta
    if (!itemId) {
      const idHolder = card.querySelector('[data-item-id], [data-publication-id], input[name="item_id"]');
      if (idHolder) {
        itemId =
          normalizeItemId(idHolder.getAttribute('data-item-id')) ||
          normalizeItemId(idHolder.getAttribute('data-publication-id')) ||
          normalizeItemId(idHolder.value);
      }
    }
    if (!variationId) {
      const varHolder = card.querySelector('[data-variation-id], input[name="variation_id"]');
      if (varHolder) {
        variationId = normalizeVariation(
          varHolder.getAttribute('data-variation-id') || varHolder.value
        );
      }
    }

    return {
      itemId,
      productId,
      variationId,
      quantity: extractCardQuantity(card),
    };
  }

  function scanCartCards() {
    const icons = Array.from(document.querySelectorAll(REMOVE_ICON_SELECTOR));
    const seenCards = new Set();
    const cards = [];

    for (const icon of icons) {
      const card = findCardContainerForIcon(icon);
      if (!card || seenCards.has(card)) continue;
      // Garantizar que el contenedor no envuelve múltiples tarjetas
      if (card.querySelectorAll(REMOVE_ICON_SELECTOR).length !== 1) continue;
      seenCards.add(card);

      const button = icon.closest('button, a, [role="button"]');
      const identity = extractCardIdentity(card);
      cards.push({
        card,
        icon,
        button: button && card.contains(button) ? button : null,
        ...identity,
      });
    }

    return cards;
  }

  function findMatchingCards(cards, op) {
    const targetItem = normalizeItemId(op.itemId);
    const targetProd = normalizeItemId(op.productId);
    const targetVar = normalizeVariation(op.variationId);

    const byId = cards.filter((c) => {
      if (targetItem && c.itemId) return c.itemId === targetItem;
      if (targetProd && c.productId && !c.itemId) return c.productId === targetProd;
      return false;
    });

    if (!targetVar) return byId;

    // Si la operación tiene variante específica, exigir coincidencia de variante cuando la tarjeta la exponga
    return byId.filter((c) => {
      if (!c.variationId) return false;
      return c.variationId === targetVar;
    });
  }

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  async function waitForCartDomReady(timeoutMs = 7000) {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      if (document.querySelector(REMOVE_ICON_SELECTOR)) {
        return { ready: true, isEmpty: false };
      }
      const bodyText = document.body?.innerText || '';
      if (/tu carrito est[aá]\s+vac[ií]o|empez[aá]\s+un\s+carrito|arm[aá]\s+tu\s+carrito/i.test(bodyText)) {
        return { ready: true, isEmpty: true };
      }
      await sleep(200);
    }
    return { ready: false, isEmpty: false };
  }

  async function waitForCardRemoval(card, op, timeoutMs = 4500) {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      if (!document.body.contains(card)) return true;
      const remaining = findMatchingCards(scanCartCards(), op);
      if (remaining.length === 0) return true;
      await sleep(180);
    }
    return !document.body.contains(card);
  }

  async function processCleanupOps(ops) {
    const domState = await waitForCartDomReady(7000);
    if (!domState.ready) {
      return {
        ok: false,
        error: 'cart_dom_timeout',
        results: ops.map((op) => ({ opId: op.opId, status: 'dom_load_failed', error: 'cart_dom_timeout' })),
      };
    }

    const results = [];
    for (const op of ops) {
      // Regla absoluta: nunca eliminar productos preexistentes
      if (typeof op.baselineQty !== 'number' || op.baselineQty > 0) {
        results.push({
          opId: op.opId,
          status: 'preserved_preexisting',
          error: null,
        });
        continue;
      }

      if (domState.isEmpty) {
        results.push({ opId: op.opId, status: 'skipped_not_in_cart', error: null });
        continue;
      }

      const cards = scanCartCards();
      const matches = findMatchingCards(cards, op);

      if (matches.length === 0) {
        results.push({ opId: op.opId, status: 'skipped_not_in_cart', error: null });
        continue;
      }

      if (matches.length > 1) {
        results.push({
          opId: op.opId,
          status: 'ambiguous_skipped',
          error: `multiple_dom_cards_matched:${matches.length}`,
        });
        continue;
      }

      const target = matches[0];
      // Proteger si el usuario agregó unidades adicionales en esa tarjeta
      const allowedQty = op.addedQty || 1;
      if (typeof target.quantity === 'number' && target.quantity > allowedQty) {
        results.push({
          opId: op.opId,
          status: 'preserved_user_quantity',
          error: `card_qty_${target.quantity}_exceeds_added_${allowedQty}`,
        });
        continue;
      }

      if (!target.button || !target.card.contains(target.button)) {
        results.push({
          opId: op.opId,
          status: 'remove_button_not_found',
          error: 'no_interactive_container_for_delete_bin',
        });
        continue;
      }

      // Ejecutar clic únicamente sobre el control verificado de esa tarjeta
      target.button.click();
      const removed = await waitForCardRemoval(target.card, op, 4500);
      if (removed) {
        results.push({ opId: op.opId, status: 'cleaned_removed_dom', error: null });
      } else {
        results.push({
          opId: op.opId,
          status: 'dom_removal_not_confirmed',
          error: 'card_still_present_after_click',
        });
      }
    }

    return { ok: true, results };
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || message.type !== 'CLEANUP_CART_DOM_ITEMS') return false;
    processCleanupOps(Array.isArray(message.ops) ? message.ops : [])
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: String(err?.message || err), results: [] }));
    return true;
  });
})();
