import {
  extractBuyNowFormFromHtml,
  parseCheckoutReviewResponse,
  sanitizeForDiagnostics,
  sanitizeUrlForDiagnostics,
} from './mlParser.js';
import { createCartGuard } from './cartGuard.js';

const CACHE_STORAGE_KEY = 'mlpr_price_cache';
const SETTINGS_STORAGE_KEY = 'mlpr_settings';
const LAST_DIAG_STORAGE_KEY = 'mlpr_last_diagnostic';
const SESSION_CSRF_KEY = 'mlpr_session_csrf';

const CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutos
const MAX_CACHE_ENTRIES = 300;
const CACHE_PERSIST_DEBOUNCE_MS = 400;
const FETCH_TIMEOUT_MS = 8500;
const MAX_CONCURRENT_FETCHES = 6;
const CSRF_TTL_MS = 10 * 60 * 1000; // 10 minutos

const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
});

// Estado en memoria del Service Worker (100% puro fetch, CERO pestañas abiertas)
const inFlightRequests = new Map();
const tabDiagnostics = new Map();
let lastListingTraces = [];
let memoryCacheMap = null;
let cacheLoadPromise = null;
let cachePersistTimer = null;

let cachedCsrfToken = null;
let cachedCsrfAt = 0;
let csrfInFlightPromise = null;

// Controlador de 1 sola pestaña inactiva controlada para limpieza segura del carrito por DOM (v1.4.4)
const controlledCleanupTabIds = new Set();

function waitForTabComplete(tabId, timeoutMs = 12000) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      resolve(ok);
    };
    const onUpdated = (id, info) => {
      if (id === tabId && info.status === 'complete') finish(true);
    };
    const onRemoved = (id) => {
      if (id === tabId) finish(false);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);

    chrome.tabs.get(tabId, (tab) => {
      if (chrome.runtime.lastError || !tab) finish(false);
      else if (tab.status === 'complete') finish(true);
    });
  });
}

function sendCartCleanupToTab(tabId, ops) {
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, { type: 'CLEANUP_CART_DOM_ITEMS', ops }, (res) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message, results: [] });
        return;
      }
      resolve(res || { ok: false, error: 'empty_cart_cleaner_response', results: [] });
    });
  });
}

async function runDomCleanupInCartTab(ops) {
  let tabId = null;
  try {
    const created = await chrome.tabs.create({
      url: 'https://www.mercadolibre.com.ar/gz/cart',
      active: false,
      pinned: false,
    });
    tabId = created?.id ?? null;
    if (tabId === null) {
      return { ok: false, error: 'failed_to_create_cleanup_tab', results: [] };
    }
    controlledCleanupTabIds.add(tabId);

    const loaded = await waitForTabComplete(tabId, 12000);
    if (!loaded) {
      return { ok: false, error: 'cleanup_tab_load_timeout', results: [] };
    }

    // Dar un breve margen para que el content script cartCleaner.js monte su listener
    let res = await sendCartCleanupToTab(tabId, ops);
    if (!res.ok && /Receiving end does not exist/i.test(res.error || '')) {
      await new Promise((r) => setTimeout(r, 400));
      res = await sendCartCleanupToTab(tabId, ops);
    }
    return res;
  } catch (err) {
    return { ok: false, error: String(err?.message || err), results: [] };
  } finally {
    if (tabId !== null) {
      try {
        await chrome.tabs.remove(tabId);
      } catch {
        // la pestaña ya pudo cerrarse
      }
      controlledCleanupTabIds.delete(tabId);
    }
  }
}

// Guardián de carrito simplificado: snapshot previo + limpieza por DOM en lote (1 sola pestaña cerrada en finally)
const cartGuard = createCartGuard({
  fetchFn: async (url, opts) => {
    const { response } = await fetchWithTimeout(url, opts, FETCH_TIMEOUT_MS, 7);
    return response;
  },
  storage: chrome.storage.local,
  runDomCleanupInCartTab,
  batchDebounceMs: 1600,
});

let activeFetches = 0;
const fetchWaitQueue = [];

function acquireFetchSlot(priority = 0) {
  if (activeFetches < MAX_CONCURRENT_FETCHES) {
    activeFetches += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    fetchWaitQueue.push({ resolve, priority });
  });
}

function releaseFetchSlot() {
  activeFetches = Math.max(0, activeFetches - 1);
  if (fetchWaitQueue.length === 0) return;

  // Elegir el pedido de mayor prioridad (PDP=10 > visible=5 > precarga=1)
  let bestIdx = 0;
  for (let i = 1; i < fetchWaitQueue.length; i++) {
    if (fetchWaitQueue[i].priority > fetchWaitQueue[bestIdx].priority) {
      bestIdx = i;
    }
  }
  const [next] = fetchWaitQueue.splice(bestIdx, 1);
  if (next) {
    activeFetches += 1;
    next.resolve();
  }
}

async function fetchWithTimeout(url, options = {}, timeoutMs = FETCH_TIMEOUT_MS, priority = 0) {
  await acquireFetchSlot(priority);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal,
    });
    return {
      response,
      durationMs: Date.now() - startedAt,
    };
  } finally {
    clearTimeout(timer);
    releaseFetchSlot();
  }
}

// ============================================================================
// Configuración y Caché unificada (Catálogo <-> Ficha de producto)
// ============================================================================

async function getSettings() {
  const data = await chrome.storage.local.get(SETTINGS_STORAGE_KEY);
  return {
    ...DEFAULT_SETTINGS,
    ...(data[SETTINGS_STORAGE_KEY] || {}),
  };
}

async function saveSettings(partial) {
  const current = await getSettings();
  const next = {
    ...current,
    ...partial,
  };
  await chrome.storage.local.set({ [SETTINGS_STORAGE_KEY]: next });
  return next;
}

async function ensureCacheLoaded() {
  if (memoryCacheMap !== null) return memoryCacheMap;
  if (!cacheLoadPromise) {
    cacheLoadPromise = chrome.storage.local
      .get(CACHE_STORAGE_KEY)
      .then((data) => {
        const raw = data[CACHE_STORAGE_KEY];
        memoryCacheMap = raw && typeof raw === 'object' ? raw : {};
        return memoryCacheMap;
      })
      .catch(() => {
        memoryCacheMap = {};
        return memoryCacheMap;
      })
      .finally(() => {
        cacheLoadPromise = null;
      });
  }
  return cacheLoadPromise;
}

function scheduleCachePersist() {
  if (cachePersistTimer) return;
  cachePersistTimer = setTimeout(() => {
    cachePersistTimer = null;
    if (!memoryCacheMap) return;
    chrome.storage.local.set({ [CACHE_STORAGE_KEY]: memoryCacheMap }).catch(() => {});
  }, CACHE_PERSIST_DEBOUNCE_MS);
}

function normalizeVariation(v) {
  if (!v || v === 'not_apply') return '';
  return String(v).trim();
}

function buildCacheKeys(req) {
  const normVar = normalizeVariation(req.variationId);
  const roundedPrice = Math.round(Number(req.basePrice) || 0);
  const zip = req.zipCode || '';
  const cur = req.currency || 'ARS';

  const makeKey = (id) => `v15|${id}|v:${normVar}|z:${zip}|p:${roundedPrice}|c:${cur}`;

  const keys = [];
  if (req.itemId) keys.push(makeKey(req.itemId.toUpperCase()));
  if (req.productId) keys.push(makeKey(req.productId.toUpperCase()));
  if (!keys.length) {
    const urlPart = req.itemUrl ? req.itemUrl.split('?')[0].split('#')[0] : 'unknown';
    keys.push(makeKey(urlPart));
  }
  return Array.from(new Set(keys));
}

async function readCacheByKeys(keys) {
  const map = await ensureCacheLoaded();
  const now = Date.now();
  let dirty = false;

  for (const key of keys) {
    const entry = map[key];
    if (!entry) continue;
    if (now - entry.cachedAt > CACHE_TTL_MS) {
      delete map[key];
      dirty = true;
      continue;
    }
    if (dirty) scheduleCachePersist();
    return { key, entry };
  }

  if (dirty) scheduleCachePersist();
  return null;
}

async function writeCacheEntries(keys, result) {
  const map = await ensureCacheLoaded();
  const now = Date.now();

  // Guardar entrada compacta sin trazas de debug para mantener storage liviano y rápido
  const compactResult = { ...result };
  delete compactResult._level2Traces;

  for (const key of keys) {
    map[key] = {
      cachedAt: now,
      result: compactResult,
    };
  }

  const allKeys = Object.keys(map);
  if (allKeys.length > MAX_CACHE_ENTRIES) {
    for (const k of allKeys) {
      if (!map[k] || now - map[k].cachedAt > CACHE_TTL_MS) {
        delete map[k];
      }
    }
    const remainingKeys = Object.keys(map);
    if (remainingKeys.length > MAX_CACHE_ENTRIES) {
      remainingKeys
        .sort((a, b) => (map[a]?.cachedAt || 0) - (map[b]?.cachedAt || 0))
        .slice(0, remainingKeys.length - MAX_CACHE_ENTRIES)
        .forEach((oldestKey) => delete map[oldestKey]);
    }
  }

  scheduleCachePersist();
}

async function getCacheStats() {
  const map = await ensureCacheLoaded();
  const now = Date.now();
  let validCount = 0;
  for (const entry of Object.values(map)) {
    if (entry && now - entry.cachedAt <= CACHE_TTL_MS) {
      validCount += 1;
    }
  }
  return { count: validCount, ttlMinutes: CACHE_TTL_MS / 60000 };
}

// ============================================================================
// Checkout API 100% backend (puro fetch con credentials:'include', 0 pestañas)
// ============================================================================

function sendSameOriginFetchToTab(tabId, payload) {
  return new Promise((resolve) => {
    if (tabId === undefined || tabId === null) {
      resolve({ ok: false, error: 'No tabId' });
      return;
    }
    try {
      chrome.tabs.sendMessage(tabId, { type: 'SAME_ORIGIN_BUY_NOW_FETCH', payload }, (res) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message });
          return;
        }
        resolve(res || { ok: false, error: 'Empty tab response' });
      });
    } catch (err) {
      resolve({ ok: false, error: String(err?.message || err) });
    }
  });
}

function buildCheckoutInitUrl({ itemId, variationId, shippingOptionId, parentUrl, csrf }) {
  if (!itemId) return null;
  const q = new URLSearchParams({
    quantity: '1',
    mode: 'page',
    item_id: itemId,
    context: 'pdp',
  });
  const normVar = normalizeVariation(variationId);
  if (normVar) q.set('variation_id', normVar);
  if (shippingOptionId) q.set('shipping_option_id', String(shippingOptionId));
  if (parentUrl) q.set('parent_url', parentUrl);
  if (csrf) q.set('_csrf', csrf);
  return `https://www.mercadolibre.com.ar/gz/checkout/start/api/init?${q.toString()}`;
}

function getValidCachedCsrf() {
  if (cachedCsrfToken && Date.now() - cachedCsrfAt < CSRF_TTL_MS) {
    return cachedCsrfToken;
  }
  return null;
}

async function loadSessionCsrfIfNeeded() {
  const mem = getValidCachedCsrf();
  if (mem) return mem;
  try {
    if (chrome.storage?.session) {
      const data = await chrome.storage.session.get(SESSION_CSRF_KEY);
      const entry = data?.[SESSION_CSRF_KEY];
      if (entry?.token && Date.now() - entry.at < CSRF_TTL_MS) {
        cachedCsrfToken = entry.token;
        cachedCsrfAt = entry.at;
        return cachedCsrfToken;
      }
    }
  } catch {
    // ignorar si session storage no está disponible
  }
  return null;
}

function setCachedCsrf(token) {
  if (typeof token === 'string' && token.length >= 12) {
    cachedCsrfToken = token;
    cachedCsrfAt = Date.now();
    try {
      chrome.storage?.session?.set({ [SESSION_CSRF_KEY]: { token, at: cachedCsrfAt } }).catch(() => {});
    } catch {
      // ignorar
    }
  }
}

function clearCachedCsrf() {
  cachedCsrfToken = null;
  cachedCsrfAt = 0;
  try {
    chrome.storage?.session?.remove(SESSION_CSRF_KEY).catch(() => {});
  } catch {
    // ignorar
  }
}

async function ensureSessionCsrf(samplePdpUrl, sampleItemId, priority = 8) {
  const existing = await loadSessionCsrfIfNeeded();
  if (existing) return { token: existing, source: 'cached' };

  if (csrfInFlightPromise) {
    return csrfInFlightPromise;
  }

  csrfInFlightPromise = (async () => {
    // 1. Intentar extraer _csrf desde el HTML de una ficha real en www.mercadolibre.com.ar
    if (samplePdpUrl && /^https:\/\/[^/]*mercadolibre\.com\.ar\//i.test(samplePdpUrl)) {
      const fromPdp = await fetchBuyboxParamsFromPdpHtml(samplePdpUrl, priority);
      if (fromPdp?.csrf) {
        setCachedCsrf(fromPdp.csrf);
        return { token: fromPdp.csrf, source: 'pdp_html', pdpStatus: fromPdp.status };
      }
    }

    // 2. Fallback: intentar desde /gz/checkout/buy?item_id=... en www.mercadolibre.com.ar
    if (sampleItemId) {
      const fromBuy = await fetchBuyboxParamsFromPdpHtml(
        `https://www.mercadolibre.com.ar/gz/checkout/buy?item_id=${encodeURIComponent(sampleItemId)}&quantity=1&mode=page&context=pdp`,
        priority
      );
      if (fromBuy?.csrf) {
        setCachedCsrf(fromBuy.csrf);
        return { token: fromBuy.csrf, source: 'buy_html', pdpStatus: fromBuy.status };
      }
    }

    // 3. Fallback: home de www.mercadolibre.com.ar
    const fromHome = await fetchBuyboxParamsFromPdpHtml('https://www.mercadolibre.com.ar/', priority);
    if (fromHome?.csrf) {
      setCachedCsrf(fromHome.csrf);
      return { token: fromHome.csrf, source: 'home_html', pdpStatus: fromHome.status };
    }

    return { token: null, source: 'none' };
  })();

  try {
    return await csrfInFlightPromise;
  } finally {
    csrfInFlightPromise = null;
  }
}

async function fetchShippingOptionId(itemId, zipCode, priority = 0) {
  if (!itemId) return null;
  const zip = zipCode ? `?zip_code=${encodeURIComponent(zipCode)}` : '';
  try {
    const { response } = await fetchWithTimeout(
      `https://api.mercadolibre.com/items/${encodeURIComponent(itemId)}/shipping_options${zip}`,
      {
        method: 'GET',
        credentials: 'include',
        headers: { Accept: 'application/json' },
      },
      4500,
      priority
    );
    if (!response.ok) return null;
    const json = await response.json();
    const opts = Array.isArray(json?.options) ? json.options : [];
    const chosen =
      opts.find((o) => o?.display === 'recommended' && o?.shipping_option_type === 'address') ||
      opts.find((o) => o?.display === 'recommended') ||
      opts.find((o) => o?.shipping_option_type === 'address') ||
      opts[0];
    return chosen?.id ? String(chosen.id) : null;
  } catch {
    return null;
  }
}

async function fetchBuyboxParamsFromPdpHtml(itemUrl, priority = 0) {
  if (!itemUrl || !/^https:\/\/[^/]*mercadolibre\.com\.ar\//i.test(itemUrl)) {
    return { status: null, found: false };
  }
  try {
    const { response } = await fetchWithTimeout(
      itemUrl,
      {
        method: 'GET',
        credentials: 'include',
        redirect: 'follow',
        headers: { Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8' },
      },
      6000,
      priority
    );
    if (!response.ok) return { status: response.status, found: false };
    const html = await response.text();
    const form = extractBuyNowFormFromHtml(html, response.url || itemUrl);

    // También extraer _csrf si apareció como query param embebido (ej. _csrf=xxxx en /gz/checkout/buy)
    let csrf = form.fields?._csrf || null;
    if (!csrf) {
      const urlCsrf = html.match(/[?&]_csrf=([A-Za-z0-9_=-]{16,120})/);
      if (urlCsrf) csrf = urlCsrf[1];
    }

    return {
      status: response.status,
      finalHost: (() => {
        try {
          return new URL(response.url || itemUrl).hostname;
        } catch {
          return null;
        }
      })(),
      found: Boolean(form.found || csrf),
      itemId: form.fields?.item_id || null,
      variationId: form.fields?.variation_id || null,
      shippingOptionId: form.fields?.shipping_option_id || null,
      parentUrl: form.fields?.parent_url || null,
      csrf,
    };
  } catch (err) {
    return { status: null, found: false, error: String(err?.message || err) };
  }
}

async function postCheckoutInit(initUrl, tabId, csrfToken = null, priority = 0) {
  let status = null;
  let bodyText = '';
  let errorBody = null;
  let usedSameOrigin = false;
  let error = null;

  // Enviar exactamente los mismos headers que funcionaron con 200 OK en el PDP
  const headers = {
    Accept: 'application/json, text/plain, */*',
    'X-Requested-With': 'XMLHttpRequest',
  };

  try {
    const { response } = await fetchWithTimeout(
      initUrl,
      {
        method: 'POST',
        credentials: 'include',
        redirect: 'follow',
        headers,
      },
      FETCH_TIMEOUT_MS,
      priority
    );
    status = response.status;
    bodyText = await response.text();
    if (!response.ok) {
      errorBody = bodyText.replace(/\s+/g, ' ').slice(0, 180);
      if ((status === 400 || status === 403 || status === 405) && tabId != null) {
        const tabRes = await sendSameOriginFetchToTab(tabId, {
          url: initUrl,
          method: 'POST',
          isJsonApi: true,
          csrfToken,
        });
        if (tabRes?.ok) {
          usedSameOrigin = true;
          status = tabRes.status;
          bodyText = tabRes.bodyText || '';
          if (status < 200 || status >= 300) {
            errorBody = bodyText.replace(/\s+/g, ' ').slice(0, 180);
          } else {
            errorBody = null;
          }
        }
      }
    }
  } catch (err) {
    error = err?.name === 'AbortError' ? 'timeout' : String(err?.message || err);
  }

  let json = null;
  if (bodyText && bodyText.trim().startsWith('{')) {
    try {
      json = JSON.parse(bodyText);
    } catch {
      json = null;
    }
  }

  return { status, ok: status >= 200 && status < 300, json, errorBody, usedSameOrigin, error };
}

/**
 * Pipeline 100% backend (puro fetch, 0 pestañas abiertas, cola priorizada):
 *  Paso 1: POST /gz/checkout/start/api/init?item_id=... -> JSON { deeplink: "/checkout/review/onestep?..." }
 *  Paso 2: GET deeplink -> HTML SSR (fast-path ~6.5 KB en Resumen de compra)
 *  Paso 3: parseCheckoutReviewResponse -> Producto + Envío + Impuestos + Total (Exacto ML)
 */
async function fetchExactCheckoutViaApi(req, tabId) {
  const startedAt = Date.now();
  const currency = req.currency || 'ARS';
  const basePrice = Number(req.basePrice) || 0;
  const formFields = req.buyNowForm?.fields || {};
  const priority = !req.isListingCard ? 10 : req.inViewport ? 5 : 1;

  // Si vino _csrf fresco de www.mercadolibre.com.ar, guardarlo en caché de sesión
  let csrfSource = 'none';
  if (formFields._csrf) {
    setCachedCsrf(formFields._csrf);
    csrfSource = 'pdp_form';
  } else if (req.pageCsrf) {
    setCachedCsrf(req.pageCsrf);
    csrfSource = 'www_page_csrf';
  } else if (getValidCachedCsrf()) {
    csrfSource = 'cached';
  }

  let params = {
    itemId: formFields.item_id || req.itemId || null,
    variationId: formFields.variation_id || req.variationId || null,
    shippingOptionId: formFields.shipping_option_id || null,
    parentUrl: formFields.parent_url || (req.productId ? `/p/${req.productId}` : null),
    csrf: formFields._csrf || req.pageCsrf || getValidCachedCsrf() || null,
  };

  const trace = {
    name: 'checkout_api_2step',
    isListingCard: Boolean(req.isListingCard),
    priority,
    fetchedPdpForm: false,
    pdpFetchStatus: null,
    hasCsrf: Boolean(params.csrf),
    csrfSource,
    step1Url: null,
    step1Status: null,
    step1ErrorBody: null,
    step1Keys: [],
    usedSameOrigin: false,
    step2Url: null,
    step2Status: null,
    durationMs: null,
    found: false,
    blockedReason: null,
    parsedDebug: null,
    error: null,
  };

  // Si en una tarjeta del catálogo/home falta itemId, resolverlo livianamente desde la ficha
  if (!params.itemId && req.itemUrl) {
    const fromHtml = await fetchBuyboxParamsFromPdpHtml(req.itemUrl, priority);
    trace.fetchedPdpForm = true;
    trace.pdpFetchStatus = fromHtml?.status ?? null;
    if (fromHtml?.found) {
      if (fromHtml.csrf) {
        setCachedCsrf(fromHtml.csrf);
        trace.csrfSource = 'pdp_html_itemid';
      }
      params = {
        ...params,
        itemId: fromHtml.itemId || params.itemId,
        variationId: fromHtml.variationId || params.variationId,
        shippingOptionId: fromHtml.shippingOptionId || params.shippingOptionId,
        parentUrl: fromHtml.parentUrl || params.parentUrl,
        csrf: fromHtml.csrf || params.csrf || getValidCachedCsrf(),
      };
    }
  }

  if (!params.itemId) {
    trace.error = 'Missing itemId for checkout init';
    return { trace, parsed: null, resolvedItemId: null };
  }

  // En paralelo: asegurar _csrf de www.mercadolibre.com.ar (1 sola vez para todo el catálogo!) y shipping_option_id
  const [csrfInfo, resolvedShipOpt] = await Promise.all([
    params.csrf
      ? Promise.resolve({ token: params.csrf, source: trace.csrfSource })
      : ensureSessionCsrf(req.itemUrl, params.itemId, Math.max(priority, 8)),
    params.shippingOptionId
      ? Promise.resolve(params.shippingOptionId)
      : fetchShippingOptionId(params.itemId, req.zipCode, priority),
  ]);
  if (csrfInfo?.token) {
    params.csrf = csrfInfo.token;
    trace.csrfSource = csrfInfo.source;
  }
  if (resolvedShipOpt) params.shippingOptionId = resolvedShipOpt;
  trace.hasCsrf = Boolean(params.csrf);

  // Envolver inicio de checkout + lectura de resumen + limpieza de carrito con lock por itemId
  return cartGuard.withItemLock(params.itemId, async () => {
    const guardStart = await cartGuard.beginVerification({
      itemId: params.itemId,
      productId: req.productId || null,
      variationId: params.variationId,
      addedQty: 1,
    });
    let didCallCheckoutInit = false;
    let parsedResult = null;
    let cartCleanup = { status: 'not_needed', error: null };

    try {
      // Paso 1: POST /gz/checkout/start/api/init
      let initUrl = buildCheckoutInitUrl(params);
      trace.step1Url = sanitizeUrlForDiagnostics(initUrl);
      didCallCheckoutInit = true;
      let initRes = await postCheckoutInit(initUrl, tabId, params.csrf, priority);

      // Si dio 403, refrescar _csrf desde la ficha real de www.mercadolibre.com.ar y reintentar 1 vez
      if ((!initRes.ok || !initRes.json?.deeplink) && !trace.fetchedPdpForm && req.itemUrl) {
        if (initRes.status === 403) {
          clearCachedCsrf();
        }
        const fromHtml = await fetchBuyboxParamsFromPdpHtml(req.itemUrl, priority);
        trace.fetchedPdpForm = true;
        trace.pdpFetchStatus = fromHtml?.status ?? null;
        if (fromHtml?.csrf) {
          setCachedCsrf(fromHtml.csrf);
          trace.csrfSource = 'pdp_html_retry';
        }
        if (fromHtml?.itemId || fromHtml?.csrf) {
          params = {
            ...params,
            itemId: fromHtml.itemId || params.itemId,
            shippingOptionId: fromHtml.shippingOptionId || params.shippingOptionId,
            parentUrl: fromHtml.parentUrl || params.parentUrl,
            csrf: fromHtml.csrf || null,
          };
          trace.hasCsrf = Boolean(params.csrf);
          initUrl = buildCheckoutInitUrl(params);
          trace.step1Url = sanitizeUrlForDiagnostics(initUrl);
          initRes = await postCheckoutInit(initUrl, tabId, params.csrf, priority);
        }
      }

      trace.step1Status = initRes.status;
      trace.step1ErrorBody = initRes.errorBody || null;
      trace.usedSameOrigin = initRes.usedSameOrigin;
      trace.step1Keys = initRes.json ? Object.keys(initRes.json).slice(0, 12) : [];
      if (initRes.error) trace.error = initRes.error;

      const deeplinkRaw = initRes.json?.deeplink || null;
      if (!deeplinkRaw || typeof deeplinkRaw !== 'string') {
        trace.durationMs = Date.now() - startedAt;
        trace.blockedReason = initRes.ok ? 'no_deeplink_in_init_json' : `init_http_${initRes.status || 'err'}`;
      } else {
        let deeplinkUrl = null;
        try {
          deeplinkUrl = new URL(deeplinkRaw, 'https://www.mercadolibre.com.ar').href;
        } catch {
          trace.durationMs = Date.now() - startedAt;
          trace.blockedReason = 'invalid_deeplink';
        }

        if (deeplinkUrl) {
          trace.step2Url = sanitizeUrlForDiagnostics(deeplinkUrl);

          // Paso 2: GET deeplink (/checkout/review/onestep?session_id=...) — puro HTML SSR, 0 pestañas
          try {
            const { response: r2 } = await fetchWithTimeout(
              deeplinkUrl,
              {
                method: 'GET',
                credentials: 'include',
                redirect: 'follow',
                headers: {
                  Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
                },
              },
              FETCH_TIMEOUT_MS,
              priority
            );

            trace.step2Status = r2.status;
            trace.durationMs = Date.now() - startedAt;

            if (!r2.ok) {
              trace.blockedReason = `onestep_http_${r2.status}`;
            } else {
              const html2 = await r2.text();
              const finalUrl2 = r2.url || deeplinkUrl;
              parsedResult = parseCheckoutReviewResponse(html2, finalUrl2, basePrice, currency);
              trace.found = Boolean(parsedResult.found);
              trace.blockedReason = parsedResult.blockedReason;
              trace.parsedDebug = parsedResult.debug;
            }
          } catch (err) {
            trace.durationMs = Date.now() - startedAt;
            trace.error = err?.name === 'AbortError' ? 'timeout' : String(err?.message || err);
          }
        }
      }
    } finally {
      // Limpieza segura por DOM en lote SIEMPRE (éxito, error, timeout o producto no disponible)
      if (guardStart?.op && didCallCheckoutInit) {
        try {
          cartCleanup = await cartGuard.finishVerification(guardStart.op);
        } catch (cleanupErr) {
          cartCleanup = { status: 'cleanup_schedule_error', error: String(cleanupErr?.message || cleanupErr) };
        }
        trace.cartCleanup = cartCleanup;
      }
    }

    return { trace, parsed: parsedResult, resolvedItemId: params.itemId, cartCleanup };
  });
}

async function runLevel2Probes(req, partialState, tabId) {
  const traces = [];
  let importTax = partialState.importTax;
  let importTaxCurrency = partialState.importTaxCurrency;
  let importTaxSource = partialState.importTaxSource;
  let shippingCost = partialState.shippingCost;
  let shippingCurrency = partialState.shippingCurrency;
  let shippingKnown = partialState.shippingKnown;
  let exactTotalPrice = null;
  let exactProductPrice = null;
  let resolvedItemId = req.itemId || null;

  const currency = req.currency || 'ARS';

  // Sonda principal (tanto en catálogo como en ficha): 2-step checkout API puro fetch (0 pestañas)
  if (importTax === null) {
    const apiRes = await fetchExactCheckoutViaApi(req, tabId);
    traces.push(apiRes.trace);
    if (apiRes.resolvedItemId && !resolvedItemId) resolvedItemId = apiRes.resolvedItemId;

    if (apiRes.parsed?.found && typeof apiRes.parsed.importTax === 'number') {
      importTax = apiRes.parsed.importTax;
      importTaxCurrency = currency;
      importTaxSource = 'level2_checkout_api';
      if (apiRes.parsed.freeShipping || typeof apiRes.parsed.shippingCost === 'number') {
        shippingCost = apiRes.parsed.freeShipping ? 0 : apiRes.parsed.shippingCost;
        shippingCurrency = currency;
        shippingKnown = true;
      }
      if (typeof apiRes.parsed.totalPrice === 'number') exactTotalPrice = apiRes.parsed.totalPrice;
      if (typeof apiRes.parsed.productPrice === 'number') exactProductPrice = apiRes.parsed.productPrice;

      return {
        importTax,
        importTaxCurrency,
        importTaxSource,
        shippingCost,
        shippingCurrency,
        shippingKnown,
        exactTotalPrice,
        exactProductPrice,
        resolvedItemId,
        traces,
      };
    }
  }

  return {
    importTax,
    importTaxCurrency,
    importTaxSource,
    shippingCost,
    shippingCurrency,
    shippingKnown,
    exactTotalPrice,
    exactProductPrice,
    resolvedItemId,
    traces,
  };
}

// ============================================================================
// Orquestador principal (solo precio EXACTO de Mercado Libre, sin estimaciones)
// ============================================================================

async function recordDiagnostic(tabId, snapshot) {
  if (tabId !== undefined && tabId !== null) {
    tabDiagnostics.set(tabId, snapshot);
  }
  try {
    await chrome.storage.local.set({ [LAST_DIAG_STORAGE_KEY]: snapshot });
  } catch {
    // ignorar
  }
}

function stripSensitiveRequestForDiag(req) {
  if (!req || typeof req !== 'object') return req;
  const clone = { ...req };
  if (clone.buyNowForm && typeof clone.buyNowForm === 'object') {
    clone.buyNowForm = {
      found: Boolean(clone.buyNowForm.found),
      action: sanitizeUrlForDiagnostics(clone.buyNowForm.action),
      formActionRaw: sanitizeUrlForDiagnostics(clone.buyNowForm.formActionRaw),
      method: clone.buyNowForm.method,
      formId: clone.buyNowForm.formId,
      buttonText: clone.buyNowForm.buttonText,
      fieldNames: clone.buyNowForm.fieldNames || [],
    };
  }
  return sanitizeForDiagnostics(clone);
}

async function resolveRealPrice(req, senderTab) {
  const tabId = senderTab?.id;
  const cacheKeys = buildCacheKeys(req);
  const primaryCacheKey = cacheKeys[0];

  // 1. Caché compartida entre catálogo y ficha (TTL 30 min)
  if (!req.bypassCache) {
    const hit = await readCacheByKeys(cacheKeys);
    if (hit) {
      const cachedResult = { ...hit.entry.result, fromCache: true };
      if (!req.isListingCard) {
        await recordDiagnostic(tabId, {
          capturedAt: new Date().toISOString(),
          fromCache: true,
          cacheKey: hit.key,
          request: stripSensitiveRequestForDiag(req),
          result: sanitizeForDiagnostics({ ...cachedResult, _level2Traces: undefined }),
          level2Traces: cachedResult._level2Traces || [],
        });
      }
      return cachedResult;
    }
  }

  for (const k of cacheKeys) {
    if (inFlightRequests.has(k)) {
      return inFlightRequests.get(k);
    }
  }

  const workPromise = (async () => {
    const currency = req.currency === 'USD' ? 'USD' : 'ARS';
    const basePrice = Number(req.basePrice) || 0;
    const l1 = req.level1 || {};

    let importTax =
      typeof l1.importTax === 'number' && Number.isFinite(l1.importTax) && l1.importTax >= 0
        ? l1.importTax
        : null;
    let importTaxCurrency = l1.importTaxCurrency || currency;
    let importTaxSource = importTax !== null ? `level1:${l1.importTaxSourcePath || 'state'}` : null;

    let shippingKnown = Boolean(l1.freeShipping) || (typeof l1.shippingCost === 'number' && l1.shippingCost >= 0);
    let shippingCost = l1.freeShipping ? 0 : typeof l1.shippingCost === 'number' ? l1.shippingCost : null;
    let shippingCurrency = l1.shippingCurrency || currency;
    let exactTotalPrice = null;
    let exactProductPrice = null;

    let level2Traces = [];
    let resolvedLevel = importTax !== null ? 'level1_state' : null;
    let resolvedItemId = req.itemId || null;

    if (importTax === null || !shippingKnown) {
      const l2 = await runLevel2Probes(
        req,
        {
          importTax,
          importTaxCurrency,
          importTaxSource,
          shippingCost,
          shippingCurrency,
          shippingKnown,
        },
        tabId
      );
      level2Traces = l2.traces;
      if (l2.resolvedItemId) resolvedItemId = l2.resolvedItemId;

      if (importTax === null && l2.importTax !== null) {
        importTax = l2.importTax;
        importTaxCurrency = l2.importTaxCurrency;
        importTaxSource = l2.importTaxSource;
        resolvedLevel = l2.importTaxSource || 'level2_checkout_api';
      }
      if (!shippingKnown && l2.shippingKnown) {
        shippingCost = l2.shippingCost;
        shippingCurrency = l2.shippingCurrency;
        shippingKnown = true;
      }
      if (l2.exactTotalPrice !== null) exactTotalPrice = l2.exactTotalPrice;
      if (l2.exactProductPrice !== null) exactProductPrice = l2.exactProductPrice;
    }

    let finalResult;

    if (importTax !== null) {
      const exactBase = exactProductPrice !== null ? exactProductPrice : basePrice;
      const keepCents = resolvedLevel === 'level2_checkout_api' || currency === 'USD';
      const fmt = (v) => (keepCents ? Math.round(v * 100) / 100 : Math.round(v));

      const roundedBase = fmt(exactBase);
      const roundedShip = fmt(shippingKnown && shippingCost !== null ? shippingCost : 0);
      const roundedTax = fmt(importTax);
      const totalPrice =
        exactTotalPrice !== null
          ? fmt(exactTotalPrice)
          : fmt(roundedBase + roundedShip + roundedTax);

      finalResult = {
        exact: true,
        currency,
        basePrice: roundedBase,
        shippingCost: roundedShip,
        shippingKnown,
        importTax: roundedTax,
        totalPrice,
        accuracy: 'exact',
        badgeLabel: 'Exacto ML',
        source: resolvedLevel || 'level1_state',
        importTaxSource,
        fromCache: false,
        _level2Traces: level2Traces,
      };

      // Solo cachear resultados EXACTOS verificados con ML
      const keysToWrite = buildCacheKeys({ ...req, itemId: resolvedItemId || req.itemId });
      await writeCacheEntries(keysToWrite, finalResult);
    } else {
      // Sin estimaciones: si ML no devolvió el checkout exacto, devolver unavailable y NO reemplazar el precio
      finalResult = {
        exact: false,
        accuracy: 'unavailable',
        blockedReason: level2Traces[0]?.blockedReason || level2Traces[0]?.error || 'checkout_unavailable',
        fromCache: false,
        _level2Traces: level2Traces,
      };
    }

    if (!req.isListingCard) {
      await recordDiagnostic(tabId, {
        capturedAt: new Date().toISOString(),
        fromCache: false,
        cacheKey: primaryCacheKey,
        request: stripSensitiveRequestForDiag(req),
        result: sanitizeForDiagnostics({ ...finalResult, _level2Traces: undefined }),
        level2Traces,
      });
    } else {
      lastListingTraces.push({
        capturedAt: new Date().toISOString(),
        itemId: resolvedItemId || req.itemId,
        productId: req.productId,
        accuracy: finalResult.accuracy,
        source: finalResult.source || null,
        blockedReason: finalResult.blockedReason || null,
        basePrice: finalResult.basePrice ?? null,
        importTax: finalResult.importTax ?? null,
        totalPrice: finalResult.totalPrice ?? null,
        trace: level2Traces[0] || null,
      });
      if (lastListingTraces.length > 5) {
        lastListingTraces = lastListingTraces.slice(-5);
      }
    }

    return finalResult;
  })();

  for (const k of cacheKeys) {
    inFlightRequests.set(k, workPromise);
  }
  try {
    return await workPromise;
  } finally {
    for (const k of cacheKeys) {
      inFlightRequests.delete(k);
    }
  }
}

// ============================================================================
// Listener de mensajes de Chrome Runtime
// ============================================================================

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false;

  (async () => {
    try {
      switch (message.type) {
        case 'CALCULATE_REAL_PRICE': {
          const result = await resolveRealPrice(message.payload || {}, sender?.tab);
          sendResponse({ ok: true, data: result });
          break;
        }

        case 'GET_SETTINGS': {
          const [settings, cacheStats] = await Promise.all([
            getSettings(),
            getCacheStats(),
          ]);
          sendResponse({ ok: true, data: { settings, cacheStats } });
          break;
        }

        case 'UPDATE_SETTINGS': {
          const next = await saveSettings(message.payload || {});
          sendResponse({ ok: true, data: next });
          break;
        }

        case 'CLEAR_CACHE': {
          if (cachePersistTimer) {
            clearTimeout(cachePersistTimer);
            cachePersistTimer = null;
          }
          memoryCacheMap = {};
          lastListingTraces = [];
          clearCachedCsrf();
          await chrome.storage.local.remove([
            CACHE_STORAGE_KEY,
            'mlpr_fx_cache',
            'mlpr_checkout_net_trace',
            'mlpr_last_listing_diag',
          ]);
          const cacheStats = await getCacheStats();
          sendResponse({ ok: true, data: cacheStats });
          break;
        }

        case 'GET_DIAGNOSTICS': {
          const requestedTabId = message.tabId;
          let diag = requestedTabId != null ? tabDiagnostics.get(requestedTabId) : null;
          if (!diag) {
            const stored = await chrome.storage.local.get(LAST_DIAG_STORAGE_KEY);
            diag = stored[LAST_DIAG_STORAGE_KEY] || null;
          }
          const cartGuardStatus = await cartGuard.getStatus();
          sendResponse({
            ok: true,
            data: {
              ...(diag || {}),
              lastListingTraces,
              cartGuardStatus,
            },
          });
          break;
        }

        case 'RECOVER_CART_CLEANUPS': {
          const recovered = await cartGuard.recoverPendingCleanups();
          sendResponse({ ok: true, data: recovered });
          break;
        }

        default:
          sendResponse({ ok: false, error: `Unknown message type: ${message.type}` });
      }
    } catch (err) {
      sendResponse({ ok: false, error: String(err?.message || err) });
    }
  })();

  return true;
});

chrome.tabs.onRemoved.addListener((tabId) => {
  tabDiagnostics.delete(tabId);
  if (controlledCleanupTabIds.has(tabId)) {
    controlledCleanupTabIds.delete(tabId);
    return;
  }
  // Si se cerró una pestaña del usuario durante una verificación, recuperar pendientes de forma segura
  cartGuard.recoverPendingCleanups().catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  cartGuard.recoverPendingCleanups().catch(() => {});
});

chrome.runtime.onInstalled.addListener(() => {
  cartGuard.recoverPendingCleanups().catch(() => {});
});

// Recuperación segura al despertar el Service Worker MV3
cartGuard.recoverPendingCleanups().catch(() => {});
