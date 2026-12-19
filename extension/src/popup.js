const autoInterceptEl = document.getElementById('auto-intercept');
const shellUrlEl = document.getElementById('shell-url');
const saveBtn = document.getElementById('save-btn');
const switchTabBtn = document.getElementById('switch-tab-btn');
const msgEl = document.getElementById('msg');

async function loadSettings() {
  const data = await chrome.storage.local.get({
    autoIntercept: true,
    remoteShellUrl: ''
  });
  autoInterceptEl.checked = data.autoIntercept !== false;
  shellUrlEl.value = data.remoteShellUrl || '';
}

saveBtn.addEventListener('click', async () => {
  const autoIntercept = autoInterceptEl.checked;
  const remoteShellUrl = shellUrlEl.value.trim();
  if (remoteShellUrl && !/^https:\/\/.+/i.test(remoteShellUrl)) {
    msgEl.style.color = '#fca5a5';
    msgEl.textContent = 'HTTPS 静态壳网址必须以 https:// 开头';
    return;
  }
  await chrome.storage.local.set({ autoIntercept, remoteShellUrl });
  await chrome.runtime.sendMessage({ type: 'REFRESH_BADGE' });
  msgEl.style.color = '#86efac';
  msgEl.textContent = '设置已保存';
});

async function initTabSwitcher() {
  if (!switchTabBtn) return;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const tabUrl = tab?.url || '';
    if (!tab?.id || !tabUrl) return;

    const extViewerPrefix = chrome.runtime.getURL('viewer.html');
    const isInkTab =
      tabUrl.startsWith(extViewerPrefix) ||
      (/[?&]inkbridge=1(?:&|$)/i.test(tabUrl) && /[?&]file=/i.test(tabUrl));

    if (isInkTab) {
      const u = new URL(tabUrl);
      const targetPdf = u.searchParams.get('file');
      if (!targetPdf) return;
      switchTabBtn.style.display = 'block';
      switchTabBtn.textContent = '切回 Chrome 原生 PDF 阅览';
      switchTabBtn.onclick = async () => {
        let livePage = null;
        try {
          const live = await chrome.tabs.sendMessage(tab.id, { type: 'GET_VIEWER_PAGE' });
          if (live && Number.isFinite(Number(live.page)) && Number(live.page) >= 1) {
            livePage = Number(live.page);
          }
        } catch {
          // ignore if page listener unavailable
        }
        const page = livePage || Number(u.searchParams.get('page')) || null;
        await chrome.runtime.sendMessage({
          type: 'OPEN_NATIVE_VIEWER',
          tabId: tab.id,
          fileUrl: targetPdf,
          page
        });
        window.close();
      };
      return;
    }

    const baseWithoutHash = tabUrl.split('#')[0].split('?')[0];
    if (/\.pdf$/i.test(baseWithoutHash)) {
      switchTabBtn.style.display = 'block';
      switchTabBtn.textContent = '在 Ink Bridge 中打开批注';
      switchTabBtn.onclick = async () => {
        const hashMatch = tabUrl.match(/#(?:.*&)?page=(\d+)/i);
        const page = hashMatch ? Number(hashMatch[1]) : null;
        await chrome.runtime.sendMessage({
          type: 'OPEN_INK_VIEWER',
          tabId: tab.id,
          fileUrl: tabUrl,
          page
        });
        window.close();
      };
    }
  } catch {
    // ignore popup tab query errors
  }
}

loadSettings();
initTabSwitcher();
