/**
 * Content Script (ISOLATED world) — ML Precio Real (Compra Internacional)
 *
 * - Detecta publicaciones de Compra Internacional en Mercado Libre Argentina (PDP y listados).
 * - Extrae estado embebido (Nivel 1 vía pageBridge + DOM) y solicita cálculo real al Service Worker.
 * - Reemplaza el precio principal in-place manteniendo la tipografía nativa de Andes UI.
 * - Agrega indicador sutil de carga y, al resolver, ícono discreto (i) con tooltip de desglose.
 * - Usa MutationObserver para recalcular automáticamente al cambiar color/talle sin duplicar íconos.
 */
(() => {
  if (window.__MLPR_CONTENT_LOADED__) return;
  window.__MLPR_CONTENT_LOADED__ = true;

  const SETTINGS_KEY = 'mlpr_settings';

  const DEFAULT_SETTINGS = {
    enabled: true,
    enableListings: true,
    debugMode: false,
  };

  let settings = { ...DEFAULT_SETTINGS };
  let isMutatingOwnDom = false;
  let lastPdpContextKey = '';
  let lastPdpResult = null;
  let lastPageDiagnostic = null;
  let pdpSyncTimer = null;
  let listingSyncTimer = null;
  let listingIntersectionObserver = null;

  // Mapa para asociar cada botón (i) con su resultado para el tooltip flotante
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

  function buildTooltipHtml(result) {
    const currency = result.currency || 'ARS';

    let shippingDisplay = formatMoneyDisplay(result.shippingCost || 0, currency);
    let shippingRowClass = 'mlpr-tt-row';
    if (result.shippingCost === 0 && result.shippingKnown) {
      shippingDisplay = 'Gratis';
      shippingRowClass = 'mlpr-tt-row mlpr-tt-row--free';
    } else if (result.shippingCost === 0 && !result.shippingKnown) {
      shippingDisplay = 'A confirmar';
    }

    const footnote =
      result.source === 'level2_checkout_api'
        ? 'Verificado directamente en el checkout de Mercado Libre.'
        : 'Calculado con datos oficiales de Mercado Libre.';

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
      <div class="mlpr-tt-footnote">${escapeHtml(footnote)}</div>
    `;
  }

  function positionTooltip(anchorBtn) {
    const tt = ensureTooltipElement();
    const rect = anchorBtn.getBoundingClientRect();
    const margin = 10;

    // Medir dimensiones
    tt.style.left = '0px';
    tt.style.top = '0px';
    const ttRect = tt.getBoundingClientRect();
    const ttWidth = ttRect.width || 280;
    const ttHeight = ttRect.height || 170;

    let left = rect.left + rect.width / 2 - ttWidth / 2;
    left = Math.max(margin, Math.min(left, window.innerWidth - ttWidth - margin));

    // Preferir debajo; si no entra, abrir arriba
    let top = rect.bottom + 8;
    if (top + ttHeight > window.innerHeight - margin) {
      top = Math.max(margin, rect.top - ttHeight - 8);
    }

    tt.style.left = `${Math.round(left)}px`;
    tt.style.top = `${Math.round(top)}px`;
  }

  function showTooltip(anchorBtn, result, pinned = false) {
    if (tooltipHideTimer) {
      clearTimeout(tooltipHideTimer);
      tooltipHideTimer = null;
    }
    if (activeTooltipBtn && activeTooltipBtn !== anchorBtn) {
      activeTooltipBtn.setAttribute('aria-expanded', 'false');
    }
    const tt = ensureTooltipElement();
    tt.innerHTML = buildTooltipHtml(result);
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

  // Fallback para tarjetas del catálogo donde Mercado Libre pone un enlace <a> estirado encima de la tarjeta
  function findInfoBtnAtPoint(target, clientX, clientY) {
    if (!(target instanceof Element)) return null;
    const direct = target.closest('.mlpr-info-btn');
    if (direct) return direct;
    const card = target.closest('.poly-card, .ui-search-layout__item, .andes-card');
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

  let overlayHoveredBtn = null;
  document.addEventListener(
    'mousemove',
    (e) => {
      const hitBtn = findInfoBtnAtPoint(e.target, e.clientX, e.clientY);
      if (hitBtn) {
        if (overlayHoveredBtn !== hitBtn) {
          if (overlayHoveredBtn) overlayHoveredBtn.classList.remove('mlpr-info-btn--hover');
          overlayHoveredBtn = hitBtn;
          hitBtn.classList.add('mlpr-info-btn--hover');
          const data = buttonDataMap.get(hitBtn);
          if (data) showTooltip(hitBtn, data, tooltipPinned && activeTooltipBtn === hitBtn);
        }
      } else if (overlayHoveredBtn) {
        overlayHoveredBtn.classList.remove('mlpr-info-btn--hover');
        overlayHoveredBtn = null;
        if (!tooltipPinned && !(e.target instanceof Element && e.target.closest('#mlpr-floating-tooltip'))) {
          scheduleHideTooltip();
        }
      }
    },
    { passive: true }
  );

  // Interceptar clic sobre (i) en fase de captura para evitar que el link estirado de la tarjeta navegue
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
    const hosts = parent.querySelectorAll(':scope > .mlpr-inline-host');
    hosts.forEach((h) => h.remove());
  }

  function ensureInlineHost(priceEl, compact = false) {
    const parent = priceEl?.parentElement;
    if (!parent) return null;

    // Eliminar posibles duplicados generados por re-renders de React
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
        host.innerHTML = '<span class="mlpr-spinner" title="Calculando impuestos de importación..." aria-label="Calculando impuestos de importación"></span>';
      }
    } finally {
      isMutatingOwnDom = false;
    }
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
        host.innerHTML = '';
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'mlpr-info-btn mlpr-info-btn--exact';
        btn.textContent = 'i';
        btn.setAttribute('aria-label', 'Precio final con impuestos y envío incluido. Ver desglose');
        btn.setAttribute('aria-expanded', 'false');
        btn.setAttribute('data-mlpr-own', '1');

        buttonDataMap.set(btn, result);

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

        btn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          const data = buttonDataMap.get(btn);
          if (!data) return;
          if (activeTooltipBtn === btn && tooltipPinned) {
            hideTooltip();
          } else {
            showTooltip(btn, data, true);
          }
        });

        host.appendChild(btn);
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
      if (centsEl) {
        if (priceEl.dataset.mlprOrigCents !== undefined) {
          centsEl.textContent = priceEl.dataset.mlprOrigCents;
          centsEl.style.display = priceEl.dataset.mlprOrigCents ? '' : '';
        }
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
    document.querySelectorAll('[data-mlpr-status], .mlpr-price-loading').forEach((el) => {
      restorePriceElement(el);
    });
    document.querySelectorAll('.mlpr-inline-host').forEach((el) => el.remove());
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
        // Descartar precios tachados, cuotas o carruseles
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

    // Desde cookie `cp` de Mercado Libre
    const cookieMatch = document.cookie.match(/(?:^|;\s*)cp=(\d{4,5})(?:;|$)/i);
    if (cookieMatch) return cookieMatch[1];

    // Desde el header de ubicación de Mercado Libre
    const cpNode = document.querySelector('.nav-menu-cp-send, .nav-menu-link-cp, [data-js="cp"]');
    if (cpNode) {
      const textMatch = (cpNode.textContent || '').match(/\b(\d{4})\b/);
      if (textMatch) return textMatch[1];
    }
    return null;
  }

  function extractIdsFromPage(bridgeState) {
    let itemId = bridgeState?.extracted?.itemId || null;
    let productId = bridgeState?.extracted?.productId || null;
    let variationId = bridgeState?.extracted?.variationId || null;

    // Inputs ocultos del formulario de compra (muy confiable cuando el usuario cambia variante)
    const itemInput = document.querySelector('input[name="item_id"], input[name="itemId"]');
    if (itemInput?.value && /^MLA\d+$/i.test(itemInput.value.trim())) {
      itemId = itemInput.value.trim().toUpperCase();
    }

    const varInput = document.querySelector('input[name="variation_id"], input[name="variationId"]');
    if (varInput?.value && varInput.value.trim()) {
      variationId = varInput.value.trim();
    }

    // Query string y hash (ej. #...&wid=MLA2157240698)
    const params = new URLSearchParams(location.search);
    if (!variationId && params.get('variation')) {
      variationId = params.get('variation');
    }
    if (!itemId && location.hash) {
      const widMatch = location.hash.match(/(?:^|[#&])wid=(MLA\d+)/i);
      if (widMatch) itemId = widMatch[1].toUpperCase();
    }

    // URL path
    const catalogMatch = location.pathname.match(/\/p\/(MLA\d+)/i);
    if (catalogMatch) {
      productId = productId || catalogMatch[1].toUpperCase();
    }

    const itemUrlMatch = location.pathname.match(/\/(MLA)-?(\d+)/i);
    if (itemUrlMatch && !catalogMatch) {
      itemId = itemId || `MLA${itemUrlMatch[2]}`.toUpperCase();
    }

    // Fallback a JSON-LD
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

  function collectScopedPdpDomSignals(expectedCurrency) {
    const reasons = [];
    let isCBT = false;
    let importTax = null;
    let importTaxCurrency = null;
    let shippingCost = null;
    let freeShipping = false;
    const feeSnippets = [];

    // Contenedores principales del PDP (excluyendo carruseles de otros productos)
    const scopeSelectors = [
      '.ui-pdp-container__row--main-actions',
      '.ui-pdp-header',
      '.ui-pdp-buybox',
      '.ui-pdp-shipping',
      '.ui-pdp-cbt',
      '#buybox-form',
      '.ui-pdp-container__col.col-2',
    ];

    const scopes = [];
    for (const sel of scopeSelectors) {
      document.querySelectorAll(sel).forEach((el) => {
        if (!el.closest('.ui-recommendations-carousel, [class*="carousel"], footer, header')) {
          scopes.push(el);
        }
      });
    }

    // Si no matcheó ninguno, usar el main contenedor sin carruseles
    if (!scopes.length) {
      const main = document.querySelector('main, #root-app');
      if (main) scopes.push(main);
    }

    // Revisar clases explícitas CBT dentro del PDP
    const cbtClassNodes = document.querySelectorAll(
      '.ui-pdp-cbt, [class*="cbt-"], [class*="_cbt"], [data-testid*="cbt"], .ui-pdp-international'
    );
    for (const node of cbtClassNodes) {
      if (!node.closest('.ui-recommendations-carousel, [class*="carousel"], header, footer')) {
        isCBT = true;
        reasons.push(`dom_class:${(node.className || '').toString().slice(0, 40)}`);
        break;
      }
    }

    const seenTexts = new Set();
    for (const scope of scopes) {
      // Clonar conceptualmente leyendo texto solo de nodos que no sean carrusel
      const text = (scope.innerText || '').replace(/\s+/g, ' ').trim();
      if (!text || seenTexts.has(text.slice(0, 120))) continue;
      seenTexts.add(text.slice(0, 120));

      if (/compra\s+internacional|enviado\s+desde\s+el\s+exterior/i.test(text)) {
        isCBT = true;
        reasons.push('dom_text:compra_internacional');
      }

      // Buscar impuestos de importación visibles en el DOM del PDP
      const taxRegex =
        /(?:impuestos?\s+de\s+importaci[oó]n|costos?\s+de\s+importaci[oó]n|dep[oó]sito\s+de\s+importaci[oó]n|gastos?\s+de\s+importaci[oó]n|import\s+fees?)[^$]{0,45}(US\$|U\$S|\$)\s*([\d.,]+)/i;
      const taxMatch = text.match(taxRegex);
      if (taxMatch) {
        const parsed = parseMoney(taxMatch[2]);
        if (parsed !== null && parsed > 0 && importTax === null) {
          importTax = parsed;
          importTaxCurrency = /us\$|u\$s/i.test(taxMatch[1]) ? 'USD' : expectedCurrency;
          feeSnippets.push(taxMatch[0].slice(0, 100));
        }
      }

      // Buscar envío gratis o con costo
      if (/(env[ií]o\s+(internacional\s+)?gratis|llega\s+gratis)/i.test(text)) {
        freeShipping = true;
        if (shippingCost === null) shippingCost = 0;
      } else {
        const shipMatch = text.match(
          /(?:env[ií]o\s+internacional|costo\s+de\s+env[ií]o|env[ií]o\s+por)[^$]{0,35}(US\$|U\$S|\$)\s*([\d.,]+)/i
        );
        if (shipMatch) {
          const parsedShip = parseMoney(shipMatch[2]);
          if (parsedShip !== null && parsedShip >= 0 && shippingCost === null) {
            shippingCost = parsedShip;
            feeSnippets.push(shipMatch[0].slice(0, 100));
          }
        }
      }
    }

    return {
      isCBT,
      reasons: Array.from(new Set(reasons)),
      importTax,
      importTaxCurrency,
      shippingCost,
      freeShipping,
      feeSnippets,
    };
  }

  /**
   * Extrae el formulario real del botón "Comprar ahora" en la ficha (sin tocar "Agregar al carrito").
   * Esto permite al background simular la vista previa del checkout exactamente igual que un clic.
   */
  function extractBuyNowForm() {
    const info = {
      found: false,
      action: null,
      method: 'POST',
      fields: {},
      fieldNames: [],
      buttonText: null,
      formId: null,
      formActionRaw: null,
    };

    const buttons = Array.from(
      document.querySelectorAll(
        'button, input[type="submit"], a.andes-button, [data-testid*="buy"]'
      )
    );

    let buyBtn = null;
    for (const b of buttons) {
      if (b.closest('.ui-recommendations-carousel, [class*="carousel"], header, footer')) continue;
      const txt = (b.textContent || b.value || b.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
      if (/^comprar\s+ahora$/i.test(txt) || /comprar\s+ahora/i.test(txt)) {
        buyBtn = b;
        info.buttonText = txt;
        break;
      }
    }

    const form =
      buyBtn?.form ||
      buyBtn?.closest?.('form') ||
      document.querySelector('#buybox-form, form.ui-pdp-actions, form[action*="buyingflow"], form[action*="checkout"]');

    if (!form && !buyBtn) return info;

    if (form) {
      info.formId = form.id || null;
      const rawAction =
        buyBtn?.getAttribute?.('formaction') ||
        form.getAttribute('action') ||
        '';
      info.formActionRaw = rawAction || null;
      if (rawAction) {
        try {
          info.action = new URL(rawAction, location.href).href;
        } catch {
          info.action = null;
        }
      }

      const rawMethod =
        buyBtn?.getAttribute?.('formmethod') ||
        form.getAttribute('method') ||
        'POST';
      info.method = rawMethod.toUpperCase();

      const inputs = form.querySelectorAll('input[name], select[name], textarea[name]');
      for (const inp of inputs) {
        if (inp.disabled) continue;
        const type = (inp.type || '').toLowerCase();
        if (type === 'submit' || type === 'button' || type === 'image' || type === 'file') continue;
        if ((type === 'checkbox' || type === 'radio') && !inp.checked) continue;
        const name = inp.name;
        if (!name) continue;
        info.fields[name] = inp.value ?? '';
      }

      // Si el propio botón "Comprar ahora" tiene name/value, incluirlo (nunca "Agregar al carrito")
      if (buyBtn?.name) {
        info.fields[buyBtn.name] = buyBtn.value ?? '';
      }

      // Forzar cantidad 1 si existe el campo quantity
      if ('quantity' in info.fields && (!info.fields.quantity || Number(info.fields.quantity) < 1)) {
        info.fields.quantity = '1';
      }

      info.fieldNames = Object.keys(info.fields);
      info.found = Boolean(info.action);
    } else if (buyBtn?.tagName === 'A' && buyBtn.href) {
      info.action = buyBtn.href;
      info.method = 'GET';
      info.found = true;
    }

    return info;
  }

  // ==========================================================================
  // Flujo principal en Página de Producto (PDP)
  // ==========================================================================

  async function syncProductPage(forceBypassCache = false) {
    if (!settings.enabled) return;

    const priceMatch = findMainPdpPriceElement();
    if (!priceMatch) return;
    const priceEl = priceMatch.element;

    const currentRead = readAndesPriceElement(priceEl);
    if (!currentRead) return;

    const bridgeState = await requestMainWorldState();
    const ids = extractIdsFromPage(bridgeState);
    const zipCode = extractZipCode(bridgeState);
    const domSignals = collectScopedPdpDomSignals(currentRead.currency);

    const isCBT = Boolean(bridgeState?.extracted?.isCBT || domSignals.isCBT);
    const cbtReasons = [
      ...(bridgeState?.extracted?.cbtReasons || []),
      ...domSignals.reasons,
    ];

    // Guardar diagnóstico de página incluso si no es CBT (sirve para depurar falsos negativos)
    lastPageDiagnostic = {
      capturedAt: new Date().toISOString(),
      pageType: 'pdp',
      url: location.href,
      isCBT,
      cbtReasons,
      ids,
      zipCode,
      priceSelector: priceMatch.selector,
      detectedBasePrice: priceEl.dataset.mlprStatus === 'applied'
        ? Number(priceEl.dataset.mlprBasePrice)
        : currentRead.amount,
      currency: currentRead.currency,
      domSignals,
      bridgeState,
    };

    if (!isCBT) {
      debugLog('Publicación local (no es Compra Internacional).', { ids });
      return;
    }

    // Determinar si React acaba de re-renderizar un precio nuevo o si ya está aplicado
    const contextKey = `${location.href}|${ids.itemId || ''}|${ids.variationId || ''}|${zipCode || ''}`;
    const alreadyApplied =
      priceEl.dataset.mlprStatus === 'applied' &&
      currentRead.fractionText === priceEl.dataset.mlprAppliedFraction;

    if (alreadyApplied && contextKey === lastPdpContextKey && !forceBypassCache) {
      // Si React borró nuestro botón (i) pero dejó el texto del precio, lo restauramos sin red
      const hasHost = priceEl.nextElementSibling?.classList.contains('mlpr-inline-host');
      if (!hasHost && lastPdpResult) {
        applyRealPriceInPlace(priceEl, lastPdpResult, false);
      }
      return;
    }

    // Determinar precio base real (si aún no estaba aplicado o React cambió el número, el DOM trae el nuevo base)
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

    // Mostrar spinner sutil junto al precio mientras calcula el background
    setLoadingIndicator(priceEl, false);

    // Combinar señales de Nivel 1 (estado embebido + DOM del PDP)
    const l1Bridge = bridgeState?.extracted || {};
    const level1 = {
      importTax: l1Bridge.importTax !== null ? l1Bridge.importTax : domSignals.importTax,
      importTaxCurrency:
        l1Bridge.importTax !== null
          ? l1Bridge.importTaxCurrency || currentRead.currency
          : domSignals.importTaxCurrency || currentRead.currency,
      importTaxSourcePath:
        l1Bridge.importTax !== null
          ? l1Bridge.importTaxSourcePath
          : domSignals.importTax !== null
            ? 'pdp_dom_text'
            : null,
      shippingCost:
        l1Bridge.shippingCost !== null ? l1Bridge.shippingCost : domSignals.shippingCost,
      shippingCurrency: l1Bridge.shippingCurrency || currentRead.currency,
      freeShipping: Boolean(l1Bridge.freeShipping || domSignals.freeShipping),
      exchangeRate: l1Bridge.exchangeRate || null,
    };

    const title =
      document.querySelector('h1.ui-pdp-title')?.textContent?.trim() ||
      document.title.replace(/\s*\|\s*MercadoLibre.*$/i, '').trim();
    const breadcrumbs = Array.from(document.querySelectorAll('.andes-breadcrumb__link'))
      .map((a) => a.textContent?.trim())
      .filter(Boolean);
    const productMeta = {
      title,
      breadcrumbs,
      categoryId: bridgeState?.extracted?.categoryId || null,
    };

    const pdpStateSummary = bridgeState
      ? {
          hasState: bridgeState.hasState,
          fromEarlyCapture: Boolean(bridgeState.fromEarlyCapture),
          sourceNames: bridgeState.sourceNames,
          windowKeyHints: bridgeState.windowKeyHints || [],
          scriptTagHints: bridgeState.scriptTagHints || [],
          topKeys: bridgeState.topKeys,
          componentKeys: bridgeState.componentKeys,
          componentSamples: bridgeState.componentSamples,
          hints: bridgeState.extracted?.hints || [],
        }
      : null;

    const buyNowForm = extractBuyNowForm();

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
        productMeta,
        level1,
        buyNowForm,
        pdpStateSummary,
      },
    });

    if (!settings.enabled) return;

    if (!response?.ok || !response.data || response.data.accuracy !== 'exact') {
      debugLog('Precio exacto no disponible para PDP:', response?.data?.blockedReason || response?.error);
      restorePriceElement(priceEl);
      return;
    }

    // Verificar que el elemento todavía esté montado y que no haya cambiado el contexto mientras esperábamos
    if (!document.body.contains(priceEl) || lastPdpContextKey !== contextKey) {
      return;
    }

    lastPdpResult = response.data;
    applyRealPriceInPlace(priceEl, response.data, false);
    debugLog('Precio real aplicado en PDP:', response.data);
  }

  // ==========================================================================
  // Soporte opcional para Resultados de Búsqueda / Listados
  // ==========================================================================

  function isListingCardCBT(card) {
    if (!card) return false;
    // Si el catálogo ya está filtrado explícitamente por Origen Internacional (10215069)
    if (/SHIPPING(?:%2A|\*|_)ORIGIN(?:%3A|_|%3D)10215069/i.test(location.href)) {
      return true;
    }
    if (
      card.querySelector(
        '.poly-component__cbt, .ui-search-item__cbt, [class*="cbt"], [data-testid*="cbt"], [class*="international" i], svg[aria-label*="internacional" i], img[alt*="internacional" i]'
      )
    ) {
      return true;
    }
    const text = card.innerText || '';
    return /\b(?:compra\s+)?internacional\b|enviado\s+desde\s+el\s+exterior/i.test(text);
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

  async function processListingCard(card, inViewport = false) {
    if (!settings.enabled || !settings.enableListings) return;
    if (!isListingCardCBT(card)) return;

    const priceEl = findListingCardPrice(card);
    if (!priceEl) return;

    const currentRead = readAndesPriceElement(priceEl);
    if (!currentRead) return;

    if (
      priceEl.dataset.mlprStatus === 'applied' &&
      currentRead.fractionText === priceEl.dataset.mlprAppliedFraction
    ) {
      return;
    }

    if (priceEl.dataset.mlprStatus === 'loading') return;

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

    const freeShipping = /(env[ií]o\s+(internacional\s+)?gratis|llega\s+gratis)/i.test(
      card.innerText || ''
    );
    const zipCode = extractZipCode(null);

    priceEl.dataset.mlprStatus = 'loading';
    priceEl.dataset.mlprOrigFraction = currentRead.fractionText;
    priceEl.dataset.mlprOrigCents = currentRead.centsText;
    priceEl.dataset.mlprOrigAria = priceEl.getAttribute('aria-label') || '';
    priceEl.dataset.mlprBasePrice = String(currentRead.amount);
    priceEl.dataset.mlprCurrency = currentRead.currency;

    setLoadingIndicator(priceEl, true);

    const cardTitle =
      card.querySelector('.poly-component__title, .ui-search-item__title, h2, h3')?.textContent?.trim() || '';

    // Solo usar _csrf de la página actual si ya estamos en www.mercadolibre.com.ar (el de listado es otro subdominio y da 403)
    const pageCsrf =
      location.hostname === 'www.mercadolibre.com.ar'
        ? document.querySelector('input[name="_csrf"]')?.value ||
          document.querySelector('meta[name="csrf-token"]')?.getAttribute('content') ||
          null
        : null;

    const response = await sendRuntimeMessage({
      type: 'CALCULATE_REAL_PRICE',
      payload: {
        itemId,
        productId,
        variationId: null,
        zipCode,
        pageCsrf,
        basePrice: currentRead.amount,
        currency: currentRead.currency,
        itemUrl,
        isListingCard: true,
        inViewport,
        productMeta: { title: cardTitle, breadcrumbs: [], categoryId: null },
        level1: {
          importTax: null,
          shippingCost: freeShipping ? 0 : null,
          freeShipping,
        },
      },
    });

    if (!settings.enabled || !settings.enableListings || !document.body.contains(priceEl)) {
      return;
    }

    if (!response?.ok || !response.data || response.data.accuracy !== 'exact') {
      restorePriceElement(priceEl);
      return;
    }

    applyRealPriceInPlace(priceEl, response.data, true);
  }

  function scanListingCards() {
    if (!settings.enabled || !settings.enableListings) return;

    const cards = document.querySelectorAll('.ui-search-layout__item, .poly-card');
    if (!cards.length) return;

    if (!listingIntersectionObserver) {
      listingIntersectionObserver = new IntersectionObserver(
        (entries) => {
          const intersecting = [];
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const card = entry.target;
            listingIntersectionObserver.unobserve(card);
            const rect = card.getBoundingClientRect();
            const inViewport = rect.top < window.innerHeight && rect.bottom > 0;
            intersecting.push({ card, inViewport, top: rect.top });
          }

          // Resolver primero las tarjetas visibles en pantalla (arriba hacia abajo), luego precarga
          intersecting.sort((a, b) => {
            if (a.inViewport !== b.inViewport) return a.inViewport ? -1 : 1;
            return a.top - b.top;
          });

          for (const item of intersecting) {
            processListingCard(item.card, item.inViewport);
          }
        },
        { rootMargin: '1200px 0px' }
      );
    }

    cards.forEach((card) => {
      if (card.dataset.mlprObserved) return;
      if (!isListingCardCBT(card)) return;
      card.dataset.mlprObserved = '1';
      listingIntersectionObserver.observe(card);
    });
  }

  // ==========================================================================
  // MutationObserver para reaccionar a React (cambio de color/talle/navegación)
  // ==========================================================================

  function scheduleSync() {
    if (!settings.enabled) return;
    if (isProductPage()) {
      clearTimeout(pdpSyncTimer);
      pdpSyncTimer = setTimeout(() => {
        syncProductPage(false);
      }, 150);
    } else if (settings.enableListings) {
      clearTimeout(listingSyncTimer);
      listingSyncTimer = setTimeout(() => {
        scanListingCards();
      }, 220);
    }
  }

  function isOwnMutation(mutation) {
    const target = mutation.target;
    if (target instanceof Element) {
      if (target.closest('.mlpr-inline-host, #mlpr-floating-tooltip')) return true;
      if (target.hasAttribute('data-mlpr-own')) return true;
    }
    if (target?.parentElement?.closest?.('.mlpr-inline-host, #mlpr-floating-tooltip')) {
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
  // Mensajes desde el Popup (diagnóstico y cambios en vivo)
  // ==========================================================================

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message !== 'object') return false;

    if (message.type === 'GET_PAGE_DIAGNOSTIC') {
      (async () => {
        const bridgeState = await requestMainWorldState();
        const isPdp = isProductPage();
        const priceMatch = isPdp ? findMainPdpPriceElement() : null;
        const currentRead = priceMatch ? readAndesPriceElement(priceMatch.element) : null;
        const ids = extractIdsFromPage(bridgeState);
        const zipCode = extractZipCode(bridgeState);
        const domSignals = isPdp
          ? collectScopedPdpDomSignals(currentRead?.currency || 'ARS')
          : null;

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
            bridgeState,
            lastAppliedResult: lastPdpResult
              ? { ...lastPdpResult, _level2Traces: undefined }
              : null,
          },
        });
      })();
      return true;
    }

    if (message.type === 'SAME_ORIGIN_BUY_NOW_FETCH') {
      (async () => {
        try {
          const { url, method = 'POST', fields = {}, isJsonApi = false, csrfToken = null } = message.payload || {};
          if (!url) {
            sendResponse({ ok: false, error: 'Missing URL' });
            return;
          }
          const targetOrigin = new URL(url, location.href).origin;
          if (targetOrigin !== location.origin) {
            sendResponse({ ok: false, error: 'Cross-origin not allowed in tab fallback' });
            return;
          }

          const fetchInit = {
            method,
            credentials: 'include',
            redirect: 'follow',
            headers: {
              Accept: isJsonApi
                ? 'application/json, text/plain, */*'
                : 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
            },
          };
          if (isJsonApi) {
            fetchInit.headers['X-Requested-With'] = 'XMLHttpRequest';
          }
          if (csrfToken) {
            fetchInit.headers['x-csrf-token'] = csrfToken;
          }

          let finalRequestUrl = url;
          if (method === 'GET') {
            const u = new URL(url);
            for (const [k, v] of Object.entries(fields)) {
              if (!u.searchParams.has(k)) u.searchParams.set(k, String(v));
            }
            finalRequestUrl = u.toString();
          } else if (!isJsonApi && Object.keys(fields).length > 0) {
            const bodyParams = new URLSearchParams();
            for (const [k, v] of Object.entries(fields)) {
              bodyParams.append(k, String(v));
            }
            fetchInit.headers['Content-Type'] = 'application/x-www-form-urlencoded;charset=UTF-8';
            fetchInit.body = bodyParams.toString();
          }

          const res = await fetch(finalRequestUrl, fetchInit);
          const text = await res.text();
          sendResponse({
            ok: true,
            status: res.status,
            finalUrl: res.url || finalRequestUrl,
            contentType: res.headers.get('content-type') || '',
            bodyText: text,
          });
        } catch (err) {
          sendResponse({ ok: false, error: String(err?.message || err) });
        }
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
          } else if (settings.enableListings) {
            document.querySelectorAll('[data-mlpr-observed]').forEach((el) => {
              delete el.dataset.mlprObserved;
            });
            scanListingCards();
          }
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

    const stateChanged = prev.enabled !== settings.enabled;

    if (stateChanged) {
      restoreAllModifiedPrices();
      document.querySelectorAll('[data-mlpr-observed]').forEach((el) => {
        delete el.dataset.mlprObserved;
      });
      scheduleSync();
    }
  });

  // ==========================================================================
  // Inicialización
  // ==========================================================================

  async function init() {
    // No interferir nunca en páginas de checkout real del usuario
    if (/^\/(gz\/checkout|checkout)\b/i.test(location.pathname)) return;

    await loadSettings();
    startObserver();

    if (!settings.enabled) return;

    if (isProductPage()) {
      await syncProductPage(false);
    } else {
      scanListingCards();
    }
  }

  init();
})();
