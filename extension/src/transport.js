/**
 * Unified transport layer so viewer.js works identically in both:
 * 1. Local chrome-extension:// viewer.html (direct chrome.runtime + fetch)
 * 2. Hosted https://*.github.io / https://*.pages.dev static shell (via content script bridge.js)
 */

const isExtensionPage =
  typeof chrome !== 'undefined' &&
  Boolean(chrome.runtime?.id) &&
  window.location.protocol === 'chrome-extension:';

const BRIDGE_REQ = 'INKBRIDGE_PAGE_TO_EXT';
const BRIDGE_RES = 'INKBRIDGE_EXT_TO_PAGE';
const SELF_ORIGIN = typeof window !== 'undefined' ? window.location.origin : '';

let reqCounter = 0;
const pending = new Map();

if (!isExtensionPage) {
  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== SELF_ORIGIN) return;
    const msg = event.data;
    if (!msg || msg.channel !== BRIDGE_RES) return;
    const entry = pending.get(msg.reqId);
    if (!entry) return;
    pending.delete(msg.reqId);
    clearTimeout(entry.timer);
    if (msg.error) entry.reject(new Error(msg.error));
    else entry.resolve(msg.payload);
  });
}

function sendViaBridge(payload, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const reqId = `req_${Date.now()}_${++reqCounter}`;
    const timer = setTimeout(() => {
      pending.delete(reqId);
      reject(new Error('未检测到 Chrome PDF Ink Bridge 扩展，请确认已安装扩展并刷新页面'));
    }, timeoutMs);
    pending.set(reqId, { resolve, reject, timer });
    window.postMessage({ channel: BRIDGE_REQ, reqId, payload }, SELF_ORIGIN);
  });
}

export async function sendRuntimeMessage(payload) {
  if (isExtensionPage) {
    return chrome.runtime.sendMessage(payload);
  }
  return sendViaBridge(payload);
}

function base64ToUint8(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

export async function fetchLocalPdfBytes(fileUrl) {
  const isSameOriginHttp =
    typeof window !== 'undefined' &&
    !fileUrl.startsWith('file://') &&
    new URL(fileUrl, window.location.href).origin === window.location.origin;

  if (isExtensionPage || isSameOriginHttp) {
    const resp = await fetch(fileUrl);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return new Uint8Array(await resp.arrayBuffer());
  }

  // On https:// static shell, ask extension background to read file:// locally in chunks
  const sessionId = `read_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const startRes = await sendViaBridge({
    type: 'LOCAL_READ_START',
    id: sessionId,
    fileUrl
  });
  if (!startRes?.ok) {
    throw new Error(startRes?.error || '无法读取本地 PDF（请确认已在扩展详情中开启“允许访问文件网址”）');
  }

  const totalChunks = startRes.totalChunks || 0;
  const parts = [];
  let totalBytes = 0;

  for (let i = 0; i < totalChunks; i += 1) {
    const chunkRes = await sendViaBridge({
      type: 'LOCAL_READ_CHUNK',
      id: sessionId,
      index: i
    });
    if (!chunkRes?.ok) {
      throw new Error(chunkRes?.error || `读取分片 ${i} 失败`);
    }
    const bytes = base64ToUint8(chunkRes.data);
    parts.push(bytes);
    totalBytes += bytes.length;
  }

  await sendViaBridge({ type: 'LOCAL_READ_END', id: sessionId }).catch(() => {});

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const part of parts) {
    merged.set(part, offset);
    offset += part.length;
  }
  return merged;
}
