import { extractEmbeddedJsonBlocks, sanitizeUrlForDiagnostics } from './mlParser.js';

export const PENDING_CLEANUP_STORAGE_KEY = 'mlpr_pending_cart_cleanups';
const MAX_CLEANUP_ATTEMPTS = 3;
const STALE_MANUAL_REVIEW_MS = 24 * 60 * 60 * 1000; // 24 horas

const CART_URLS = [
  'https://www.mercadolibre.com.ar/gz/cart/v2',
  'https://www.mercadolibre.com.ar/gz/cart',
];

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

export function buildCartIdentityKey(itemId, variationId = '') {
  const normId = normalizeCartItemId(itemId) || String(itemId || '').trim().toUpperCase();
  const normVar = normalizeCartVariation(variationId);
  return `${normId}|${normVar}`;
}

function extractActionDescriptor(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const rawUrl =
    obj.url ||
    obj.href ||
    obj.endpoint ||
    obj.target ||
    obj.action_url ||
    obj.actionUrl ||
    obj.path ||
    null;
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;

  let resolvedUrl = null;
  try {
    resolvedUrl = new URL(rawUrl.trim(), 'https://www.mercadolibre.com.ar').href;
  } catch {
    return null;
  }

  // Solo permitir acciones dentro de mercadolibre.com.ar
  if (!/^https:\/\/[^/]*mercadolibre\.com\.ar\//i.test(resolvedUrl)) {
    return null;
  }

  const method = String(obj.method || obj.http_method || obj.httpMethod || 'POST').toUpperCase();
  const body = obj.body && typeof obj.body === 'object' ? obj.body : obj.payload && typeof obj.payload === 'object' ? obj.payload : null;

  return { url: resolvedUrl, method, body };
}

function extractActionByKeywords(node, keywordsRegex) {
  if (!node || typeof node !== 'object') return null;

  // Buscar en propiedades directas (ej. remove, delete, delete_action, quantity_action)
  for (const [k, v] of Object.entries(node)) {
    if (!v || typeof v !== 'object') continue;
    if (keywordsRegex.test(k)) {
      const desc = extractActionDescriptor(v);
      if (desc) return desc;
      if (v.action && typeof v.action === 'object') {
        const nested = extractActionDescriptor(v.action);
        if (nested) return nested;
      }
    }
  }

  // Buscar en arrays de acciones (ej. actions: [{ id: "remove", target: "..." }])
  const actionArrays = [node.actions, node.links, node.buttons, node.quantity?.actions];
  for (const arr of actionArrays) {
    if (!Array.isArray(arr)) continue;
    for (const act of arr) {
      if (!act || typeof act !== 'object') continue;
      const hint = `${act.id || ''} ${act.type || ''} ${act.name || ''} ${act.label || ''} ${act.text || ''}`;
      if (keywordsRegex.test(hint)) {
        const desc = extractActionDescriptor(act) || extractActionDescriptor(act.action);
        if (desc) return desc;
      }
    }
  }

  return null;
}

function extractQuantityValue(node) {
  if (!node || typeof node !== 'object') return null;
  const candidates = [
    node.quantity?.selected,
    node.quantity?.value,
    node.quantity?.current,
    node.quantity?.amount,
    node.quantity,
    node.qty,
    node.selected_quantity,
  ];
  for (const c of candidates) {
    if (typeof c === 'number' && Number.isInteger(c) && c >= 0) return c;
    if (typeof c === 'string' && /^\d+$/.test(c.trim())) return Number(c.trim());
  }
  return null;
}

function extractCartRowId(node, itemId) {
  const candidates = [
    node.cart_item_id,
    node.cartItemId,
    node.element_id,
    node.elementId,
    node.row_id,
    node.rowId,
    node.line_id,
    node.lineId,
    node.uuid,
    node.id && normalizeCartItemId(String(node.id)) !== itemId ? node.id : null,
  ];
  for (const c of candidates) {
    if (c !== null && c !== undefined && String(c).trim()) {
      return String(c).trim();
    }
  }
  return null;
}

function extractCsrfFromHtmlOrJson(bodyText) {
  if (typeof bodyText !== 'string' || !bodyText) return null;
  const patterns = [
    /<meta\b[^>]*\bname=["']csrf[-_]?token["'][^>]*\bcontent=["']([^"']{10,120})["']/i,
    /<meta\b[^>]*\bcontent=["']([^"']{10,120})["'][^>]*\bname=["']csrf[-_]?token["']/i,
    /<input\b[^>]*\bname=["']_csrf["'][^>]*\bvalue=["']([^"']{10,120})["']/i,
    /["'](?:_csrf|csrf_token|csrfToken)["']\s*:\s*["']([A-Za-z0-9_=-]{12,120})["']/,
    /[?&]_csrf=([A-Za-z0-9_=-]{12,120})/,
  ];
  for (const re of patterns) {
    const m = bodyText.match(re);
    if (m?.[1]) return m[1];
  }
  return null;
}

/**
 * Parsea la respuesta HTML o JSON del carrito de Mercado Libre (`/gz/cart` o `/gz/cart/v2`).
 * Extrae cada línea del carrito identificándola por (itemId, variationId, cartItemId, quantity)
 * y captura las acciones exactas de eliminación/actualización si vienen en el estado.
 */
export function parseMercadoLibreCartResponse(bodyText, finalUrl = '') {
  const result = {
    ok: false,
    blockedReason: null,
    csrf: extractCsrfFromHtmlOrJson(bodyText),
    items: [],
    source: null,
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
      roots.push({ source: 'json_body', data: JSON.parse(bodyText) });
    } catch {
      // continuar como HTML
    }
  } else {
    const blocks = extractEmbeddedJsonBlocks(bodyText);
    for (const b of blocks) {
      roots.push(b);
    }
  }

  const dedup = new Map();

  function collectFromObject(root) {
    if (!root || typeof root !== 'object') return;
    const visited = new WeakSet();
    let nodes = 0;

    function walk(node, depth, insideRecommendations) {
      if (!node || typeof node !== 'object' || depth > 14 || nodes > 6000) return;
      if (visited.has(node)) return;
      visited.add(node);
      nodes += 1;

      if (Array.isArray(node)) {
        const lim = Math.min(node.length, 150);
        for (let i = 0; i < lim; i += 1) {
          walk(node[i], depth + 1, insideRecommendations);
        }
        return;
      }

      if (!insideRecommendations) {
        const itemId =
          normalizeCartItemId(node.item_id) ||
          normalizeCartItemId(node.itemId) ||
          normalizeCartItemId(node.publication_id) ||
          (node.quantity !== undefined ? normalizeCartItemId(node.id) : null);

        const qty = itemId ? extractQuantityValue(node) : null;
        if (itemId && qty !== null && qty > 0) {
          const variationId = normalizeCartVariation(
            node.variation_id ?? node.variationId ?? node.variation?.id ?? ''
          );
          const cartItemId = extractCartRowId(node, itemId);
          const deleteAction = extractActionByKeywords(node, /(delete|remove|eliminar|trash|discard)/i);
          const quantityAction = extractActionByKeywords(node, /(quantity|update_qty|change_qty|cantidad|stepper)/i);
          const rowKey = cartItemId
            ? `row:${cartItemId}`
            : `iv:${itemId}|${variationId}|q:${qty}`;

          const existing = dedup.get(rowKey);
          if (!existing) {
            dedup.set(rowKey, {
              itemId,
              variationId,
              cartItemId,
              quantity: qty,
              title: typeof node.title === 'string' ? node.title.slice(0, 100) : null,
              deleteAction,
              quantityAction,
            });
          } else {
            if (!existing.deleteAction && deleteAction) existing.deleteAction = deleteAction;
            if (!existing.quantityAction && quantityAction) existing.quantityAction = quantityAction;
            if (!existing.variationId && variationId) existing.variationId = variationId;
          }
        }
      }

      for (const [k, v] of Object.entries(node)) {
        if (!v || typeof v !== 'object') continue;
        // Nunca confundir carruseles de recomendaciones / guardados para después con ítems activos del carrito
        const isNonCartSection =
          insideRecommendations ||
          /(recommend|carousel|saved_for_later|saved|wishlist|history|related|upsell|cross_sell|suggestions)/i.test(k);
        walk(v, depth + 1, isNonCartSection);
      }
    }

    walk(root, 0, false);
  }

  for (const r of roots) {
    collectFromObject(r.data);
  }

  if (roots.length > 0) {
    result.ok = true;
    result.source = roots[0].source;
    result.items = Array.from(dedup.values());
    return result;
  }

  // Fallback HTML para carrito vacío explícito
  if (/tu carrito est[aá]\s+vac[ií]o|empez[aá]\s+un\s+carrito|arm[aá]\s+tu\s+carrito/i.test(bodyText)) {
    result.ok = true;
    result.source = 'html_empty_cart';
    result.items = [];
    return result;
  }

  result.blockedReason = 'unrecognized_cart_format';
  return result;
}

/**
 * Encuentra de forma segura la fila exacta del carrito correspondiente a una operación pendiente.
 * Prioriza seguridad: si hay ambigüedad (múltiples filas indistinguibles), NO devuelve ninguna fila.
 */
export function matchCartRowSafely(cartItems, op) {
  const targetItemId = normalizeCartItemId(op.itemId);
  const targetVar = normalizeCartVariation(op.variationId);
  if (!targetItemId) {
    return { status: 'invalid_target', row: null };
  }

  const sameItemRows = cartItems.filter((it) => normalizeCartItemId(it.itemId) === targetItemId);
  if (sameItemRows.length === 0) {
    return { status: 'not_in_cart', row: null };
  }

  // 1. Coincidencia exacta por (itemId + variationId) cuando variationId está especificado
  if (targetVar) {
    const exactVarRows = sameItemRows.filter(
      (it) => normalizeCartVariation(it.variationId) === targetVar
    );
    if (exactVarRows.length === 0) {
      return { status: 'not_in_cart', row: null };
    }
    if (exactVarRows.length === 1) {
      return { status: 'matched', row: exactVarRows[0] };
    }
    // Múltiples filas con la misma variante: desambiguar usando baselineByRow si existe
    return disambiguateByRowBaseline(exactVarRows, op.baselineByRow);
  }

  // 2. Sin variationId especificado: primero buscar fila sin variante
  const noVarRows = sameItemRows.filter((it) => !normalizeCartVariation(it.variationId));
  if (noVarRows.length === 1 && sameItemRows.length === 1) {
    return { status: 'matched', row: noVarRows[0] };
  }

  // 3. Si hay una sola fila para ese itemId en todo el carrito, es inequívoca
  if (sameItemRows.length === 1) {
    return { status: 'matched', row: sameItemRows[0] };
  }

  // 4. Múltiples filas del mismo itemId: desambiguar estrictamente comparando contra baselineByRow
  return disambiguateByRowBaseline(sameItemRows, op.baselineByRow);
}

function disambiguateByRowBaseline(rows, baselineByRow) {
  if (!baselineByRow || typeof baselineByRow !== 'object') {
    return { status: 'ambiguous', row: null };
  }
  const increased = rows.filter((r) => {
    const rk = r.cartItemId ? `row:${r.cartItemId}` : `var:${normalizeCartVariation(r.variationId)}`;
    const prevQty = Number(baselineByRow[rk] || 0);
    return r.quantity > prevQty;
  });
  if (increased.length === 1) {
    return { status: 'matched', row: increased[0] };
  }
  if (increased.length === 0) {
    return { status: 'already_at_baseline', row: null };
  }
  return { status: 'ambiguous', row: null };
}

function buildBaselineForItem(cartItems, itemId, variationId) {
  const normId = normalizeCartItemId(itemId);
  const normVar = normalizeCartVariation(variationId);
  const sameItemRows = cartItems.filter((it) => normalizeCartItemId(it.itemId) === normId);

  const baselineByRow = {};
  for (const r of sameItemRows) {
    const rk = r.cartItemId ? `row:${r.cartItemId}` : `var:${normalizeCartVariation(r.variationId)}`;
    baselineByRow[rk] = (baselineByRow[rk] || 0) + r.quantity;
  }

  let baselineQty = 0;
  if (normVar) {
    baselineQty = sameItemRows
      .filter((r) => normalizeCartVariation(r.variationId) === normVar)
      .reduce((acc, r) => acc + r.quantity, 0);
  } else if (sameItemRows.length === 1) {
    baselineQty = sameItemRows[0].quantity;
  } else {
    baselineQty = sameItemRows
      .filter((r) => !normalizeCartVariation(r.variationId))
      .reduce((acc, r) => acc + r.quantity, 0);
  }

  return { baselineQty, baselineByRow };
}

/**
 * Crea el gestor seguro de carrito con soporte de inyección de dependencias (para tests unitarios y runtime MV3).
 */
export function createCartGuard({
  fetchFn = (url, opts) => fetch(url, opts),
  storage,
  getCsrf = () => null,
  setCsrf = () => {},
  retryDelayMs = 1500,
} = {}) {
  let cartLockChain = Promise.resolve();
  const itemLockChains = new Map();
  const activeOpIds = new Set();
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
      const now = Date.now();
      const pruned = list.filter(
        (op) => op.status !== 'needs_manual_review' || now - (op.updatedAt || op.createdAt || now) < STALE_MANUAL_REVIEW_MS
      );
      await storage.set({ [PENDING_CLEANUP_STORAGE_KEY]: pruned });
    } catch {
      // ignorar fallo de storage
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
          headers: {
            Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
          },
        });
        if (!res || !res.ok) {
          lastBlocked = `cart_http_${res?.status || 'err'}`;
          continue;
        }
        const text = await res.text();
        const parsed = parseMercadoLibreCartResponse(text, res.url || url);
        if (parsed.csrf) {
          setCsrf(parsed.csrf);
        }
        if (parsed.ok) {
          return parsed;
        }
        lastBlocked = parsed.blockedReason || lastBlocked;
      } catch (err) {
        lastBlocked = err?.name === 'AbortError' ? 'cart_timeout' : String(err?.message || err);
      }
    }
    return { ok: false, blockedReason: lastBlocked, csrf: getCsrf(), items: [] };
  }

  function buildRemoveCandidates(row, csrf) {
    const candidates = [];
    if (row.deleteAction) {
      candidates.push(row.deleteAction);
    }
    const idToken = encodeURIComponent(row.cartItemId || row.itemId);
    const csrfQuery = csrf ? `?_csrf=${encodeURIComponent(csrf)}` : '';
    const varQuery = row.variationId
      ? `${csrfQuery ? '&' : '?'}variation_id=${encodeURIComponent(row.variationId)}`
      : '';
    candidates.push(
      {
        url: `https://www.mercadolibre.com.ar/gz/cart/v2/items/${idToken}${csrfQuery}${varQuery}`,
        method: 'DELETE',
        body: null,
      },
      {
        url: `https://www.mercadolibre.com.ar/gz/cart/v2/items/${idToken}/delete${csrfQuery}`,
        method: 'POST',
        body: {
          item_id: row.itemId,
          ...(row.variationId ? { variation_id: row.variationId } : {}),
          ...(row.cartItemId ? { element_id: row.cartItemId } : {}),
        },
      }
    );
    return candidates;
  }

  function buildQuantityCandidates(row, targetQty, csrf) {
    const candidates = [];
    if (row.quantityAction) {
      candidates.push({
        ...row.quantityAction,
        body: {
          ...(row.quantityAction.body || {}),
          quantity: targetQty,
        },
      });
    }
    const idToken = encodeURIComponent(row.cartItemId || row.itemId);
    const csrfQuery = csrf ? `?_csrf=${encodeURIComponent(csrf)}` : '';
    candidates.push(
      {
        url: `https://www.mercadolibre.com.ar/gz/cart/v2/items/${idToken}${csrfQuery}`,
        method: 'PUT',
        body: {
          item_id: row.itemId,
          ...(row.variationId ? { variation_id: row.variationId } : {}),
          quantity: targetQty,
        },
      },
      {
        url: `https://www.mercadolibre.com.ar/gz/cart/v2/items/${idToken}/quantity${csrfQuery}`,
        method: 'POST',
        body: {
          item_id: row.itemId,
          ...(row.variationId ? { variation_id: row.variationId } : {}),
          quantity: targetQty,
        },
      }
    );
    return candidates;
  }

  async function executeCartMutation(candidates, csrf) {
    let lastError = 'no_mutation_candidates';
    for (const cand of candidates) {
      try {
        let reqUrl = cand.url;
        if (csrf && !/[?&]_csrf=/.test(reqUrl)) {
          reqUrl += `${reqUrl.includes('?') ? '&' : '?'}_csrf=${encodeURIComponent(csrf)}`;
        }
        const headers = {
          Accept: 'application/json, text/plain, */*',
          'X-Requested-With': 'XMLHttpRequest',
        };
        const opts = {
          method: cand.method || 'POST',
          credentials: 'include',
          redirect: 'follow',
          headers,
        };
        if (cand.body && opts.method !== 'GET' && opts.method !== 'DELETE') {
          headers['Content-Type'] = 'application/json;charset=UTF-8';
          opts.body = JSON.stringify(cand.body);
        }
        const res = await fetchFn(reqUrl, opts);
        if (res && res.ok) {
          return { ok: true, status: res.status, endpoint: sanitizeUrlForDiagnostics(reqUrl) };
        }
        lastError = `http_${res?.status || 'err'}`;
      } catch (err) {
        lastError = err?.name === 'AbortError' ? 'timeout' : String(err?.message || err);
      }
    }
    return { ok: false, error: lastError };
  }

  /**
   * Paso previo a POST /gz/checkout/start/api/init:
   * Toma snapshot del carrito actual, registra baseline exacto y guarda operación pendiente en storage.
   */
  async function beginVerification({ itemId, variationId = '', addedQty = 1 }) {
    const normId = normalizeCartItemId(itemId);
    const normVar = normalizeCartVariation(variationId);
    if (!normId) {
      return { ok: false, op: null, reason: 'invalid_item_id' };
    }

    return withCartLock(async () => {
      const snap = await fetchCartSnapshot();
      const opId = `op_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

      if (!snap.ok) {
        // No pudimos leer el carrito antes de iniciar: registrar sin baseline confiable
        // (nunca haremos eliminación destructiva sin baseline verificado)
        const op = {
          opId,
          itemId: normId,
          variationId: normVar,
          key: buildCartIdentityKey(normId, normVar),
          baselineKnown: false,
          baselineQty: null,
          baselineByRow: null,
          addedQty,
          status: 'in_progress',
          attempts: 0,
          lastError: snap.blockedReason || 'snapshot_failed',
          createdAt: Date.now(),
        };
        activeOpIds.add(opId);
        return { ok: false, op, reason: snap.blockedReason };
      }

      const { baselineQty, baselineByRow } = buildBaselineForItem(snap.items, normId, normVar);
      const op = {
        opId,
        itemId: normId,
        variationId: normVar,
        key: buildCartIdentityKey(normId, normVar),
        baselineKnown: true,
        baselineQty,
        baselineByRow,
        addedQty,
        status: 'in_progress',
        attempts: 0,
        lastError: null,
        createdAt: Date.now(),
      };

      activeOpIds.add(opId);
      await upsertPendingOp(op);
      return { ok: true, op, snapshotCount: snap.items.length };
    });
  }

  /**
   * Ejecuta limpieza segura para una operación registrada (usado tanto al terminar una verificación
   * como en recuperación tras crash/cierre de pestaña).
   */
  async function cleanupOperation(op, { scheduleRetry = true } = {}) {
    if (!op) {
      return { status: 'not_needed', error: null };
    }

    // Seguridad ante todo: nunca borrar si no tenemos baseline verificado
    if (!op.baselineKnown || typeof op.baselineQty !== 'number') {
      activeOpIds.delete(op.opId);
      const res = {
        status: 'skipped_no_baseline',
        baselineQty: null,
        targetQty: null,
        error: op.lastError || 'snapshot_unavailable_before_checkout',
      };
      lastCleanupSummary = { ...res, itemId: op.itemId, variationId: op.variationId, at: new Date().toISOString() };
      return res;
    }

    const outcome = await withCartLock(async () => {
      const snap = await fetchCartSnapshot();
      if (!snap.ok) {
        const attempts = (op.attempts || 0) + 1;
        const nextStatus = attempts >= MAX_CLEANUP_ATTEMPTS ? 'needs_manual_review' : 'cleanup_pending';
        const updated = await upsertPendingOp({
          ...op,
          attempts,
          status: nextStatus,
          lastError: snap.blockedReason || 'post_snapshot_failed',
        });
        return {
          status: nextStatus === 'needs_manual_review' ? 'needs_manual_review' : 'failed_retry_scheduled',
          baselineQty: op.baselineQty,
          targetQty: null,
          error: updated.lastError,
          updatedOp: updated,
        };
      }

      const match = matchCartRowSafely(snap.items, op);

      if (match.status === 'not_in_cart') {
        await removePendingOp(op.opId);
        return {
          status: 'skipped_not_in_cart',
          baselineQty: op.baselineQty,
          targetQty: op.baselineQty,
          error: null,
        };
      }

      if (match.status === 'already_at_baseline') {
        await removePendingOp(op.opId);
        return {
          status: 'already_at_baseline',
          baselineQty: op.baselineQty,
          targetQty: op.baselineQty,
          error: null,
        };
      }

      if (match.status === 'ambiguous' || !match.row) {
        // Priorizar seguridad: NO realizar eliminación potencialmente destructiva
        const updated = await upsertPendingOp({
          ...op,
          status: 'needs_manual_review',
          lastError: 'ambiguous_cart_match',
        });
        return {
          status: 'ambiguous_skipped',
          baselineQty: op.baselineQty,
          targetQty: null,
          error: 'ambiguous_cart_match',
          updatedOp: updated,
        };
      }

      const row = match.row;
      const rowKey = row.cartItemId
        ? `row:${row.cartItemId}`
        : `var:${normalizeCartVariation(row.variationId)}`;
      const rowBaseline =
        op.baselineByRow && typeof op.baselineByRow[rowKey] === 'number'
          ? op.baselineByRow[rowKey]
          : op.baselineQty;

      const delta = row.quantity - rowBaseline;
      if (delta <= 0) {
        await removePendingOp(op.opId);
        return {
          status: 'already_at_baseline',
          baselineQty: rowBaseline,
          targetQty: row.quantity,
          error: null,
        };
      }

      // Eliminar EXCLUSIVAMENTE las unidades agregadas por la extensión (nunca unidades del usuario)
      const unitsToRemove = Math.min(delta, op.addedQty || 1);
      const targetQty = Math.max(rowBaseline, row.quantity - unitsToRemove);
      const csrf = snap.csrf || getCsrf();

      const candidates =
        targetQty === 0
          ? buildRemoveCandidates(row, csrf)
          : buildQuantityCandidates(row, targetQty, csrf);

      const mut = await executeCartMutation(candidates, csrf);
      if (!mut.ok) {
        const attempts = (op.attempts || 0) + 1;
        const nextStatus = attempts >= MAX_CLEANUP_ATTEMPTS ? 'needs_manual_review' : 'cleanup_pending';
        const updated = await upsertPendingOp({
          ...op,
          attempts,
          status: nextStatus,
          lastError: mut.error || 'cart_mutation_failed',
        });
        return {
          status: nextStatus === 'needs_manual_review' ? 'needs_manual_review' : 'failed_retry_scheduled',
          baselineQty: rowBaseline,
          targetQty,
          error: updated.lastError,
          updatedOp: updated,
        };
      }

      // Re-verificar el carrito para confirmar que el cambio realmente impactó
      const verifySnap = await fetchCartSnapshot();
      if (verifySnap.ok) {
        const postMatch = matchCartRowSafely(verifySnap.items, op);
        const postQty = postMatch.row ? postMatch.row.quantity : 0;
        if (postQty > targetQty) {
          const attempts = (op.attempts || 0) + 1;
          const nextStatus = attempts >= MAX_CLEANUP_ATTEMPTS ? 'needs_manual_review' : 'cleanup_pending';
          const updated = await upsertPendingOp({
            ...op,
            attempts,
            status: nextStatus,
            lastError: `cleanup_not_reflected:expected_${targetQty}_got_${postQty}`,
          });
          return {
            status: nextStatus === 'needs_manual_review' ? 'needs_manual_review' : 'failed_retry_scheduled',
            baselineQty: rowBaseline,
            targetQty,
            error: updated.lastError,
            updatedOp: updated,
          };
        }
      }

      await removePendingOp(op.opId);
      return {
        status: targetQty === 0 ? 'cleaned_removed' : 'cleaned_decremented',
        baselineQty: rowBaseline,
        targetQty,
        removedUnits: unitsToRemove,
        endpoint: mut.endpoint,
        error: null,
      };
    });

    activeOpIds.delete(op.opId);
    lastCleanupSummary = {
      status: outcome.status,
      itemId: op.itemId,
      variationId: op.variationId,
      baselineQty: outcome.baselineQty,
      targetQty: outcome.targetQty,
      error: outcome.error,
      at: new Date().toISOString(),
    };

    // Programar reintento seguro en segundo plano si falló transitoriamente
    if (scheduleRetry && outcome.status === 'failed_retry_scheduled' && outcome.updatedOp && retryDelayMs > 0) {
      const delay = retryDelayMs * (outcome.updatedOp.attempts || 1);
      setTimeout(() => {
        cleanupOperation(outcome.updatedOp, { scheduleRetry: true }).catch(() => {});
      }, delay);
    }

    return {
      status: outcome.status,
      baselineQty: outcome.baselineQty,
      targetQty: outcome.targetQty,
      removedUnits: outcome.removedUnits || 0,
      error: outcome.error,
    };
  }

  /**
   * Recupera operaciones pendientes tras cierre de pestaña o reinicio del Service Worker.
   * Nunca toca ítems que no estén explícitamente registrados en PENDING_CLEANUP_STORAGE_KEY.
   */
  async function recoverPendingCleanups() {
    const pending = await readPendingOps();
    const results = [];
    for (const op of pending) {
      if (activeOpIds.has(op.opId)) continue;
      if (op.status !== 'in_progress' && op.status !== 'cleanup_pending') continue;
      const res = await cleanupOperation(op, { scheduleRetry: false });
      results.push({ opId: op.opId, itemId: op.itemId, variationId: op.variationId, ...res });
    }
    return results;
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
    cleanupOperation,
    recoverPendingCleanups,
    fetchCartSnapshot,
    getStatus,
  };
}
