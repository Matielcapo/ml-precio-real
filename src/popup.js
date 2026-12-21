/**
 * Popup — ML Precio Real (Compra Internacional) v1.5.0
 */
const SETTINGS_KEY = 'mlpr_settings';
const DEFAULT_SETTINGS = {
  enabled: true,
  debugMode: false,
};

const el = {
  versionBadge: document.getElementById('versionBadge'),
  toggleEnabled: document.getElementById('toggleEnabled'),
  cacheCountText: document.getElementById('cacheCountText'),
  btnClearCache: document.getElementById('btnClearCache'),
  btnCopyDiag: document.getElementById('btnCopyDiag'),
  statusToast: document.getElementById('statusToast'),
};

function showToast(text, isError = false) {
  el.statusToast.textContent = text;
  el.statusToast.classList.toggle('error', isError);
}

function sendBg(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (res) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }
      resolve(res || { ok: false, error: 'Sin respuesta' });
    });
  });
}

function queryActiveTab() {
  return new Promise((resolve) => {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      resolve(tabs && tabs[0] ? tabs[0] : null);
    });
  });
}

function sendToTab(tabId, message) {
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, message, (res) => {
      if (chrome.runtime.lastError) {
        resolve(null);
        return;
      }
      resolve(res || null);
    });
  });
}

async function refreshCacheStats() {
  const res = await sendBg({ type: 'GET_CACHE_STATS' });
  if (res?.ok) {
    const n = res.count || 0;
    const suffix = res.pendingCleanups > 0 ? ` · ${res.pendingCleanups} limpieza(s) pendiente(s)` : '';
    el.cacheCountText.textContent =
      (n === 1 ? '1 publicación en caché' : `${n} publicaciones en caché`) + suffix;
  }
}

async function init() {
  const manifest = chrome.runtime.getManifest?.();
  if (manifest?.version && el.versionBadge) {
    el.versionBadge.textContent = `v${manifest.version}`;
  }

  const data = await chrome.storage.local.get(SETTINGS_KEY);
  const settings = { ...DEFAULT_SETTINGS, ...(data[SETTINGS_KEY] || {}) };
  el.toggleEnabled.checked = Boolean(settings.enabled);

  await refreshCacheStats();

  el.toggleEnabled.addEventListener('change', async () => {
    const next = {
      ...settings,
      enabled: el.toggleEnabled.checked,
    };
    await chrome.storage.local.set({ [SETTINGS_KEY]: next });
    showToast(next.enabled ? 'Extensión activada' : 'Extensión desactivada');
  });

  el.btnClearCache.addEventListener('click', async () => {
    const res = await sendBg({ type: 'CLEAR_CACHE' });
    if (res?.ok) {
      await refreshCacheStats();
      const tab = await queryActiveTab();
      if (tab?.id && /mercadolibre\.com\.ar/i.test(tab.url || '')) {
        await sendToTab(tab.id, { type: 'RECALCULATE_NOW', bypassCache: true });
      }
      showToast('Caché limpiada');
    } else {
      showToast('No se pudo limpiar la caché', true);
    }
  });

  el.btnCopyDiag.addEventListener('click', async () => {
    const bgDiag = await sendBg({ type: 'GET_DIAGNOSTIC' });
    const tab = await queryActiveTab();
    let pageDiag = null;
    if (tab?.id && /mercadolibre\.com\.ar/i.test(tab.url || '')) {
      const res = await sendToTab(tab.id, { type: 'GET_PAGE_DIAGNOSTIC' });
      pageDiag = res?.data || null;
    }

    const payload = {
      extensionVersion: manifest?.version || '1.5.0',
      exportedAt: new Date().toISOString(),
      background: bgDiag?.data || null,
      page: pageDiag,
    };

    try {
      await navigator.clipboard.writeText(JSON.stringify(payload, null, 2));
      showToast('Diagnóstico copiado al portapapeles');
    } catch {
      showToast('No se pudo copiar al portapapeles', true);
    }
  });
}

init();
