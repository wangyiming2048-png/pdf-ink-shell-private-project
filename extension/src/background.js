const HOST_NAME = 'com.local.pdfinkbridge';
const READ_CHUNK_SIZE = 3 * 1024 * 1024; // 3 MB raw -> ~4 MB base64
const READ_SESSION_TTL_MS = 60000;
const QUERY_PORT_IDLE_MS = 60000;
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

function isValidRemoteShellUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const parsed = new URL(rawUrl.trim());
    return (
      parsed.protocol === 'https:' &&
      /^[^/]+\.(github\.io|pages\.dev)$/i.test(parsed.hostname)
    );
  } catch {
    return false;
  }
}

function normalizeShellBasePath(pathname) {
  let p = pathname || '/';
  if (p.toLowerCase().endsWith('/index.html')) {
    p = p.slice(0, -'index.html'.length);
  }
  if (!p.endsWith('/')) p += '/';
  return p;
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

async function isAuthorizedShellSender(sender) {
  if (!sender || sender.id !== chrome.runtime.id) return false;
  const senderUrl = sender.url || sender.tab?.url || '';
  if (!senderUrl) return false;

  // Always allow our own chrome-extension:// pages (viewer.html, popup.html)
  const extPrefix = chrome.runtime.getURL('');
  if (senderUrl.startsWith(extPrefix)) return true;

  const { remoteShellUrl } = await getSettings();
  if (!isValidRemoteShellUrl(remoteShellUrl)) return false;

  try {
    const target = new URL(remoteShellUrl);
    const actual = new URL(senderUrl);
    if (actual.origin !== target.origin) return false;
    const basePath = normalizeShellBasePath(target.pathname);
    return actual.pathname === target.pathname || actual.pathname.startsWith(basePath);
  } catch {
    return false;
  }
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
  if (isValidRemoteShellUrl(remoteShellUrl)) {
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

// Persistent pooled Native Messaging port for read-only/single-shot queries
// so Python keeps EcdictLookup._conn SQLite cache warm across lookups.
let queryPort = null;
let queryIdleTimer = null;
let queryQueue = Promise.resolve();
let queryPending = null;

function disposeQueryPort(reason) {
  if (queryIdleTimer) {
    clearTimeout(queryIdleTimer);
    queryIdleTimer = null;
  }
  const port = queryPort;
  queryPort = null;
  if (queryPending) {
    const { reject } = queryPending;
    queryPending = null;
    reject(new Error(reason || 'Native host disconnected'));
  }
  if (port) {
    try { port.disconnect(); } catch { /* ignore */ }
  }
}

function scheduleQueryPortIdleClose() {
  if (queryIdleTimer) clearTimeout(queryIdleTimer);
  queryIdleTimer = setTimeout(() => {
    if (!queryPending) disposeQueryPort('Idle timeout');
  }, QUERY_PORT_IDLE_MS);
}

function ensureQueryPort() {
  if (queryPort) return queryPort;
  const port = chrome.runtime.connectNative(HOST_NAME);
  port.onMessage.addListener((resp) => {
    if (queryPending) {
      const { resolve } = queryPending;
      queryPending = null;
      scheduleQueryPortIdleClose();
      resolve(resp);
    }
  });
  port.onDisconnect.addListener(() => {
    const lastErr = chrome.runtime.lastError?.message;
    if (queryPort === port) {
      disposeQueryPort(lastErr || 'Native host disconnected unexpectedly');
    }
  });
  queryPort = port;
  return port;
}

function sendSingleQueryOnce(message) {
  return new Promise((resolve, reject) => {
    let port;
    try {
      port = ensureQueryPort();
    } catch (err) {
      reject(new Error(`Failed to connect native host: ${err?.message || err}`));
      return;
    }
    if (queryIdleTimer) {
      clearTimeout(queryIdleTimer);
      queryIdleTimer = null;
    }
    queryPending = { resolve, reject };
    try {
      port.postMessage(message);
    } catch (err) {
      disposeQueryPort(err?.message || String(err));
    }
  });
}

function sendNativeQuery(message) {
  const run = async () => {
    try {
      const resp = await sendSingleQueryOnce(message);
      if (!resp || resp.ok === false) {
        throw new Error(resp?.error || 'Native host returned error');
      }
      return resp;
    } catch (err) {
      // Retry once in case the pooled port had just closed/restarted
      if (err && /disconnected|port/i.test(err.message || '')) {
        disposeQueryPort('Retrying on fresh port');
        const resp = await sendSingleQueryOnce(message);
        if (!resp || resp.ok === false) {
          throw new Error(resp?.error || 'Native host returned error');
        }
        return resp;
      }
      throw err;
    }
  };
  const p = queryQueue.then(run, run);
  queryQueue = p.catch(() => {});
  return p;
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
        dictTerms,
        truncated: false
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
  const truncated = trimmed.length > 500;
  const mmUrl = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(trimmed.slice(0, 500))}&langpair=${encodeURIComponent(langPair)}`;
  const resp = await fetchWithTimeout(mmUrl, 6000);
  if (!resp.ok) throw new Error(`MyMemory HTTP ${resp.status}`);
  const mmData = await resp.json();
  const translated = mmData?.responseData?.translatedText;
  if (!translated) throw new Error('机翻服务暂时不可用');
  return {
    ok: true,
    provider: 'MyMemory NMT',
    sourceLang: srcLang,
    targetLang: destLang,
    translated,
    dictTerms: [],
    truncated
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
    const meanings = (first.meanings || []).slice(0, 2).map((m) => ({
      pos: m.partOfSpeech || '',
      def: m.definitions?.[0]?.definition || ''
    }));
    return { phonetic, meanings };
  } catch {
    return null;
  }
}

// Active chunked save sessions (with persistent disconnect handler) & local read buffers
const activeSaveSessions = new Map(); // id -> { port, tabId, pendingRespond }
const activeReadSessions = new Map(); // id -> { bytes, timer }

function cleanupSaveSession(id, { sendAbort = false, disconnectErr = null } = {}) {
  const session = activeSaveSessions.get(id);
  if (!session) return;
  activeSaveSessions.delete(id);
  if (session.pendingRespond) {
    const fn = session.pendingRespond;
    session.pendingRespond = null;
    fn({ ok: false, error: disconnectErr || 'Host disconnected' });
  }
  if (sendAbort) {
    try { session.port.postMessage({ action: 'abort', id }); } catch { /* ignore */ }
  }
  try { session.port.disconnect(); } catch { /* ignore */ }
}

function refreshReadSessionTimer(id) {
  const session = activeReadSessions.get(id);
  if (!session) return;
  if (session.timer) clearTimeout(session.timer);
  session.timer = setTimeout(() => {
    activeReadSessions.delete(id);
  }, READ_SESSION_TTL_MS);
}

chrome.tabs.onRemoved.addListener((tabId) => {
  bypassTabs.delete(tabId);
  for (const [id, session] of activeSaveSessions.entries()) {
    if (session.tabId === tabId) {
      cleanupSaveSession(id, { sendAbort: true, disconnectErr: 'Tab closed' });
    }
  }
});

const PRIVILEGED_TYPES = new Set([
  'OPEN_NATIVE_VIEWER',
  'OPEN_INK_VIEWER',
  'LOCAL_READ_START',
  'LOCAL_READ_CHUNK',
  'LOCAL_READ_END',
  'PING_NATIVE_HOST',
  'DICT_LOOKUP',
  'CHECK_FILE_WRITABLE',
  'CLEAR_FILE_READONLY',
  'NATIVE_SAVE_START',
  'NATIVE_SAVE_CHUNK',
  'NATIVE_SAVE_COMMIT',
  'NATIVE_SAVE_ABORT'
]);

function handleAuthorizedMessage(message, sender, sendResponse) {
  if (message?.type === 'OPEN_NATIVE_VIEWER') {
    const tabId = message.tabId || sender.tab?.id;
    if (tabId && message.fileUrl && isLocalPdfUrl(message.fileUrl)) {
      bypassTabs.add(tabId);
      const cleanBase = String(message.fileUrl).split('#')[0];
      const p = Number(message.page);
      const nativeUrl = Number.isFinite(p) && p >= 1
        ? `${cleanBase}#page=${Math.trunc(p)}&native-viewer`
        : `${cleanBase}#native-viewer`;
      chrome.tabs.update(tabId, { url: nativeUrl });
      sendResponse({ ok: true });
    } else {
      sendResponse({ ok: false, error: 'Missing tabId or invalid local PDF URL' });
    }
    return;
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
      if (!isLocalPdfUrl(targetUrl)) {
        sendResponse({ ok: false, error: '仅支持本地 file:///*.pdf 文件' });
        return;
      }
      const viewerUrl = await buildInkViewerUrl(targetUrl, message.page);
      await chrome.tabs.update(tabId, { url: viewerUrl });
      sendResponse({ ok: true });
    })().catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return;
  }

  // Local file:// read bridge for https:// static shell
  if (message?.type === 'LOCAL_READ_START') {
    const { id, fileUrl } = message;
    if (!isLocalPdfUrl(fileUrl)) {
      sendResponse({ ok: false, error: 'Only local file:///*.pdf URLs are permitted' });
      return;
    }
    fetch(fileUrl)
      .then((resp) => {
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        return resp.arrayBuffer();
      })
      .then((buf) => {
        const bytes = new Uint8Array(buf);
        const totalChunks = Math.max(1, Math.ceil(bytes.length / READ_CHUNK_SIZE));
        activeReadSessions.set(id, { bytes, timer: null });
        refreshReadSessionTimer(id);
        sendResponse({ ok: true, totalChunks, totalBytes: bytes.length });
      })
      .catch((err) => {
        sendResponse({ ok: false, error: err?.message || String(err) });
      });
    return;
  }

  if (message?.type === 'LOCAL_READ_CHUNK') {
    const { id, index } = message;
    const session = activeReadSessions.get(id);
    if (!session) {
      sendResponse({ ok: false, error: 'Read session expired' });
      return;
    }
    refreshReadSessionTimer(id);
    const start = index * READ_CHUNK_SIZE;
    const slice = session.bytes.subarray(start, Math.min(session.bytes.length, start + READ_CHUNK_SIZE));
    sendResponse({ ok: true, data: uint8ToBase64(slice) });
    return;
  }

  if (message?.type === 'LOCAL_READ_END') {
    const session = activeReadSessions.get(message.id);
    if (session?.timer) clearTimeout(session.timer);
    activeReadSessions.delete(message.id);
    sendResponse({ ok: true });
    return;
  }

  if (message?.type === 'PING_NATIVE_HOST') {
    sendNativeQuery({ action: 'ping' })
      .then((res) =>
        sendResponse({
          ok: true,
          version: res.version,
          ecdictReady: Boolean(res.ecdictReady)
        })
      )
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return;
  }

  if (message?.type === 'DICT_LOOKUP') {
    sendNativeQuery({ action: 'dict_lookup', word: message.word || '' })
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return;
  }

  if (message?.type === 'CHECK_FILE_WRITABLE') {
    sendNativeQuery({ action: 'check_file', fileUrl: message.fileUrl || '' })
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return;
  }

  if (message?.type === 'CLEAR_FILE_READONLY') {
    sendNativeQuery({ action: 'clear_readonly', fileUrl: message.fileUrl || '' })
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return;
  }

  if (message?.type === 'NATIVE_SAVE_START') {
    const { id, fileUrl } = message;
    if (!isLocalPdfUrl(fileUrl)) {
      sendResponse({ ok: false, error: 'Only local file:///*.pdf URLs are permitted' });
      return;
    }
    try {
      const port = chrome.runtime.connectNative(HOST_NAME);
      const session = {
        port,
        tabId: sender.tab?.id ?? null,
        pendingRespond: (payload) => {
          sendResponse(payload);
        }
      };
      activeSaveSessions.set(id, session);

      port.onMessage.addListener((resp) => {
        const current = activeSaveSessions.get(id);
        if (!current) return;
        const respond = current.pendingRespond;
        current.pendingRespond = null;
        const action = current.lastAction;
        if (action === 'commit' || action === 'abort' || (action === 'start' && !resp?.ok)) {
          cleanupSaveSession(id);
        }
        if (respond) {
          respond(resp || { ok: false, error: 'Empty response' });
        }
      });

      port.onDisconnect.addListener(() => {
        const lastErr = chrome.runtime.lastError?.message;
        cleanupSaveSession(id, { disconnectErr: lastErr || 'Host disconnected' });
      });

      session.lastAction = 'start';
      port.postMessage({ action: 'start', id, fileUrl });
    } catch (err) {
      cleanupSaveSession(id, { disconnectErr: err?.message || String(err) });
    }
    return;
  }

  if (message?.type === 'NATIVE_SAVE_CHUNK') {
    const { id, data } = message;
    const session = activeSaveSessions.get(id);
    if (!session) {
      sendResponse({ ok: false, error: 'Save session not active' });
      return;
    }
    session.lastAction = 'chunk';
    session.pendingRespond = (payload) => sendResponse(payload);
    try {
      session.port.postMessage({ action: 'chunk', id, data });
    } catch (err) {
      cleanupSaveSession(id, { disconnectErr: err?.message || String(err) });
    }
    return;
  }

  if (message?.type === 'NATIVE_SAVE_COMMIT' || message?.type === 'NATIVE_SAVE_ABORT') {
    const { id } = message;
    const action = message.type === 'NATIVE_SAVE_COMMIT' ? 'commit' : 'abort';
    const session = activeSaveSessions.get(id);
    if (!session) {
      sendResponse({ ok: false, error: 'Save session not active' });
      return;
    }
    session.lastAction = action;
    session.pendingRespond = (payload) => sendResponse(payload);
    try {
      session.port.postMessage({ action, id });
    } catch (err) {
      cleanupSaveSession(id, { disconnectErr: err?.message || String(err) });
    }
    return;
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'REFRESH_BADGE') {
    updateBadge().then(() => sendResponse({ ok: true }));
    return true;
  }

  if (message?.type === 'TRANSLATE_TEXT') {
    (async () => {
      try {
        const trimmed = (message.text || '').trim();
        const tasks = [translateTraditionalNmt(trimmed, message.targetLang || 'zh-CN')];
        if (message.wantPhonetic) {
          tasks.push(fetchOnlineWordPhonetic(trimmed));
        }
        const [result, onlineDict] = await Promise.all(tasks);
        if (message.wantPhonetic) result.onlineDict = onlineDict || null;
        sendResponse(result);
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || String(err) });
      }
    })();
    return true;
  }

  if (PRIVILEGED_TYPES.has(message?.type)) {
    // Allow native-return.js running on file:///*.pdf to call OPEN_INK_VIEWER
    if (message.type === 'OPEN_INK_VIEWER' && isLocalPdfUrl(sender.url || sender.tab?.url || '')) {
      handleAuthorizedMessage(message, sender, sendResponse);
      return true;
    }
    isAuthorizedShellSender(sender)
      .then((allowed) => {
        if (!allowed) {
          sendResponse({ ok: false, error: 'Unauthorized origin' });
          return;
        }
        handleAuthorizedMessage(message, sender, sendResponse);
      })
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  return false;
});
