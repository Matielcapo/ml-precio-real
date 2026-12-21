/**
 * Service Worker (Background) — ML Precio Real (Compra Internacional) v1.5.0
 *
 * Arquitectura v3 optimizada al máximo (0 pestañas, 0 manipulación de DOM del carrito):
 * 1. Pre-calentamiento en paralelo (PREWARM_VIEWPORT_BATCH):
 *    - Dispara TODOS los GET /items/:id/shipping_options en paralelo (Promise.all, caché 5 min)
 *      junto con CSRF exclusivo de /gz/cart/v2 (caché 10 min) y UNA sola llamada a
 *      GET /gz/cart/v3/api/cart-list (caché 20 s).
 *    - Sin pausas artificiales (delay = 0 ms).
 * 2. Alta concurrencia con autoprotección (concurrency = 8 -> 1 sola tanda por pantalla):
 *    - Pinta el precio exacto en la UI apenas responde /checkout/review/onestep.
 *    - Validación anti-contaminación (precio neto +-5% y 1 solo ítem); si detecta mezcla real,
 *      descarta el resultado, baja automáticamente a concurrency = 1, espera drenaje de deletes
 *      y reintenta en serie.
 * 3. Borrado garantizado con headers reales de carrito y freno de emergencia:
 *    - Usa siempre x-csrf-token de /gz/cart/v2 + x-user-flow: cart en POST /gz/cart/v3/api/delete.
 *    - Cola de borrado controlada (concurrency = 2) para evitar colisiones de lock en el carrito de ML,
 *      sin bloquear el pintado en pantalla.
 *    - Si falla aunque sea 1 borrado tras reintento (status != 200 o sin confirmación en body),
 *      activa deleteEmergencyStop inmediatamente y detiene toda la cola (nunca falla en silencio).
 */

import {
  checkOnestepContamination,
  extractBuyNowFormFromHtml,
  extractCartItemIdsFromV3List,
  parseCheckoutReviewResponse,
  pickAddressShippingOption,
  sanitizeForDiagnostics,
  sanitizeUrlForDiagnostics,
} from './mlParser.js';

const SETTINGS_KEY = 'mlpr_settings';
const CACHE_KEY = 'mlpr_price_cache';
const LAST_DIAG_KEY = 'mlpr_last_bg_diag';
const PENDING_CLEANUPS_KEY = 'mlpr_pending_cart_cleanups';
const SESSION_CSRF_KEY = 'mlpr_cart_csrf';

const CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutos
const CACHE_SCHEMA_VERSION = 'v15';
const MAX_CACHE_ENTRIES = 250;
const CSRF_TTL_MS = 10 * 60 * 1000; // 10 minutos
const CART_BASELINE_TTL_MS = 20 * 1000; // 20 segundos
const SHIPPING_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutos
const FETCH_TIMEOUT_MS = 15000;
const INITIAL_CONCURRENCY = 8;
const DELETE_CONCURRENCY = 2;

const DEFAULT_SETTINGS = {
  enabled: true,
  debugMode: false,
};

// Pool dinámico de checkout (inicia en concurrency = 8; baja a 1 si detecta contaminación real)
let activeConcurrencyLimit = INITIAL_CONCURRENCY;
let activeCheckoutCount = 0;
const checkoutWaitQueue = [];
const drainWaiters = [];

// Pool controlado de borrado (concurrency = 2) para evitar colisiones simultáneas en el carrito de ML
let activeDeleteCount = 0;
const deleteWaitQueue = [];
const inFlightDeletePromises = new Set();

// Seguimiento de aislamiento para diagnóstico
let isolationDiag = {
  mode: 'parallel_8',
  parallelVerifiedCleanCount: 0,
  downgradedAt: null,
  downgradeReason: null,
  downgradeDetails: null,
};

// Freno de emergencia: si falla cualquier borrado tras reintento, se detiene TODA la cola
let deleteEmergencyStop = {
  tripped: false,
  trippedAt: null,
  reason: null,
  details: null,
};

// Cachés en memoria para 0 tiempo muerto
let cartBaselineCache = { itemIds: new Set(), fetchedAt: 0, inFlight: null };
const shippingOptionCache = new Map();
const shippingOptionInFlight = new Map();
const inFlightByCacheKey = new Map();
let memoryCartCsrf = { token: null, fetchedAt: 0 };
let csrfRefreshInFlight = null;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function acquireCheckoutSlot() {
  if (activeCheckoutCount < activeConcurrencyLimit) {
    activeCheckoutCount += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    checkoutWaitQueue.push(resolve);
  });
}

function releaseCheckoutSlot() {
  activeCheckoutCount = Math.max(0, activeCheckoutCount - 1);
  while (activeCheckoutCount < activeConcurrencyLimit && checkoutWaitQueue.length > 0) {
    const nextResolve = checkoutWaitQueue.shift();
    activeCheckoutCount += 1;
    nextResolve();
  }
  if (activeCheckoutCount === 0 && drainWaiters.length > 0) {
    while (drainWaiters.length > 0) {
      drainWaiters.shift()();
    }
  }
}

function waitForActiveCheckoutsToDrain() {
  if (activeCheckoutCount === 0) return Promise.resolve();
  return new Promise((resolve) => {
    drainWaiters.push(resolve);
  });
}

async function runWithCheckoutSlot(taskFn) {
  await acquireCheckoutSlot();
  try {
    return await taskFn();
  } finally {
    releaseCheckoutSlot();
  }
}

function acquireDeleteSlot() {
  if (activeDeleteCount < DELETE_CONCURRENCY) {
    activeDeleteCount += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    deleteWaitQueue.push(resolve);
  });
}

function releaseDeleteSlot() {
  activeDeleteCount = Math.max(0, activeDeleteCount - 1);
  while (activeDeleteCount < DELETE_CONCURRENCY && deleteWaitQueue.length > 0) {
    const nextResolve = deleteWaitQueue.shift();
    activeDeleteCount += 1;
    nextResolve();
  }
}

async function waitForAllInFlightDeletes() {
  while (inFlightDeletePromises.size > 0) {
    await Promise.allSettled(Array.from(inFlightDeletePromises));
  }
}

async function fetchWithTimeout(url, options = {}, timeoutMs = FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

function isChallengeOnlyUrl(url) {
  if (!url || typeof url !== 'string') return false;
  return /(account-verification|captcha|challenge|gz\/account-verification)/i.test(url);
}

function isLoginUrl(url) {
  if (!url || typeof url !== 'string') return false;
  return /(\/jms\/|\/login)/i.test(url);
}

function isLoginOrChallengeUrl(url) {
  return isLoginUrl(url) || isChallengeOnlyUrl(url);
}

function detectCircuitBreaker(status, finalUrl = '', htmlHead = '') {
  if (status === 429) {
    return {
      circuitBreaker: true,
      errorCode: 'rate_limited',
      message: 'Mercado Libre limitó temporalmente las consultas (HTTP 429). Cola detenida.',
    };
  }
  if (status === 403) {
    return {
      circuitBreaker: true,
      errorCode: 'forbidden_403',
      message: 'Mercado Libre rechazó la consulta (HTTP 403). Cola detenida.',
    };
  }
  if (
    isChallengeOnlyUrl(finalUrl) ||
    /(captcha|verify you are human|verificaci[oó]n\s+de\s+seguridad)/i.test(htmlHead)
  ) {
    return {
      circuitBreaker: true,
      errorCode: 'captcha_or_challenge',
      message: 'Mercado Libre solicitó verificación de seguridad. Cola detenida.',
    };
  }
  return null;
}

// ============================================================================
// Configuración y caché persistente (mlpr_price_cache)
// ============================================================================

async function getSettings() {
  const data = await chrome.storage.local.get(SETTINGS_KEY);
  return {
    ...DEFAULT_SETTINGS,
    ...(data[SETTINGS_KEY] || {}),
  };
}

function buildCacheKey(req) {
  const idPart = (req.itemId || req.productId || req.itemUrl || 'unknown').toUpperCase();
  const varPart = req.variationId && req.variationId !== 'not_apply' ? String(req.variationId) : '';
  const zipPart = req.zipCode ? String(req.zipCode) : '';
  const pricePart = Math.round(Number(req.basePrice) || 0);
  const curPart = req.currency || 'ARS';
  return `${CACHE_SCHEMA_VERSION}|${idPart}|v:${varPart}|z:${zipPart}|p:${pricePart}|c:${curPart}`;
}

async function getCachedPrice(cacheKey) {
  const data = await chrome.storage.local.get(CACHE_KEY);
  const cache = data[CACHE_KEY] || {};
  const entry = cache[cacheKey];
  if (!entry) return null;
  if (Date.now() - entry.cachedAt > CACHE_TTL_MS) return null;
  return entry.result || null;
}

async function setCachedPrice(cacheKey, result) {
  const data = await chrome.storage.local.get(CACHE_KEY);
  const cache = data[CACHE_KEY] || {};
  cache[cacheKey] = {
    cachedAt: Date.now(),
    result,
  };

  const keys = Object.keys(cache);
  if (keys.length > MAX_CACHE_ENTRIES) {
    keys.sort((a, b) => (cache[a]?.cachedAt || 0) - (cache[b]?.cachedAt || 0));
    const excess = keys.length - MAX_CACHE_ENTRIES;
    for (let i = 0; i < excess; i += 1) {
      delete cache[keys[i]];
    }
  }

  await chrome.storage.local.set({ [CACHE_KEY]: cache });
}

// ============================================================================
// Journal persistente de limpiezas pendientes (mlpr_pending_cart_cleanups)
// ============================================================================

let journalWriteChain = Promise.resolve();

function serializeJournalWrite(fn) {
  const run = journalWriteChain.then(fn, fn);
  journalWriteChain = run.then(
    () => {},
    () => {}
  );
  return run;
}

async function getPendingCleanups() {
  const data = await chrome.storage.local.get(PENDING_CLEANUPS_KEY);
  return Array.isArray(data[PENDING_CLEANUPS_KEY]) ? data[PENDING_CLEANUPS_KEY] : [];
}

function addPendingCleanup(entry) {
  return serializeJournalWrite(async () => {
    const list = await getPendingCleanups();
    list.push(entry);
    await chrome.storage.local.set({ [PENDING_CLEANUPS_KEY]: list.slice(-80) });
  });
}

function removePendingCleanup(opId) {
  return serializeJournalWrite(async () => {
    const list = await getPendingCleanups();
    const next = list.filter((x) => x.opId !== opId);
    await chrome.storage.local.set({ [PENDING_CLEANUPS_KEY]: next });
  });
}

function updatePendingCleanupError(opId, errorMsg) {
  return serializeJournalWrite(async () => {
    const list = await getPendingCleanups();
    const next = list.map((x) =>
      x.opId === opId
        ? {
            ...x,
            lastError: String(errorMsg || 'unknown'),
            lastAttemptAt: Date.now(),
            attempts: (x.attempts || 0) + 1,
          }
        : x
    );
    await chrome.storage.local.set({ [PENDING_CLEANUPS_KEY]: next });
  });
}

// ============================================================================
// CSRF token EXCLUSIVO de https://www.mercadolibre.com.ar/gz/cart/v2
// ============================================================================

function isValidCsrfToken(token) {
  return typeof token === 'string' && token.trim().length >= 16 && token.trim().length <= 140;
}

async function saveCartCsrfToken(token) {
  if (!isValidCsrfToken(token)) return;
  const clean = token.trim();
  memoryCartCsrf = { token: clean, fetchedAt: Date.now() };
  try {
    await chrome.storage.session.set({ [SESSION_CSRF_KEY]: memoryCartCsrf });
  } catch {
    // ignorar en entornos sin storage.session
  }
}

async function clearCartCsrfToken() {
  memoryCartCsrf = { token: null, fetchedAt: 0 };
  try {
    await chrome.storage.session.remove(SESSION_CSRF_KEY);
  } catch {
    // ignorar
  }
}

async function getCachedCartCsrfToken() {
  if (isValidCsrfToken(memoryCartCsrf.token) && Date.now() - memoryCartCsrf.fetchedAt < CSRF_TTL_MS) {
    return memoryCartCsrf.token;
  }
  try {
    const data = await chrome.storage.session.get(SESSION_CSRF_KEY);
    const saved = data?.[SESSION_CSRF_KEY];
    if (saved && isValidCsrfToken(saved.token) && Date.now() - (saved.fetchedAt || 0) < CSRF_TTL_MS) {
      memoryCartCsrf = saved;
      return saved.token;
    }
  } catch {
    // ignorar
  }
  return null;
}

function extractCsrfFromHtml(html) {
  if (typeof html !== 'string' || !html) return null;
  const meta1 = html.match(/<meta\b[^>]*\bname=["']csrf[-_]?token["'][^>]*\bcontent=["']([^"']{16,140})["']/i);
  if (meta1?.[1]) return meta1[1].trim();
  const meta2 = html.match(/<meta\b[^>]*\bcontent=["']([^"']{16,140})["'][^>]*\bname=["']csrf[-_]?token["']/i);
  if (meta2?.[1]) return meta2[1].trim();
  const input1 = html.match(/<input\b[^>]*\bname=["']_csrf["'][^>]*\bvalue=["']([^"']{16,140})["']/i);
  if (input1?.[1]) return input1[1].trim();
  const input2 = html.match(/<input\b[^>]*\bvalue=["']([^"']{16,140})["'][^>]*\bname=["']_csrf["']/i);
  if (input2?.[1]) return input2[1].trim();
  const jsonCsrf = html.match(/\\?"(?:_csrf|csrf_token|csrfToken|csrf)\\?"\s*:\s*\\?"([A-Za-z0-9_=-]{16,140})\\?"/i);
  if (jsonCsrf?.[1]) return jsonCsrf[1].trim();
  return null;
}

async function ensureCartCsrfToken(forceRefresh = false) {
  if (!forceRefresh) {
    const cached = await getCachedCartCsrfToken();
    if (cached) {
      return { ok: true, token: cached, source: 'cart_session_cache' };
    }
  }

  if (csrfRefreshInFlight) {
    return csrfRefreshInFlight;
  }

  csrfRefreshInFlight = (async () => {
    try {
      const resp = await fetchWithTimeout('https://www.mercadolibre.com.ar/gz/cart/v2', {
        method: 'GET',
        credentials: 'include',
        redirect: 'follow',
        headers: {
          accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        },
      });

      const cbEarly = detectCircuitBreaker(resp.status, resp.url);
      if (cbEarly) {
        if (resp.status === 403) await clearCartCsrfToken();
        return { ok: false, ...cbEarly, reason: cbEarly.errorCode };
      }

      if (isLoginUrl(resp.url) || resp.status === 401) {
        await clearCartCsrfToken();
        return { ok: false, loginRequired: true, reason: `cart_page_auth_${resp.status}` };
      }

      const html = await resp.text();
      const head = html.slice(0, 4000);
      const cbHtml = detectCircuitBreaker(resp.status, resp.url, head);
      if (cbHtml) {
        return { ok: false, ...cbHtml, reason: cbHtml.errorCode };
      }
      if (/(inici[aá]\s+sesi[oó]n|ingres[aá]\s+tu\s+e-?mail)/i.test(head)) {
        await clearCartCsrfToken();
        return { ok: false, loginRequired: true, reason: 'cart_page_login_html' };
      }

      const token = extractCsrfFromHtml(html);
      if (!isValidCsrfToken(token)) {
        return { ok: false, loginRequired: true, reason: 'csrf_not_found_in_cart_html' };
      }

      await saveCartCsrfToken(token);
      return { ok: true, token, source: 'cart_v2_html' };
    } catch (err) {
      return { ok: false, loginRequired: false, reason: `csrf_fetch_error:${err?.message || err}` };
    }
  })().finally(() => {
    csrfRefreshInFlight = null;
  });

  return csrfRefreshInFlight;
}

// ============================================================================
// APIs reales v3 del carrito (con CSRF de /gz/cart/v2 + x-user-flow: cart)
// ============================================================================

async function fetchCartListV3(csrfToken) {
  const url = 'https://www.mercadolibre.com.ar/gz/cart/v3/api/cart-list';
  const resp = await fetchWithTimeout(url, {
    method: 'GET',
    credentials: 'include',
    redirect: 'follow',
    headers: {
      accept: 'application/json, text/plain, */*',
      'x-csrf-token': csrfToken,
      'x-user-flow': 'cart',
    },
  });

  const cb = detectCircuitBreaker(resp.status, resp.url);
  if (cb) {
    const snippet = await resp.text().catch(() => '');
    return {
      ok: false,
      status: resp.status,
      ...cb,
      loginRequired: resp.status === 403,
      rawBodySnippet: snippet.slice(0, 350),
      itemIds: new Set(),
    };
  }

  if (isLoginUrl(resp.url) || resp.status === 401) {
    return { ok: false, status: resp.status, loginRequired: true, itemIds: new Set() };
  }

  const rawText = await resp.text().catch(() => '');
  if (!resp.ok) {
    return {
      ok: false,
      status: resp.status,
      loginRequired: false,
      rawBodySnippet: rawText.slice(0, 350),
      itemIds: new Set(),
    };
  }

  let json = null;
  try {
    json = JSON.parse(rawText);
  } catch {
    return {
      ok: false,
      status: resp.status,
      loginRequired: false,
      error: 'invalid_json',
      rawBodySnippet: rawText.slice(0, 350),
      itemIds: new Set(),
    };
  }

  const itemIds = extractCartItemIdsFromV3List(json);
  return {
    ok: true,
    status: resp.status,
    loginRequired: false,
    itemIds,
    isEmpty: Boolean(json?.empty_cart) && itemIds.size === 0,
  };
}

async function getCachedCartBaseline(csrfToken, forceRefresh = false) {
  if (!forceRefresh && cartBaselineCache.fetchedAt > 0 && Date.now() - cartBaselineCache.fetchedAt < CART_BASELINE_TTL_MS) {
    return {
      ok: true,
      status: 200,
      itemIds: cartBaselineCache.itemIds,
      fromBaselineCache: true,
    };
  }

  if (cartBaselineCache.inFlight) {
    return cartBaselineCache.inFlight;
  }

  cartBaselineCache.inFlight = (async () => {
    let res = await fetchCartListV3(csrfToken);
    if (!res.ok && res.status === 401) {
      const refreshed = await ensureCartCsrfToken(true);
      if (refreshed.ok) {
        res = await fetchCartListV3(refreshed.token);
      }
    }
    if (res.ok) {
      cartBaselineCache.itemIds = res.itemIds;
      cartBaselineCache.fetchedAt = Date.now();
    }
    return { ...res, fromBaselineCache: false };
  })().finally(() => {
    cartBaselineCache.inFlight = null;
  });

  return cartBaselineCache.inFlight;
}

async function deleteCartItemV3Once(itemId, csrfToken) {
  const url = `https://www.mercadolibre.com.ar/gz/cart/v3/api/delete?itemId=${encodeURIComponent(itemId)}`;
  const resp = await fetchWithTimeout(url, {
    method: 'POST',
    credentials: 'include',
    redirect: 'follow',
    headers: {
      accept: 'application/json, text/plain, */*',
      'content-type': 'application/json',
      'x-csrf-token': csrfToken,
      'x-user-flow': 'cart',
    },
    body: JSON.stringify({ _action: 'delete' }),
  });

  const rawText = await resp.text().catch(() => '');
  const rawBodySnippet = rawText.slice(0, 400);

  if (isLoginOrChallengeUrl(resp.url) || resp.status === 401 || resp.status === 403) {
    return {
      ok: false,
      confirmedByBody: false,
      status: resp.status,
      authError: true,
      snackbarMessage: null,
      rawBodySnippet,
    };
  }

  let bodyJson = null;
  try {
    bodyJson = JSON.parse(rawText);
  } catch {
    bodyJson = null;
  }

  const snackbarMessage = bodyJson?.snackbar?.message || null;
  const confirmedByBody = Boolean(snackbarMessage && /eliminaste|eliminado|quitaste/i.test(snackbarMessage));

  return {
    ok: resp.ok,
    confirmedByBody,
    status: resp.status,
    authError: false,
    snackbarMessage,
    rawBodySnippet,
  };
}

async function deleteCartItemV3WithRetry(itemId, csrfToken) {
  let activeToken = csrfToken;
  let lastResult = null;

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const res = await deleteCartItemV3Once(itemId, activeToken);
      lastResult = { ...res, attempt };
      if (res.ok && res.confirmedByBody) return lastResult;

      if (attempt === 1) {
        if (res.authError || !res.ok) {
          const refreshed = await ensureCartCsrfToken(true);
          if (refreshed.ok) {
            activeToken = refreshed.token;
          }
        }
        await sleep(250);
      }
    } catch (err) {
      lastResult = {
        ok: false,
        confirmedByBody: false,
        status: 0,
        error: String(err?.message || err),
        rawBodySnippet: null,
        attempt,
      };
      if (attempt === 1) {
        await sleep(250);
      }
    }
  }

  return lastResult || { ok: false, confirmedByBody: false, status: 0, error: 'unknown_delete_failure' };
}

/**
 * Ejecuta el borrado en cola controlada (DELETE_CONCURRENCY = 2) sin bloquear la UI.
 * Si falla tras reintento (status != 200 o sin confirmación en body), activa deleteEmergencyStop
 * inmediatamente para que nunca falle en silencio ni siga acumulando productos.
 */
function launchManagedCartDelete(itemId, opId, csrfToken) {
  const promise = (async () => {
    await acquireDeleteSlot();
    try {
      const del = await deleteCartItemV3WithRetry(itemId, csrfToken);
      if (del.ok && del.confirmedByBody) {
        await removePendingCleanup(opId);
        return del;
      }

      // Freno de emergencia si falla un borrado
      const httpInfo = del.status ? `HTTP ${del.status}` : del.error || 'sin respuesta';
      const reasonMsg = `Freno de emergencia: falló el borrado de ${itemId} (${httpInfo}). Cola detenida.`;
      deleteEmergencyStop = {
        tripped: true,
        trippedAt: new Date().toISOString(),
        reason: reasonMsg,
        details: { itemId, ...del },
      };
      await updatePendingCleanupError(opId, `${httpInfo}:${del.rawBodySnippet || ''}`);
      return del;
    } finally {
      releaseDeleteSlot();
    }
  })().finally(() => {
    inFlightDeletePromises.delete(promise);
  });

  inFlightDeletePromises.add(promise);
  return promise;
}

// ============================================================================
// Recuperación segura de operaciones interrumpidas (al iniciar / despertar SW)
// ============================================================================

async function recoverPendingCartDeletes() {
  const pending = await getPendingCleanups();
  if (!pending.length) return { recovered: 0, remaining: 0 };

  return runWithCheckoutSlot(async () => {
    const currentList = await getPendingCleanups();
    if (!currentList.length) return { recovered: 0, remaining: 0 };

    const csrfRes = await ensureCartCsrfToken(false);
    if (!csrfRes.ok) {
      return { recovered: 0, remaining: currentList.length, reason: csrfRes.reason };
    }

    const cartRes = await fetchCartListV3(csrfRes.token);
    if (!cartRes.ok) {
      return { recovered: 0, remaining: currentList.length, reason: `cart_list_${cartRes.status}` };
    }

    let recovered = 0;
    for (const entry of currentList) {
      if (!entry || entry.preExisting !== false || !/^MLA\d+$/i.test(String(entry.itemId || ''))) {
        await removePendingCleanup(entry?.opId);
        continue;
      }

      const normId = entry.itemId.toUpperCase();
      if (!cartRes.itemIds.has(normId)) {
        await removePendingCleanup(entry.opId);
        recovered += 1;
        continue;
      }

      const del = await deleteCartItemV3WithRetry(normId, csrfRes.token);
      if (del.ok && del.confirmedByBody) {
        await removePendingCleanup(entry.opId);
        recovered += 1;
      } else {
        await updatePendingCleanupError(entry.opId, `http_${del.status}`);
      }
    }

    const after = await getPendingCleanups();
    return { recovered, remaining: after.length };
  });
}

// ============================================================================
// Validación previa de envío a domicilio (caché + deduplicación en paralelo)
// ============================================================================

async function resolveValidAddressShippingOption(itemId, zipCode, pdpFormFields = {}) {
  const normId = String(itemId || '').toUpperCase();
  const shipKey = `${normId}|${zipCode || ''}`;

  if (zipCode) {
    const cached = shippingOptionCache.get(shipKey);
    if (cached && Date.now() - cached.fetchedAt < SHIPPING_CACHE_TTL_MS) {
      return { ...cached.result, fromShippingCache: true };
    }

    if (shippingOptionInFlight.has(shipKey)) {
      return shippingOptionInFlight.get(shipKey);
    }

    const reqPromise = (async () => {
      const url = `https://api.mercadolibre.com/items/${encodeURIComponent(normId)}/shipping_options?zip_code=${encodeURIComponent(zipCode)}`;
      try {
        const resp = await fetchWithTimeout(url, {
          method: 'GET',
          credentials: 'include',
          headers: { accept: 'application/json' },
        });

        const cb = detectCircuitBreaker(resp.status, resp.url);
        if (cb) {
          return { ok: false, ...cb, source: 'shipping_options_cb' };
        }

        if (resp.ok) {
          const json = await resp.json();
          const picked = pickAddressShippingOption(json);
          const result = picked
            ? {
                ok: true,
                shippingOptionId: picked.optionId,
                shippingCost: picked.shippingCost,
                freeShipping: picked.freeShipping,
                source: 'shipping_options_api',
              }
            : {
                ok: false,
                errorCode: 'not_available_for_address',
                message: 'Producto no disponible para tu dirección actual.',
                source: 'shipping_options_api_empty_address',
              };
          shippingOptionCache.set(shipKey, { fetchedAt: Date.now(), result });
          return result;
        }

        if (resp.status === 404) {
          const result = {
            ok: false,
            errorCode: 'not_available_for_address',
            message: 'Publicación no disponible.',
            source: 'shipping_options_api_404',
          };
          shippingOptionCache.set(shipKey, { fetchedAt: Date.now(), result });
          return result;
        }
      } catch {
        // Fallback abajo si la API pública falla por red
      }
      return null;
    })().finally(() => {
      shippingOptionInFlight.delete(shipKey);
    });

    shippingOptionInFlight.set(shipKey, reqPromise);
    const apiResult = await reqPromise;
    if (apiResult) return apiResult;
  }

  const formShipId = pdpFormFields?.shipping_option_id;
  if (formShipId && /^\d{4,}$/.test(String(formShipId).trim())) {
    return {
      ok: true,
      shippingOptionId: String(formShipId).trim(),
      shippingCost: null,
      freeShipping: false,
      source: 'buybox_form_fallback',
    };
  }

  if (!zipCode) {
    return {
      ok: false,
      errorCode: 'missing_zip_code',
      message: 'Ingresá tu código postal en Mercado Libre para calcular el precio exacto.',
      source: 'no_zip_and_no_form_shipping',
    };
  }

  return {
    ok: false,
    errorCode: 'not_available_for_address',
    message: 'Producto no disponible para tu dirección actual.',
    source: 'no_address_shipping_option',
  };
}

/**
 * Pre-calienta en paralelo TODOS los GET /items/:id/shipping_options visibles
 * junto con CSRF de /gz/cart/v2 y UNA sola llamada a GET /gz/cart/v3/api/cart-list (caché 20 s).
 */
async function prewarmViewportBatch(items = []) {
  if (!Array.isArray(items) || !items.length || deleteEmergencyStop.tripped) {
    return { ok: true, warmed: 0 };
  }

  const tasks = [];

  tasks.push(
    (async () => {
      const csrfRes = await ensureCartCsrfToken(false);
      if (csrfRes.ok) {
        await getCachedCartBaseline(csrfRes.token, false);
      }
    })()
  );

  const seen = new Set();
  for (const item of items) {
    const id = item?.itemId && /^MLA\d+$/i.test(item.itemId) ? item.itemId.toUpperCase() : null;
    const zip = item?.zipCode ? String(item.zipCode) : null;
    if (!id || !zip) continue;
    const key = `${id}|${zip}`;
    if (seen.has(key)) continue;
    seen.add(key);
    tasks.push(resolveValidAddressShippingOption(id, zip, {}));
  }

  await Promise.allSettled(tasks);
  return { ok: true, warmed: seen.size };
}

// ============================================================================
// Flujo principal: Alta concurrencia (8) + Anti-contaminación + Borrado seguro
// ============================================================================

async function runCheckoutAttempt(req, cacheKey, { isSerialRetry = false } = {}) {
  if (deleteEmergencyStop.tripped) {
    return {
      ok: false,
      circuitBreaker: true,
      errorCode: 'delete_failed_emergency_stop',
      message: deleteEmergencyStop.reason || 'Freno de emergencia activo: falló el borrado del carrito.',
      deleteFailure: deleteEmergencyStop.details,
    };
  }

  const startedAt = Date.now();
  const modeAtStart = activeConcurrencyLimit > 1 ? `parallel_${activeConcurrencyLimit}` : 'serial_1';
  const trace = {
    startedAt: new Date(startedAt).toISOString(),
    modeAtStart,
    isSerialRetry,
    itemId: req.itemId || null,
    productId: req.productId || null,
    zipCode: req.zipCode || null,
    isListingCard: Boolean(req.isListingCard),
    steps: [],
  };

  const saveDiag = (outcome) => {
    const diagPayload = {
      capturedAt: new Date().toISOString(),
      cacheKey,
      durationMs: Date.now() - startedAt,
      isolation: { ...isolationDiag, activeConcurrencyLimit },
      deleteEmergencyStop: sanitizeForDiagnostics(deleteEmergencyStop),
      request: sanitizeForDiagnostics({
        itemId: req.itemId,
        productId: req.productId,
        variationId: req.variationId,
        zipCode: req.zipCode,
        basePrice: req.basePrice,
        currency: req.currency,
        itemUrl: sanitizeUrlForDiagnostics(req.itemUrl),
        isListingCard: Boolean(req.isListingCard),
      }),
      trace,
      outcome: sanitizeForDiagnostics(outcome),
    };
    chrome.storage.local.set({ [LAST_DIAG_KEY]: diagPayload }).catch(() => {});
  };

  // Paso 0: Solo leer PDP HTML si falta itemId o (falta zipCode y shipping_option_id)
  let itemId = req.itemId && /^MLA\d+$/i.test(req.itemId) ? req.itemId.toUpperCase() : null;
  let pdpFormFields = { ...(req.buyNowForm?.fields || {}) };
  let parentUrl = pdpFormFields.parent_url || (req.productId ? `/p/${req.productId}` : '/');

  const needsPdpHtml = !itemId || (!req.zipCode && !pdpFormFields.shipping_option_id);
  if (needsPdpHtml && req.itemUrl && /^https:\/\/[^/]*mercadolibre\.com\.ar\//i.test(req.itemUrl)) {
    try {
      const pdpResp = await fetchWithTimeout(req.itemUrl, {
        method: 'GET',
        credentials: 'include',
        redirect: 'follow',
        headers: { accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8' },
      });
      trace.steps.push({ step: 'fetch_pdp_readonly', status: pdpResp.status });
      const cbPdp = detectCircuitBreaker(pdpResp.status, pdpResp.url);
      if (cbPdp) {
        const fail = { ok: false, ...cbPdp };
        saveDiag(fail);
        return fail;
      }
      if (pdpResp.ok && !isLoginOrChallengeUrl(pdpResp.url)) {
        const html = await pdpResp.text();
        const extracted = extractBuyNowFormFromHtml(html, pdpResp.url);
        if (extracted.fields) {
          pdpFormFields = { ...extracted.fields, ...pdpFormFields };
          if (!itemId && extracted.fields.item_id && /^MLA\d+$/i.test(extracted.fields.item_id)) {
            itemId = extracted.fields.item_id.toUpperCase();
          }
          if (extracted.fields.parent_url) {
            parentUrl = extracted.fields.parent_url;
          }
        }
      }
    } catch (err) {
      trace.steps.push({ step: 'fetch_pdp_readonly', error: String(err?.message || err) });
    }
  }

  if (!itemId) {
    const fail = {
      ok: false,
      errorCode: 'missing_item_id',
      message: 'No se pudo identificar la publicación.',
    };
    saveDiag(fail);
    return fail;
  }

  trace.itemId = itemId;

  // Paso 1 + Paso 2 en paralelo: CSRF exclusivo de /gz/cart/v2 + shipping_option_type === 'address'
  const [csrfCheck, shipCheck] = await Promise.all([
    ensureCartCsrfToken(false),
    resolveValidAddressShippingOption(itemId, req.zipCode, pdpFormFields),
  ]);

  trace.steps.push({
    step: 'ensure_cart_csrf',
    ok: csrfCheck.ok,
    source: csrfCheck.source || null,
    reason: csrfCheck.reason || null,
  });
  trace.steps.push({
    step: 'validate_address_shipping',
    ok: shipCheck.ok,
    source: shipCheck.source,
    fromCache: Boolean(shipCheck.fromShippingCache),
    shippingOptionId: shipCheck.shippingOptionId || null,
  });

  if (!csrfCheck.ok) {
    const fail = csrfCheck.circuitBreaker
      ? { ok: false, circuitBreaker: true, errorCode: csrfCheck.errorCode, message: csrfCheck.message }
      : {
          ok: false,
          errorCode: csrfCheck.loginRequired ? 'login_required' : 'csrf_unavailable',
          message: csrfCheck.loginRequired
            ? 'Iniciá sesión en Mercado Libre para ver el precio exacto.'
            : 'No se pudo validar el token del carrito con Mercado Libre.',
        };
    saveDiag(fail);
    return fail;
  }

  if (!shipCheck.ok) {
    const fail = shipCheck.circuitBreaker
      ? { ok: false, circuitBreaker: true, errorCode: shipCheck.errorCode, message: shipCheck.message }
      : { ok: false, errorCode: shipCheck.errorCode, message: shipCheck.message };
    saveDiag(fail);
    return fail;
  }

  const activeCsrf = csrfCheck.token;

  // Paso 3: Baseline del carrito (cacheado 20 s)
  const cartBaseline = await getCachedCartBaseline(activeCsrf, false);
  trace.steps.push({
    step: 'cart_list_baseline',
    ok: cartBaseline.ok,
    status: cartBaseline.status,
    fromCache: Boolean(cartBaseline.fromBaselineCache),
    cartCount: cartBaseline.itemIds.size,
    preExisting: cartBaseline.itemIds.has(itemId),
  });

  if (!cartBaseline.ok) {
    const fail = cartBaseline.circuitBreaker
      ? { ok: false, circuitBreaker: true, errorCode: cartBaseline.errorCode, message: cartBaseline.message }
      : {
          ok: false,
          errorCode: cartBaseline.loginRequired ? 'login_required' : 'cart_baseline_failed',
          message: cartBaseline.loginRequired
            ? 'Iniciá sesión en Mercado Libre para ver el precio exacto.'
            : 'No se pudo verificar el estado del carrito. Operación cancelada por seguridad.',
        };
    saveDiag(fail);
    return fail;
  }

  const preExisting = cartBaseline.itemIds.has(itemId);
  const opId = `${Date.now()}_${itemId}_${Math.random().toString(36).slice(2, 7)}`;

  if (!preExisting) {
    await addPendingCleanup({
      opId,
      itemId,
      preExisting: false,
      createdAt: Date.now(),
      attempts: 0,
    });
  }

  let didCallInit = false;
  let outcome = null;

  try {
    outcome = await (async () => {
      // Paso 4: POST /gz/checkout/start/api/init
      const initUrl = new URL('https://www.mercadolibre.com.ar/gz/checkout/start/api/init');
      initUrl.searchParams.set('quantity', '1');
      initUrl.searchParams.set('mode', 'page');
      initUrl.searchParams.set('item_id', itemId);
      initUrl.searchParams.set('context', 'pdp');
      initUrl.searchParams.set('shipping_option_id', shipCheck.shippingOptionId);
      initUrl.searchParams.set('parent_url', parentUrl);
      if (req.variationId && req.variationId !== 'not_apply') {
        initUrl.searchParams.set('variation_id', String(req.variationId));
      }

      didCallInit = true;
      const initResp = await fetchWithTimeout(initUrl.toString(), {
        method: 'POST',
        credentials: 'include',
        redirect: 'follow',
        headers: {
          accept: 'application/json, text/plain, */*',
          'x-csrf-token': activeCsrf,
        },
      });

      trace.steps.push({ step: 'checkout_init', status: initResp.status });

      const cbInit = detectCircuitBreaker(initResp.status, initResp.url);
      if (cbInit) {
        if (initResp.status === 403) await clearCartCsrfToken();
        return { ok: false, ...cbInit };
      }

      if (isLoginUrl(initResp.url) || initResp.status === 401) {
        await clearCartCsrfToken();
        return {
          ok: false,
          errorCode: 'login_required',
          message: 'Iniciá sesión en Mercado Libre para ver el precio exacto.',
        };
      }

      if (!initResp.ok) {
        return {
          ok: false,
          errorCode: 'checkout_init_failed',
          message: `Mercado Libre no permitió cotizar este producto (HTTP ${initResp.status}).`,
        };
      }

      const initJson = await initResp.json();
      const deeplink = initJson?.deeplink;
      if (!deeplink || typeof deeplink !== 'string') {
        return {
          ok: false,
          errorCode: 'missing_deeplink',
          message: 'No se pudo obtener el resumen de impuestos de Mercado Libre.',
        };
      }

      const onestepUrl = new URL(deeplink, 'https://www.mercadolibre.com.ar').href;

      // Paso 5: GET /checkout/review/onestep
      const reviewResp = await fetchWithTimeout(onestepUrl, {
        method: 'GET',
        credentials: 'include',
        redirect: 'follow',
        headers: {
          accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        },
      });

      trace.steps.push({
        step: 'checkout_onestep',
        status: reviewResp.status,
        finalUrl: sanitizeUrlForDiagnostics(reviewResp.url),
      });

      const cbReview = detectCircuitBreaker(reviewResp.status, reviewResp.url);
      if (cbReview) {
        return { ok: false, ...cbReview };
      }

      if (isLoginUrl(reviewResp.url) || reviewResp.status === 401) {
        return {
          ok: false,
          errorCode: 'login_required',
          message: 'Iniciá sesión en Mercado Libre para ver el precio exacto.',
        };
      }

      const reviewHtml = await reviewResp.text();
      const cbReviewHtml = detectCircuitBreaker(reviewResp.status, reviewResp.url, reviewHtml.slice(0, 6000));
      if (cbReviewHtml) {
        return { ok: false, ...cbReviewHtml };
      }

      const expectedBase = Number(req.basePrice) || 0;
      const parsed = parseCheckoutReviewResponse(
        reviewHtml,
        reviewResp.url,
        expectedBase,
        req.currency || 'ARS'
      );

      const contamination = checkOnestepContamination(parsed, expectedBase, 0.05);

      trace.steps.push({
        step: 'parse_onestep',
        found: parsed.found,
        fastPath: parsed.debug?.fastPath || false,
        itemCount: parsed.itemCount,
        productPrice: parsed.productPrice,
        expectedBasePrice: expectedBase,
        contaminated: contamination.contaminated,
        contaminationReason: contamination.reason || null,
        matchedSnippets: parsed.debug?.matchedSnippets || [],
      });

      if (contamination.contaminated) {
        activeConcurrencyLimit = 1;
        isolationDiag = {
          ...isolationDiag,
          mode: 'downgraded_to_serial_1',
          downgradedAt: new Date().toISOString(),
          downgradeReason: contamination.reason,
          downgradeDetails: contamination,
        };
        return {
          ok: false,
          _retrySerial: !isSerialRetry,
          errorCode: 'onestep_contaminated',
          message: 'El resumen de checkout mezcló ítems; reintentando en modo serie.',
          contamination,
        };
      }

      if (!parsed.found || !Number.isFinite(parsed.totalPrice)) {
        return {
          ok: false,
          errorCode: parsed.blockedReason || 'tax_not_found',
          message: 'No se encontró el desglose exacto de impuestos para esta publicación.',
        };
      }

      if (activeConcurrencyLimit > 1) {
        isolationDiag.parallelVerifiedCleanCount += 1;
      }

      const shippingCost = parsed.shippingCost ?? (parsed.freeShipping ? 0 : 0);
      const importTax = parsed.importTax ?? 0;
      const totalPrice = parsed.totalPrice;
      const basePrice =
        contamination.netProductPrice &&
        expectedBase > 0 &&
        Math.abs(contamination.netProductPrice - expectedBase) / expectedBase <= 0.05
          ? expectedBase
          : parsed.productPrice ?? expectedBase;

      const resultData = {
        accuracy: 'exact',
        badgeLabel: 'Exacto ML',
        currency: req.currency || 'ARS',
        basePrice,
        importTax,
        shippingCost,
        shippingKnown: parsed.shippingCost !== null || parsed.freeShipping,
        freeShipping: Boolean(parsed.freeShipping || shippingCost === 0),
        totalPrice,
        itemId,
        calculatedAt: Date.now(),
      };

      await setCachedPrice(cacheKey, resultData);
      return { ok: true, data: resultData };
    })();
  } catch (err) {
    outcome = {
      ok: false,
      errorCode: 'network_error',
      message: 'Error de red al consultar el precio exacto.',
      error: String(err?.message || err),
    };
  } finally {
    // Limpieza garantizada con CSRF de /gz/cart/v2 + x-user-flow: cart en cola controlada (concurrency = 2).
    // - En paralelo: no bloquea el pintado en la UI (velocidad máxima).
    // - En modo serie (si hubo downgrade): espera confirmación antes de liberar el slot.
    if (!preExisting) {
      if (didCallInit) {
        const delPromise = launchManagedCartDelete(itemId, opId, activeCsrf);
        trace.steps.push({
          step: 'cart_delete_v3',
          dispatchedInBackground: activeConcurrencyLimit > 1,
        });
        if (activeConcurrencyLimit === 1) {
          const delRes = await delPromise;
          trace.steps.push({
            step: 'cart_delete_v3_awaited',
            ok: delRes.ok,
            confirmedByBody: delRes.confirmedByBody,
            status: delRes.status,
            attempt: delRes.attempt,
          });
          if (!delRes.ok || !delRes.confirmedByBody) {
            outcome = {
              ok: false,
              circuitBreaker: true,
              errorCode: 'delete_failed_emergency_stop',
              message: deleteEmergencyStop.reason || 'Freno de emergencia: falló el borrado del carrito.',
              deleteFailure: delRes,
            };
          }
        }
      } else {
        await removePendingCleanup(opId);
      }
    } else {
      trace.steps.push({ step: 'cart_delete_v3', skipped: 'pre_existing_in_cart' });
    }

    saveDiag(outcome);
  }

  return outcome;
}

async function handleCalculateRealPrice(req) {
  const settings = await getSettings();
  if (!settings.enabled) {
    return { ok: false, errorCode: 'disabled', message: 'Extensión desactivada.' };
  }

  if (deleteEmergencyStop.tripped) {
    return {
      ok: false,
      circuitBreaker: true,
      errorCode: 'delete_failed_emergency_stop',
      message: deleteEmergencyStop.reason || 'Freno de emergencia activo: falló el borrado del carrito.',
      deleteFailure: deleteEmergencyStop.details,
    };
  }

  const cacheKey = buildCacheKey(req);
  if (!req.bypassCache) {
    const cached = await getCachedPrice(cacheKey);
    if (cached) {
      return { ok: true, fromCache: true, data: cached };
    }
  }

  if (inFlightByCacheKey.has(cacheKey)) {
    return inFlightByCacheKey.get(cacheKey);
  }

  const promise = (async () => {
    const first = await runWithCheckoutSlot(() =>
      runCheckoutAttempt(req, cacheKey, { isSerialRetry: false })
    );

    if (first?._retrySerial && !deleteEmergencyStop.tripped) {
      await waitForActiveCheckoutsToDrain();
      await waitForAllInFlightDeletes();
      return runWithCheckoutSlot(() =>
        runCheckoutAttempt(req, cacheKey, { isSerialRetry: true })
      );
    }

    return first;
  })().finally(() => {
    inFlightByCacheKey.delete(cacheKey);
  });

  inFlightByCacheKey.set(cacheKey, promise);
  return promise;
}

// ============================================================================
// Mensajería con Content Script y Popup
// ============================================================================

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false;

  if (message.type === 'PREWARM_VIEWPORT_BATCH') {
    prewarmViewportBatch(message.payload?.items || [])
      .then((res) => sendResponse(res))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (message.type === 'CHECK_CACHED_BATCH') {
    (async () => {
      const items = Array.isArray(message.payload?.items) ? message.payload.items : [];
      const data = await chrome.storage.local.get(CACHE_KEY);
      const cache = data[CACHE_KEY] || {};
      const now = Date.now();
      const results = items.map((req) => {
        const key = buildCacheKey(req || {});
        const entry = cache[key];
        if (entry && now - entry.cachedAt <= CACHE_TTL_MS && entry.result) {
          return { hit: true, data: entry.result };
        }
        return { hit: false, data: null };
      });
      sendResponse({ ok: true, results });
    })();
    return true;
  }

  if (message.type === 'CHECK_CACHED_PRICE') {
    (async () => {
      const cacheKey = buildCacheKey(message.payload || {});
      const cached = await getCachedPrice(cacheKey);
      sendResponse({ ok: true, hit: Boolean(cached), data: cached || null });
    })();
    return true;
  }

  if (message.type === 'CALCULATE_REAL_PRICE') {
    handleCalculateRealPrice(message.payload || {})
      .then((res) => sendResponse(res))
      .catch((err) =>
        sendResponse({
          ok: false,
          errorCode: 'internal_error',
          message: String(err?.message || err),
        })
      );
    return true;
  }

  if (message.type === 'GET_CACHE_STATS') {
    (async () => {
      const data = await chrome.storage.local.get([CACHE_KEY, PENDING_CLEANUPS_KEY]);
      const cache = data[CACHE_KEY] || {};
      const now = Date.now();
      let validCount = 0;
      for (const entry of Object.values(cache)) {
        if (entry && now - entry.cachedAt <= CACHE_TTL_MS) validCount += 1;
      }
      const pendingCleanups = Array.isArray(data[PENDING_CLEANUPS_KEY])
        ? data[PENDING_CLEANUPS_KEY].length
        : 0;
      sendResponse({
        ok: true,
        count: validCount,
        pendingCleanups,
        emergencyStopTripped: deleteEmergencyStop.tripped,
      });
    })();
    return true;
  }

  if (message.type === 'CLEAR_CACHE') {
    (async () => {
      await chrome.storage.local.set({ [CACHE_KEY]: {} });
      shippingOptionCache.clear();
      cartBaselineCache.fetchedAt = 0;
      deleteEmergencyStop = { tripped: false, trippedAt: null, reason: null, details: null };
      activeConcurrencyLimit = INITIAL_CONCURRENCY;
      isolationDiag = {
        mode: `parallel_${INITIAL_CONCURRENCY}`,
        parallelVerifiedCleanCount: 0,
        downgradedAt: null,
        downgradeReason: null,
        downgradeDetails: null,
      };
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (message.type === 'GET_DIAGNOSTIC') {
    (async () => {
      const data = await chrome.storage.local.get([SETTINGS_KEY, LAST_DIAG_KEY, PENDING_CLEANUPS_KEY]);
      sendResponse({
        ok: true,
        data: {
          settings: { ...DEFAULT_SETTINGS, ...(data[SETTINGS_KEY] || {}) },
          isolation: { ...isolationDiag, activeConcurrencyLimit },
          deleteEmergencyStop: sanitizeForDiagnostics(deleteEmergencyStop),
          lastBackgroundRun: data[LAST_DIAG_KEY] || null,
          pendingCleanups: data[PENDING_CLEANUPS_KEY] || [],
        },
      });
    })();
    return true;
  }

  return false;
});

// ============================================================================
// Ciclo de vida: recuperación segura de limpiezas pendientes
// ============================================================================

chrome.runtime.onInstalled.addListener(() => {
  recoverPendingCartDeletes().catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  recoverPendingCartDeletes().catch(() => {});
});

recoverPendingCartDeletes().catch(() => {});
