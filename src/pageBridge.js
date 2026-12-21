/**
 * Bridge en el mundo MAIN de la página para leer de forma segura y de solo lectura
 * el estado embebido de Mercado Libre (`window.__PRELOADED_STATE__`, etc.)
 * sin violar CSP ni exponer datos personales (PII).
 */
(() => {
  if (window.__MLPR_PAGE_BRIDGE_LOADED__) return;
  window.__MLPR_PAGE_BRIDGE_LOADED__ = true;

  const TAX_KEY_RE =
    /(import_?fee|import_?cost|import_?tax|import_?deposit|customs|duty|duties|tax_?amount|taxes_?amount|cbt_?tax|cbt_?fee|estimated_?tax|deposit_?amount|impuesto|aduana)/i;
  const SHIPPING_KEY_RE =
    /(shipping_?cost|delivery_?cost|list_?cost|freight|free_?shipping|shipping_?summary|shipping_?option)/i;
  const CBT_KEY_RE =
    /(^cbt$|is_?cbt|international_?delivery|cbt_?item|cross_?border|compra_?internacional|import_?origin)/i;
  const TAX_TEXT_RE =
    /(impuestos?\s+de\s+importaci[oó]n|costos?\s+de\s+importaci[oó]n|dep[oó]sito\s+de\s+importaci[oó]n|derechos?\s+de\s+importaci[oó]n|gastos?\s+de\s+importaci[oó]n|import\s+fees?|impuestos?\s+estimados?|aduana)/i;
  const SHIPPING_TEXT_RE = /(env[ií]o\s+internacional|costo\s+de\s+env[ií]o|env[ií]o\s+por|llega\s+por)/i;
  const FREE_SHIPPING_TEXT_RE = /(env[ií]o\s+(internacional\s+)?gratis|llega\s+gratis|env[ií]o\s+sin\s+cargo)/i;
  const COMPONENT_DIAG_KEY_RE = /(cbt|import|tax|custom|shipping|price|buybox|international|fee|duty)/i;
  const PII_KEY_RE =
    /(email|mail|phone|tel|street|address_?line|first_?name|last_?name|full_?name|nickname|token|cookie|csrf|authorization|password|dni|cuil|cuit|doc_?number|card_?number|credit_?card|debit_?card|user_?id|buyer_?id)/i;

  function parseMoney(raw) {
    if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
    if (typeof raw !== 'string') return null;
    const cleaned = raw.replace(/[^\d.,]/g, '').trim();
    if (!cleaned) return null;
    const hasComma = cleaned.includes(',');
    const hasDot = cleaned.includes('.');
    let norm = cleaned;
    if (hasComma && hasDot) {
      norm = cleaned.lastIndexOf(',') > cleaned.lastIndexOf('.')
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

  function extractMoney(obj) {
    if (obj == null) return null;
    if (typeof obj === 'number' && Number.isFinite(obj) && obj >= 0) {
      return { amount: obj, currency: null };
    }
    if (typeof obj === 'string') {
      const amount = parseMoney(obj);
      if (amount === null) return null;
      const currency = /us\$|u\$s|usd/i.test(obj) ? 'USD' : /\$/.test(obj) ? 'ARS' : null;
      return { amount, currency };
    }
    if (typeof obj !== 'object') return null;
    const curRaw = obj.currency_id || obj.currency || obj.currencyId || obj.currency_symbol || obj.symbol || null;
    const currency =
      typeof curRaw === 'string'
        ? /usd|us\$|u\$s/i.test(curRaw)
          ? 'USD'
          : /ars|\$/i.test(curRaw)
            ? 'ARS'
            : null
        : null;

    for (const field of ['value', 'amount', 'cost', 'total', 'list_cost', 'fee', 'price_value']) {
      if (obj[field] !== undefined && obj[field] !== null) {
        const parsed = parseMoney(obj[field]);
        if (parsed !== null && parsed >= 0) {
          return { amount: parsed, currency };
        }
      }
    }
    if (obj.price && typeof obj.price === 'object') {
      return extractMoney(obj.price);
    }
    return null;
  }

  function extractRichTextPrice(node) {
    if (!node || typeof node !== 'object') return null;
    const text = typeof node.text === 'string' ? node.text : typeof node.label === 'string' ? node.label : '';
    if (!text) return null;

    if (node.values && typeof node.values === 'object') {
      for (const val of Object.values(node.values)) {
        const m = extractMoney(val);
        if (m && m.amount > 0) return { text, ...m };
      }
    }
    const match = text.match(/(US\$|U\$S|\$)\s*([\d.,]+)/i);
    if (match) {
      const amount = parseMoney(match[2]);
      if (amount !== null && amount >= 0) {
        return { text, amount, currency: /us\$|u\$s/i.test(match[1]) ? 'USD' : 'ARS' };
      }
    }
    return null;
  }

  function sanitize(value, depth = 0) {
    if (value === null || value === undefined) return value;
    if (typeof value === 'boolean' || typeof value === 'number') return value;
    if (typeof value === 'string') return value.length > 140 ? `${value.slice(0, 140)}…` : value;
    if (depth > 3) return '[MaxDepth]';
    if (Array.isArray(value)) return value.slice(0, 10).map((v) => sanitize(v, depth + 1));
    if (typeof value === 'object') {
      const out = {};
      const keys = Object.keys(value).slice(0, 20);
      for (const k of keys) {
        out[k] = PII_KEY_RE.test(k) ? '[REDACTED]' : sanitize(value[k], depth + 1);
      }
      return out;
    }
    return String(value);
  }

  function collectStateSources() {
    const sources = [];
    const seen = new Set();

    const addSource = (name, obj) => {
      if (!obj || typeof obj !== 'object' || seen.has(obj)) return;
      seen.add(obj);
      sources.push({ name, data: obj });
    };

    const globals = [
      ['window.__PRELOADED_STATE__', window.__PRELOADED_STATE__],
      ['window.__INITIAL_STATE__', window.__INITIAL_STATE__],
      ['window.__NORDIC_STATE__', window.__NORDIC_STATE__],
      ['window._n', window._n],
    ];

    for (const [name, obj] of globals) {
      addSource(name, obj);
    }

    // Buscar cualquier global en window con nombre de estado de ML/Nordic
    const windowKeyHints = [];
    try {
      const ownKeys = Object.getOwnPropertyNames(window);
      for (const k of ownKeys) {
        if (/^(?:__.*STATE.*|__NORDIC.*|__PRELOADED.*|_n|meli.*state.*|nordic.*|pdp.*state.*)$/i.test(k)) {
          windowKeyHints.push(k);
          try {
            const v = window[k];
            if (v && typeof v === 'object' && v !== window) {
              addSource(`window.${k}`, v);
            }
          } catch {
            // ignorar getters protegidos
          }
        }
      }
    } catch {
      // ignorar
    }

    // Escanear tags <script type="application/json"> o #__PRELOADED_STATE__
    const scriptTagHints = [];
    const scripts = document.querySelectorAll('script[type="application/json"], script#__PRELOADED_STATE__, script[id*="STATE" i], script[id*="PRELOAD" i]');
    for (const s of scripts) {
      const text = (s.textContent || '').trim();
      scriptTagHints.push({
        id: s.id || null,
        type: s.type || null,
        len: text.length,
      });
      if (text.length > 20 && text.length < 3500000 && (text.startsWith('{') || text.startsWith('['))) {
        try {
          const parsed = JSON.parse(text);
          addSource(`script#${s.id || s.type || 'json'}`, parsed);
        } catch {
          // ignorar JSON malformado
        }
      }
    }

    return { sources, windowKeyHints: windowKeyHints.slice(0, 20), scriptTagHints: scriptTagHints.slice(0, 15) };
  }

  function inspectPageState() {
    const { sources, windowKeyHints, scriptTagHints } = collectStateSources();
    const out = {
      hasState: sources.length > 0,
      sourceNames: sources.map((s) => s.name),
      windowKeyHints,
      scriptTagHints,
      topKeys: [],
      componentKeys: [],
      extracted: {
        itemId: null,
        productId: null,
        variationId: null,
        categoryId: null,
        zipCode: null,
        isCBT: false,
        cbtReasons: [],
        importTax: null,
        importTaxCurrency: null,
        importTaxSourcePath: null,
        shippingCost: null,
        shippingCurrency: null,
        freeShipping: false,
        exchangeRate: null,
        hints: [],
      },
      componentSamples: {},
    };

    if (!sources.length) return out;

    const primary = sources[0].data;
    out.topKeys = Object.keys(primary).slice(0, 30);

    // Capturar claves de componentes típicos de ML PDP (incluyendo window._n.ctx.r.appProps.pageProps.initialState.components)
    let componentsRoot = null;
    for (const src of sources) {
      const d = src.data;
      const candidate =
        d?.ctx?.r?.appProps?.pageProps?.initialState?.components ||
        d?.appProps?.pageProps?.initialState?.components ||
        d?.pageState?.initialState?.components ||
        d?.initialState?.components ||
        d?.components ||
        null;
      if (candidate && typeof candidate === 'object' && Object.keys(candidate).length > 0) {
        componentsRoot = candidate;
        break;
      }
    }

    if (componentsRoot && typeof componentsRoot === 'object') {
      out.componentKeys = Object.keys(componentsRoot).slice(0, 80);
      // Señal directa y confiable de Compra Internacional en PDP de Mercado Libre:
      // cbt_summary o cbt_taxes_summary explícitamente VISIBLE.
      if (componentsRoot.cbt_summary?.state === 'VISIBLE') {
        out.extracted.isCBT = true;
        out.extracted.cbtReasons.push('component:cbt_summary:VISIBLE');
      }
      if (componentsRoot.cbt_taxes_summary?.state === 'VISIBLE') {
        out.extracted.isCBT = true;
        out.extracted.cbtReasons.push('component:cbt_taxes_summary:VISIBLE');
      }
      let sampleCount = 0;
      for (const compKey of Object.keys(componentsRoot)) {
        if (sampleCount >= 8) break;
        if (COMPONENT_DIAG_KEY_RE.test(compKey)) {
          out.componentSamples[compKey] = sanitize(componentsRoot[compKey], 0);
          sampleCount += 1;
        }
      }
    }

    const MAX_NODES_PER_SOURCE = 8000;
    const MAX_DEPTH = 16;
    const ex = out.extracted;
    let visitedCount = 0;

    const addHint = (path, kind, summary) => {
      if (ex.hints.length < 35) {
        ex.hints.push({ path, kind, summary });
      }
    };

    function walk(node, path, depth, visited) {
      if (!node || typeof node !== 'object') return;
      if (depth > MAX_DEPTH || visitedCount >= MAX_NODES_PER_SOURCE) return;
      if (visited.has(node)) return;
      // No inspeccionar componentes ocultos (evita falsos positivos en publicaciones locales)
      if (!Array.isArray(node) && node.state === 'HIDDEN') return;
      visited.add(node);
      visitedCount += 1;

      if (!Array.isArray(node) && (typeof node.text === 'string' || typeof node.label === 'string')) {
        const textVal = node.text || node.label;
        if (TAX_TEXT_RE.test(textVal)) {
          const rich = extractRichTextPrice(node);
          if (rich && rich.amount > 0) {
            if (ex.importTax === null) {
              ex.importTax = rich.amount;
              ex.importTaxCurrency = rich.currency;
              ex.importTaxSourcePath = `${path}.text`;
            }
            addHint(path, 'tax_text', `${textVal.slice(0, 80)} => ${rich.amount} ${rich.currency || ''}`.trim());
          } else {
            addHint(path, 'tax_label_only', textVal.slice(0, 90));
          }
        }

        if (FREE_SHIPPING_TEXT_RE.test(textVal)) {
          ex.freeShipping = true;
          if (ex.shippingCost === null) ex.shippingCost = 0;
          addHint(path, 'free_shipping_text', textVal.slice(0, 80));
        } else if (SHIPPING_TEXT_RE.test(textVal)) {
          const rich = extractRichTextPrice(node);
          if (rich && rich.amount >= 0) {
            if (ex.shippingCost === null || ex.shippingCost === 0) {
              ex.shippingCost = rich.amount;
              ex.shippingCurrency = rich.currency;
            }
            addHint(path, 'shipping_text', `${textVal.slice(0, 80)} => ${rich.amount}`);
          }
        }

        if (/compra\s+internacional|enviado\s+desde\s+el\s+exterior/i.test(textVal)) {
          ex.isCBT = true;
          if (ex.cbtReasons.length < 6) ex.cbtReasons.push(`text:${path}`);
        }
      }

      if (Array.isArray(node)) {
        const limit = Math.min(node.length, 60);
        for (let i = 0; i < limit; i += 1) {
          const item = node[i];
          if (typeof item === 'string' && /^(cbt_item|international|cross_border)$/i.test(item)) {
            ex.isCBT = true;
            if (ex.cbtReasons.length < 6) ex.cbtReasons.push(`tag:${item}`);
          } else if (item && typeof item === 'object') {
            walk(item, `${path}[${i}]`, depth + 1, visited);
          }
        }
        return;
      }

      const keys = Object.keys(node);
      for (let i = 0; i < keys.length; i += 1) {
        const key = keys[i];
        if (PII_KEY_RE.test(key)) continue;

        // Evitar recorrer recomendaciones, carruseles, títulos o descripciones para no contaminar el PDP actual
        if (/^(recommendations|related_searches|carousel|other_products|similar_products|description|attributes|breadcrumbs|navigation|header|footer)$/i.test(key)) {
          continue;
        }

        const value = node[key];
        const childPath = path ? `${path}.${key}` : key;

        if ((key === 'item_id' || key === 'itemId') && typeof value === 'string' && /^MLA\d+$/i.test(value)) {
          if (!ex.itemId) ex.itemId = value.toUpperCase();
        }
        if ((key === 'product_id' || key === 'productId') && typeof value === 'string' && /^MLA\d+$/i.test(value)) {
          if (!ex.productId) ex.productId = value.toUpperCase();
        }
        if ((key === 'category_id' || key === 'categoryId') && typeof value === 'string' && /^MLA\d+$/i.test(value)) {
          if (!ex.categoryId) ex.categoryId = value.toUpperCase();
        }
        if ((key === 'variation_id' || key === 'variationId') && (typeof value === 'string' || typeof value === 'number')) {
          if (!ex.variationId && String(value).length > 3) ex.variationId = String(value);
        }
        if ((key === 'zip_code' || key === 'zipCode' || key === 'zipcode') && (typeof value === 'string' || typeof value === 'number')) {
          const cp = String(value).replace(/\D/g, '');
          if (cp.length >= 4 && cp.length <= 5 && !ex.zipCode) ex.zipCode = cp;
        }

        if (/^(exchange_?rate|fx_?rate|dollar_?rate|conversion_?rate)$/i.test(key) && typeof value === 'number' && value > 100 && value < 20000) {
          ex.exchangeRate = value;
          addHint(childPath, 'fx_rate', value);
        }

        if (CBT_KEY_RE.test(key)) {
          if (value === true || (typeof value === 'string' && value.length > 0 && value !== 'none' && value !== 'false')) {
            ex.isCBT = true;
            if (ex.cbtReasons.length < 6) ex.cbtReasons.push(`${key}=${String(value).slice(0, 30)}`);
          }
        }

        if (TAX_KEY_RE.test(key)) {
          const m = extractMoney(value);
          if (m && m.amount > 0) {
            if (ex.importTax === null) {
              ex.importTax = m.amount;
              ex.importTaxCurrency = m.currency;
              ex.importTaxSourcePath = childPath;
            }
            addHint(childPath, 'tax_field', `${m.amount} ${m.currency || ''}`.trim());
          } else if (value && typeof value === 'object') {
            addHint(childPath, 'tax_object_keys', Object.keys(value).slice(0, 10).join(', '));
          }
        }

        if (key === 'free_shipping' && value === true) {
          ex.freeShipping = true;
          if (ex.shippingCost === null) ex.shippingCost = 0;
          addHint(childPath, 'free_shipping_flag', true);
        } else if (SHIPPING_KEY_RE.test(key)) {
          const m = extractMoney(value);
          if (m && m.amount >= 0) {
            if (ex.shippingCost === null) {
              ex.shippingCost = m.amount;
              ex.shippingCurrency = m.currency;
            }
            addHint(childPath, 'shipping_field', `${m.amount} ${m.currency || ''}`.trim());
          }
        }

        if (value && typeof value === 'object') {
          walk(value, childPath, depth + 1, visited);
        }
      }
    }

    for (const src of sources) {
      visitedCount = 0;
      walk(src.data, src.name, 0, new WeakSet());
    }

    return out;
  }

  // Captura temprana en document_end (antes de que React/Nordic borre __PRELOADED_STATE__)
  let cachedInitialUrl = location.href;
  let cachedInitialSnapshot = null;
  try {
    const snap = inspectPageState();
    if (snap?.hasState) {
      cachedInitialSnapshot = snap;
    }
  } catch {
    // ignorar
  }

  window.addEventListener('mlpr:request-state', (event) => {
    const requestId = event?.detail?.requestId || '';
    let payload = null;
    try {
      const live = inspectPageState();
      if (live?.hasState) {
        payload = live;
      } else if (cachedInitialSnapshot && location.href === cachedInitialUrl) {
        payload = { ...cachedInitialSnapshot, fromEarlyCapture: true };
      } else {
        payload = live;
      }
    } catch (err) {
      payload = { hasState: false, error: String(err?.message || err) };
    }
    window.dispatchEvent(
      new CustomEvent('mlpr:state-response', {
        detail: { requestId, payload },
      })
    );
  });
})();
