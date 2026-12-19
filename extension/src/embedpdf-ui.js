// EmbedPDF-style Tooltips (ui/tooltip.tsx) and Shortcuts Sheet (ui/shortcuts-sheet.tsx)

const TOOLTIP_CLASS =
  'bg-tooltip text-tooltip-fg fixed z-[200] pointer-events-none max-w-64 rounded-sm border border-transparent px-2 py-1 text-start text-xs font-normal leading-4 shadow-md transition-opacity duration-100';

/**
 * Attach EmbedPDF inverse tooltips with <kbd> shortcut badges to any element
 * having `data-tip="..."` and optional `data-shortcut="..."`.
 */
export function initEmbedPdfTooltips() {
  const tipEl = document.createElement('div');
  tipEl.setAttribute('role', 'tooltip');
  tipEl.className = `${TOOLTIP_CLASS} hidden`;
  document.body.appendChild(tipEl);

  let activeTarget = null;
  let showTimer = null;

  const hide = () => {
    clearTimeout(showTimer);
    activeTarget = null;
    tipEl.classList.add('hidden');
  };

  const position = (target) => {
    const rect = target.getBoundingClientRect();
    tipEl.classList.remove('hidden');
    const tw = tipEl.offsetWidth;
    const th = tipEl.offsetHeight;

    let left = rect.left + rect.width / 2 - tw / 2;
    left = Math.max(6, Math.min(window.innerWidth - tw - 6, left));
    let top = rect.bottom + 6;
    if (top + th > window.innerHeight - 6) {
      top = Math.max(6, rect.top - th - 6);
    }
    tipEl.style.left = `${left}px`;
    tipEl.style.top = `${top}px`;
  };

  const renderAndShow = (target) => {
    const label = target.dataset.tip;
    if (!label) return;
    const shortcut = target.dataset.shortcut;
    tipEl.innerHTML = '';
    const row = document.createElement('span');
    row.className = 'flex items-baseline gap-2';
    const lbl = document.createElement('span');
    lbl.textContent = label;
    row.appendChild(lbl);
    if (shortcut) {
      const kbd = document.createElement('kbd');
      kbd.className = 'opacity-75 font-sans';
      kbd.textContent = shortcut;
      row.appendChild(kbd);
    }
    tipEl.appendChild(row);
    position(target);
  };

  document.addEventListener('pointerenter', (e) => {
    const target = e.target instanceof Element ? e.target.closest('[data-tip]') : null;
    if (!target) return;
    activeTarget = target;
    clearTimeout(showTimer);
    showTimer = setTimeout(() => {
      if (activeTarget === target) renderAndShow(target);
    }, 320);
  }, true);

  document.addEventListener('pointerleave', (e) => {
    if (!activeTarget) return;
    const left = e.target instanceof Element ? e.target.closest('[data-tip]') : null;
    if (left === activeTarget) hide();
  }, true);

  document.addEventListener('pointerdown', hide, true);
  window.addEventListener('blur', hide);
}

/**
 * Wire EmbedPDF Shortcuts Sheet dialog (ui/shortcuts-sheet.tsx).
 */
export function initShortcutsSheet({ dialog, closeBtn, openBtn }) {
  const open = () => {
    dialog.classList.remove('hidden');
  };
  const close = () => {
    dialog.classList.add('hidden');
  };
  const toggle = () => {
    dialog.classList.toggle('hidden');
  };

  openBtn?.addEventListener('click', () => {
    toggle();
    openBtn.blur();
  });
  closeBtn?.addEventListener('click', close);
  dialog?.addEventListener('click', (e) => {
    if (e.target === dialog) close();
  });

  return { open, close, toggle, isOpen: () => !dialog.classList.contains('hidden') };
}
