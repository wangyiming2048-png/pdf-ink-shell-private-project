const HOST_NAME = 'com.local.pdfinkbridge';
const READ_CHUNK_SIZE = 3 * 1024 * 1024; // 3 MB raw -> ~4 MB base64
const bypassTabs = new Set();

function uint8ToBase64(bytes) {
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    const sub = bytes.subarray(i, i + step);
    binary += String.fromCharCode.apply(null, sub);
  }
  return btoa(binary);
}

async function getSettings() {
  const data = await chrome.storage.local.get({
    autoIntercept: true,
    remoteShellUrl: ''
  });
  return {
    autoIntercept: data.autoIntercept !== false,
    remoteShellUrl: (data.remoteShellUrl || '').trim()
  };
}

async function updateBadge() {
  const { autoIntercept } = await getSettings();
  await chrome.action.setBadgeText({ text: autoIntercept ? 'ON' : 'OFF' });
  await chrome.action.setBadgeBackgroundColor({ color: autoIntercept ? '#16a34a' : '#64748b' });
}

chrome.runtime.onInstalled.addListener(() => {
  updateBadge();
});

chrome.runtime.onStartup.addListener(() => {
  updateBadge();
});

function isLocalPdfUrl(url) {
  if (!url || typeof url !== 'string') return false;
  if (!url.toLowerCase().startsWith('file://')) return false;
  const withoutHash = url.split('#')[0].split('?')[0];
  return withoutHash.toLowerCase().endsWith('.pdf');
}

async function buildInkViewerUrl(rawUrl, pageNum = null, explicitRemoteShellUrl = null) {
  let remoteShellUrl = explicitRemoteShellUrl;
  if (remoteShellUrl === null) {
    ({ remoteShellUrl } = await getSettings());
  }
  const cleanUrl = String(rawUrl || '').split('#')[0];
  let p = Number(pageNum);
  if (!Number.isFinite(p) || p < 1) {
    const m = String(rawUrl || '').match(/#(?:.*&)?page=(\d+)/i);
    if (m) p = Number(m[1]);
  }
  const pageParam = Number.isFinite(p) && p >= 1 ? `&page=${Math.trunc(p)}` : '';
  if (remoteShellUrl && remoteShellUrl.startsWith('https://')) {
    const sep = remoteShellUrl.includes('?') ? '&' : '?';
    return `${remoteShellUrl}${sep}inkbridge=1&file=${encodeURIComponent(cleanUrl)}${pageParam}`;
  }
  return chrome.runtime.getURL(`viewer.html?file=${encodeURIComponent(cleanUrl)}${pageParam}`);
}

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  const candidateUrl = changeInfo.url || (changeInfo.status === 'loading' ? tab?.url : null);
  if (!candidateUrl || !isLocalPdfUrl(candidateUrl)) return;

  if (bypassTabs.has(tabId)) {
    bypassTabs.delete(tabId);
    return;
  }

  if (candidateUrl.includes('#native-viewer')) {
    return;
  }

  const { autoIntercept, remoteShellUrl } = await getSettings();
  if (!autoIntercept) return;

  const viewerUrl = await buildInkViewerUrl(candidateUrl, null, remoteShellUrl);
  chrome.tabs.update(tabId, { url: viewerUrl });
});

function sendNativePortSequence(messages) {
  return new Promise((resolve, reject) => {
    let port;
    try {
      port = chrome.runtime.connectNative(HOST_NAME);
    } catch (err) {
      reject(new Error(`Failed to connect native host: ${err?.message || err}`));
      return;
    }

    let currentIdx = 0;
    let settled = false;

    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      try {
        port.disconnect();
      } catch {
        // ignore
      }
      if (err) reject(err);
      else resolve(result);
    };

    port.onDisconnect.addListener(() => {
      const lastErr = chrome.runtime.lastError?.message;
      if (!settled) {
        finish(new Error(lastErr || 'Native host disconnected unexpectedly'));
      }
    });

    port.onMessage.addListener((resp) => {
      if (!resp || resp.ok === false) {
        finish(new Error(resp?.error || 'Native host returned error'));
        return;
      }
      currentIdx += 1;
      if (currentIdx < messages.length) {
        port.postMessage(messages[currentIdx]);
      } else {
        finish(null, resp);
      }
    });

    port.postMessage(messages[0]);
  });
}

async function fetchWithTimeout(url, timeoutMs = 6000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function translateTraditionalNmt(text, targetLang = 'zh-CN') {
  const trimmed = (text || '').trim();
  if (!trimmed) throw new Error('Empty text');

  // Primary: Google Translate traditional NMT endpoint (non-AI, no API key required)
  try {
    const gtxUrl = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(targetLang)}&dt=t&dt=bd&q=${encodeURIComponent(trimmed)}`;
    const resp = await fetchWithTimeout(gtxUrl, 6000);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    const translated = Array.isArray(data?.[0])
      ? data[0].map((seg) => seg?.[0] || '').join('')
      : '';
    const dictTerms = Array.isArray(data?.[1])
      ? data[1].map((grp) => `${grp[0]}: ${(grp[1] || []).slice(0, 4).join('；')}`)
      : [];
    if (translated) {
      return {
        ok: true,
        provider: 'Google NMT',
        sourceLang: data?.[2] || 'auto',
        targetLang,
        translated,
        dictTerms
      };
    }
  } catch {
    // Fall through to MyMemory
  }

  // Fallback: MyMemory NMT API
  const hasKana = /[\u3040-\u30ff]/.test(trimmed);
  const hasHan = /[\u4e00-\u9fff]/.test(trimmed);
  const srcLang = hasKana ? 'ja' : (hasHan && targetLang.startsWith('zh') ? 'zh-CN' : 'en');
  const destLang = hasHan && srcLang === 'zh-CN' ? 'en' : targetLang;
  const langPair = `${srcLang}|${destLang}`;
  const mmUrl = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(trimmed.slice(0, 500))}&langpair=${encodeURIComponent(langPair)}`;
  const resp = await fetchWithTimeout(mmUrl, 6000);
  if (!resp.ok) throw new Error(`MyMemory HTTP ${resp.status}`);
  const mmData = await resp.json();
  const translated = mmData?.responseData?.translatedText;
  if (!translated) throw new Error('机翻服务暂时不可用');
  return {
    ok: true,
    provider: 'MyMemory NMT',
    sourceLang: 'en',
    targetLang,
    translated,
    dictTerms: []
  };
}

async function fetchOnlineWordPhonetic(word) {
  try {
    const resp = await fetchWithTimeout(
      `https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(word)}`,
      3500
    );
    if (!resp.ok) return null;
    const data = await resp.json();
    const first = Array.isArray(data) ? data[0] : null;
    if (!first) return null;
    const phonetic =
      first.phonetic ||
      (first.phonetics || []).find((p) => p.text)?.text ||
      '';
    const audio = (first.phonetics || []).find((p) => p.audio)?.audio || '';
    const meanings = (first.meanings || []).slice(0, 2).map((m) => ({
      pos: m.partOfSpeech || '',
      def: m.definitions?.[0]?.definition || ''
    }));
    return { phonetic, audio, meanings };
  } catch {
    return null;
  }
}

// Active chunked save ports & local read buffers
const activeNativePorts = new Map();
const activeReadBuffers = new Map();

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'REFRESH_BADGE') {
    updateBadge().then(() => sendResponse({ ok: true }));
    return true;
  }

  if (message?.type === 'OPEN_NATIVE_VIEWER') {
    const tabId = message.tabId || sender.tab?.id;
    if (tabId && message.fileUrl) {
      bypassTabs.add(tabId);
      const cleanBase = String(message.fileUrl).split('#')[0];
      const p = Number(message.page);
      const nativeUrl = Number.isFinite(p) && p >= 1
        ? `${cleanBase}#page=${Math.trunc(p)}&native-viewer`
        : `${cleanBase}#native-viewer`;
      chrome.tabs.update(tabId, { url: nativeUrl });
      sendResponse({ ok: true });
    } else {
      sendResponse({ ok: false, error: 'Missing tabId or fileUrl' });
    }
    return false;
  }

  if (message?.type === 'OPEN_INK_VIEWER') {
    (async () => {
      const tabId = message.tabId || sender.tab?.id;
      let targetUrl = message.fileUrl || sender.tab?.url;
      if (!tabId || !targetUrl) {
        sendResponse({ ok: false, error: 'Missing tabId or fileUrl' });
        return;
      }
      try {
        const parsed = new URL(targetUrl);
        if (parsed.searchParams.get('inkbridge') === '1' && parsed.searchParams.get('file')) {
          targetUrl = parsed.searchParams.get('file');
        }
      } catch {
        // ignore invalid URL wrapper
      }
      const viewerUrl = await buildInkViewerUrl(targetUrl, message.page);
      await chrome.tabs.update(tabId, { url: viewerUrl });
      sendResponse({ ok: true });
    })();
    return true;
  }

  // Local file:// read bridge for https:// static shell
  if (message?.type === 'LOCAL_READ_START') {
    const { id, fileUrl } = message;
    if (!isLocalPdfUrl(fileUrl)) {
      sendResponse({ ok: false, error: 'Only local file:///*.pdf URLs are permitted' });
      return false;
    }
    fetch(fileUrl)
      .then((resp) => {
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        return resp.arrayBuffer();
      })
      .then((buf) => {
        const bytes = new Uint8Array(buf);
        const totalChunks = Math.max(1, Math.ceil(bytes.length / READ_CHUNK_SIZE));
        activeReadBuffers.set(id, bytes);
        // Auto-expire buffer after 60s if caller drops
        setTimeout(() => activeReadBuffers.delete(id), 60000);
        sendResponse({ ok: true, totalChunks, totalBytes: bytes.length });
      })
      .catch((err) => {
        sendResponse({ ok: false, error: err?.message || String(err) });
      });
    return true;
  }

  if (message?.type === 'LOCAL_READ_CHUNK') {
    const { id, index } = message;
    const bytes = activeReadBuffers.get(id);
    if (!bytes) {
      sendResponse({ ok: false, error: 'Read session expired' });
      return false;
    }
    const start = index * READ_CHUNK_SIZE;
    const slice = bytes.subarray(start, Math.min(bytes.length, start + READ_CHUNK_SIZE));
    sendResponse({ ok: true, data: uint8ToBase64(slice) });
    return false;
  }

  if (message?.type === 'LOCAL_READ_END') {
    activeReadBuffers.delete(message.id);
    sendResponse({ ok: true });
    return false;
  }

  if (message?.type === 'PING_NATIVE_HOST') {
    sendNativePortSequence([{ action: 'ping' }])
      .then((res) =>
        sendResponse({
          ok: true,
          version: res.version,
          ecdictReady: Boolean(res.ecdictReady)
        })
      )
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message?.type === 'DICT_LOOKUP') {
    sendNativePortSequence([{ action: 'dict_lookup', word: message.word || '' }])
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message?.type === 'CHECK_FILE_WRITABLE') {
    sendNativePortSequence([{ action: 'check_file', fileUrl: message.fileUrl || '' }])
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message?.type === 'CLEAR_FILE_READONLY') {
    sendNativePortSequence([{ action: 'clear_readonly', fileUrl: message.fileUrl || '' }])
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message?.type === 'TRANSLATE_TEXT') {
    (async () => {
      try {
        const result = await translateTraditionalNmt(message.text, message.targetLang || 'zh-CN');
        if (message.wantPhonetic) {
          result.onlineDict = await fetchOnlineWordPhonetic(message.text.trim());
        }
        sendResponse(result);
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || String(err) });
      }
    })();
    return true;
  }

  if (message?.type === 'NATIVE_SAVE_START') {
    const { id, fileUrl, allowClearReadOnly } = message;
    try {
      const port = chrome.runtime.connectNative(HOST_NAME);
      activeNativePorts.set(id, port);

      const onMsg = (resp) => {
        port.onMessage.removeListener(onMsg);
        port.onDisconnect.removeListener(onDisc);
        if (!resp?.ok) {
          activeNativePorts.delete(id);
          try { port.disconnect(); } catch {}
          sendResponse({
            ok: false,
            code: resp?.code || '',
            targetPath: resp?.targetPath || '',
            error: resp?.error || 'Start failed'
          });
        } else {
          sendResponse(resp);
        }
      };

      const onDisc = () => {
        port.onMessage.removeListener(onMsg);
        activeNativePorts.delete(id);
        sendResponse({ ok: false, error: chrome.runtime.lastError?.message || 'Host disconnected' });
      };

      port.onMessage.addListener(onMsg);
      port.onDisconnect.addListener(onDisc);
      port.postMessage({
        action: 'start',
        id,
        fileUrl,
        allowClearReadOnly: Boolean(allowClearReadOnly)
      });
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || String(err) });
    }
    return true;
  }

  if (message?.type === 'NATIVE_SAVE_CHUNK') {
    const { id, data } = message;
    const port = activeNativePorts.get(id);
    if (!port) {
      sendResponse({ ok: false, error: 'Save session not active' });
      return false;
    }

    const onMsg = (resp) => {
      port.onMessage.removeListener(onMsg);
      port.onDisconnect.removeListener(onDisc);
      sendResponse(resp || { ok: false, error: 'Empty response' });
    };

    const onDisc = () => {
      port.onMessage.removeListener(onMsg);
      activeNativePorts.delete(id);
      sendResponse({ ok: false, error: chrome.runtime.lastError?.message || 'Host disconnected' });
    };

    port.onMessage.addListener(onMsg);
    port.onDisconnect.addListener(onDisc);
    port.postMessage({ action: 'chunk', id, data });
    return true;
  }

  if (message?.type === 'NATIVE_SAVE_COMMIT' || message?.type === 'NATIVE_SAVE_ABORT') {
    const { id } = message;
    const action = message.type === 'NATIVE_SAVE_COMMIT' ? 'commit' : 'abort';
    const port = activeNativePorts.get(id);
    if (!port) {
      sendResponse({ ok: false, error: 'Save session not active' });
      return false;
    }

    const cleanup = () => {
      activeNativePorts.delete(id);
      try { port.disconnect(); } catch {}
    };

    const onMsg = (resp) => {
      port.onMessage.removeListener(onMsg);
      port.onDisconnect.removeListener(onDisc);
      cleanup();
      sendResponse(resp || { ok: false, error: 'Empty response' });
    };

    const onDisc = () => {
      port.onMessage.removeListener(onMsg);
      cleanup();
      sendResponse({ ok: false, error: chrome.runtime.lastError?.message || 'Host disconnected' });
    };

    port.onMessage.addListener(onMsg);
    port.onDisconnect.addListener(onDisc);
    port.postMessage({ action, id });
    return true;
  }

  return false;
});
