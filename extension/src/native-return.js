(() => {
  const isViewerShellDom =
    Boolean(document.querySelector('meta[name="chrome-pdf-ink-bridge"][content="1"]')) ||
    new URLSearchParams(window.location.search).get('inkbridge') === '1';
  if (window.__PDF_INK_BRIDGE_VIEWER__ || isViewerShellDom || document.getElementById('pdf-ink-bridge-native-pill')) {
    return;
  }

  const isPdfDoc =
    window.location.protocol === 'file:' &&
    (document.contentType === 'application/pdf' || /\.pdf$/i.test(window.location.pathname));
  if (!isPdfDoc) return;

  const host = document.createElement('div');
  host.id = 'pdf-ink-bridge-native-pill';
  host.style.cssText = 'position:fixed;top:68px;right:20px;z-index:2147483647;pointer-events:auto;';

  const shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = `
    <style>
      .wrap {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 4px 6px 4px 10px;
        border-radius: 999px;
        background: rgba(15, 23, 42, 0.92);
        color: #f8fafc;
        border: 1px solid rgba(148, 163, 184, 0.35);
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28);
        font-family: "Microsoft YaHei", "Segoe UI", sans-serif;
        font-size: 12.5px;
        backdrop-filter: blur(8px);
      }
      button {
        border: none;
        background: transparent;
        color: inherit;
        cursor: pointer;
        font: inherit;
        padding: 3px 6px;
        border-radius: 999px;
        display: inline-flex;
        align-items: center;
        gap: 5px;
      }
      .open-btn {
        background: #2563eb;
        color: #ffffff;
        font-weight: 600;
        padding: 4px 11px;
      }
      .open-btn:hover {
        background: #1d4ed8;
      }
      .close-btn {
        color: #94a3b8;
        padding: 3px 6px;
        font-size: 14px;
        line-height: 1;
      }
      .close-btn:hover {
        color: #f8fafc;
        background: rgba(148, 163, 184, 0.2);
      }
    </style>
    <div class="wrap">
      <button type="button" class="open-btn" title="在 Chrome PDF Ink Bridge 中打开以支持手写批注、高亮与划词翻译">
        <span>✎ 用 Ink Bridge 打开批注</span>
      </button>
      <button type="button" class="close-btn" title="本次隐藏按钮" aria-label="隐藏">×</button>
    </div>
  `;

  const openBtn = shadow.querySelector('.open-btn');
  const closeBtn = shadow.querySelector('.close-btn');

  openBtn.addEventListener('click', () => {
    const hashMatch = window.location.hash.match(/#(?:.*&)?page=(\d+)/i);
    const page = hashMatch ? Number(hashMatch[1]) : null;
    openBtn.disabled = true;
    openBtn.textContent = '正在切换...';
    chrome.runtime.sendMessage(
      {
        type: 'OPEN_INK_VIEWER',
        fileUrl: window.location.href,
        page
      },
      (res) => {
        if (chrome.runtime.lastError || !res?.ok) {
          openBtn.disabled = false;
          openBtn.textContent = res?.error ? `切换失败，点击重试` : '✎ 用 Ink Bridge 打开批注';
        }
      }
    );
  });

  closeBtn.addEventListener('click', () => {
    host.remove();
  });

  (document.documentElement || document.body).appendChild(host);
})();
