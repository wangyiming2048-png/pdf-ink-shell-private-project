/**
 * Content script injected only into our hosted https:// static PDF viewer shell.
 * Bridges window.postMessage <-> chrome.runtime.sendMessage securely.
 */

const BRIDGE_REQ = 'INKBRIDGE_PAGE_TO_EXT';
const BRIDGE_RES = 'INKBRIDGE_EXT_TO_PAGE';

function isOurViewerShell() {
  return Boolean(document.querySelector('meta[name="chrome-pdf-ink-bridge"][content="1"]'));
}

window.addEventListener('message', (event) => {
  if (event.source !== window) return;
  const msg = event.data;
  if (!msg || msg.channel !== BRIDGE_REQ) return;
  if (!isOurViewerShell()) return;

  const { reqId, payload } = msg;
  chrome.runtime.sendMessage(payload, (response) => {
    const lastErr = chrome.runtime.lastError?.message;
    if (lastErr) {
      window.postMessage({ channel: BRIDGE_RES, reqId, error: lastErr }, '*');
    } else {
      window.postMessage({ channel: BRIDGE_RES, reqId, payload: response }, '*');
    }
  });
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'GET_VIEWER_PAGE' && isOurViewerShell()) {
    const inp = document.getElementById('page-input');
    const p = Number(inp?.value);
    sendResponse({ page: Number.isFinite(p) && p >= 1 ? Math.trunc(p) : null });
  }
});
