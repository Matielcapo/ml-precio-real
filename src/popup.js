/**
 * Popup script simplificado — ML Precio Real (Compra Internacional)
 * Activado por defecto, con un único interruptor principal de activar/desactivar.
 */

const el = {
  toggleEnabled: document.getElementById('toggleEnabled'),
  stateLabel: document.getElementById('stateLabel'),
  cacheStatsText: document.getElementById('cacheStatsText'),
  btnClearCache: document.getElementById('btnClearCache'),
  btnCopyDiagnostic: document.getElementById('btnCopyDiagnostic'),
  statusToast: document.getElementById('statusToast'),
};

let toastTimer = null;

function showToast(text, isError = false) {
  el.statusToast.textContent = text;
  el.statusToast.classList.toggle('error', isError);
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.statusToast.textContent = '';
    el.statusToast.classList.remove('error');
  }, 3000);
}

function sendBgMessage(message) {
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

async function getActiveTab() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return tabs[0] || null;
}

function sendTabMessage(tabId, message) {
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, message, (res) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }
      resolve(res || { ok: false, error: 'Sin respuesta de la pestaña' });
    });
  });
}

function renderStateLabel(enabled) {
  el.stateLabel.textContent = enabled ? 'Extensión activada' : 'Extensión desactivada';
}

function renderCacheStats(stats) {
  const count = stats?.count || 0;
  el.cacheStatsText.textContent =
    count === 1 ? '1 publicación en caché' : `${count} publicaciones en caché`;
}

async function copyTextToClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  }
}

async function collectCombinedDiagnostic() {
  const tab = await getActiveTab();
  const manifest = chrome.runtime.getManifest();

  const [bgDiagRes, settingsRes] = await Promise.all([
    sendBgMessage({ type: 'GET_DIAGNOSTICS', tabId: tab?.id }),
    sendBgMessage({ type: 'GET_SETTINGS' }),
  ]);

  let pageDiag = null;
  let pageError = null;
  if (tab?.id && tab.url && /mercadolibre\.com\.ar/i.test(tab.url)) {
    const pageRes = await sendTabMessage(tab.id, { type: 'GET_PAGE_DIAGNOSTIC' });
    if (pageRes?.ok) {
      pageDiag = pageRes.data;
    } else {
      pageError = pageRes?.error || 'No se pudo consultar la pestaña activa';
    }
  } else {
    pageError = 'La pestaña activa no es de mercadolibre.com.ar';
  }

  return {
    extensionVersion: manifest.version,
    exportedAt: new Date().toISOString(),
    settings: settingsRes?.ok ? settingsRes.data?.settings : null,
    page: pageDiag || { note: pageError },
    background: bgDiagRes?.ok ? bgDiagRes.data : null,
  };
}

async function initPopup() {
  const res = await sendBgMessage({ type: 'GET_SETTINGS' });
  if (res?.ok && res.data) {
    const enabled = res.data.settings?.enabled !== false;
    el.toggleEnabled.checked = enabled;
    renderStateLabel(enabled);
    renderCacheStats(res.data.cacheStats);
  }

  el.toggleEnabled.addEventListener('change', async () => {
    const enabled = el.toggleEnabled.checked;
    renderStateLabel(enabled);
    const r = await sendBgMessage({ type: 'UPDATE_SETTINGS', payload: { enabled } });
    if (r?.ok) {
      showToast(enabled ? 'Activada' : 'Desactivada');
    } else {
      showToast('Error al guardar', true);
    }
  });

  el.btnClearCache.addEventListener('click', async () => {
    const r = await sendBgMessage({ type: 'CLEAR_CACHE' });
    if (r?.ok) {
      renderCacheStats(r.data);
      showToast('Caché limpiada');
    }
  });

  el.btnCopyDiagnostic.addEventListener('click', async () => {
    el.btnCopyDiagnostic.disabled = true;
    try {
      const combined = await collectCombinedDiagnostic();
      const copied = await copyTextToClipboard(JSON.stringify(combined, null, 2));
      showToast(
        copied ? '¡JSON de diagnóstico copiado!' : 'No se pudo copiar automáticamente',
        !copied
      );
    } catch (err) {
      showToast(`Error: ${err?.message || err}`, true);
    } finally {
      el.btnCopyDiagnostic.disabled = false;
    }
  });
}

initPopup();
