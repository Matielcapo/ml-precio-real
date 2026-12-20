import { extractEmbeddedJsonBlocks, sanitizeUrlForDiagnostics } from './mlParser.js';

export const PENDING_CLEANUP_STORAGE_KEY = 'mlpr_pending_cart_cleanups';
const MAX_CLEANUP_ATTEMPTS = 2;

const CART_URLS = [
  'https://www.mercadolibre.com.ar/gz/cart/v2',
  'https://www.mercadolibre.com.ar/gz/cart',
];

const NON_CART_SECTION_RE =
  /(recommend|carousel|saved_for_later|saved|wishlist|history|related|upsell|cross_sell|suggestions|pendingTracks|melidata|tracking)/i;

export function normalizeCartVariation(v) {
  if (v === null || v === undefined) return '';
  const s = String(v).trim();
  if (!s || s === 'not_apply' || s === 'null' || s === 'undefined') return '';
  return s;
}

export function normalizeCartItemId(id) {
  if (typeof id !== 'string') return null;
  const m = id.trim().toUpperCase().match(/^MLA\d+$/);
  return m ? m[0] : null;
}

function extractQuantityValue(node) {
  if (!node || typeof node !== 'object') return null;
  const candidates = [
    node.quantity?.selected,
    node.quantity?.value,
    node.quantity?.current,
    node.quantity?.amount,
    node.quantity_selector?.selected,
    node.quantity_selector?.value,
    node.stepper?.value,
    node.metadata?.quantity,
    node.item?.quantity?.selected,
    node.item?.quantity,
    node.quantity,
    node.qty,
  ];
  for (const c of candidates) {
    if (typeof c === 'number' && Number.isInteger(c) && c >= 0) return c;
    if (typeof c === 'string' && /^\d+$/.test(c.trim())) return Number(c.trim());
  }
  return null;
}

function extractItemIdFromNode(node) {
  if (!node || typeof node !== 'object') return null;
  const direct =
    normalizeCartItemId(node.item_id) ||
    normalizeCartItemId(node.itemId) ||
    normalizeCartItemId(node.publication_id) ||
    normalizeCartItemId(node.metadata?.item_id) ||
    normalizeCartItemId(node.metadata?.id) ||
    normalizeCartItemId(node.item?.item_id) ||
    normalizeCartItemId(node.item?.id) ||
    (node.quantity !== undefined ? normalizeCartItemId(node.id) : null);
  if (direct) return direct;

  const urlCand = node.metadata?.url || node.url || node.permalink || null;
  if (typeof urlCand === 'string') {
    const m = urlCand.match(/item_id=(MLA\d+)/i) || urlCand.match(/\/(MLA)-?(\d+)/i);
    if (m) return m[2] ? `MLA${m[2]}`.toUpperCase() : m[1].toUpperCase();
  }
  return null;
}

function extractVariationFromNode(node) {
  if (!node || typeof node !== 'object') return '';
  return normalizeCartVariation(
    node.variation_id ??
      node.variationId ??
      node.variation?.id ??
      node.metadata?.variation_id ??
      node.item?.variation_id ??
      ''
  );
}

function extractCartRowId(node, itemId) {
  const candidates = [
    node.cart_item_id,
    node.cartItemId,
    node.element_id,
    node.row_id,
    node.metadata?.cart_item_id,
    node.metadata?.element_id,
    node.id && normalizeCartItemId(String(node.id)) !== itemId ? node.id : null,
  ];
  for (const c of candidates) {
    if (c !== null && c !== undefined && String(c).trim()) return String(c).trim();
  }
  return null;
}

/**
 * Lee el estado del carrito de Mercado Libre SOLO para obtener el baseline previo
 * (proteger productos preexistentes y sus variantes). No descubre ni invoca endpoints de borrado.
 */
export function parseMercadoLibreCartResponse(bodyText, finalUrl = '') {
  const result = {
    ok: false,
    blockedReason: null,
    items: [],
    parserMode: null,
  };

  if (typeof bodyText !== 'string' || !bodyText.trim()) {
    result.blockedReason = 'empty_cart_response';
    return result;
  }

  if (/(\/jms\/|\/login|account-verification|captcha|challenge)/i.test(finalUrl)) {
    result.blockedReason = 'cart_login_redirect';
    return result;
  }

  const head = bodyText.slice(0, 6000);
  const titleMatch = head.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (titleMatch && /(captcha|verify you are human|inici[aá]\s+sesi[oó]n)/i.test(titleMatch[1])) {
    result.blockedReason = 'cart_login_page';
    return result;
  }

  const roots = [];
  const trimmed = bodyText.trimStart();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      roots.push(JSON.parse(bodyText));
    } catch {
      // continuar como HTML
    }
  } else {
    for (const b of extractEmbeddedJsonBlocks(bodyText)) {
      roots.push(b.data);
    }
  }

  // 1. Fuente autoritativa: sharedState.cartList.grouped_items[].polycards[] (o tabData[0].data si cartList falta)
  for (const root of roots) {
    const shared = root?.appProps?.sharedState || root?.sharedState;
    if (!shared || typeof shared !== 'object') continue;

    const container = Array.isArray(shared.cartList?.grouped_items)
      ? shared.cartList
      : Array.isArray(shared.tabData?.[0]?.data?.grouped_items)
        ? shared.tabData[0].data
        : null;

    if (!container) continue;

    const items = [];
    const seenRowIds = new Set();

    for (const group of container.grouped_items) {
      const groupHint = `${group?.id || ''} ${group?.type || ''}`;
      if (NON_CART_SECTION_RE.test(groupHint)) continue;

      const cards = Array.isArray(group?.polycards)
        ? group.polycards
        : Array.isArray(group?.items)
          ? group.items
          : [];

      for (const card of cards) {
        if (!card || typeof card !== 'object') continue;
        if (card.state === 'HIDDEN' || card.is_recommendation === true || card.saved_for_later === true) continue;
        if (NON_CART_SECTION_RE.test(`${card.type || ''} ${card.role || ''}`)) continue;

        const itemId = extractItemIdFromNode(card);
        const quantity = itemId ? extractQuantityValue(card) : null;
        if (!itemId || quantity === null || quantity <= 0) continue;

        const cartItemId = extractCartRowId(card, itemId);
        if (cartItemId && seenRowIds.has(cartItemId)) continue;
        if (cartItemId) seenRowIds.add(cartItemId);

        items.push({
          itemId,
          variationId: extractVariationFromNode(card),
          cartItemId,
          quantity,
        });
      }
    }

    result.ok = true;
    result.items = items;
    result.parserMode = container === shared.cartList ? 'structured_cartList' : 'structured_tabData0';
    return result;
  }

  // 2. Fallback HTML para carrito vacío
  if (/tu carrito est[aá]\s+vac[ií]o|empez[aá]\s+un\s+carrito|arm[aá]\s+tu\s+carrito/i.test(bodyText)) {
    result.ok = true;
    result.items = [];
    result.parserMode = 'html_empty_cart';
    return result;
  }

  result.blockedReason = 'unrecognized_cart_format';
  return result;
}

function getBaselineQtyForTarget(cartItems, itemId, variationId) {
  const normId = normalizeCartItemId(itemId);
  const normVar = normalizeCartVariation(variationId);
  const sameItem = cartItems.filter((it) => normalizeCartItemId(it.itemId) === normId);
  if (sameItem.length === 0) return 0;

  if (normVar) {
    return sameItem
      .filter((it) => normalizeCartVariation(it.variationId) === normVar)
      .reduce((acc, it) => acc + it.quantity, 0);
  }
  // Si no se conoce variante, cualquier fila existente de ese itemId cuenta como preexistente (protección estricta)
  return sameItem.reduce((acc, it) => acc + it.quantity, 0);
}

/**
 * CartGuard simplificado (v1.4.4):
 * - Snapshot previo por fetch para proteger productos preexistentes y variantes.
 * - Journal persistente en chrome.storage.local para recuperación tras cierres/reinicios.
 * - Limpieza por DOM en lote mediante 1 sola pestaña controlada e inactiva (/gz/cart), cerrada siempre en finally.
 */
export function createCartGuard({
  fetchFn = (url, opts) => fetch(url, opts),
  storage,
  runDomCleanupInCartTab,
  batchDebounceMs = 1500,
} = {}) {
  let cartLockChain = Promise.resolve();
  const itemLockChains = new Map();
  const activeOpIds = new Set();
  let batchTimer = null;
  let batchInFlight = null;
  let lastCleanupSummary = null;

  function withCartLock(fn) {
    const run = cartLockChain.then(fn, fn);
    cartLockChain = run.catch(() => {});
    return run;
  }

  async function withItemLock(itemId, fn) {
    const key = normalizeCartItemId(itemId) || String(itemId || 'unknown');
    const prev = itemLockChains.get(key) || Promise.resolve();
    let release;
    const gate = new Promise((res) => {
      release = res;
    });
    const nextChain = prev.then(() => gate);
    itemLockChains.set(key, nextChain);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (itemLockChains.get(key) === nextChain) {
        itemLockChains.delete(key);
      }
    }
  }

  async function readPendingOps() {
    if (!storage) return [];
    try {
      const data = await storage.get(PENDING_CLEANUP_STORAGE_KEY);
      const list = data?.[PENDING_CLEANUP_STORAGE_KEY];
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  async function writePendingOps(list) {
    if (!storage) return;
    try {
      await storage.set({ [PENDING_CLEANUP_STORAGE_KEY]: list });
    } catch {
      // ignorar
    }
  }

  async function upsertPendingOp(op) {
    const list = await readPendingOps();
    const idx = list.findIndex((x) => x.opId === op.opId);
    const updated = { ...op, updatedAt: Date.now() };
    if (idx === -1) list.push(updated);
    else list[idx] = updated;
    await writePendingOps(list);
    return updated;
  }

  async function removePendingOp(opId) {
    const list = await readPendingOps();
    const next = list.filter((x) => x.opId !== opId);
    if (next.length !== list.length) {
      await writePendingOps(next);
    }
  }

  async function fetchCartSnapshot() {
    let lastBlocked = 'cart_fetch_failed';
    for (const url of CART_URLS) {
      try {
        const res = await fetchFn(url, {
          method: 'GET',
          credentials: 'include',
          redirect: 'follow',
          headers: { Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8' },
        });
        if (!res || !res.ok) {
          lastBlocked = `cart_http_${res?.status || 'err'}`;
          continue;
        }
        const text = await res.text();
        const parsed = parseMercadoLibreCartResponse(text, res.url || url);
        if (parsed.ok) {
          return { ...parsed, url: sanitizeUrlForDiagnostics(res.url || url) };
        }
        lastBlocked = parsed.blockedReason || lastBlocked;
      } catch (err) {
        lastBlocked = err?.name === 'AbortError' ? 'cart_timeout' : String(err?.message || err);
      }
    }
    return { ok: false, blockedReason: lastBlocked, items: [] };
  }

  /**
   * Paso previo a POST /gz/checkout/start/api/init:
   * Registra si el producto (y variante) ya existía en el carrito y persiste la operación pendiente.
   */
  async function beginVerification({ itemId, productId = null, variationId = '', addedQty = 1 }) {
    const normId = normalizeCartItemId(itemId);
    const normProd = normalizeCartItemId(productId);
    const normVar = normalizeCartVariation(variationId);
    if (!normId) return { ok: false, op: null, reason: 'invalid_item_id' };

    return withCartLock(async () => {
      const snap = await fetchCartSnapshot();
      const opId = `op_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

      if (!snap.ok) {
        const op = {
          opId,
          itemId: normId,
          productId: normProd,
          variationId: normVar,
          baselineKnown: false,
          baselineQty: null,
          addedQty,
          status: 'in_progress',
          attempts: 0,
          lastError: snap.blockedReason || 'snapshot_failed',
          createdAt: Date.now(),
        };
        activeOpIds.add(opId);
        return { ok: false, op, reason: snap.blockedReason };
      }

      const baselineQty = getBaselineQtyForTarget(snap.items, normId, normVar);
      const op = {
        opId,
        itemId: normId,
        productId: normProd,
        variationId: normVar,
        baselineKnown: true,
        baselineQty,
        addedQty,
        status: 'in_progress',
        attempts: 0,
        lastError: null,
        createdAt: Date.now(),
      };

      activeOpIds.add(opId);
      await upsertPendingOp(op);
      return { ok: true, op };
    });
  }

  /**
   * Ejecuta un lote de limpieza por DOM en 1 sola pestaña controlada de /gz/cart.
   */
  async function runDomCleanupBatch() {
    if (batchInFlight) return batchInFlight;

    batchInFlight = withCartLock(async () => {
      const pending = await readPendingOps();
      const eligible = pending.filter(
        (op) =>
          !activeOpIds.has(op.opId) &&
          (op.status === 'cleanup_pending' || op.status === 'in_progress') &&
          op.baselineKnown === true &&
          op.baselineQty === 0
      );

      if (eligible.length === 0) return [];
      if (typeof runDomCleanupInCartTab !== 'function') {
        return eligible.map((op) => ({ opId: op.opId, status: 'dom_runner_unavailable', error: 'no_dom_runner' }));
      }

      const batchRes = await runDomCleanupInCartTab(eligible);
      const resultMap = new Map(
        (Array.isArray(batchRes?.results) ? batchRes.results : []).map((r) => [r.opId, r])
      );

      const finalOutcomes = [];
      for (const op of eligible) {
        const r = resultMap.get(op.opId) || {
          opId: op.opId,
          status: 'dom_load_failed',
          error: batchRes?.error || 'missing_op_result',
        };

        if (
          r.status === 'cleaned_removed_dom' ||
          r.status === 'skipped_not_in_cart' ||
          r.status === 'preserved_preexisting' ||
          r.status === 'preserved_user_quantity'
        ) {
          await removePendingOp(op.opId);
        } else if (r.status === 'ambiguous_skipped' || r.status === 'remove_button_not_found') {
          await upsertPendingOp({
            ...op,
            status: 'needs_manual_review',
            lastError: r.error || r.status,
          });
        } else {
          const attempts = (op.attempts || 0) + 1;
          await upsertPendingOp({
            ...op,
            attempts,
            status: attempts >= MAX_CLEANUP_ATTEMPTS ? 'needs_manual_review' : 'cleanup_pending',
            lastError: r.error || r.status,
          });
        }

        finalOutcomes.push({ opId: op.opId, itemId: op.itemId, variationId: op.variationId, ...r });
      }

      lastCleanupSummary = {
        at: new Date().toISOString(),
        batchSize: eligible.length,
        outcomes: finalOutcomes,
      };
      return finalOutcomes;
    }).finally(() => {
      batchInFlight = null;
    });

    return batchInFlight;
  }

  function scheduleDomCleanupBatch() {
    if (batchDebounceMs <= 0) {
      return runDomCleanupBatch();
    }
    if (batchTimer) clearTimeout(batchTimer);
    batchTimer = setTimeout(() => {
      batchTimer = null;
      runDomCleanupBatch().catch(() => {});
    }, batchDebounceMs);
    return Promise.resolve([]);
  }

  /**
   * Llamado en finally al finalizar una verificación de precio.
   * Protege productos preexistentes y encola la limpieza por DOM solo si baselineQty === 0.
   */
  async function finishVerification(op, { immediate = false } = {}) {
    if (!op) return { status: 'not_needed', error: null };
    activeOpIds.delete(op.opId);

    if (!op.baselineKnown || typeof op.baselineQty !== 'number') {
      await removePendingOp(op.opId);
      return { status: 'skipped_no_baseline', error: op.lastError || 'snapshot_unavailable' };
    }

    // Regla absoluta: nunca eliminar productos preexistentes ni modificar cantidades del usuario
    if (op.baselineQty > 0) {
      await removePendingOp(op.opId);
      return {
        status: 'preserved_preexisting',
        baselineQty: op.baselineQty,
        error: null,
      };
    }

    await upsertPendingOp({ ...op, status: 'cleanup_pending' });

    if (immediate) {
      const outcomes = await runDomCleanupBatch();
      const own = outcomes.find((o) => o.opId === op.opId);
      return own || { status: 'cleanup_scheduled', error: null };
    }

    scheduleDomCleanupBatch();
    return { status: 'cleanup_scheduled', baselineQty: 0, error: null };
  }

  /**
   * Recupera operaciones interrumpidas (cierre de pestaña / reinicio de SW).
   * Nunca realiza borrados retrospectivos sobre operaciones en needs_manual_review.
   */
  async function recoverPendingCleanups() {
    const pending = await readPendingOps();
    const results = [];

    // Reconciliación solo-lectura para needs_manual_review históricas
    const manualOps = pending.filter((op) => op.status === 'needs_manual_review' && !activeOpIds.has(op.opId));
    if (manualOps.length > 0) {
      const snap = await withCartLock(() => fetchCartSnapshot());
      if (snap.ok) {
        for (const op of manualOps) {
          const qty = getBaselineQtyForTarget(snap.items, op.itemId, op.variationId);
          if (qty === 0) {
            await removePendingOp(op.opId);
            results.push({ opId: op.opId, itemId: op.itemId, status: 'reconciled_already_absent' });
          } else {
            results.push({ opId: op.opId, itemId: op.itemId, status: 'preserved_manual_review' });
          }
        }
      }
    }

    const domOutcomes = await runDomCleanupBatch();
    return [...results, ...domOutcomes];
  }

  async function getStatus() {
    const pending = await readPendingOps();
    return {
      pendingCount: pending.filter((x) => x.status === 'in_progress' || x.status === 'cleanup_pending').length,
      manualReviewCount: pending.filter((x) => x.status === 'needs_manual_review').length,
      pendingOps: pending.map((x) => ({
        opId: x.opId,
        itemId: x.itemId,
        variationId: x.variationId,
        baselineQty: x.baselineQty,
        status: x.status,
        attempts: x.attempts,
        lastError: x.lastError,
      })),
      lastCleanup: lastCleanupSummary,
    };
  }

  return {
    withItemLock,
    beginVerification,
    finishVerification,
    runDomCleanupBatch,
    recoverPendingCleanups,
    fetchCartSnapshot,
    getStatus,
  };
}
