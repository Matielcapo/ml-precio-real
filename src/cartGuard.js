import { extractEmbeddedJsonBlocks, sanitizeUrlForDiagnostics } from './mlParser.js';

export const PENDING_CLEANUP_STORAGE_KEY = 'mlpr_pending_cart_cleanups';
const MAX_CLEANUP_ATTEMPTS = 3;
const MAX_DIAGNOSTIC_CANDIDATES = 40;

const CART_URLS = [
  'https://www.mercadolibre.com.ar/gz/cart/v2',
  'https://www.mercadolibre.com.ar/gz/cart',
];

const NON_CART_SECTION_RE =
  /(recommend|carousel|saved_for_later|saved|wishlist|history|related|upsell|cross_sell|suggestions|pendingTracks|melidata|tracking)/i;
const DELETE_ACTION_RE = /(delete|remove|eliminar|trash|discard)/i;
const QUANTITY_ACTION_RE = /(quantity|update_qty|change_qty|cantidad|stepper|update_item)/i;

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

  const rawMethod = obj.method || obj.http_method || obj.httpMethod || null;
  const method = rawMethod ? String(rawMethod).trim().toUpperCase() : 'POST';
  const body =
    obj.body && typeof obj.body === 'object'
      ? obj.body
      : obj.payload && typeof obj.payload === 'object'
        ? obj.payload
        : obj.params && typeof obj.params === 'object'
          ? obj.params
          : null;

  return {
    url: resolvedUrl,
    method,
    explicitMethod: Boolean(rawMethod),
    body,
  };
}

/**
 * Busca acciones reales de eliminación o cambio de cantidad dentro de una polycard o ítem de carrito
 * (sin inventar endpoints). También recolecta pistas sanitizadas para diagnóstico.
 */
function discoverActionsInNode(rootNode) {
  let deleteAction = null;
  let quantityAction = null;
  const actionHints = [];

  if (!rootNode || typeof rootNode !== 'object') {
    return { deleteAction, quantityAction, actionHints };
  }

  const visited = new WeakSet();
  let nodes = 0;

  function recordHint(keyPath, obj, desc) {
    if (actionHints.length >= 10) return;
    actionHints.push({
      path: keyPath,
      id: typeof obj?.id === 'string' ? obj.id.slice(0, 40) : null,
      type: typeof obj?.type === 'string' ? obj.type.slice(0, 40) : null,
      label: typeof obj?.label === 'string' ? obj.label.slice(0, 40) : typeof obj?.text === 'string' ? obj.text.slice(0, 40) : null,
      method: desc.method,
      explicitMethod: desc.explicitMethod,
      url: sanitizeUrlForDiagnostics(desc.url),
    });
  }

  function walk(node, keyPath, depth) {
    if (!node || typeof node !== 'object' || depth > 6 || nodes > 350) return;
    if (visited.has(node)) return;
    visited.add(node);
    nodes += 1;

    if (Array.isArray(node)) {
      const lim = Math.min(node.length, 40);
      for (let i = 0; i < lim; i += 1) {
        walk(node[i], `${keyPath}[${i}]`, depth + 1);
      }
      return;
    }

    const hintStr = `${keyPath} ${node.id || ''} ${node.type || ''} ${node.name || ''} ${node.label || ''} ${node.text || ''} ${node.action_type || ''}`;
    const desc = extractActionDescriptor(node) || (node.action && typeof node.action === 'object' ? extractActionDescriptor(node.action) : null);

    if (desc && /\/cart/i.test(desc.url)) {
      recordHint(keyPath, node, desc);
      if (!deleteAction && DELETE_ACTION_RE.test(hintStr)) {
        deleteAction = desc;
      } else if (!quantityAction && QUANTITY_ACTION_RE.test(hintStr)) {
        quantityAction = desc;
      }
    }

    for (const [k, v] of Object.entries(node)) {
      if (!v || typeof v !== 'object') continue;
      if (/(track|melidata|picture|image|thumbnail|shipping_promise)/i.test(k)) continue;
      walk(v, keyPath ? `${keyPath}.${k}` : k, depth + 1);
    }
  }

  walk(rootNode, '', 0);
  return { deleteAction, quantityAction, actionHints };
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
    node.stepper?.selected,
    node.metadata?.quantity,
    node.item?.quantity?.selected,
    node.item?.quantity?.value,
    node.item?.quantity,
    node.quantity,
    node.qty,
    node.selected_quantity,
  ];
  for (const c of candidates) {
    if (typeof c === 'number' && Number.isInteger(c) && c >= 0) return c;
    if (typeof c === 'string' && /^\d+$/.test(c.trim())) return Number(c.trim());
  }

  // Buscar dentro de components[] de PolyCard (ej. { type: 'quantity', value: 1 })
  if (Array.isArray(node.components)) {
    for (const comp of node.components) {
      if (!comp || typeof comp !== 'object') continue;
      const hint = `${comp.id || ''} ${comp.type || ''}`;
      if (/(quantity|stepper|qty)/i.test(hint)) {
        const nested = extractQuantityValue(comp);
        if (nested !== null) return nested;
      }
    }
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
    node.metadata?.cart_item_id,
    node.metadata?.cartItemId,
    node.metadata?.element_id,
    node.metadata?.elementId,
    node.metadata?.row_id,
    node.metadata?.id && normalizeCartItemId(String(node.metadata.id)) !== itemId ? node.metadata.id : null,
    node.item?.cart_item_id,
    node.item?.element_id,
    node.id && normalizeCartItemId(String(node.id)) !== itemId ? node.id : null,
  ];
  for (const c of candidates) {
    if (c !== null && c !== undefined && String(c).trim()) {
      return String(c).trim();
    }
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
    normalizeCartItemId(node.metadata?.itemId) ||
    normalizeCartItemId(node.metadata?.id) ||
    normalizeCartItemId(node.item?.item_id) ||
    normalizeCartItemId(node.item?.id) ||
    (node.quantity !== undefined || node.quantity_selector !== undefined || Array.isArray(node.components)
      ? normalizeCartItemId(node.id)
      : null);

  if (direct) return direct;

  // Último recurso dentro de una polycard: link/url del producto (/MLA-123456 o item_id=MLA123456)
  const urlCand = node.metadata?.url || node.url || node.permalink || node.item?.permalink || null;
  if (typeof urlCand === 'string') {
    const m = urlCand.match(/item_id=(MLA\d+)/i) || urlCand.match(/\/(MLA)-?(\d+)/i);
    if (m) {
      return m[2] ? `MLA${m[2]}`.toUpperCase() : m[1].toUpperCase();
    }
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
      node.metadata?.variationId ??
      node.item?.variation_id ??
      node.item?.variationId ??
      ''
  );
}

function extractTitleFromNode(node) {
  if (!node || typeof node !== 'object') return null;
  const cand =
    node.title?.text ||
    node.title ||
    node.metadata?.title ||
    node.item?.title ||
    null;
  return typeof cand === 'string' ? cand.slice(0, 100) : null;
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

function isNonPurchasePolycard(group, card) {
  const groupHint = `${group?.id || ''} ${group?.type || ''} ${group?.section || ''}`;
  if (NON_CART_SECTION_RE.test(groupHint)) {
    return 'group_marked_non_cart';
  }
  if (!card || typeof card !== 'object') {
    return 'invalid_polycard';
  }
  if (card.state === 'HIDDEN' || card.is_recommendation === true || card.saved_for_later === true) {
    return 'polycard_hidden_or_saved';
  }
  const cardHint = `${card.type || ''} ${card.component_type || ''} ${card.role || ''}`;
  if (/(recommend|carousel|saved|promo|banner|advertisement|upsell)/i.test(cardHint)) {
    return 'polycard_non_purchase_type';
  }
  return null;
}

function buildStableRowId(item) {
  if (item.cartItemId) return `row:${item.cartItemId}`;
  if (typeof item.groupIndex === 'number' && typeof item.polycardIndex === 'number') {
    const varPart = normalizeCartVariation(item.variationId);
    return `pos:g${item.groupIndex}_p${item.polycardIndex}:${item.itemId}|${varPart}`;
  }
  return `iv:${item.itemId}|${normalizeCartVariation(item.variationId)}`;
}

/**
 * Extrae las filas activas desde la estructura real de Mercado Libre:
 *   - Prioridad 1: appProps.sharedState.cartList.grouped_items[].polycards[]
 *   - Prioridad 2: appProps.sharedState.tabData[0].data.grouped_items[].polycards[]
 * Nunca lee ambas en simultáneo (evita duplicar filas entre cartList y tabData[0].data),
 * y nunca incluye tabData[1+] (Guardados para después).
 */
function parseStructuredCartFromRoot(root, rootSource) {
  const shared = root?.appProps?.sharedState || root?.sharedState || null;
  if (!shared || typeof shared !== 'object') return null;

  const cartList = shared.cartList;
  const tab0Data = Array.isArray(shared.tabData) ? shared.tabData[0]?.data : null;

  let chosenContainer = null;
  let chosenPath = null;
  const skippedMirrorSources = [];

  if (cartList && Array.isArray(cartList.grouped_items)) {
    chosenContainer = cartList;
    chosenPath = `${rootSource}.appProps.sharedState.cartList`;
    if (tab0Data && Array.isArray(tab0Data.grouped_items)) {
      skippedMirrorSources.push(`${rootSource}.appProps.sharedState.tabData[0].data`);
    }
  } else if (tab0Data && Array.isArray(tab0Data.grouped_items)) {
    chosenContainer = tab0Data;
    chosenPath = `${rootSource}.appProps.sharedState.tabData[0].data`;
  } else {
    return null;
  }

  const groups = chosenContainer.grouped_items;
  const items = [];
  const seenCartItemIds = new Set();
  const candidatesDiag = [];

  for (let gIdx = 0; gIdx < groups.length; gIdx += 1) {
    const group = groups[gIdx];
    const groupTitle =
      typeof group?.title === 'string'
        ? group.title
        : typeof group?.header?.title === 'string'
          ? group.header.title
          : typeof group?.header?.title?.text === 'string'
            ? group.header.title.text
            : group?.id || `group_${gIdx}`;

    const cards = Array.isArray(group?.polycards)
      ? group.polycards
      : Array.isArray(group?.items)
        ? group.items
        : [];
    const listField = Array.isArray(group?.polycards) ? 'polycards' : 'items';

    for (let pIdx = 0; pIdx < cards.length; pIdx += 1) {
      const card = cards[pIdx];
      const originPath = `${chosenPath}.grouped_items[${gIdx}].${listField}[${pIdx}]`;

      const nonPurchaseReason = isNonPurchasePolycard(group, card);
      if (nonPurchaseReason) {
        if (candidatesDiag.length < MAX_DIAGNOSTIC_CANDIDATES) {
          candidatesDiag.push({
            originPath,
            groupIndex: gIdx,
            groupTitle: String(groupTitle).slice(0, 60),
            polycardIndex: pIdx,
            itemId: null,
            variationId: '',
            cartItemId: null,
            quantity: null,
            rowId: null,
            decision: 'discarded_non_item',
            reason: nonPurchaseReason,
          });
        }
        continue;
      }

      const itemId = extractItemIdFromNode(card);
      const variationId = extractVariationFromNode(card);
      const cartItemId = extractCartRowId(card, itemId);
      const quantity = extractQuantityValue(card);

      if (!itemId) {
        if (candidatesDiag.length < MAX_DIAGNOSTIC_CANDIDATES) {
          candidatesDiag.push({
            originPath,
            groupIndex: gIdx,
            groupTitle: String(groupTitle).slice(0, 60),
            polycardIndex: pIdx,
            itemId: null,
            variationId,
            cartItemId,
            quantity,
            rowId: null,
            decision: 'discarded_no_item_id',
            reason: 'missing_item_id',
            polycardKeys: Object.keys(card).slice(0, 12),
          });
        }
        continue;
      }

      if (quantity === null || quantity <= 0) {
        if (candidatesDiag.length < MAX_DIAGNOSTIC_CANDIDATES) {
          candidatesDiag.push({
            originPath,
            groupIndex: gIdx,
            groupTitle: String(groupTitle).slice(0, 60),
            polycardIndex: pIdx,
            itemId,
            variationId,
            cartItemId,
            quantity,
            rowId: null,
            decision: 'discarded_no_qty',
            reason: 'missing_or_zero_quantity',
            polycardKeys: Object.keys(card).slice(0, 12),
          });
        }
        continue;
      }

      // Deduplicar SOLO si existe prueba fuerte de identidad de fila (mismo cartItemId no nulo)
      if (cartItemId && seenCartItemIds.has(cartItemId)) {
        if (candidatesDiag.length < MAX_DIAGNOSTIC_CANDIDATES) {
          candidatesDiag.push({
            originPath,
            groupIndex: gIdx,
            groupTitle: String(groupTitle).slice(0, 60),
            polycardIndex: pIdx,
            itemId,
            variationId,
            cartItemId,
            quantity,
            rowId: `row:${cartItemId}`,
            decision: 'deduplicated_same_cart_item_id',
            reason: 'duplicate_cart_item_id',
          });
        }
        continue;
      }
      if (cartItemId) seenCartItemIds.add(cartItemId);

      const { deleteAction, quantityAction, actionHints } = discoverActionsInNode(card);
      const itemObj = {
        itemId,
        variationId,
        cartItemId,
        quantity,
        groupIndex: gIdx,
        groupTitle: String(groupTitle).slice(0, 60),
        polycardIndex: pIdx,
        originPath,
        title: extractTitleFromNode(card),
        deleteAction,
        quantityAction,
        actionHints,
        polycardKeys: Object.keys(card).slice(0, 15),
      };
      itemObj.rowId = buildStableRowId(itemObj);

      items.push(itemObj);

      if (candidatesDiag.length < MAX_DIAGNOSTIC_CANDIDATES) {
        candidatesDiag.push({
          originPath,
          groupIndex: gIdx,
          groupTitle: itemObj.groupTitle,
          polycardIndex: pIdx,
          itemId,
          variationId,
          cartItemId,
          quantity,
          rowId: itemObj.rowId,
          decision: 'accepted',
          reason: 'active_polycard_row',
          hasDeleteAction: Boolean(deleteAction),
          hasQuantityAction: Boolean(quantityAction),
          actionHints,
        });
      }
    }
  }

  return {
    parserMode: chosenPath.includes('cartList') ? 'structured_cartList' : 'structured_tabData0',
    chosenPath,
    skippedMirrorSources,
    groupsCount: groups.length,
    items,
    candidatesDiag,
  };
}

/**
 * Parsea la respuesta HTML o JSON del carrito de Mercado Libre (`/gz/cart` o `/gz/cart/v2`).
 * Prioriza la estructura oficial `sharedState.cartList.grouped_items[].polycards[]`
 * (sin duplicar con `tabData[0].data`) y expone instrumentación completa para diagnóstico.
 */
export function parseMercadoLibreCartResponse(bodyText, finalUrl = '') {
  const result = {
    ok: false,
    blockedReason: null,
    csrf: extractCsrfFromHtmlOrJson(bodyText),
    items: [],
    source: null,
    diagnostics: {
      parserMode: null,
      chosenPath: null,
      skippedMirrorSources: [],
      groupsCount: 0,
      candidates: [],
    },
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

  // 1. Prioridad absoluta: parser estructurado para cartList / tabData[0].data
  for (const r of roots) {
    const structured = parseStructuredCartFromRoot(r.data, r.source);
    if (structured) {
      result.ok = true;
      result.source = r.source;
      result.items = structured.items;
      result.diagnostics = {
        parserMode: structured.parserMode,
        chosenPath: structured.chosenPath,
        skippedMirrorSources: structured.skippedMirrorSources,
        groupsCount: structured.groupsCount,
        candidates: structured.candidatesDiag,
      };
      return result;
    }
  }

  // 2. Fallback genérico (solo si la estructura cartList/tabData no existe en este bloque)
  const collected = [];
  const seenCartItemIds = new Set();
  const candidatesDiag = [];

  function collectGeneric(root, rootSource) {
    if (!root || typeof root !== 'object') return;
    const visited = new WeakSet();
    let nodes = 0;

    function walk(node, pathStr, depth, insideNonCart) {
      if (!node || typeof node !== 'object' || depth > 14 || nodes > 6000) return;
      if (visited.has(node)) return;
      visited.add(node);
      nodes += 1;

      if (Array.isArray(node)) {
        const lim = Math.min(node.length, 150);
        for (let i = 0; i < lim; i += 1) {
          // En tabData[], solo el índice 0 es el carrito activo; tabData[1+] suele ser Guardados
          const skipTab = /(?:^|\.)tabData$/.test(pathStr) && i > 0;
          walk(node[i], `${pathStr}[${i}]`, depth + 1, insideNonCart || skipTab);
        }
        return;
      }

      if (!insideNonCart) {
        const itemId = extractItemIdFromNode(node);
        const qty = itemId ? extractQuantityValue(node) : null;
        if (itemId && qty !== null && qty > 0) {
          const variationId = extractVariationFromNode(node);
          const cartItemId = extractCartRowId(node, itemId);

          if (cartItemId && seenCartItemIds.has(cartItemId)) {
            if (candidatesDiag.length < MAX_DIAGNOSTIC_CANDIDATES) {
              candidatesDiag.push({
                originPath: pathStr,
                groupIndex: null,
                polycardIndex: null,
                itemId,
                variationId,
                cartItemId,
                quantity: qty,
                rowId: `row:${cartItemId}`,
                decision: 'deduplicated_same_cart_item_id',
                reason: 'duplicate_cart_item_id',
              });
            }
            return; // No descender dentro de un nodo ya capturado
          }

          if (cartItemId) seenCartItemIds.add(cartItemId);
          const { deleteAction, quantityAction, actionHints } = discoverActionsInNode(node);
          const itemObj = {
            itemId,
            variationId,
            cartItemId,
            quantity: qty,
            groupIndex: null,
            groupTitle: null,
            polycardIndex: null,
            originPath: pathStr,
            title: extractTitleFromNode(node),
            deleteAction,
            quantityAction,
            actionHints,
            polycardKeys: Object.keys(node).slice(0, 15),
          };
          itemObj.rowId = cartItemId ? `row:${cartItemId}` : `path:${pathStr}`;
          collected.push(itemObj);

          if (candidatesDiag.length < MAX_DIAGNOSTIC_CANDIDATES) {
            candidatesDiag.push({
              originPath: pathStr,
              groupIndex: null,
              polycardIndex: null,
              itemId,
              variationId,
              cartItemId,
              quantity: qty,
              rowId: itemObj.rowId,
              decision: 'accepted',
              reason: 'generic_cart_item_node',
              hasDeleteAction: Boolean(deleteAction),
              hasQuantityAction: Boolean(quantityAction),
              actionHints,
            });
          }
          // Importante: no seguir descendiendo dentro de un nodo de ítem ya capturado
          // (evita crear filas duplicadas a partir de sub-objetos internos del mismo ítem)
          return;
        }
      }

      for (const [k, v] of Object.entries(node)) {
        if (!v || typeof v !== 'object') continue;
        const isNonCart = insideNonCart || NON_CART_SECTION_RE.test(k);
        walk(v, pathStr ? `${pathStr}.${k}` : k, depth + 1, isNonCart);
      }
    }

    walk(root, rootSource, 0, false);
  }

  for (const r of roots) {
    collectGeneric(r.data, r.source);
  }

  if (roots.length > 0) {
    result.ok = true;
    result.source = roots[0].source;
    result.items = collected;
    result.diagnostics = {
      parserMode: 'generic_fallback',
      chosenPath: roots[0].source,
      skippedMirrorSources: [],
      groupsCount: 0,
      candidates: candidatesDiag,
    };
    return result;
  }

  // Fallback HTML para carrito vacío explícito
  if (/tu carrito est[aá]\s+vac[ií]o|empez[aá]\s+un\s+carrito|arm[aá]\s+tu\s+carrito/i.test(bodyText)) {
    result.ok = true;
    result.source = 'html_empty_cart';
    result.items = [];
    result.diagnostics = {
      parserMode: 'html_empty_cart',
      chosenPath: 'html',
      skippedMirrorSources: [],
      groupsCount: 0,
      candidates: [],
    };
    return result;
  }

  result.blockedReason = 'unrecognized_cart_format';
  return result;
}

function getRowBaselineKey(row) {
  if (row.cartItemId) return `row:${row.cartItemId}`;
  if (row.rowId) return row.rowId;
  return `var:${normalizeCartVariation(row.variationId)}`;
}

/**
 * Encuentra de forma segura la fila exacta del carrito correspondiente a una operación pendiente.
 * Prioriza identificadores de fila estables y la combinación (itemId + variationId).
 * Si hay ambigüedad real, NO devuelve ninguna fila y explica el motivo en `matchTrace`.
 */
export function matchCartRowSafely(cartItems, op) {
  const targetItemId = normalizeCartItemId(op.itemId);
  const targetVar = normalizeCartVariation(op.variationId);
  if (!targetItemId) {
    return { status: 'invalid_target', row: null, matchTrace: { reason: 'invalid_item_id' } };
  }

  const sameItemRows = cartItems.filter((it) => normalizeCartItemId(it.itemId) === targetItemId);
  if (sameItemRows.length === 0) {
    return { status: 'not_in_cart', row: null, matchTrace: { reason: 'no_rows_for_item_id' } };
  }

  // 1. Coincidencia exacta por (itemId + variationId) cuando variationId está especificado
  if (targetVar) {
    const exactVarRows = sameItemRows.filter(
      (it) => normalizeCartVariation(it.variationId) === targetVar
    );
    if (exactVarRows.length === 0) {
      return {
        status: 'not_in_cart',
        row: null,
        matchTrace: { reason: 'variation_not_in_cart', sameItemCount: sameItemRows.length },
      };
    }
    if (exactVarRows.length === 1) {
      return {
        status: 'matched',
        row: exactVarRows[0],
        matchTrace: { reason: 'unique_item_and_variation', rowId: exactVarRows[0].rowId },
      };
    }
    return disambiguateByRowBaseline(exactVarRows, op.baselineByRow);
  }

  // 2. Si hay una sola fila para ese itemId en todo el carrito, es inequívoca
  if (sameItemRows.length === 1) {
    return {
      status: 'matched',
      row: sameItemRows[0],
      matchTrace: { reason: 'unique_item_row', rowId: sameItemRows[0].rowId },
    };
  }

  // 3. Múltiples filas del mismo itemId: desambiguar estrictamente comparando contra baselineByRow
  return disambiguateByRowBaseline(sameItemRows, op.baselineByRow);
}

function disambiguateByRowBaseline(rows, baselineByRow) {
  if (!baselineByRow || typeof baselineByRow !== 'object') {
    return {
      status: 'ambiguous',
      row: null,
      matchTrace: {
        reason: 'multiple_rows_without_baseline',
        candidateRowIds: rows.map((r) => r.rowId || getRowBaselineKey(r)),
      },
    };
  }

  const increased = rows.filter((r) => {
    const rk = getRowBaselineKey(r);
    const prevQty = Number(baselineByRow[rk] || 0);
    return r.quantity > prevQty;
  });

  if (increased.length === 1) {
    return {
      status: 'matched',
      row: increased[0],
      matchTrace: {
        reason: 'unique_increased_row_vs_baseline',
        rowId: increased[0].rowId || getRowBaselineKey(increased[0]),
      },
    };
  }

  if (increased.length === 0) {
    return {
      status: 'already_at_baseline',
      row: null,
      matchTrace: {
        reason: 'no_row_increased_vs_baseline',
        candidateRowIds: rows.map((r) => r.rowId || getRowBaselineKey(r)),
      },
    };
  }

  return {
    status: 'ambiguous',
    row: null,
    matchTrace: {
      reason: 'multiple_rows_increased_vs_baseline',
      increasedRowIds: increased.map((r) => r.rowId || getRowBaselineKey(r)),
    },
  };
}

function buildBaselineForItem(cartItems, itemId, variationId) {
  const normId = normalizeCartItemId(itemId);
  const normVar = normalizeCartVariation(variationId);
  const sameItemRows = cartItems.filter((it) => normalizeCartItemId(it.itemId) === normId);

  const baselineByRow = {};
  for (const r of sameItemRows) {
    const rk = getRowBaselineKey(r);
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
  let lastSnapshotDiagnostics = null;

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
      // Nunca descartar silenciosamente operaciones en needs_manual_review
      await storage.set({ [PENDING_CLEANUP_STORAGE_KEY]: list });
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
          lastSnapshotDiagnostics = {
            capturedAt: new Date().toISOString(),
            url: sanitizeUrlForDiagnostics(res.url || url),
            itemCount: parsed.items.length,
            ...parsed.diagnostics,
          };
          return parsed;
        }
        lastBlocked = parsed.blockedReason || lastBlocked;
      } catch (err) {
        lastBlocked = err?.name === 'AbortError' ? 'cart_timeout' : String(err?.message || err);
      }
    }
    return { ok: false, blockedReason: lastBlocked, csrf: getCsrf(), items: [], diagnostics: null };
  }

  /**
   * Ejecuta ÚNICAMENTE una acción real descubierta en el estado del carrito de Mercado Libre.
   * Nunca inventa endpoints ni prueba métodos destructivos indiscriminadamente.
   */
  async function executeDiscoveredAction(actionDesc, targetQty, csrf) {
    if (!actionDesc || !actionDesc.url) {
      return { ok: false, status: null, error: 'action_not_discovered', permanent: true };
    }

    try {
      let reqUrl = actionDesc.url;
      if (csrf && !/[?&]_csrf=/.test(reqUrl)) {
        reqUrl += `${reqUrl.includes('?') ? '&' : '?'}_csrf=${encodeURIComponent(csrf)}`;
      }
      const method = (actionDesc.method || 'POST').toUpperCase();
      const headers = {
        Accept: 'application/json, text/plain, */*',
        'X-Requested-With': 'XMLHttpRequest',
      };
      const opts = {
        method,
        credentials: 'include',
        redirect: 'follow',
        headers,
      };

      const payload =
        targetQty > 0
          ? { ...(actionDesc.body || {}), quantity: targetQty }
          : actionDesc.body
            ? { ...actionDesc.body }
            : null;

      if (payload && method !== 'GET' && method !== 'DELETE') {
        headers['Content-Type'] = 'application/json;charset=UTF-8';
        opts.body = JSON.stringify(payload);
      }

      const res = await fetchFn(reqUrl, opts);
      const endpoint = sanitizeUrlForDiagnostics(reqUrl);

      if (res && res.ok) {
        return { ok: true, status: res.status, method, endpoint };
      }

      const status = res?.status || 'err';
      const allowHeader = res?.headers?.get ? res.headers.get('allow') : null;
      // HTTP 405 (Method Not Allowed) es permanente para ese método: no reintentar a ciegas
      const permanent = status === 405 || status === 404 || status === 400;
      return {
        ok: false,
        status,
        method,
        endpoint,
        allowHeader,
        error: `http_${status}`,
        permanent,
      };
    } catch (err) {
      return {
        ok: false,
        status: null,
        error: err?.name === 'AbortError' ? 'timeout' : String(err?.message || err),
        permanent: false,
      };
    }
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
        const op = {
          opId,
          itemId: normId,
          variationId: normVar,
          key: buildCartIdentityKey(normId, normVar),
          baselineKnown: false,
          baselineSource: null,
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
        baselineSource: snap.diagnostics?.parserMode || 'unknown',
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
   * Ejecuta limpieza segura para una operación registrada.
   * Nunca ejecuta eliminaciones retrospectivas sin baseline verificable ni ante ambigüedad.
   */
  async function cleanupOperation(op, { scheduleRetry = true } = {}) {
    if (!op) {
      return { status: 'not_needed', error: null };
    }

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
          matchTrace: match.matchTrace,
          error: null,
        };
      }

      if (match.status === 'already_at_baseline') {
        await removePendingOp(op.opId);
        return {
          status: 'already_at_baseline',
          baselineQty: op.baselineQty,
          targetQty: op.baselineQty,
          matchTrace: match.matchTrace,
          error: null,
        };
      }

      if (match.status === 'ambiguous' || !match.row) {
        const updated = await upsertPendingOp({
          ...op,
          status: 'needs_manual_review',
          lastError: 'ambiguous_cart_match',
          matchTrace: match.matchTrace,
        });
        return {
          status: 'ambiguous_skipped',
          baselineQty: op.baselineQty,
          targetQty: null,
          matchTrace: match.matchTrace,
          error: 'ambiguous_cart_match',
          updatedOp: updated,
        };
      }

      const row = match.row;
      const rowKey = getRowBaselineKey(row);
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
          matchTrace: match.matchTrace,
          error: null,
        };
      }

      // Eliminar EXCLUSIVAMENTE las unidades agregadas por la extensión
      const unitsToRemove = Math.min(delta, op.addedQty || 1);
      const targetQty = Math.max(rowBaseline, row.quantity - unitsToRemove);
      const csrf = snap.csrf || getCsrf();

      const chosenAction = targetQty === 0 ? row.deleteAction : row.quantityAction;
      const mut = await executeDiscoveredAction(chosenAction, targetQty, csrf);

      if (!mut.ok) {
        const attempts = (op.attempts || 0) + 1;
        const nextStatus =
          mut.permanent || attempts >= MAX_CLEANUP_ATTEMPTS ? 'needs_manual_review' : 'cleanup_pending';
        const updated = await upsertPendingOp({
          ...op,
          attempts,
          status: nextStatus,
          lastError: mut.error || 'cart_mutation_failed',
          mutationDebug: {
            method: mut.method || null,
            endpoint: mut.endpoint || null,
            allowHeader: mut.allowHeader || null,
            actionHints: row.actionHints || [],
            polycardKeys: row.polycardKeys || [],
          },
        });
        return {
          status: nextStatus === 'needs_manual_review' ? 'needs_manual_review' : 'failed_retry_scheduled',
          baselineQty: rowBaseline,
          targetQty,
          error: updated.lastError,
          mutationDebug: updated.mutationDebug,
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
        method: mut.method,
        matchTrace: match.matchTrace,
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
      matchTrace: outcome.matchTrace || null,
      mutationDebug: outcome.mutationDebug || null,
      at: new Date().toISOString(),
    };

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
   * - Operaciones `in_progress` / `cleanup_pending` con baseline verificable -> limpieza segura.
   * - Operaciones históricas `needs_manual_review` -> NUNCA ejecuta borrados retrospectivos;
   *   solo reconcilia en modo solo-lectura si el ítem ya no existe en el carrito.
   */
  async function recoverPendingCleanups() {
    const pending = await readPendingOps();
    const results = [];

    const manualReviewOps = pending.filter((op) => op.status === 'needs_manual_review' && !activeOpIds.has(op.opId));
    if (manualReviewOps.length > 0) {
      const snap = await withCartLock(() => fetchCartSnapshot());
      if (snap.ok) {
        for (const op of manualReviewOps) {
          const match = matchCartRowSafely(snap.items, op);
          if (match.status === 'not_in_cart') {
            // El usuario ya eliminó el ítem del carrito: resolver sin ejecutar ninguna mutación
            await removePendingOp(op.opId);
            results.push({
              opId: op.opId,
              itemId: op.itemId,
              variationId: op.variationId,
              status: 'reconciled_already_absent',
              error: null,
            });
          } else {
            // Conservar en needs_manual_review sin realizar borrado retrospectivo inseguro
            results.push({
              opId: op.opId,
              itemId: op.itemId,
              variationId: op.variationId,
              status: 'preserved_manual_review',
              error: op.lastError || null,
            });
          }
        }
      }
    }

    for (const op of pending) {
      if (activeOpIds.has(op.opId)) continue;
      if (op.status !== 'in_progress' && op.status !== 'cleanup_pending') continue;
      if (!op.baselineKnown || typeof op.baselineQty !== 'number') {
        await upsertPendingOp({
          ...op,
          status: 'needs_manual_review',
          lastError: 'unverifiable_baseline_on_recovery',
        });
        results.push({
          opId: op.opId,
          itemId: op.itemId,
          variationId: op.variationId,
          status: 'needs_manual_review',
          error: 'unverifiable_baseline_on_recovery',
        });
        continue;
      }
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
        baselineSource: x.baselineSource || null,
        status: x.status,
        attempts: x.attempts,
        lastError: x.lastError,
        matchTrace: x.matchTrace || null,
        mutationDebug: x.mutationDebug || null,
      })),
      lastCleanup: lastCleanupSummary,
      lastSnapshotDiagnostics,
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
