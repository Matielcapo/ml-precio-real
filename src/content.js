/**
 * Content Script (ISOLATED world) — ML Precio Real (Compra Internacional) v1.5.0
 *
 * - Detecta exclusivamente publicaciones genuinas de Compra Internacional (PDP, listados, búsquedas y carruseles).
 * - Nunca se activa en productos locales FULL sin origen internacional.
 * - En PDP: consulta automáticamente el precio final exacto.
 * - En listados, búsquedas y carruseles:
 *   * IntersectionObserver detecta tarjetas CBT visibles en el viewport.
 *   * Si ya está en mlpr_price_cache -> muestra el precio exacto al instante (0 delay, 0 requests).
 *   * Si no está en caché -> encola automáticamente; si la tarjeta sale del viewport antes de su turno,
 *     se remueve de la cola para no desperdiciar requests.
 * - Corte de seguridad (circuit breaker): ante HTTP 429, 403 o CAPTCHA/verificación, pausa inmediatamente
 *   la cola automática en la pestaña y muestra un aviso discreto.
 */
(() => {
  if (window.__MLPR_CONTENT_LOADED__) return;
  window.__MLPR_CONTENT_LOADED__ = true;

  const SETTINGS_KEY = 'mlpr_settings';

  const DEFAULT_SETTINGS = {
    enabled: true,
    debugMode: false,
  };

  let settings = { ...DEFAULT_SETTINGS };
  let isMutatingOwnDom = false;
  let lastPdpContextKey = '';
  let lastPdpResult = null;
  let lastPageDiagnostic = null;
  let pdpSyncTimer = null;
  let listingSyncTimer = null;

  // Estado de cola automática por viewport + freno de emergencia / circuit breaker por pestaña
  const CLIENT_CONCURRENCY = 8;
  let listingObserver = null;
  const visibleCards = new Set();
  const pendingQueue = [];
  const inFlightCards = new WeakSet();
  let activeWorkerCount = 0;
  let tabCircuitBreakerTripped = false;
  let circuitBannerEl = null;

  // Asociar cada botón (i) / (!) con su contenido de tooltip
  const buttonDataMap = new WeakMap();

  // Estado del tooltip flotante único en document.body
  let tooltipEl = null;
  let activeTooltipBtn = null;
  let tooltipPinned = false;
  let tooltipHideTimer = null;

  function debugLog(...args) {
    if (settings.debugMode) {
      console.log('[ML Precio Real]', ...args);
    }
  }

  // ==========================================================================
  // Utilidades de parseo y formato monetario (Andes UI / es-AR)
  // ==========================================================================

  function parseMoney(raw) {
    if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
    if (typeof raw !== 'string') return null;
    const cleaned = raw.replace(/[^\d.,]/g, '').trim();
    if (!cleaned) return null;
    const hasComma = cleaned.includes(',');
    const hasDot = cleaned.includes('.');
    let norm = cleaned;
    if (hasComma && hasDot) {
      norm =
        cleaned.lastIndexOf(',') > cleaned.lastIndexOf('.')
          ? cleaned.replace(/\./g, '').replace(',', '.')
          : cleaned.replace(/,/g, '');
    } else if (hasComma) {
      const parts = cleaned.split(',');
      norm = parts.length === 2 && parts[1].length <= 2 ? `${parts[0]}.${parts[1]}` : cleaned.replace(/,/g, '');
    } else if (hasDot) {
      const parts = cleaned.split('.');
      if (parts.length > 2 || (parts.length === 2 && parts[1].length === 3)) {
        norm = cleaned.replace(/\./g, '');
      }
    }
    const n = Number(norm);
    return Number.isFinite(n) ? n : null;
  }

  function formatMoneyDisplay(amount, currency = 'ARS') {
    const num = Number(amount) || 0;
    const prefix = currency === 'USD' ? 'US$ ' : '$ ';
    const hasDecimals = Math.abs(num % 1) > 0.004;
    if (currency === 'USD' || hasDecimals) {
      return (
        prefix +
        num.toLocaleString('es-AR', {
          minimumFractionDigits: hasDecimals ? 2 : 0,
          maximumFractionDigits: 2,
        })
      );
    }
    return prefix + Math.round(num).toLocaleString('es-AR');
  }

  function splitAmountParts(amount, currency, preserveCents) {
    const num = Number(amount) || 0;
    const hasDecimals = Math.abs(num % 1) > 0.004;
    if (currency === 'USD' || (preserveCents && hasDecimals)) {
      const rounded = Math.round(num * 100) / 100;
      const intPart = Math.floor(rounded);
      const centsNum = Math.round((rounded - intPart) * 100);
      return {
        fraction: intPart.toLocaleString('es-AR'),
        cents: centsNum > 0 || preserveCents ? String(centsNum).padStart(2, '0') : '',
      };
    }

    const rounded = Math.round(num);
    return {
      fraction: rounded.toLocaleString('es-AR'),
      cents: '',
    };
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // ==========================================================================
  // Comunicación con pageBridge (MAIN world) y Service Worker
  // ==========================================================================

  function requestMainWorldState() {
    return new Promise((resolve) => {
      const requestId = `mlpr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      let settled = false;

      const handler = (event) => {
        if (event?.detail?.requestId !== requestId) return;
        settled = true;
        window.removeEventListener('mlpr:state-response', handler);
        resolve(event.detail.payload || null);
      };

      window.addEventListener('mlpr:state-response', handler);
      window.dispatchEvent(new CustomEvent('mlpr:request-state', { detail: { requestId } }));

      setTimeout(() => {
        if (!settled) {
          window.removeEventListener('mlpr:state-response', handler);
          resolve(null);
        }
      }, 450);
    });
  }

  function sendRuntimeMessage(message) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(message, (response) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
            return;
          }
          resolve(response || { ok: false, error: 'Empty response' });
        });
      } catch (err) {
        resolve({ ok: false, error: String(err?.message || err) });
      }
    });
  }

  async function loadSettings() {
    const data = await chrome.storage.local.get(SETTINGS_KEY);
    settings = {
      ...DEFAULT_SETTINGS,
      ...(data[SETTINGS_KEY] || {}),
    };
    return settings;
  }

  // ==========================================================================
  // Aviso discreto de corte de seguridad (Circuit Breaker)
  // ==========================================================================

  function tripCircuitBreaker(message) {
    tabCircuitBreakerTripped = true;
    pendingQueue.length = 0;

    isMutatingOwnDom = true;
    try {
      if (!circuitBannerEl || !document.body.contains(circuitBannerEl)) {
        circuitBannerEl = document.createElement('div');
        circuitBannerEl.id = 'mlpr-circuit-banner';
        circuitBannerEl.setAttribute('role', 'status');
        circuitBannerEl.setAttribute('data-mlpr-own', '1');
        document.body.appendChild(circuitBannerEl);
      }

      circuitBannerEl.innerHTML = `
        <span class="mlpr-cb-dot" aria-hidden="true">!</span>
        <span class="mlpr-cb-text">${escapeHtml(
          message || 'Consultas automáticas pausadas por límite o verificación de Mercado Libre.'
        )}</span>
        <button type="button" class="mlpr-cb-close" aria-label="Cerrar aviso">×</button>
      `;

      const closeBtn = circuitBannerEl.querySelector('.mlpr-cb-close');
      if (closeBtn) {
        closeBtn.addEventListener('click', () => {
          if (circuitBannerEl) circuitBannerEl.remove();
          circuitBannerEl = null;
        });
      }
    } finally {
      isMutatingOwnDom = false;
    }
  }

  function clearCircuitBreakerUi() {
    tabCircuitBreakerTripped = false;
    if (circuitBannerEl) {
      isMutatingOwnDom = true;
      try {
        circuitBannerEl.remove();
      } finally {
        isMutatingOwnDom = false;
      }
      circuitBannerEl = null;
    }
  }

  // ==========================================================================
  // Tooltip flotante único (montado en document.body para no recortarse)
  // ==========================================================================

  function ensureTooltipElement() {
    if (tooltipEl && document.body.contains(tooltipEl)) return tooltipEl;
    tooltipEl = document.createElement('div');
    tooltipEl.id = 'mlpr-floating-tooltip';
    tooltipEl.setAttribute('role', 'tooltip');
    tooltipEl.setAttribute('data-mlpr-own', '1');

    tooltipEl.addEventListener('mouseenter', () => {
      if (tooltipHideTimer) {
        clearTimeout(tooltipHideTimer);
        tooltipHideTimer = null;
      }
    });

    tooltipEl.addEventListener('mouseleave', () => {
      if (!tooltipPinned) {
        scheduleHideTooltip();
      }
    });

    isMutatingOwnDom = true;
    document.body.appendChild(tooltipEl);
    isMutatingOwnDom = false;
    return tooltipEl;
  }

  function buildTooltipHtml(data) {
    if (data?.kind === 'warning') {
      return `
        <div class="mlpr-tt-header">
          <p class="mlpr-tt-title">${escapeHtml(data.title || 'Precio exacto no disponible')}</p>
          <span class="mlpr-tt-badge mlpr-tt-badge--warn">Aviso</span>
        </div>
        <p class="mlpr-tt-msg">${escapeHtml(data.message || '')}</p>
      `;
    }

    const result = data;
    const currency = result.currency || 'ARS';

    let shippingDisplay = formatMoneyDisplay(result.shippingCost || 0, currency);
    let shippingRowClass = 'mlpr-tt-row';
    if (result.shippingCost === 0 && (result.shippingKnown || result.freeShipping)) {
      shippingDisplay = 'Gratis';
      shippingRowClass = 'mlpr-tt-row mlpr-tt-row--free';
    }

    return `
      <div class="mlpr-tt-header">
        <p class="mlpr-tt-title">Precio final con impuestos y envío incluido</p>
        <span class="mlpr-tt-badge mlpr-tt-badge--exact">Exacto ML</span>
      </div>
      <div class="mlpr-tt-rows">
        <div class="mlpr-tt-row">
          <span>Producto</span>
          <strong>${escapeHtml(formatMoneyDisplay(result.basePrice, currency))}</strong>
        </div>
        <div class="mlpr-tt-row">
          <span>Impuestos de importación</span>
          <strong>${escapeHtml(formatMoneyDisplay(result.importTax, currency))}</strong>
        </div>
        <div class="${shippingRowClass}">
          <span>Envío</span>
          <strong>${escapeHtml(shippingDisplay)}</strong>
        </div>
      </div>
      <div class="mlpr-tt-divider"></div>
      <div class="mlpr-tt-row mlpr-tt-row--total">
        <span>Total final</span>
        <strong>${escapeHtml(formatMoneyDisplay(result.totalPrice, currency))}</strong>
      </div>
    `;
  }

  function positionTooltip(anchorBtn) {
    const tt = ensureTooltipElement();
    const rect = anchorBtn.getBoundingClientRect();
    const margin = 10;

    tt.style.left = '0px';
    tt.style.top = '0px';
    const ttRect = tt.getBoundingClientRect();
    const ttWidth = ttRect.width || 280;
    const ttHeight = ttRect.height || 160;

    let left = rect.left + rect.width / 2 - ttWidth / 2;
    left = Math.max(margin, Math.min(left, window.innerWidth - ttWidth - margin));

    let top = rect.bottom + 8;
    if (top + ttHeight > window.innerHeight - margin) {
      top = Math.max(margin, rect.top - ttHeight - 8);
    }

    tt.style.left = `${Math.round(left)}px`;
    tt.style.top = `${Math.round(top)}px`;
  }

  function showTooltip(anchorBtn, data, pinned = false) {
    if (tooltipHideTimer) {
      clearTimeout(tooltipHideTimer);
      tooltipHideTimer = null;
    }
    if (activeTooltipBtn && activeTooltipBtn !== anchorBtn) {
      activeTooltipBtn.setAttribute('aria-expanded', 'false');
    }
    const tt = ensureTooltipElement();
    tt.innerHTML = buildTooltipHtml(data);
    activeTooltipBtn = anchorBtn;
    tooltipPinned = pinned;
    anchorBtn.setAttribute('aria-expanded', 'true');
    positionTooltip(anchorBtn);
    tt.classList.add('mlpr-tooltip--visible');
  }

  function hideTooltip() {
    if (tooltipHideTimer) {
      clearTimeout(tooltipHideTimer);
      tooltipHideTimer = null;
    }
    if (tooltipEl) {
      tooltipEl.classList.remove('mlpr-tooltip--visible');
    }
    if (activeTooltipBtn) {
      activeTooltipBtn.setAttribute('aria-expanded', 'false');
      activeTooltipBtn.classList.remove('mlpr-info-btn--hover');
      activeTooltipBtn = null;
    }
    tooltipPinned = false;
  }

  function scheduleHideTooltip() {
    if (tooltipHideTimer) clearTimeout(tooltipHideTimer);
    tooltipHideTimer = setTimeout(() => {
      if (!tooltipPinned) hideTooltip();
    }, 160);
  }

  // Hit-testing en fase de captura para tarjetas de catálogo/carrusel con enlaces <a> estirados encima
  function findInfoBtnAtPoint(target, clientX, clientY) {
    if (!(target instanceof Element)) return null;
    const direct = target.closest('.mlpr-info-btn');
    if (direct) return direct;
    const card = target.closest(
      '.poly-card, .ui-search-layout__item, .andes-card, .andes-carousel-snapped__slide, .ui-recommendations-carousel__item'
    );
    if (!card) return null;
    const btns = card.querySelectorAll('.mlpr-info-btn');
    for (const btn of btns) {
      const r = btn.getBoundingClientRect();
      if (
        clientX >= r.left - 4 &&
        clientX <= r.right + 4 &&
        clientY >= r.top - 4 &&
        clientY <= r.bottom + 4
      ) {
        return btn;
      }
    }
    return null;
  }

  let overlayHoveredInfoBtn = null;

  document.addEventListener(
    'mousemove',
    (e) => {
      const hitBtn = findInfoBtnAtPoint(e.target, e.clientX, e.clientY);
      if (hitBtn) {
        if (overlayHoveredInfoBtn !== hitBtn) {
          if (overlayHoveredInfoBtn) overlayHoveredInfoBtn.classList.remove('mlpr-info-btn--hover');
          overlayHoveredInfoBtn = hitBtn;
          hitBtn.classList.add('mlpr-info-btn--hover');
          const data = buttonDataMap.get(hitBtn);
          if (data) showTooltip(hitBtn, data, tooltipPinned && activeTooltipBtn === hitBtn);
        }
      } else if (overlayHoveredInfoBtn) {
        overlayHoveredInfoBtn.classList.remove('mlpr-info-btn--hover');
        overlayHoveredInfoBtn = null;
        if (!tooltipPinned && !(e.target instanceof Element && e.target.closest('#mlpr-floating-tooltip'))) {
          scheduleHideTooltip();
        }
      }
    },
    { passive: true }
  );

  // Interceptar clics sobre (i)/(!) en fase de captura para evitar navegar la tarjeta
  document.addEventListener(
    'click',
    (e) => {
      const hitBtn = findInfoBtnAtPoint(e.target, e.clientX, e.clientY);
      if (hitBtn) {
        const data = buttonDataMap.get(hitBtn);
        if (data) {
          e.preventDefault();
          e.stopPropagation();
          if (activeTooltipBtn === hitBtn && tooltipPinned) {
            hideTooltip();
          } else {
            showTooltip(hitBtn, data, true);
          }
          return;
        }
      }

      if (!activeTooltipBtn) return;
      const target = e.target;
      if (
        target === activeTooltipBtn ||
        activeTooltipBtn.contains(target) ||
        (tooltipEl && tooltipEl.contains(target))
      ) {
        return;
      }
      hideTooltip();
    },
    true
  );

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && activeTooltipBtn) {
      hideTooltip();
    }
  });

  window.addEventListener(
    'scroll',
    () => {
      if (activeTooltipBtn) hideTooltip();
    },
    { passive: true }
  );

  // ==========================================================================
  // Manipulación segura in-place del componente .andes-money-amount
  // ==========================================================================

  function readAndesPriceElement(priceEl) {
    if (!priceEl) return null;
    const fractionEl = priceEl.querySelector('.andes-money-amount__fraction');
    if (!fractionEl) return null;

    const symbolEl = priceEl.querySelector('.andes-money-amount__currency-symbol');
    const centsEl = priceEl.querySelector('.andes-money-amount__cents');

    const symbolText = (symbolEl?.textContent || '$').trim();
    const currency = /us\$|u\$s|usd/i.test(symbolText) ? 'USD' : 'ARS';
    const fractionText = (fractionEl.textContent || '').trim();
    const centsText = centsEl && centsEl.style.display !== 'none' ? (centsEl.textContent || '').trim() : '';

    const fullString = centsText ? `${fractionText},${centsText}` : fractionText;
    const numeric = parseMoney(fullString);
    if (numeric === null || numeric <= 0) return null;

    return {
      currency,
      symbolText,
      fractionText,
      centsText,
      amount: numeric,
      fractionEl,
      centsEl,
    };
  }

  function removeDuplicateInlineHosts(priceEl) {
    const parent = priceEl?.parentElement;
    if (!parent) return;
    parent.querySelectorAll(':scope > .mlpr-inline-host').forEach((h) => h.remove());
  }

  function ensureInlineHost(priceEl, compact = false) {
    const parent = priceEl?.parentElement;
    if (!parent) return null;

    const existingHosts = Array.from(parent.querySelectorAll(':scope > .mlpr-inline-host'));
    let host = existingHosts.shift() || null;
    existingHosts.forEach((extra) => extra.remove());

    if (!host) {
      host = document.createElement('span');
      host.className = compact ? 'mlpr-inline-host mlpr-inline-host--compact' : 'mlpr-inline-host';
      host.setAttribute('data-mlpr-own', '1');
      priceEl.insertAdjacentElement('afterend', host);
    } else if (priceEl.nextElementSibling !== host) {
      priceEl.insertAdjacentElement('afterend', host);
    }

    return host;
  }

  function setLoadingIndicator(priceEl, compact = false) {
    if (!priceEl) return;
    isMutatingOwnDom = true;
    try {
      priceEl.classList.add('mlpr-price-loading');
      const host = ensureInlineHost(priceEl, compact);
      if (host) {
        host.innerHTML =
          '<span class="mlpr-spinner" title="Calculando precio exacto..." aria-label="Calculando precio exacto"></span>';
      }
    } finally {
      isMutatingOwnDom = false;
    }
  }

  function attachInfoButton(host, text, extraClass, ariaLabel, tooltipData) {
    host.innerHTML = '';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `mlpr-info-btn ${extraClass}`.trim();
    btn.textContent = text;
    btn.setAttribute('aria-label', ariaLabel);
    btn.setAttribute('aria-expanded', 'false');
    btn.setAttribute('data-mlpr-own', '1');

    buttonDataMap.set(btn, tooltipData);

    btn.addEventListener('mouseenter', () => {
      const data = buttonDataMap.get(btn);
      if (data) showTooltip(btn, data, tooltipPinned && activeTooltipBtn === btn);
    });
    btn.addEventListener('mouseleave', () => {
      if (!tooltipPinned) scheduleHideTooltip();
    });
    btn.addEventListener('focus', () => {
      const data = buttonDataMap.get(btn);
      if (data) showTooltip(btn, data, false);
    });
    btn.addEventListener('blur', () => {
      if (!tooltipPinned) scheduleHideTooltip();
    });

    host.appendChild(btn);
    return btn;
  }

  function applyRealPriceInPlace(priceEl, result, compact = false) {
    if (!priceEl || !result) return;
    const fractionEl = priceEl.querySelector('.andes-money-amount__fraction');
    if (!fractionEl) return;
    const centsEl = priceEl.querySelector('.andes-money-amount__cents');

    isMutatingOwnDom = true;
    try {
      priceEl.classList.remove('mlpr-price-loading');

      const hadOriginalCents = Boolean(priceEl.dataset.mlprOrigCents);
      const { fraction, cents } = splitAmountParts(result.totalPrice, result.currency, hadOriginalCents);

      fractionEl.textContent = fraction;

      if (centsEl) {
        if (cents) {
          centsEl.textContent = cents;
          centsEl.style.display = '';
        } else {
          centsEl.style.display = 'none';
        }
      }

      priceEl.setAttribute(
        'aria-label',
        `${formatMoneyDisplay(result.totalPrice, result.currency)} precio final con impuestos y envío incluido`
      );

      priceEl.dataset.mlprStatus = 'applied';
      priceEl.dataset.mlprAppliedFraction = fraction;
      priceEl.dataset.mlprAppliedCents = cents;

      const host = ensureInlineHost(priceEl, compact);
      if (host) {
        attachInfoButton(
          host,
          'i',
          'mlpr-info-btn--exact',
          'Precio final exacto con impuestos y envío incluido. Ver desglose',
          result
        );
      }
    } finally {
      isMutatingOwnDom = false;
    }
  }

  function showWarningIndicator(priceEl, message, compact = false) {
    if (!priceEl) return;
    restorePriceElement(priceEl);
    isMutatingOwnDom = true;
    try {
      priceEl.dataset.mlprStatus = 'warn';
      const host = ensureInlineHost(priceEl, compact);
      if (host) {
        attachInfoButton(
          host,
          '!',
          'mlpr-warn-btn',
          message || 'No se pudo calcular el precio exacto',
          {
            kind: 'warning',
            title: 'Precio exacto no disponible',
            message: message || 'No se pudo calcular el precio exacto para esta publicación.',
          }
        );
      }
    } finally {
      isMutatingOwnDom = false;
    }
  }

  function restorePriceElement(priceEl) {
    if (!priceEl) return;
    isMutatingOwnDom = true;
    try {
      priceEl.classList.remove('mlpr-price-loading');
      removeDuplicateInlineHosts(priceEl);

      if (priceEl.dataset.mlprOrigFraction) {
        const fractionEl = priceEl.querySelector('.andes-money-amount__fraction');
        if (fractionEl) fractionEl.textContent = priceEl.dataset.mlprOrigFraction;
      }
      const centsEl = priceEl.querySelector('.andes-money-amount__cents');
      if (centsEl && priceEl.dataset.mlprOrigCents !== undefined) {
        centsEl.textContent = priceEl.dataset.mlprOrigCents;
        centsEl.style.display = '';
      }
      if (priceEl.dataset.mlprOrigAria !== undefined) {
        if (priceEl.dataset.mlprOrigAria) {
          priceEl.setAttribute('aria-label', priceEl.dataset.mlprOrigAria);
        } else {
          priceEl.removeAttribute('aria-label');
        }
      }

      delete priceEl.dataset.mlprStatus;
      delete priceEl.dataset.mlprAppliedFraction;
      delete priceEl.dataset.mlprAppliedCents;
      delete priceEl.dataset.mlprOrigFraction;
      delete priceEl.dataset.mlprOrigCents;
      delete priceEl.dataset.mlprOrigAria;
      delete priceEl.dataset.mlprBasePrice;
      delete priceEl.dataset.mlprCurrency;
    } finally {
      isMutatingOwnDom = false;
    }
  }

  function restoreAllModifiedPrices() {
    hideTooltip();
    clearCircuitBreakerUi();
    pendingQueue.length = 0;
    visibleCards.clear();
    if (listingObserver) {
      listingObserver.disconnect();
    }
    document.querySelectorAll('[data-mlpr-status], .mlpr-price-loading').forEach((el) => {
      restorePriceElement(el);
    });
    document.querySelectorAll('.mlpr-inline-host').forEach((el) => el.remove());
    document.querySelectorAll('[data-mlpr-observed]').forEach((el) => {
      delete el.dataset.mlprObserved;
    });
    lastPdpContextKey = '';
    lastPdpResult = null;
  }

  // ==========================================================================
  // Extracción de contexto de la página (PDP)
  // ==========================================================================

  function isProductPage() {
    if (
      /articulo\.mercadolibre\.com\.ar/i.test(location.hostname) ||
      /\/p\/MLA\d+/i.test(location.pathname) ||
      /\/up\/MLAU/i.test(location.pathname)
    ) {
      return true;
    }
    return Boolean(document.querySelector('.ui-pdp-container, .ui-pdp-price__second-line'));
  }

  function findMainPdpPriceElement() {
    const selectors = [
      '.ui-pdp-price__second-line .andes-money-amount:not(.andes-money-amount--previous)',
      '.ui-pdp-price__main-container .andes-money-amount:not(.andes-money-amount--previous)',
      '#price .andes-money-amount:not(.andes-money-amount--previous)',
      '.ui-pdp-price .andes-money-amount:not(.andes-money-amount--previous)',
    ];

    for (const sel of selectors) {
      const candidates = document.querySelectorAll(sel);
      for (const el of candidates) {
        if (el.closest('s, del, .ui-pdp-price__subtitles, .ui-recommendations-carousel, [class*="carousel"]')) {
          continue;
        }
        if (el.querySelector('.andes-money-amount__fraction')) {
          return { element: el, selector: sel };
        }
      }
    }
    return null;
  }

  function extractZipCode(bridgeState) {
    if (bridgeState?.extracted?.zipCode) return bridgeState.extracted.zipCode;

    const cookieMatch = document.cookie.match(/(?:^|;\s*)cp=(\d{4,5})(?:;|$)/i);
    if (cookieMatch) return cookieMatch[1];

    const cpNode = document.querySelector('.nav-menu-cp-send, .nav-menu-link-cp, [data-js="cp"]');
    if (cpNode) {
      const textMatch = (cpNode.textContent || '').match(/\b(\d{4})\b/);
      if (textMatch) return textMatch[1];
    }
    return null;
  }

  function extractBuyNowFormFromDom() {
    const form =
      document.querySelector('form#buybox-form') ||
      document.querySelector('form[action*="/gz/checkout/buy"]');
    if (!form) return null;

    const fields = {};
    form.querySelectorAll('input[name]').forEach((inp) => {
      const type = (inp.type || 'text').toLowerCase();
      if (type === 'submit' || type === 'button' || type === 'image' || type === 'file') return;
      if (inp.name) fields[inp.name] = inp.value || '';
    });

    return {
      found: true,
      action: form.action || null,
      fields,
    };
  }

  function extractIdsFromPage(bridgeState, buyNowForm) {
    let itemId = bridgeState?.extracted?.itemId || null;
    let productId = bridgeState?.extracted?.productId || null;
    let variationId = bridgeState?.extracted?.variationId || null;

    if (buyNowForm?.fields?.item_id && /^MLA\d+$/i.test(buyNowForm.fields.item_id.trim())) {
      itemId = buyNowForm.fields.item_id.trim().toUpperCase();
    }
    if (buyNowForm?.fields?.variation_id && buyNowForm.fields.variation_id.trim()) {
      variationId = buyNowForm.fields.variation_id.trim();
    }

    const itemInput = document.querySelector('input[name="item_id"], input[name="itemId"]');
    if (!itemId && itemInput?.value && /^MLA\d+$/i.test(itemInput.value.trim())) {
      itemId = itemInput.value.trim().toUpperCase();
    }

    const varInput = document.querySelector('input[name="variation_id"], input[name="variationId"]');
    if (!variationId && varInput?.value && varInput.value.trim()) {
      variationId = varInput.value.trim();
    }

    const params = new URLSearchParams(location.search);
    if (!variationId && params.get('variation')) {
      variationId = params.get('variation');
    }
    if (!itemId && location.hash) {
      const widMatch = location.hash.match(/(?:^|[#&])wid=(MLA\d+)/i);
      if (widMatch) itemId = widMatch[1].toUpperCase();
    }

    const catalogMatch = location.pathname.match(/\/p\/(MLA\d+)/i);
    if (catalogMatch) {
      productId = productId || catalogMatch[1].toUpperCase();
    }

    const itemUrlMatch = location.pathname.match(/\/(MLA)-?(\d+)/i);
    if (itemUrlMatch && !catalogMatch) {
      itemId = itemId || `MLA${itemUrlMatch[2]}`.toUpperCase();
    }

    if (!itemId) {
      const ldScripts = document.querySelectorAll('script[type="application/ld+json"]');
      for (const s of ldScripts) {
        try {
          const parsed = JSON.parse(s.textContent || '{}');
          const sku = parsed?.sku || parsed?.offers?.sku;
          if (typeof sku === 'string' && /^MLA\d+$/i.test(sku)) {
            itemId = sku.toUpperCase();
            break;
          }
        } catch {
          // ignorar
        }
      }
    }

    return { itemId, productId, variationId };
  }

  /**
   * Detección estricta de Compra Internacional en PDP (evita falsos positivos en productos locales FULL).
   */
  function collectScopedPdpDomSignals() {
    const reasons = [];
    let isCBT = false;

    const cbtClassNodes = document.querySelectorAll(
      '.ui-pdp-cbt, [data-testid="cbt_summary"], [data-testid="cbt_taxes_summary"]'
    );
    for (const node of cbtClassNodes) {
      if (node.closest('.ui-recommendations-carousel, [class*="carousel"], header, footer')) continue;
      if (node.offsetParent === null) continue;
      const txt = (node.innerText || '').trim();
      if (txt.length > 0) {
        isCBT = true;
        reasons.push(
          `dom_visible:${(node.className || node.getAttribute('data-testid') || 'cbt').toString().slice(0, 40)}`
        );
        break;
      }
    }

    if (!isCBT) {
      const scopeSelectors = [
        '.ui-pdp-container__row--main-actions',
        '.ui-pdp-buybox',
        '.ui-pdp-shipping',
        '#buybox-form',
      ];
      for (const sel of scopeSelectors) {
        const nodes = document.querySelectorAll(sel);
        for (const el of nodes) {
          if (el.closest('.ui-recommendations-carousel, [class*="carousel"], header, footer')) continue;
          if (el.offsetParent === null) continue;
          const text = (el.innerText || '').replace(/\s+/g, ' ').trim();
          if (/compra\s+internacional|enviado\s+desde\s+el\s+exterior/i.test(text)) {
            isCBT = true;
            reasons.push(`dom_buybox_text:${sel}`);
            break;
          }
        }
        if (isCBT) break;
      }
    }

    return { isCBT, reasons: Array.from(new Set(reasons)) };
  }

  // ==========================================================================
  // Flujo automático en Página de Producto (PDP)
  // ==========================================================================

  async function syncProductPage(forceBypassCache = false) {
    if (!settings.enabled || tabCircuitBreakerTripped) return;

    const priceMatch = findMainPdpPriceElement();
    if (!priceMatch) return;
    const priceEl = priceMatch.element;

    const currentRead = readAndesPriceElement(priceEl);
    if (!currentRead) return;

    const bridgeState = await requestMainWorldState();
    const buyNowForm = extractBuyNowFormFromDom();
    const ids = extractIdsFromPage(bridgeState, buyNowForm);
    const zipCode = extractZipCode(bridgeState);
    const domSignals = collectScopedPdpDomSignals();

    const isCBT = Boolean(bridgeState?.extracted?.isCBT || domSignals.isCBT);
    const cbtReasons = [
      ...(bridgeState?.extracted?.cbtReasons || []),
      ...domSignals.reasons,
    ];

    lastPageDiagnostic = {
      capturedAt: new Date().toISOString(),
      pageType: 'pdp',
      url: location.href,
      isCBT,
      cbtReasons,
      ids,
      zipCode,
      hasBuyNowForm: Boolean(buyNowForm?.found),
      priceSelector: priceMatch.selector,
      detectedBasePrice:
        priceEl.dataset.mlprStatus === 'applied'
          ? Number(priceEl.dataset.mlprBasePrice)
          : currentRead.amount,
      currency: currentRead.currency,
    };

    if (!isCBT) {
      debugLog('Publicación local (no es Compra Internacional).', { ids });
      return;
    }

    const contextKey = `${location.href}|${ids.itemId || ''}|${ids.variationId || ''}|${zipCode || ''}`;
    const alreadyApplied =
      priceEl.dataset.mlprStatus === 'applied' &&
      currentRead.fractionText === priceEl.dataset.mlprAppliedFraction;

    if (alreadyApplied && contextKey === lastPdpContextKey && !forceBypassCache) {
      const hasHost = priceEl.nextElementSibling?.classList.contains('mlpr-inline-host');
      if (!hasHost && lastPdpResult) {
        applyRealPriceInPlace(priceEl, lastPdpResult, false);
      }
      return;
    }

    let basePrice;
    if (!alreadyApplied) {
      priceEl.dataset.mlprOrigFraction = currentRead.fractionText;
      priceEl.dataset.mlprOrigCents = currentRead.centsText;
      priceEl.dataset.mlprOrigAria = priceEl.getAttribute('aria-label') || '';
      priceEl.dataset.mlprBasePrice = String(currentRead.amount);
      priceEl.dataset.mlprCurrency = currentRead.currency;
      basePrice = currentRead.amount;
    } else {
      basePrice = Number(priceEl.dataset.mlprBasePrice) || currentRead.amount;
    }

    lastPdpContextKey = contextKey;
    setLoadingIndicator(priceEl, false);

    const response = await sendRuntimeMessage({
      type: 'CALCULATE_REAL_PRICE',
      payload: {
        itemId: ids.itemId,
        productId: ids.productId,
        variationId: ids.variationId,
        zipCode,
        basePrice,
        currency: currentRead.currency,
        itemUrl: location.href,
        isListingCard: false,
        bypassCache: forceBypassCache,
        buyNowForm,
      },
    });

    if (!settings.enabled || !document.body.contains(priceEl) || lastPdpContextKey !== contextKey) {
      return;
    }

    if (!response?.ok || !response.data || !Number.isFinite(response.data.totalPrice)) {
      debugLog('No se pudo calcular precio exacto en PDP:', response);
      if (response?.circuitBreaker) {
        tripCircuitBreaker(response.message);
      }
      if (response?.message && response.errorCode !== 'disabled') {
        showWarningIndicator(priceEl, response.message, false);
      } else {
        restorePriceElement(priceEl);
      }
      return;
    }

    lastPdpResult = response.data;
    applyRealPriceInPlace(priceEl, response.data, false);
  }

  // ==========================================================================
  // Listados, Búsquedas y Carruseles — Cola automática por viewport
  // ==========================================================================

  /**
   * Detecta exclusivamente tarjetas genuinas de Compra Internacional.
   * Evita falsos positivos en productos locales FULL o títulos que contengan "Internacional".
   */
  function isListingCardCBT(card) {
    if (!card) return false;

    const explicitBadge = card.querySelector(
      '.poly-component__cbt, .ui-search-item__cbt, .ui-search-item__group__element--cbt, [data-testid="cbt-badge"], [data-testid*="cbt_badge"], svg[aria-label*="compra internacional" i], img[alt*="compra internacional" i]'
    );
    if (explicitBadge) return true;

    const link = card.querySelector('a[href*="mercadolibre.com.ar"]');
    if (link?.href && /SHIPPING_ORIGIN(?:%3A|:)10215069/i.test(link.href)) {
      return true;
    }

    const badgeNodes = card.querySelectorAll(
      '.poly-component__shipping, .ui-search-item__shipping, .poly-component__pills, .poly-shipping, span, p'
    );
    for (const node of badgeNodes) {
      if (
        node.closest(
          '.poly-component__title, .ui-search-item__title, h2, h3, a.poly-component__title, .poly-component__seller, .mlpr-inline-host'
        )
      ) {
        continue;
      }
      if (node.children.length > 3) continue;
      const text = (node.textContent || '').replace(/\s+/g, ' ').trim();
      if (!text || text.length > 65) continue;

      if (
        /compra\s+internacional|enviado\s+desde\s+el\s+exterior/i.test(text) ||
        /\binternacional\s+(?:usa|china|ee\.?\s*uu\.?|estados\s+unidos|exterior|m[eé]xico|europa)\b/i.test(text) ||
        /^internacional$/i.test(text)
      ) {
        return true;
      }
    }

    return false;
  }

  function findListingCardPrice(card) {
    const selectors = [
      '.poly-price__current .andes-money-amount:not(.andes-money-amount--previous)',
      '.ui-search-price__second-line .andes-money-amount:not(.andes-money-amount--previous)',
      '.andes-money-amount:not(.andes-money-amount--previous)',
    ];
    for (const sel of selectors) {
      const candidates = card.querySelectorAll(sel);
      for (const el of candidates) {
        if (el.closest('s, del, .poly-price__installments, .ui-search-installments')) continue;
        if (el.querySelector('.andes-money-amount__fraction')) return el;
      }
    }
    return null;
  }

  function extractListingCardContext(card, currentRead) {
    const link = card.querySelector('a[href*="mercadolibre.com.ar"]');
    const itemUrl = link?.href || null;
    let itemId = null;
    let productId = null;

    if (itemUrl) {
      const pMatch = itemUrl.match(/\/p\/(MLA\d+)/i);
      const widMatch = itemUrl.match(/(?:[?&#]|%7C)wid(?:=|%3D)(MLA\d+)/i);
      const itemParamMatch = itemUrl.match(/item_id(?:=|%3D|%3A)(MLA\d+)/i);
      const pathItemMatch = itemUrl.match(/\/(MLA)-?(\d+)/i);

      if (pMatch) productId = pMatch[1].toUpperCase();
      if (widMatch) itemId = widMatch[1].toUpperCase();
      else if (itemParamMatch) itemId = itemParamMatch[1].toUpperCase();
      else if (pathItemMatch && !pMatch) itemId = `MLA${pathItemMatch[2]}`.toUpperCase();
    }

    return {
      itemId,
      productId,
      variationId: null,
      zipCode: extractZipCode(null),
      basePrice: currentRead.amount,
      currency: currentRead.currency,
      itemUrl,
      isListingCard: true,
    };
  }

  function removeCardFromPendingQueue(card) {
    for (let i = pendingQueue.length - 1; i >= 0; i -= 1) {
      if (pendingQueue[i].card === card) {
        pendingQueue.splice(i, 1);
      }
    }
  }

  function enqueueCardForAutoQuery(entry) {
    if (tabCircuitBreakerTripped || !settings.enabled) return;
    if (inFlightCards.has(entry.card)) return;
    if (pendingQueue.some((item) => item.card === entry.card)) return;

    pendingQueue.push(entry);
    // Ordenar por posición visual (arriba hacia abajo, izquierda a derecha)
    pendingQueue.sort((a, b) => {
      const ra = a.card.getBoundingClientRect();
      const rb = b.card.getBoundingClientRect();
      if (Math.abs(ra.top - rb.top) > 24) return ra.top - rb.top;
      return ra.left - rb.left;
    });

    pumpListingQueue();
  }

  function pumpListingQueue() {
    while (activeWorkerCount < CLIENT_CONCURRENCY && pendingQueue.length > 0) {
      if (!settings.enabled || tabCircuitBreakerTripped) {
        pendingQueue.length = 0;
        break;
      }

      const next = pendingQueue.shift();
      const { card, priceEl, ctx, origRead } = next;

      // Si la tarjeta salió del DOM o salió del viewport antes de su turno, descartarla sin consultar
      if (!document.body.contains(card) || !document.body.contains(priceEl) || !visibleCards.has(card)) {
        continue;
      }

      if (priceEl.dataset.mlprStatus === 'applied' || priceEl.dataset.mlprStatus === 'warn') {
        if (listingObserver) listingObserver.unobserve(card);
        continue;
      }

      activeWorkerCount += 1;
      inFlightCards.add(card);
      priceEl.dataset.mlprStatus = 'loading';
      priceEl.dataset.mlprOrigFraction = origRead.fractionText;
      priceEl.dataset.mlprOrigCents = origRead.centsText;
      priceEl.dataset.mlprOrigAria = priceEl.getAttribute('aria-label') || '';
      priceEl.dataset.mlprBasePrice = String(origRead.amount);
      priceEl.dataset.mlprCurrency = origRead.currency;

      setLoadingIndicator(priceEl, true);

      sendRuntimeMessage({
        type: 'CALCULATE_REAL_PRICE',
        payload: ctx,
      })
        .then((response) => {
          if (!settings.enabled || !document.body.contains(priceEl)) return;

          if (!response?.ok || !response.data || !Number.isFinite(response.data.totalPrice)) {
            if (response?.circuitBreaker || response?.errorCode === 'login_required') {
              tripCircuitBreaker(response.message);
              showWarningIndicator(priceEl, response.message, true);
              return;
            }
            if (response?.message && response.errorCode !== 'disabled') {
              showWarningIndicator(priceEl, response.message, true);
              if (listingObserver) listingObserver.unobserve(card);
            } else {
              restorePriceElement(priceEl);
            }
            return;
          }

          applyRealPriceInPlace(priceEl, response.data, true);
          if (listingObserver) listingObserver.unobserve(card);
        })
        .finally(() => {
          inFlightCards.delete(card);
          activeWorkerCount = Math.max(0, activeWorkerCount - 1);
          if (!tabCircuitBreakerTripped && pendingQueue.length > 0) {
            pumpListingQueue();
          }
        });
    }
  }

  async function handleVisibleBatch(cardsBatch) {
    if (!settings.enabled || !cardsBatch.length) return;

    // Prioridad: tarjetas más arriba en pantalla primero (arriba -> abajo, izquierda -> derecha)
    cardsBatch.sort((a, b) => {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      if (Math.abs(ra.top - rb.top) > 24) return ra.top - rb.top;
      return ra.left - rb.left;
    });

    const prepared = [];
    for (const card of cardsBatch) {
      if (!document.body.contains(card) || !isListingCardCBT(card)) continue;
      const priceEl = findListingCardPrice(card);
      if (!priceEl) continue;
      const currentRead = readAndesPriceElement(priceEl);
      if (!currentRead) continue;

      if (
        priceEl.dataset.mlprStatus === 'applied' &&
        currentRead.fractionText === priceEl.dataset.mlprAppliedFraction
      ) {
        if (listingObserver) listingObserver.unobserve(card);
        continue;
      }
      if (priceEl.dataset.mlprStatus === 'loading' || priceEl.dataset.mlprStatus === 'warn') {
        continue;
      }

      const ctx = extractListingCardContext(card, currentRead);
      prepared.push({ card, priceEl, ctx, origRead: currentRead });
    }

    if (!prepared.length) return;

    // 1. Verificar caché local en UNA sola llamada IPC (0 delay, 0 requests de red)
    const batchCacheRes = await sendRuntimeMessage({
      type: 'CHECK_CACHED_BATCH',
      payload: { items: prepared.map((item) => item.ctx) },
    });

    if (!settings.enabled) return;

    const cachedList = Array.isArray(batchCacheRes?.results) ? batchCacheRes.results : [];
    const toQuery = [];
    for (let i = 0; i < prepared.length; i += 1) {
      const item = prepared[i];
      const res = cachedList[i];
      const { card, priceEl, origRead } = item;
      if (!document.body.contains(priceEl)) continue;

      if (res?.hit && res.data && Number.isFinite(res.data.totalPrice)) {
        priceEl.dataset.mlprOrigFraction = origRead.fractionText;
        priceEl.dataset.mlprOrigCents = origRead.centsText;
        priceEl.dataset.mlprOrigAria = priceEl.getAttribute('aria-label') || '';
        priceEl.dataset.mlprBasePrice = String(origRead.amount);
        priceEl.dataset.mlprCurrency = origRead.currency;
        applyRealPriceInPlace(priceEl, res.data, true);
        if (listingObserver) listingObserver.unobserve(card);
      } else if (!tabCircuitBreakerTripped && visibleCards.has(card)) {
        toQuery.push(item);
      }
    }

    if (!toQuery.length || tabCircuitBreakerTripped) return;

    // 2. Cero tiempo muerto: pre-calentar en paralelo TODOS los shipping_options + CSRF de carrito + UNA cart-list
    const prewarmItems = toQuery
      .filter((x) => x.ctx.itemId && x.ctx.zipCode)
      .map((x) => ({ itemId: x.ctx.itemId, zipCode: x.ctx.zipCode }));
    if (prewarmItems.length > 0) {
      sendRuntimeMessage({
        type: 'PREWARM_VIEWPORT_BATCH',
        payload: { items: prewarmItems },
      });
    }

    // 3. Encolar con prioridad visual (arriba -> abajo) y arrancar hasta 8 slots en paralelo
    for (const item of toQuery) {
      enqueueCardForAutoQuery(item);
    }
  }

  function ensureListingObserver() {
    if (listingObserver) return listingObserver;
    listingObserver = new IntersectionObserver(
      (entries) => {
        const newlyVisible = [];
        for (const entry of entries) {
          const card = entry.target;
          if (entry.isIntersecting) {
            visibleCards.add(card);
            newlyVisible.push(card);
          } else {
            visibleCards.delete(card);
            // Si salió del viewport antes de que le toque su turno, remover de la cola
            removeCardFromPendingQueue(card);
          }
        }
        if (newlyVisible.length > 0) {
          handleVisibleBatch(newlyVisible);
        }
      },
      { root: null, rootMargin: '0px', threshold: 0.05 }
    );
    return listingObserver;
  }

  function scanListingCards() {
    if (!settings.enabled) return;

    const rawCards = document.querySelectorAll(
      '.poly-card, .ui-search-layout__item, .andes-carousel-snapped__slide, .ui-recommendations-carousel__item'
    );
    if (!rawCards.length) return;

    const observer = ensureListingObserver();

    rawCards.forEach((card) => {
      if (card.dataset.mlprObserved === '1') return;
      // Evitar duplicar observación cuando un contenedor envuelve a un .poly-card interno
      if (!card.classList.contains('poly-card') && card.querySelector('.poly-card')) return;
      // No tocar el buybox principal de un PDP
      if (card.closest('.ui-pdp-container__row--main-actions, .ui-pdp-buybox')) return;
      if (!isListingCardCBT(card)) return;

      card.dataset.mlprObserved = '1';
      observer.observe(card);
    });
  }

  // ==========================================================================
  // MutationObserver para reaccionar a React (variantes / navegación SPA / carruseles)
  // ==========================================================================

  function scheduleSync() {
    if (!settings.enabled) return;
    if (isProductPage()) {
      clearTimeout(pdpSyncTimer);
      pdpSyncTimer = setTimeout(() => {
        syncProductPage(false);
        scanListingCards();
      }, 150);
    } else {
      clearTimeout(listingSyncTimer);
      listingSyncTimer = setTimeout(() => {
        scanListingCards();
      }, 220);
    }
  }

  function isOwnMutation(mutation) {
    const target = mutation.target;
    if (target instanceof Element) {
      if (target.closest('.mlpr-inline-host, #mlpr-floating-tooltip, #mlpr-circuit-banner')) return true;
      if (target.hasAttribute('data-mlpr-own')) return true;
    }
    if (target?.parentElement?.closest?.('.mlpr-inline-host, #mlpr-floating-tooltip, #mlpr-circuit-banner')) {
      return true;
    }
    return false;
  }

  function startObserver() {
    const observer = new MutationObserver((mutations) => {
      if (isMutatingOwnDom || !settings.enabled) return;
      const relevant = mutations.some((m) => !isOwnMutation(m));
      if (!relevant) return;
      scheduleSync();
    });

    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  }

  // ==========================================================================
  // Mensajes desde el Popup
  // ==========================================================================

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message !== 'object') return false;

    if (message.type === 'GET_PAGE_DIAGNOSTIC') {
      (async () => {
        const bridgeState = await requestMainWorldState();
        const isPdp = isProductPage();
        const priceMatch = isPdp ? findMainPdpPriceElement() : null;
        const currentRead = priceMatch ? readAndesPriceElement(priceMatch.element) : null;
        const buyNowForm = isPdp ? extractBuyNowFormFromDom() : null;
        const ids = extractIdsFromPage(bridgeState, buyNowForm);
        const zipCode = extractZipCode(bridgeState);
        const domSignals = isPdp ? collectScopedPdpDomSignals() : null;

        sendResponse({
          ok: true,
          data: {
            ...(lastPageDiagnostic || {}),
            capturedAt: new Date().toISOString(),
            pageType: isPdp ? 'pdp' : 'listing_or_other',
            url: location.href,
            ids,
            zipCode,
            domPriceFound: Boolean(priceMatch),
            priceSelector: priceMatch?.selector || null,
            domCurrency: currentRead?.currency || null,
            domCurrentFraction: currentRead?.fractionText || null,
            domSignals,
            circuitBreakerTripped: tabCircuitBreakerTripped,
            pendingQueueLength: pendingQueue.length,
            lastAppliedResult: lastPdpResult || null,
          },
        });
      })();
      return true;
    }

    if (message.type === 'RECALCULATE_NOW') {
      (async () => {
        await loadSettings();
        restoreAllModifiedPrices();
        if (settings.enabled) {
          if (isProductPage()) {
            await syncProductPage(Boolean(message.bypassCache));
          }
          scanListingCards();
        }
        sendResponse({ ok: true });
      })();
      return true;
    }

    return false;
  });

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local' || !changes[SETTINGS_KEY]) return;
    const prev = settings;
    settings = {
      ...DEFAULT_SETTINGS,
      ...(changes[SETTINGS_KEY].newValue || {}),
    };

    if (!settings.enabled) {
      restoreAllModifiedPrices();
      return;
    }

    if (prev.enabled !== settings.enabled) {
      restoreAllModifiedPrices();
      scheduleSync();
    }
  });

  // ==========================================================================
  // Inicialización
  // ==========================================================================

  async function init() {
    // No interferir nunca en checkout ni en carrito real del usuario
    if (/^\/(gz\/checkout|checkout|gz\/cart|cart)\b/i.test(location.pathname)) return;

    await loadSettings();
    startObserver();

    if (!settings.enabled) return;

    if (isProductPage()) {
      await syncProductPage(false);
    }
    scanListingCards();
  }

  init();
})();
