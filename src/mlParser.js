/**
 * Utilidades de parsing y extracción heurística de datos de Mercado Libre Argentina
 * (estado embebido __PRELOADED_STATE__, JSON de endpoints internos y fragmentos HTML).
 *
 * También incluye sanitización para el JSON de diagnóstico (sin PII ni tokens).
 */

const TAX_KEY_REGEX =
  /(import_?fee|import_?cost|import_?tax|import_?deposit|customs|duty|duties|tax_?amount|taxes_?amount|cbt_?tax|cbt_?fee|estimated_?tax|deposit_?amount|impuesto|aduana)/i;

const SHIPPING_KEY_REGEX =
  /(shipping_?cost|delivery_?cost|list_?cost|freight|free_?shipping|shipping_?summary|shipping_?option)/i;

const CBT_KEY_REGEX =
  /(^cbt$|is_?cbt|international_?delivery|cbt_?item|cross_?border|compra_?internacional|import_?origin)/i;

const TAX_TEXT_REGEX =
  /(impuestos?\s+de\s+importaci[oó]n|costos?\s+de\s+importaci[oó]n|dep[oó]sito\s+de\s+importaci[oó]n|derechos?\s+de\s+importaci[oó]n|gastos?\s+de\s+importaci[oó]n|import\s+fees?|impuestos?\s+estimados?|aduana)/i;

const SHIPPING_TEXT_REGEX = /(env[ií]o\s+internacional|costo\s+de\s+env[ií]o|env[ií]o\s+por|llega\s+por)/i;
const FREE_SHIPPING_TEXT_REGEX = /(env[ií]o\s+(internacional\s+)?gratis|llega\s+gratis|env[ií]o\s+sin\s+cargo)/i;

const PII_KEY_REGEX =
  /(email|mail|phone|tel|street|address_?line|first_?name|last_?name|full_?name|nickname|token|cookie|csrf|authorization|password|dni|cuil|cuit|doc_?number|card_?number|credit_?card|debit_?card|user_?id|buyer_?id)/i;

/**
 * Parsea un string de precio argentino/USD a número.
 * Ejemplos:
 *  "123.456" -> 123456
 *  "123.456,78" -> 123456.78
 *  "45,99" -> 45.99
 *  "$ 89.990" -> 89990
 *  "US$ 120,50" -> 120.5
 */
export function parseMoneyString(raw) {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : null;
  }
  if (typeof raw !== 'string') return null;

  const cleaned = raw.replace(/[^\d.,]/g, '').trim();
  if (!cleaned) return null;

  const hasComma = cleaned.includes(',');
  const hasDot = cleaned.includes('.');

  let normalized = cleaned;
  if (hasComma && hasDot) {
    // Si la última coma está después del último punto: formato es-AR (123.456,78)
    if (cleaned.lastIndexOf(',') > cleaned.lastIndexOf('.')) {
      normalized = cleaned.replace(/\./g, '').replace(',', '.');
    } else {
      // Formato en-US (123,456.78)
      normalized = cleaned.replace(/,/g, '');
    }
  } else if (hasComma) {
    const parts = cleaned.split(',');
    if (parts.length === 2 && parts[1].length <= 2) {
      normalized = `${parts[0]}.${parts[1]}`;
    } else {
      normalized = cleaned.replace(/,/g, '');
    }
  } else if (hasDot) {
    const parts = cleaned.split('.');
    // En Argentina "45.200" o "1.234.567" usa punto como separador de miles
    if (parts.length > 2 || (parts.length === 2 && parts[1].length === 3)) {
      normalized = cleaned.replace(/\./g, '');
    }
  }

  const num = Number(normalized);
  return Number.isFinite(num) ? num : null;
}

/**
 * Extrae monto numérico y moneda de un objeto de precio típico de Mercado Libre.
 * Soporta formas como:
 *  - 45200
 *  - { value: 45200, currency_id: "ARS" }
 *  - { amount: 45200, currency_id: "ARS" }
 *  - { price: { value: 45200, currency_id: "ARS" } }
 *  - { value: "45.200", currency_symbol: "$" }
 */
export function extractMoneyFromObject(obj) {
  if (obj == null) return null;

  if (typeof obj === 'number' && Number.isFinite(obj) && obj >= 0) {
    return { amount: obj, currency: null };
  }

  if (typeof obj === 'string') {
    const amount = parseMoneyString(obj);
    if (amount === null) return null;
    const currency = /us\$|u\$s|usd/i.test(obj) ? 'USD' : /\$/i.test(obj) ? 'ARS' : null;
    return { amount, currency };
  }

  if (typeof obj !== 'object') return null;

  const currencyRaw =
    obj.currency_id || obj.currency || obj.currencyId || obj.currency_symbol || obj.symbol || null;
  const currency =
    typeof currencyRaw === 'string'
      ? /usd|us\$|u\$s/i.test(currencyRaw)
        ? 'USD'
        : /ars|\$/i.test(currencyRaw)
          ? 'ARS'
          : null
      : null;

  for (const field of ['value', 'amount', 'cost', 'total', 'list_cost', 'fee', 'price_value']) {
    if (obj[field] !== undefined && obj[field] !== null) {
      const parsed = parseMoneyString(obj[field]);
      if (parsed !== null && parsed >= 0) {
        return { amount: parsed, currency };
      }
    }
  }

  if (obj.price && typeof obj.price === 'object') {
    return extractMoneyFromObject(obj.price);
  }

  return null;
}

/**
 * Busca precios asociados a un texto tipo Andes/Nordic:
 * { text: "Impuestos de importación {price}", values: { price: { value: 45200, currency_id: "ARS" } } }
 */
function extractNordicRichTextPrice(node) {
  if (!node || typeof node !== 'object') return null;

  const text = typeof node.text === 'string' ? node.text : typeof node.label === 'string' ? node.label : '';
  if (!text) return null;

  if (node.values && typeof node.values === 'object') {
    for (const val of Object.values(node.values)) {
      const money = extractMoneyFromObject(val);
      if (money && money.amount > 0) {
        return { text, ...money };
      }
    }
  }

  // También intentar extraer monto directo del texto: "Impuestos de importación $ 45.200"
  const inlineMatch = text.match(/(US\$|U\$S|\$)\s*([\d.,]+)/i);
  if (inlineMatch) {
    const amount = parseMoneyString(inlineMatch[2]);
    if (amount !== null && amount >= 0) {
      const currency = /us\$|u\$s/i.test(inlineMatch[1]) ? 'USD' : 'ARS';
      return { text, amount, currency };
    }
  }

  return null;
}

/**
 * Recorre un objeto JSON de Mercado Libre (con límite de nodos y profundidad)
 * para detectar:
 *  - importTax (monto exacto de impuestos de importación)
 *  - shippingCost / freeShipping
 *  - isCBT (banderas de Compra Internacional)
 *  - exchangeRate / usdPrice (si ML incluye conversión)
 *  - hints sanitizados para diagnóstico
 */
export function scanMlObjectForSignals(root, options = {}) {
  const maxNodes = options.maxNodes || 4000;
  const maxDepth = options.maxDepth || 12;
  const expectedCurrency = options.currency || 'ARS';

  const result = {
    importTax: null,
    importTaxCurrency: null,
    importTaxSourcePath: null,
    shippingCost: null,
    shippingCurrency: null,
    shippingSourcePath: null,
    freeShipping: false,
    isCBT: false,
    cbtReasons: [],
    usdPrice: null,
    exchangeRate: null,
    zipCode: null,
    itemId: null,
    productId: null,
    hints: [],
  };

  if (!root || typeof root !== 'object') return result;

  const visited = new WeakSet();
  let nodesVisited = 0;

  const addHint = (path, kind, summary) => {
    if (result.hints.length < 40) {
      result.hints.push({ path, kind, summary });
    }
  };

  function walk(node, path, depth) {
    if (!node || typeof node !== 'object') return;
    if (depth > maxDepth || nodesVisited >= maxNodes) return;
    if (visited.has(node)) return;
    visited.add(node);
    nodesVisited += 1;

    // 1. Verificar patrón Nordic rich text ({ text, values })
    if (!Array.isArray(node) && (typeof node.text === 'string' || typeof node.label === 'string')) {
      const textVal = node.text || node.label;

      if (TAX_TEXT_REGEX.test(textVal)) {
        const extracted = extractNordicRichTextPrice(node);
        if (extracted && extracted.amount > 0) {
          if (result.importTax === null) {
            result.importTax = extracted.amount;
            result.importTaxCurrency = extracted.currency || expectedCurrency;
            result.importTaxSourcePath = `${path}.text`;
          }
          addHint(path, 'tax_text', `${textVal.slice(0, 80)} => ${extracted.amount} ${extracted.currency || ''}`.trim());
        } else {
          addHint(path, 'tax_label_only', textVal.slice(0, 90));
        }
      }

      if (FREE_SHIPPING_TEXT_REGEX.test(textVal)) {
        result.freeShipping = true;
        if (result.shippingCost === null) {
          result.shippingCost = 0;
          result.shippingSourcePath = `${path}.text`;
        }
        addHint(path, 'free_shipping_text', textVal.slice(0, 80));
      } else if (SHIPPING_TEXT_REGEX.test(textVal)) {
        const extracted = extractNordicRichTextPrice(node);
        if (extracted && extracted.amount >= 0) {
          if (result.shippingCost === null || result.shippingCost === 0) {
            result.shippingCost = extracted.amount;
            result.shippingCurrency = extracted.currency || expectedCurrency;
            result.shippingSourcePath = `${path}.text`;
          }
          addHint(path, 'shipping_text', `${textVal.slice(0, 80)} => ${extracted.amount}`);
        }
      }

      if (/compra\s+internacional|enviado\s+desde\s+el\s+exterior/i.test(textVal)) {
        result.isCBT = true;
        if (result.cbtReasons.length < 5) {
          result.cbtReasons.push(`text:${path}`);
        }
      }
    }

    // 2. Recorrer arrays u objetos
    if (Array.isArray(node)) {
      const limit = Math.min(node.length, 60);
      for (let i = 0; i < limit; i += 1) {
        const item = node[i];
        if (typeof item === 'string' && /^(cbt_item|international|cross_border)$/i.test(item)) {
          result.isCBT = true;
          if (result.cbtReasons.length < 5) result.cbtReasons.push(`tag:${item}`);
        } else if (item && typeof item === 'object') {
          walk(item, `${path}[${i}]`, depth + 1);
        }
      }
      return;
    }

    const keys = Object.keys(node);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      if (PII_KEY_REGEX.test(key)) continue;

      const value = node[key];
      const childPath = path ? `${path}.${key}` : key;

      // IDs y CP
      if ((key === 'item_id' || key === 'itemId') && typeof value === 'string' && /^MLA\d+$/i.test(value)) {
        if (!result.itemId) result.itemId = value.toUpperCase();
      }
      if ((key === 'product_id' || key === 'productId') && typeof value === 'string' && /^MLA\d+$/i.test(value)) {
        if (!result.productId) result.productId = value.toUpperCase();
      }
      if ((key === 'zip_code' || key === 'zipCode' || key === 'zipcode') && (typeof value === 'string' || typeof value === 'number')) {
        const cp = String(value).replace(/\D/g, '');
        if (cp.length >= 4 && cp.length <= 5 && !result.zipCode) {
          result.zipCode = cp;
        }
      }

      // Tipo de cambio / USD
      if (/^(exchange_?rate|fx_?rate|dollar_?rate|conversion_?rate)$/i.test(key) && typeof value === 'number' && value > 100 && value < 20000) {
        result.exchangeRate = value;
        addHint(childPath, 'fx_rate', value);
      }

      // Señales CBT
      if (CBT_KEY_REGEX.test(key)) {
        if (value === true || (typeof value === 'string' && value.length > 0 && value !== 'none' && value !== 'false')) {
          result.isCBT = true;
          if (result.cbtReasons.length < 5) {
            result.cbtReasons.push(`${key}=${String(value).slice(0, 30)}`);
          }
        }
      }

      // Campos de impuestos de importación
      if (TAX_KEY_REGEX.test(key)) {
        const money = extractMoneyFromObject(value);
        if (money && money.amount > 0) {
          if (result.importTax === null) {
            result.importTax = money.amount;
            result.importTaxCurrency = money.currency || expectedCurrency;
            result.importTaxSourcePath = childPath;
          }
          addHint(childPath, 'tax_field', `${money.amount} ${money.currency || ''}`.trim());
        } else if (value && typeof value === 'object') {
          addHint(childPath, 'tax_object_keys', Object.keys(value).slice(0, 10).join(', '));
        }
      }

      // Campos de envío
      if (key === 'free_shipping' && value === true) {
        result.freeShipping = true;
        if (result.shippingCost === null) {
          result.shippingCost = 0;
          result.shippingSourcePath = childPath;
        }
        addHint(childPath, 'free_shipping_flag', true);
      } else if (SHIPPING_KEY_REGEX.test(key)) {
        // Evitar tomar list_cost (precio de lista tachado) cuando el mismo objeto ya tiene cost === 0
        if (key === 'list_cost' && node.cost === 0) {
          addHint(childPath, 'shipping_list_cost_ignored_free', value);
        } else {
          const money = extractMoneyFromObject(value);
          if (money && money.amount >= 0) {
            if (result.shippingCost === null) {
              result.shippingCost = money.amount;
              result.shippingCurrency = money.currency || expectedCurrency;
              result.shippingSourcePath = childPath;
            }
            addHint(childPath, 'shipping_field', `${money.amount} ${money.currency || ''}`.trim());
          }
        }
      }

      if (value && typeof value === 'object') {
        walk(value, childPath, depth + 1);
      }
    }
  }

  walk(root, 'root', 0);
  return result;
}

/**
 * Extrae el JSON de __PRELOADED_STATE__ desde un documento HTML crudo
 * (útil en el service worker cuando se inspecciona una ficha en segundo plano).
 */
export function extractPreloadedStateFromHtml(html) {
  if (typeof html !== 'string' || !html) return null;

  // Patrón 1: <script id="__PRELOADED_STATE__" type="application/json">{...}</script>
  const scriptTagMatch = html.match(
    /<script[^>]*id=["']__PRELOADED_STATE__["'][^>]*>([\s\S]*?)<\/script>/i
  );
  if (scriptTagMatch && scriptTagMatch[1]) {
    try {
      return JSON.parse(scriptTagMatch[1].trim());
    } catch {
      // continuar con siguiente patrón
    }
  }

  // Patrón 2: window.__PRELOADED_STATE__ = {...};
  const assignMatch = html.match(/window\.__PRELOADED_STATE__\s*=\s*(\{[\s\S]*?\});\s*(?:<\/script>|window\.)/i);
  if (assignMatch && assignMatch[1]) {
    try {
      return JSON.parse(assignMatch[1]);
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Busca menciones textuales de impuestos de importación o envío en HTML plano
 * (como la respuesta de /gz/shipping/calculator).
 */
export function scanHtmlTextForFees(html, expectedCurrency = 'ARS') {
  const found = {
    importTax: null,
    importTaxCurrency: null,
    shippingCost: null,
    freeShipping: false,
    snippets: [],
  };
  if (typeof html !== 'string' || !html) return found;

  // Limpiar tags HTML a texto simple
  const plain = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Buscar impuestos cerca de monto
  const taxMatch = plain.match(
    /(?:impuestos?\s+de\s+importaci[oó]n|costos?\s+de\s+importaci[oó]n|dep[oó]sito\s+de\s+importaci[oó]n|import\s+fees?)[^$]{0,50}(US\$|U\$S|\$)\s*([\d.,]+)/i
  );
  if (taxMatch) {
    const amount = parseMoneyString(taxMatch[2]);
    if (amount !== null && amount > 0) {
      found.importTax = amount;
      found.importTaxCurrency = /us\$|u\$s/i.test(taxMatch[1]) ? 'USD' : expectedCurrency;
      found.snippets.push(taxMatch[0].slice(0, 100));
    }
  }

  if (FREE_SHIPPING_TEXT_REGEX.test(plain)) {
    found.freeShipping = true;
    found.shippingCost = 0;
  } else {
    const shipMatch = plain.match(
      /(?:env[ií]o\s+internacional|costo\s+de\s+env[ií]o|env[ií]o)[^$]{0,40}(US\$|U\$S|\$)\s*([\d.,]+)/i
    );
    if (shipMatch) {
      const amount = parseMoneyString(shipMatch[2]);
      if (amount !== null && amount >= 0) {
        found.shippingCost = amount;
        found.snippets.push(shipMatch[0].slice(0, 100));
      }
    }
  }

  return found;
}

/**
 * Sanitiza un objeto arbitrario para diagnóstico, truncando arrays/strings y ocultando PII.
 */
export function sanitizeForDiagnostics(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') {
    return value.length > 180 ? `${value.slice(0, 180)}…` : value;
  }
  if (depth > 4) return '[MaxDepth]';

  if (Array.isArray(value)) {
    return value.slice(0, 15).map((v) => sanitizeForDiagnostics(v, depth + 1));
  }

  if (typeof value === 'object') {
    const out = {};
    const keys = Object.keys(value).slice(0, 30);
    for (const k of keys) {
      if (PII_KEY_REGEX.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = sanitizeForDiagnostics(value[k], depth + 1);
      }
    }
    return out;
  }

  return String(value);
}

/**
 * Redacta tokens/session_id de una URL para diagnóstico seguro.
 */
export function sanitizeUrlForDiagnostics(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  try {
    const u = new URL(rawUrl);
    for (const key of Array.from(u.searchParams.keys())) {
      if (/(session|token|csrf|pref|auth|code|sig)/i.test(key)) {
        u.searchParams.set(key, '[REDACTED]');
      }
    }
    return u.toString();
  } catch {
    return rawUrl.slice(0, 140);
  }
}

/**
 * Extrae un objeto JSON balanceado `{...}` comenzando en `startIdx` dentro de un string JS/HTML.
 */
function extractBalancedJson(str, startIdx, maxLen = 2500000) {
  if (!str || startIdx < 0 || str[startIdx] !== '{') return null;
  let depth = 0;
  let inString = false;
  let escape = false;
  const endLimit = Math.min(str.length, startIdx + maxLen);

  for (let i = startIdx; i < endLimit; i += 1) {
    const ch = str[i];
    if (inString) {
      if (escape) {
        escape = false;
      } else if (ch === '\\') {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return str.slice(startIdx, i + 1);
      }
    }
  }
  return null;
}

/**
 * Extrae todos los bloques JSON embebidos en un HTML:
 * - <script id="__PRELOADED_STATE__"> y <script type="application/json">
 * - Asignaciones inline de Mercado Libre:
 *     * window.__FLOX_PRELOADED_STATE__ = {...}
 *     * _n.ctx.r = {...}  /  window._n.ctx.r = {...}
 *     * window.__PRELOADED_STATE__ = {...}
 *     * JSON.parse("...") asociado a dichos estados
 */
export function extractEmbeddedJsonBlocks(html) {
  const blocks = [];
  if (typeof html !== 'string' || !html) return blocks;

  const preloaded = extractPreloadedStateFromHtml(html);
  if (preloaded) blocks.push({ source: '__PRELOADED_STATE__', data: preloaded });

  // 1. Tags <script type="application/json">
  const scriptRe = /<script([^>]*)>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = scriptRe.exec(html)) !== null) {
    const attrs = match[1] || '';
    const body = (match[2] || '').trim();
    if (!body || body.length < 20 || body.length > 4000000) continue;

    if (/type=["']application\/json["']/i.test(attrs) || /id=["'][^"']*state[^"']*["']/i.test(attrs)) {
      if (body.startsWith('{') || body.startsWith('[')) {
        try {
          blocks.push({ source: attrs.slice(0, 60).trim() || 'json_script', data: JSON.parse(body) });
        } catch {
          // ignorar
        }
      }
    }
  }

  // 2. Asignaciones JS inline típicas de Nordic / Flox en Mercado Libre
  const assignPatterns = [
    { name: '__FLOX_PRELOADED_STATE__', re: /__FLOX_PRELOADED_STATE__\s*=\s*/g },
    { name: '_n.ctx.r', re: /_n\.ctx\.r\s*=\s*/g },
    { name: '__PRELOADED_STATE__', re: /window\.__PRELOADED_STATE__\s*=\s*/g },
    { name: '__INITIAL_STATE__', re: /window\.__INITIAL_STATE__\s*=\s*/g },
  ];

  for (const pat of assignPatterns) {
    let m;
    while ((m = pat.re.exec(html)) !== null) {
      let cursor = m.index + m[0].length;
      while (cursor < html.length && /\s/.test(html[cursor])) cursor += 1;

      // Caso A: JSON.parse("...")
      if (html.slice(cursor, cursor + 11) === 'JSON.parse(') {
        const quoteIdx = cursor + 11;
        const quoteChar = html[quoteIdx];
        if (quoteChar === '"' || quoteChar === "'") {
          let i = quoteIdx + 1;
          let esc = false;
          while (i < html.length && i < quoteIdx + 2500000) {
            if (esc) esc = false;
            else if (html[i] === '\\') esc = true;
            else if (html[i] === quoteChar) break;
            i += 1;
          }
          const rawLiteral = html.slice(quoteIdx, i + 1);
          try {
            const unescaped = quoteChar === '"' ? JSON.parse(rawLiteral) : rawLiteral.slice(1, -1).replace(/\\'/g, "'");
            const parsed = JSON.parse(unescaped);
            if (parsed && typeof parsed === 'object') {
              blocks.push({ source: `${pat.name}:JSON.parse`, data: parsed });
            }
          } catch {
            // ignorar
          }
        }
        continue;
      }

      // Caso B: Objeto literal {...}
      if (html[cursor] === '{') {
        const rawObj = extractBalancedJson(html, cursor);
        if (rawObj) {
          try {
            const parsed = JSON.parse(rawObj);
            if (parsed && typeof parsed === 'object') {
              blocks.push({ source: pat.name, data: parsed });
            }
          } catch {
            // ignorar si contiene funciones JS no-JSON
          }
        }
      }
    }
  }

  return blocks;
}

/**
 * Busca URLs de siguiente paso de checkout (ej. /checkout/review/onestep?session_id=... o /checkout/start)
 * dentro del HTML o bloques JSON devueltos por /gz/checkout/buy.
 */
export function extractCheckoutNextStep(html, baseUrl = 'https://www.mercadolibre.com.ar') {
  const candidates = [];
  if (typeof html !== 'string' || !html) return { nextUrl: null, candidates: [], scriptSnippets: [] };

  const addCandidate = (raw, reason) => {
    if (!raw || typeof raw !== 'string') return;
    const cleaned = raw.replace(/\\u002F/gi, '/').replace(/\\\//g, '/').replace(/&amp;/g, '&').trim();
    if (!/^(\/|https:\/\/[^/]*mercadolibre\.com\.ar\/)/i.test(cleaned)) return;
    try {
      const abs = new URL(cleaned, baseUrl).href;
      if (!candidates.some((c) => c.url === abs)) {
        candidates.push({ url: abs, reason });
      }
    } catch {
      // ignorar
    }
  };

  // 1. URL directa a checkout/review/onestep (con session_id)
  const onestepRe = /(?:https?:\\?\/\\?\/[^"'\s<>]*mercadolibre\.com\.ar)?\\?\/checkout\\?\/review\\?\/onestep[^"'\s<>\\]*/gi;
  let m;
  while ((m = onestepRe.exec(html)) !== null) {
    addCandidate(m[0], 'onestep_url');
  }

  // 2. Meta refresh o location.replace / location.href
  const locRe = /(?:location\.replace|location\.assign|location\.href\s*=)\s*\(?\s*["']([^"']{8,400})["']/gi;
  while ((m = locRe.exec(html)) !== null) {
    addCandidate(m[1], 'js_location_redirect');
  }

  // 3. URL de /checkout/start o /buyingflow-core-frontend/... con query params
  const startRe = /(?:https?:\\?\/\\?\/[^"'\s<>]*mercadolibre\.com\.ar)?\\?\/(?:checkout\/start|buyingflow[^"'\s<>\\]*\?)[^"'\s<>\\]*/gi;
  while ((m = startRe.exec(html)) !== null) {
    addCandidate(m[0], 'checkout_start_url');
  }

  // 4. Extraer pistas sanitizadas de scripts inline (qué hace /gz/checkout/buy)
  const scriptSnippets = [];
  const inlineScriptRe = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
  let sm;
  while ((sm = inlineScriptRe.exec(html)) !== null) {
    const body = (sm[1] || '').trim();
    if (!body) continue;
    if (/(checkout|onestep|flox|buyingflow|_n\.ctx|session_id|pref-id|start|redirect|location)/i.test(body)) {
      const redacted = body
        .replace(/((?:_csrf|csrf|token|session_id|pref-id|authorization)["']?\s*[:=]\s*["']?)[^"',&\s}]+/gi, '$1[REDACTED]')
        .replace(/\s+/g, ' ')
        .slice(0, 220);
      if (scriptSnippets.length < 8) {
        scriptSnippets.push({ len: body.length, preview: redacted });
      }
    }
  }

  // Priorizar onestep_url > js_location_redirect > checkout_start_url
  const preferred =
    candidates.find((c) => c.reason === 'onestep_url') ||
    candidates.find((c) => c.reason === 'js_location_redirect') ||
    candidates.find((c) => c.reason === 'checkout_start_url') ||
    null;

  return {
    nextUrl: preferred?.url || null,
    candidates: candidates.slice(0, 8).map((c) => ({ reason: c.reason, url: sanitizeUrlForDiagnostics(c.url) })),
    scriptSnippets,
  };
}

/**
 * Busca filas típicas de "Resumen de compra" dentro de un JSON de checkout de Mercado Libre.
 * Ejemplos de estructuras comunes en buyingflow/onestep:
 *  - { label/title/text: "Impuestos", amount/price/value: 259149.17 }
 *  - { id: "taxes" | "import_fees", amount: { value: 259149.17 } }
 */
function scanCheckoutSummaryJson(root, expectedCurrency = 'ARS') {
  const out = {
    productPrice: null,
    importTax: null,
    shippingCost: null,
    freeShipping: false,
    totalPrice: null,
    hints: [],
  };

  if (!root || typeof root !== 'object') return out;
  const visited = new WeakSet();
  let nodes = 0;

  const pushHint = (path, label, value) => {
    if (out.hints.length < 25) {
      out.hints.push({ path, label, value });
    }
  };

  function getRowLabel(obj) {
    for (const k of ['label', 'title', 'text', 'name', 'id', 'type', 'concept']) {
      if (typeof obj[k] === 'string' && obj[k].trim()) return obj[k].trim();
      if (obj[k] && typeof obj[k] === 'object' && typeof obj[k].text === 'string') return obj[k].text.trim();
    }
    return '';
  }

  function getRowMoney(obj) {
    for (const k of ['amount', 'price', 'value', 'cost', 'final_amount', 'total', 'formatted_amount']) {
      if (obj[k] !== undefined && obj[k] !== null) {
        const m = extractMoneyFromObject(obj[k]);
        if (m && m.amount >= 0) return m;
      }
    }
    if (obj.values && typeof obj.values === 'object') {
      for (const v of Object.values(obj.values)) {
        const m = extractMoneyFromObject(v);
        if (m && m.amount >= 0) return m;
      }
    }
    return null;
  }

  function walk(node, path, depth) {
    if (!node || typeof node !== 'object' || depth > 13 || nodes > 5000) return;
    if (visited.has(node)) return;
    visited.add(node);
    nodes += 1;

    if (Array.isArray(node)) {
      const lim = Math.min(node.length, 80);
      for (let i = 0; i < lim; i += 1) {
        walk(node[i], `${path}[${i}]`, depth + 1);
      }
      return;
    }

    const label = getRowLabel(node);
    if (label) {
      const money = getRowMoney(node);

      if (/^(impuestos?|import_?fees?|customs_?taxes?|taxes|cbt_?taxes|impuestos?\s+de\s+importaci[oó]n)$/i.test(label) ||
          /impuestos?\s+de\s+importaci[oó]n|dep[oó]sito\s+de\s+importaci[oó]n/i.test(label)) {
        if (money && money.amount > 0 && out.importTax === null) {
          out.importTax = money.amount;
          pushHint(path, label, money.amount);
        }
      } else if (/^(producto|productos?|items?|subtotal)$/i.test(label)) {
        if (money && money.amount > 0 && out.productPrice === null) {
          out.productPrice = money.amount;
          pushHint(path, label, money.amount);
        }
      } else if (/^(env[ií]o|shipping)$/i.test(label)) {
        const rawStr = JSON.stringify(node).slice(0, 260);
        if (/gratis|free/i.test(rawStr)) {
          out.freeShipping = true;
          out.shippingCost = 0;
          pushHint(path, label, 'Gratis');
        } else if (money && money.amount >= 0 && out.shippingCost === null) {
          out.shippingCost = money.amount;
          pushHint(path, label, money.amount);
        }
      } else if (/^(total|pag[aá]s|total\s+a\s+pagar|final_?amount)$/i.test(label)) {
        if (money && money.amount > 0 && out.totalPrice === null) {
          out.totalPrice = money.amount;
          pushHint(path, label, money.amount);
        }
      }
    }

    // También revisar claves directas numéricas/monetarias
    for (const key of Object.keys(node)) {
      if (PII_KEY_REGEX.test(key)) continue;
      const val = node[key];
      const childPath = `${path}.${key}`;

      if (/^(taxes_?amount|import_?fees?_?amount|cbt_?taxes?_?amount|total_?taxes)$/i.test(key)) {
        const m = extractMoneyFromObject(val);
        if (m && m.amount > 0 && out.importTax === null) {
          out.importTax = m.amount;
          pushHint(childPath, key, m.amount);
        }
      }

      if (val && typeof val === 'object') {
        walk(val, childPath, depth + 1);
      }
    }
  }

  walk(root, 'checkout', 0);

  // Fallback al escáner genérico si todavía falta importTax
  if (out.importTax === null) {
    const generic = scanMlObjectForSignals(root, { currency: expectedCurrency, maxNodes: 3000 });
    if (generic.importTax !== null) {
      out.importTax = generic.importTax;
      pushHint(generic.importTaxSourcePath || 'generic', 'generic_importTax', generic.importTax);
    }
    if (out.shippingCost === null && (generic.freeShipping || generic.shippingCost !== null)) {
      out.freeShipping = generic.freeShipping;
      out.shippingCost = generic.freeShipping ? 0 : generic.shippingCost;
    }
  }

  return out;
}

/**
 * Extrae el desglose exacto desde window.__FLOX_PRELOADED_STATE__ de /checkout/review/onestep:
 *  - @meli/web/flox/FLOX_STATE.brickStack.review_main_container.data.pricebox
 *  - @meli/web/flox/FLOX_STATE.pendingTracks[].tracking.tracks[].data.event_data.pricebox
 */
function extractFromFloxState(root, expectedCurrency = 'ARS') {
  const out = {
    productPrice: null,
    importTax: null,
    shippingCost: null,
    freeShipping: false,
    totalPrice: null,
    hints: [],
    priceboxDebug: null,
  };

  if (!root || typeof root !== 'object') return out;
  const flox = root['@meli/web/flox/FLOX_STATE'] || root.FLOX_STATE || root;
  if (!flox || typeof flox !== 'object') return out;

  // 1. Revisar pendingTracks -> event_data.pricebox (suele traer números limpios directos!)
  const pendingTracks = flox.pendingTracks;
  if (Array.isArray(pendingTracks)) {
    for (const pt of pendingTracks) {
      const tracks = pt?.tracking?.tracks;
      if (!Array.isArray(tracks)) continue;
      for (const tr of tracks) {
        const pb = tr?.data?.event_data?.pricebox || tr?.event_data?.pricebox;
        if (!pb || typeof pb !== 'object') continue;

        if (!out.priceboxDebug) {
          out.priceboxDebug = { trackingPricebox: sanitizeForDiagnostics(pb, 0) };
        }

        // Extraer campos numéricos típicos de tracking.event_data.pricebox
        const pickNum = (obj, keys) => {
          for (const k of keys) {
            if (obj[k] !== undefined && obj[k] !== null) {
              const m = extractMoneyFromObject(obj[k]);
              if (m && m.amount >= 0) return m.amount;
            }
          }
          return null;
        };

        const pProd = pickNum(pb, ['products_cost', 'product_cost', 'items_cost', 'items_amount', 'subtotal', 'products_amount']);
        const pShip = pickNum(pb, ['shipping_cost', 'delivery_cost', 'shipping_amount']);
        const pTax = pickNum(pb, ['taxes_cost', 'taxes_amount', 'tax_amount', 'taxes', 'import_fees', 'customs_taxes', 'cbt_taxes', 'fees_amount', 'charges_amount']);
        const pTotal = pickNum(pb, ['total_amount', 'total_cost', 'total', 'final_amount', 'amount_to_pay', 'order_total']);

        if (pProd !== null && pProd > 0 && out.productPrice === null) out.productPrice = pProd;
        if (pShip !== null && out.shippingCost === null) {
          out.shippingCost = pShip;
          if (pShip === 0) out.freeShipping = true;
        }
        if (pTax !== null && pTax >= 0 && out.importTax === null) {
          out.importTax = pTax;
          out.hints.push({ path: 'flox.pendingTracks.pricebox', label: 'tax', value: pTax });
        }
        if (pTotal !== null && pTotal > 0 && out.totalPrice === null) {
          out.totalPrice = pTotal;
          out.hints.push({ path: 'flox.pendingTracks.pricebox', label: 'total', value: pTotal });
        }
      }
    }
  }

  // 2. Revisar brickStack.review_main_container.data.pricebox.config_data.<uuid>.base_pricebox
  const pricebox = flox?.brickStack?.review_main_container?.data?.pricebox;
  if (pricebox && typeof pricebox === 'object') {
    const configData = pricebox.config_data;
    if (configData && typeof configData === 'object') {
      const firstUuid = Object.keys(configData)[0];
      const basePb = firstUuid ? configData[firstUuid]?.base_pricebox : null;
      if (basePb && typeof basePb === 'object') {
        out.priceboxDebug = {
          ...(out.priceboxDebug || {}),
          basePriceboxKeys: Object.keys(basePb).slice(0, 20),
          basePriceboxSample: sanitizeForDiagnostics(
            {
              rows: basePb.rows,
              items: basePb.items,
              concepts: basePb.concepts,
              summary: basePb.summary,
              body: basePb.body,
              total: basePb.total,
              header: basePb.header,
            },
            0
          ),
        };

        const scanned = scanCheckoutSummaryJson(basePb, expectedCurrency);
        if (out.productPrice === null && scanned.productPrice !== null) out.productPrice = scanned.productPrice;
        if (out.importTax === null && scanned.importTax !== null) out.importTax = scanned.importTax;
        if (out.shippingCost === null && (scanned.freeShipping || scanned.shippingCost !== null)) {
          out.freeShipping = scanned.freeShipping;
          out.shippingCost = scanned.freeShipping ? 0 : scanned.shippingCost;
        }
        if (out.totalPrice === null && scanned.totalPrice !== null) out.totalPrice = scanned.totalPrice;
        if (scanned.hints.length) out.hints.push(...scanned.hints.slice(0, 10));
      }
    }
  }

  return out;
}

function extractResumenFromHtmlSlice(htmlSlice, expectedBasePrice, result) {
  // Unir centavos en superíndice de Andes UI con coma (",24") y eliminar precios tachados (<s>/<del>/--previous)
  const cleanedHtml = htmlSlice
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<s\b[^>]*>[\s\S]*?<\/s>/gi, ' ')
    .replace(/<del\b[^>]*>[\s\S]*?<\/del>/gi, ' ')
    .replace(/<span\b[^>]*andes-money-amount--previous[^>]*>(?:[\s\S]*?<\/span>){1,4}/gi, ' ')
    .replace(/,?\s*<span\b[^>]*andes-money-amount__cents[^>]*>\s*(\d{2})\s*<\/span>/gi, ',$1');

  const plain = cleanedHtml
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s*,+\s*(\d{2})\b/g, ',$1')
    .replace(/\s+/g, ' ')
    .trim();

  const resumenIdx = plain.search(/resumen\s+de\s+compra/i);
  if (resumenIdx !== -1) {
    result.debug.hasResumenText = true;
  }

  const textWindow = resumenIdx !== -1 ? plain.slice(resumenIdx, resumenIdx + 1000) : plain;

  if (result.importTax === null) {
    const taxRe = /(?:impuestos?(?:\s+de\s+importaci[oó]n)?)\s*(US\$|U\$S|\$)\s*([\d.,]+)/i;
    const m = textWindow.match(taxRe);
    if (m) {
      const val = parseMoneyString(m[2]);
      if (val !== null && val >= 0) {
        result.importTax = val;
        result.debug.matchedSnippets.push(m[0]);
      }
    }
  }

  if (result.productPrice === null) {
    const pluralCountMatch =
      textWindow.match(/productos\s*\(\s*(\d+)\s*\)/i) ||
      textWindow.match(/\b(\d+)\s+productos\s+en\s+tu\s+compra/i);
    if (pluralCountMatch) {
      const count = parseInt(pluralCountMatch[1], 10);
      if (Number.isFinite(count) && count > 0) {
        result.itemCount = count;
      }
    }
    const prodRe = /(productos?)(?:\s*\(\s*(\d+)\s*\))?\s*(US\$|U\$S|\$)\s*([\d.,]+)/i;
    const m = textWindow.match(prodRe);
    if (m) {
      if (m[2]) {
        const count = parseInt(m[2], 10);
        if (Number.isFinite(count) && count > 0) result.itemCount = count;
      } else if (/^productos$/i.test(m[1])) {
        result.pluralProducts = true;
      }
      const val = parseMoneyString(m[4]);
      if (val !== null && val > 0) {
        result.productPrice = val;
        result.debug.matchedSnippets.push(m[0]);
      }
    }
  }

  if (result.shippingCost === null) {
    const shipBlock = textWindow.match(/env[ií]o[\s\S]{0,60}/i);
    if (shipBlock) {
      if (/gratis/i.test(shipBlock[0])) {
        result.freeShipping = true;
        result.shippingCost = 0;
        result.debug.matchedSnippets.push('Envío Gratis');
      } else {
        const sm = shipBlock[0].match(/(US\$|U\$S|\$)\s*([\d.,]+)/i);
        if (sm) {
          const val = parseMoneyString(sm[2]);
          if (val !== null && val >= 0) {
            result.shippingCost = val;
            result.debug.matchedSnippets.push(shipBlock[0].slice(0, 40));
          }
        }
      }
    }
  }

  if (result.totalPrice === null) {
    // Tomar el bloque desde "Total" hasta "Ahorraste" / "Envío gratis" / fin, y quedarse con el último monto (el real final)
    const totalWindowMatch = textWindow.match(
      /total(?:\s+a\s+pagar)?([\s\S]{0,120}?)(?:ahorraste|env[ií]o\s+gratis|con\s+tu\s+compra|al\s+confirmar|$)/i
    );
    if (totalWindowMatch) {
      const allAmounts = Array.from(totalWindowMatch[1].matchAll(/(US\$|U\$S|\$)\s*([\d.,]+)/gi))
        .map((x) => parseMoneyString(x[2]))
        .filter((n) => n !== null && n > 0);
      if (allAmounts.length > 0) {
        result.totalPrice = allAmounts[allAmounts.length - 1];
        result.debug.matchedSnippets.push(`Total ${totalWindowMatch[1].trim().slice(0, 50)}`);
      }
    }
  }

  finalizeCheckoutTotals(result, expectedBasePrice);
}

function finalizeCheckoutTotals(result, expectedBasePrice) {
  // Consistencia: si Envío es Gratis y Total capturado aún incluyera envío sin descontar (por tachado no-<s>), usar suma exacta
  const refBase = result.productPrice || expectedBasePrice || 0;
  const refShip = result.shippingCost || 0;
  if (result.importTax !== null && refBase > 0 && result.freeShipping && result.totalPrice !== null) {
    const expectedSum = Math.round((refBase + result.importTax) * 100) / 100;
    if (result.totalPrice > expectedSum + 50) {
      result.debug.matchedSnippets.push(`adjusted_strikethrough_total:${result.totalPrice}->${expectedSum}`);
      result.totalPrice = expectedSum;
    }
  }

  // Si tenemos totalPrice y productPrice (o expectedBasePrice) pero faltó importTax, deducirlo si cierra
  if (result.importTax === null && result.totalPrice !== null && refBase > 0) {
    const inferred = result.totalPrice - refBase - refShip;
    if (inferred >= 0 && inferred < refBase * 2.5) {
      result.importTax = Math.round(inferred * 100) / 100;
      result.debug.matchedSnippets.push(`inferred_tax_from_total=${result.importTax}`);
    }
  }

  // Si tenemos importTax pero faltó totalPrice, calcularlo exacto
  if (result.totalPrice === null && result.importTax !== null && refBase > 0) {
    result.totalPrice = Math.round((refBase + refShip + result.importTax) * 100) / 100;
  }

  if (result.importTax !== null && result.totalPrice !== null) {
    result.found = true;
  }
}

/**
 * Parsea la respuesta HTML o JSON obtenida al simular "Comprar ahora" -> checkout/review/onestep.
 */
export function parseCheckoutReviewResponse(bodyText, finalUrl = '', expectedBasePrice = 0, expectedCurrency = 'ARS') {
  const result = {
    found: false,
    productPrice: null,
    importTax: null,
    shippingCost: null,
    freeShipping: false,
    totalPrice: null,
    itemCount: null,
    pluralProducts: false,
    blockedReason: null,
    debug: {
      finalUrl: sanitizeUrlForDiagnostics(finalUrl),
      htmlTitle: null,
      bodyLength: typeof bodyText === 'string' ? bodyText.length : 0,
      fastPath: false,
      hasResumenText: false,
      scriptCount: 0,
      jsonBlocksFound: 0,
      apiUrlHints: [],
      matchedSnippets: [],
      jsonHints: [],
      floxPriceboxDebug: null,
    },
  };

  if (typeof bodyText !== 'string' || !bodyText.trim()) {
    result.blockedReason = 'empty_response';
    return result;
  }

  // Detectar si redirigió a login / verificación / challenge anti-bot
  if (/(\/jms\/|\/login|account-verification|captcha|challenge|gz\/account-verification)/i.test(finalUrl)) {
    result.blockedReason = 'login_or_challenge_redirect';
    return result;
  }

  // Solo escanear el encabezado (< 6 KB) para <title>
  const headChunk = bodyText.length > 6000 ? bodyText.slice(0, 6000) : bodyText;
  const titleMatch = headChunk.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (titleMatch) {
    result.debug.htmlTitle = titleMatch[1].replace(/\s+/g, ' ').trim().slice(0, 100);
  }

  if (/(captcha|verify you are human|inici[aá]\s+sesi[oó]n|ingres[aá]\s+tu\s+e-?mail)/i.test(result.debug.htmlTitle || '')) {
    result.blockedReason = 'login_or_challenge_page';
    return result;
  }

  // 1. Si el cuerpo es JSON puro
  const firstNonSpace = bodyText.trimStart()[0];
  if (firstNonSpace === '{' || firstNonSpace === '[') {
    try {
      const parsed = JSON.parse(bodyText);
      const summary = scanCheckoutSummaryJson(parsed, expectedCurrency);
      result.productPrice = summary.productPrice;
      result.importTax = summary.importTax;
      result.shippingCost = summary.shippingCost;
      result.freeShipping = summary.freeShipping;
      result.totalPrice = summary.totalPrice;
      result.debug.jsonBlocksFound = 1;
      result.debug.jsonHints = summary.hints;
      finalizeCheckoutTotals(result, expectedBasePrice);
      if (result.found || result.importTax !== null || result.totalPrice !== null) {
        result.found = true;
        return result;
      }
    } catch {
      // continuar como HTML
    }
  }

  // 2. FAST-PATH (< 0.5 ms): recortar una ventana de ~25 KB alrededor de "Resumen de compra" renderizado
  //    (saltando ocurrencias entre comillas dentro de JSON/scripts y usando un objeto aislado para no contaminar).
  const resumenRe = /resumen\s+de\s+compra/gi;
  let resumenMatch;
  let checkedSlices = 0;
  while ((resumenMatch = resumenRe.exec(bodyText)) !== null && checkedSlices < 4) {
    const prevChar = resumenMatch.index > 0 ? bodyText[resumenMatch.index - 1] : '';
    if (prevChar === '"' || prevChar === "'") continue;
    checkedSlices += 1;
    const start = Math.max(0, resumenMatch.index - 200);
    const end = Math.min(bodyText.length, resumenMatch.index + 25000);
    const probe = {
      found: false,
      productPrice: null,
      importTax: null,
      shippingCost: null,
      freeShipping: false,
      totalPrice: null,
      itemCount: null,
      pluralProducts: false,
      debug: { hasResumenText: false, matchedSnippets: [] },
    };
    extractResumenFromHtmlSlice(bodyText.slice(start, end), expectedBasePrice, probe);
    if (probe.found) {
      result.found = true;
      result.productPrice = probe.productPrice;
      result.importTax = probe.importTax;
      result.shippingCost = probe.shippingCost;
      result.freeShipping = probe.freeShipping;
      result.totalPrice = probe.totalPrice;
      result.itemCount = probe.itemCount;
      result.pluralProducts = probe.pluralProducts;
      result.debug.fastPath = true;
      result.debug.hasResumenText = probe.debug.hasResumenText;
      result.debug.matchedSnippets.push(...probe.debug.matchedSnippets);
      return result;
    }
  }

  // 3. Fallback HTML completo (por si el bloque "Resumen de compra" era mayor a 25 KB o estaba dentro de otra estructura)
  extractResumenFromHtmlSlice(bodyText, expectedBasePrice, result);
  if (result.found) {
    return result;
  }

  // 4. Fallback JSON embebido (__FLOX_PRELOADED_STATE__, _n.ctx.r, etc.) solo si el HTML SSR no trajo el resumen
  const apiMatches = bodyText.match(/\/(?:checkout|buyingflow|gz\/checkout)[a-zA-Z0-9/_-]{2,80}/g) || [];
  result.debug.apiUrlHints = Array.from(new Set(apiMatches)).slice(0, 12);

  const blocks = extractEmbeddedJsonBlocks(bodyText);
  result.debug.jsonBlocksFound = blocks.length;
  result.debug.jsonBlockSources = blocks.map((b) => b.source).slice(0, 8);
  result.debug.jsonBlockTopKeys = blocks.slice(0, 3).map((b) => ({
    source: b.source,
    keys: b.data && typeof b.data === 'object' ? Object.keys(b.data).slice(0, 15) : [],
  }));
  for (const blk of blocks) {
    if (blk.source.includes('FLOX') || blk.data?.['@meli/web/flox/FLOX_STATE']) {
      const floxRes = extractFromFloxState(blk.data, expectedCurrency);
      if (floxRes.priceboxDebug) {
        result.debug.floxPriceboxDebug = floxRes.priceboxDebug;
      }
      if (floxRes.hints.length) result.debug.jsonHints.push(...floxRes.hints.slice(0, 10));
      if (result.productPrice === null && floxRes.productPrice !== null) result.productPrice = floxRes.productPrice;
      if (result.importTax === null && floxRes.importTax !== null) result.importTax = floxRes.importTax;
      if (result.shippingCost === null && (floxRes.freeShipping || floxRes.shippingCost !== null)) {
        result.freeShipping = floxRes.freeShipping;
        result.shippingCost = floxRes.freeShipping ? 0 : floxRes.shippingCost;
      }
      if (result.totalPrice === null && floxRes.totalPrice !== null) result.totalPrice = floxRes.totalPrice;
    }

    const summary = scanCheckoutSummaryJson(blk.data, expectedCurrency);
    if (summary.hints.length) {
      result.debug.jsonHints.push(...summary.hints.slice(0, 10));
    }
    if (result.productPrice === null && summary.productPrice !== null) result.productPrice = summary.productPrice;
    if (result.importTax === null && summary.importTax !== null) result.importTax = summary.importTax;
    if (result.shippingCost === null && (summary.freeShipping || summary.shippingCost !== null)) {
      result.freeShipping = summary.freeShipping;
      result.shippingCost = summary.freeShipping ? 0 : summary.shippingCost;
    }
    if (result.totalPrice === null && summary.totalPrice !== null) result.totalPrice = summary.totalPrice;
  }

  finalizeCheckoutTotals(result, expectedBasePrice);
  return result;
}

function decodeHtmlAttr(val) {
  if (typeof val !== 'string') return '';
  return val
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

/**
 * Extrae el formulario real "Comprar ahora" (#buybox-form o action=/gz/checkout/buy)
 * desde el HTML crudo de una ficha de producto (para resolver tarjetas de catálogo sin abrir PDP).
 */
export function extractBuyNowFormFromHtml(html, baseUrl = 'https://www.mercadolibre.com.ar') {
  const out = {
    found: false,
    action: null,
    method: 'GET',
    fields: {},
  };
  if (typeof html !== 'string' || !html) return out;

  // Buscar <form ... id="buybox-form" ...>...</form> o <form ... action="...gz/checkout/buy..." ...>
  const formRe = /<form\b([^>]*)>([\s\S]*?)<\/form>/gi;
  let match;
  let chosenAttrs = null;
  let chosenBody = null;

  while ((match = formRe.exec(html)) !== null) {
    const attrs = match[1] || '';
    const body = match[2] || '';
    if (/id=["']buybox-form["']/i.test(attrs) || /action=["'][^"']*\/gz\/checkout\/buy/i.test(attrs)) {
      chosenAttrs = attrs;
      chosenBody = body;
      break;
    }
  }

  if (chosenAttrs) {
    const actionMatch = chosenAttrs.match(/\baction=["']([^"']+)["']/i);
    const methodMatch = chosenAttrs.match(/\bmethod=["']([^"']+)["']/i);
    if (actionMatch) {
      try {
        out.action = new URL(decodeHtmlAttr(actionMatch[1]), baseUrl).href;
      } catch {
        out.action = null;
      }
      out.method = (methodMatch ? methodMatch[1] : 'GET').toUpperCase();

      const inputRe = /<input\b([^>]*)>/gi;
      let im;
      while ((im = inputRe.exec(chosenBody)) !== null) {
        const iAttrs = im[1] || '';
        const typeMatch = iAttrs.match(/\btype=["']([^"']+)["']/i);
        const type = (typeMatch ? typeMatch[1] : 'text').toLowerCase();
        if (type === 'submit' || type === 'button' || type === 'image' || type === 'file') continue;

        const nameMatch = iAttrs.match(/\bname=["']([^"']+)["']/i);
        if (!nameMatch) continue;
        const valMatch = iAttrs.match(/\bvalue=["']([^"']*)["']/i);
        const name = decodeHtmlAttr(nameMatch[1]);
        const value = valMatch ? decodeHtmlAttr(valMatch[1]) : '';
        out.fields[name] = value;
      }
    }
  }

  // Fallback para PDP SSR de Mercado Libre donde #buybox-form viene embebido en JSON (_n.ctx.r)
  if (!out.fields.item_id) {
    const itemMatch = html.match(/"item_id"\s*:\s*"(MLA\d+)"/i);
    if (itemMatch) out.fields.item_id = itemMatch[1].toUpperCase();
  }
  if (!out.fields.shipping_option_id) {
    const shipOptMatch = html.match(/"shipping_option_id"\s*:\s*"?(\d{6,})"?/i);
    if (shipOptMatch) out.fields.shipping_option_id = shipOptMatch[1];
  }
  if (!out.fields.parent_url) {
    const parentMatch = html.match(/"parent_url"\s*:\s*"([^"]+)"/i);
    if (parentMatch) out.fields.parent_url = parentMatch[1].replace(/\\u002F/gi, '/').replace(/\\\//g, '/');
  }
  if (!out.fields._csrf) {
    // 1. Buscar cualquier <input name="_csrf" value="..."> en todo el HTML (aunque esté fuera de #buybox-form)
    const inputCsrf1 = html.match(/<input\b[^>]*\bname=["']_csrf["'][^>]*\bvalue=["']([^"']{10,120})["']/i);
    const inputCsrf2 = !inputCsrf1
      ? html.match(/<input\b[^>]*\bvalue=["']([^"']{10,120})["'][^>]*\bname=["']_csrf["']/i)
      : null;
    const metaCsrf =
      !inputCsrf1 && !inputCsrf2
        ? html.match(/<meta\b[^>]*\bname=["']csrf[-_]?token["'][^>]*\bcontent=["']([^"']{10,120})["']/i)
        : null;
    const jsonCsrf =
      !inputCsrf1 && !inputCsrf2 && !metaCsrf
        ? html.match(/\\?"(?:_csrf|csrf_token|csrfToken|csrf)\\?"\s*:\s*\\?"([A-Za-z0-9_=-]{16,120})\\?"/i)
        : null;

    const foundCsrf = inputCsrf1?.[1] || inputCsrf2?.[1] || metaCsrf?.[1] || jsonCsrf?.[1] || null;
    if (foundCsrf) out.fields._csrf = decodeHtmlAttr(foundCsrf);
  }

  if (!out.action && out.fields.item_id) {
    out.action = 'https://www.mercadolibre.com.ar/gz/checkout/buy';
  }
  if ('quantity' in out.fields) {
    out.fields.quantity = '1';
  }
  out.found = Boolean(out.action && out.fields.item_id);
  return out;
}

/**
 * Extrae el conjunto de item_id (MLA...) presentes en la respuesta JSON de
 * GET /gz/cart/v3/api/cart-list.
 */
export function extractCartItemIdsFromV3List(cartListJson) {
  const ids = new Set();
  if (!cartListJson || typeof cartListJson !== 'object') return ids;

  // 1. Fuente principal observada en producción: check_all_items.checkbox.metadata.items
  const metaItems = cartListJson?.check_all_items?.checkbox?.metadata?.items;
  if (Array.isArray(metaItems)) {
    for (const entry of metaItems) {
      const raw = entry?.item_id || entry?.itemId || entry?.id;
      if (typeof raw === 'string' && /^MLA\d+$/i.test(raw.trim())) {
        ids.add(raw.trim().toUpperCase());
      }
    }
  }

  // 2. Respaldo defensivo sobre grouped_items (cbt_cn, cbt_us, local, etc.)
  const groups = cartListJson?.grouped_items;
  if (Array.isArray(groups)) {
    const visited = new WeakSet();
    const walk = (node, depth) => {
      if (!node || typeof node !== 'object' || depth > 7 || visited.has(node)) return;
      visited.add(node);
      if (Array.isArray(node)) {
        for (let i = 0; i < Math.min(node.length, 100); i += 1) {
          walk(node[i], depth + 1);
        }
        return;
      }
      for (const k of ['item_id', 'itemId']) {
        const v = node[k];
        if (typeof v === 'string' && /^MLA\d+$/i.test(v.trim())) {
          ids.add(v.trim().toUpperCase());
        }
      }
      for (const val of Object.values(node)) {
        if (val && typeof val === 'object') walk(val, depth + 1);
      }
    };
    walk(groups, 0);
  }

  return ids;
}

/**
 * Selecciona una opción de envío válida a domicilio (shipping_option_type === 'address')
 * desde GET https://api.mercadolibre.com/items/{itemId}/shipping_options?zip_code={zip}.
 * Devuelve null si no existe ninguna opción de envío a domicilio disponible para el CP.
 */
export function pickAddressShippingOption(shippingOptionsJson) {
  if (!shippingOptionsJson || typeof shippingOptionsJson !== 'object') return null;
  const options = Array.isArray(shippingOptionsJson.options) ? shippingOptionsJson.options : [];
  const addressOptions = options.filter(
    (opt) =>
      opt &&
      typeof opt === 'object' &&
      opt.shipping_option_type === 'address' &&
      opt.id !== undefined &&
      opt.id !== null &&
      String(opt.id).trim().length > 0
  );
  if (!addressOptions.length) return null;

  const chosen =
    addressOptions.find((opt) => opt.display === 'recommended') || addressOptions[0];

  const cost = typeof chosen.cost === 'number' && Number.isFinite(chosen.cost) ? chosen.cost : null;
  return {
    optionId: String(chosen.id).trim(),
    shippingCost: cost,
    freeShipping: cost === 0,
    name: chosen.name || null,
  };
}

/**
 * Validación anti-contaminación para /checkout/review/onestep en concurrencia:
 * - Rechaza si el resumen muestra >1 ítem ("Productos (2)", "2 productos en tu compra", etc.).
 * - Compara el precio neto real del producto (Total - Impuestos - Envío) contra expectedBasePrice (+-5%),
 *   para no dar falsos positivos en publicaciones con descuento donde ML muestra el precio de lista tachado
 *   en la fila "Producto" y descuenta aparte en el Total.
 */
export function checkOnestepContamination(parsed, expectedBasePrice, tolerance = 0.05) {
  if (!parsed || typeof parsed !== 'object') {
    return { contaminated: false };
  }

  if (typeof parsed.itemCount === 'number' && parsed.itemCount > 1) {
    return {
      contaminated: true,
      reason: 'multiple_items_in_summary',
      itemCount: parsed.itemCount,
    };
  }

  if (parsed.pluralProducts === true && parsed.itemCount !== 1) {
    return {
      contaminated: true,
      reason: 'plural_products_label',
    };
  }

  const refBase = Number(expectedBasePrice) || 0;
  if (refBase > 0) {
    const hasTotalAndTax =
      typeof parsed.totalPrice === 'number' &&
      parsed.totalPrice > 0 &&
      typeof parsed.importTax === 'number' &&
      parsed.importTax >= 0;

    const netProductPrice = hasTotalAndTax
      ? Math.round((parsed.totalPrice - parsed.importTax - (parsed.shippingCost || 0)) * 100) / 100
      : null;

    const netDiff =
      netProductPrice !== null && netProductPrice > 0
        ? Math.abs(netProductPrice - refBase) / refBase
        : null;

    const rowDiff =
      typeof parsed.productPrice === 'number' && parsed.productPrice > 0
        ? Math.abs(parsed.productPrice - refBase) / refBase
        : null;

    // Si el precio neto (Total - Impuestos - Envío) coincide dentro de +-5%, es 100% limpio
    // (cubre productos con descuento donde la fila "Producto" muestra el precio de lista original).
    if (netDiff !== null && netDiff <= tolerance) {
      return { contaminated: false, netProductPrice, netDiff: Math.round(netDiff * 10000) / 10000 };
    }

    // Si la fila "Producto" coincide dentro de +-5%, también es limpio.
    if (rowDiff !== null && rowDiff <= tolerance) {
      return { contaminated: false };
    }

    // Si ninguno coincide y tenemos al menos uno medido, hubo contaminación real.
    if (netDiff !== null || rowDiff !== null) {
      return {
        contaminated: true,
        reason: 'subtotal_mismatch',
        expectedBasePrice: refBase,
        actualProductPrice: parsed.productPrice,
        netProductPrice,
        relDiff: Math.round((netDiff ?? rowDiff) * 1000) / 1000,
      };
    }
  }

  return { contaminated: false };
}
