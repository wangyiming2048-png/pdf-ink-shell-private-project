/**
 * Collapsible left sidebar controller managing Thumbnails, Outline, and
 * text-bearing Annotations (Highlights + FreeText notes).
 */
export class SidebarController {
  /**
   * @param {{
   *   els: any,
   *   state: any,
   *   getSearchCtrl: () => any,
   *   jumpToPage: (pageNum: number, opts?: any) => void,
   *   pushUndo: (action: any) => void,
   *   redrawPageOverlay: (pageIndex: number) => void
   * }} opts
   */
  constructor(opts) {
    this.opts = opts;
    this.thumbObserver = null;
    this.activeThumbEl = null;
    this.annotsEpoch = 0;
  }

  disconnectThumbObserver() {
    if (this.thumbObserver) {
      this.thumbObserver.disconnect();
      this.thumbObserver = null;
    }
    this.activeThumbEl = null;
  }

  toggle(forceOpen = null) {
    const { els, state } = this.opts;
    state.sidebarOpen = forceOpen !== null ? forceOpen : !state.sidebarOpen;
    els.leftSidebar.classList.toggle('collapsed', !state.sidebarOpen);
    els.btnSidebar.classList.toggle('active', state.sidebarOpen);
    if (state.sidebarOpen) {
      if (state.sidebarTab === 'thumbs') this.renderThumbnails();
      else if (state.sidebarTab === 'annots') this.renderAnnotations();
    }
  }

  setTab(tabName) {
    const { els, state } = this.opts;
    state.sidebarTab = tabName;
    els.sbTabThumbs?.classList.toggle('active', tabName === 'thumbs');
    els.sbTabOutline?.classList.toggle('active', tabName === 'outline');
    els.sbTabAnnots?.classList.toggle('active', tabName === 'annots');
    els.sidebarThumbs?.classList.toggle('hidden', tabName !== 'thumbs');
    els.sidebarOutline?.classList.toggle('hidden', tabName !== 'outline');
    els.sidebarAnnots?.classList.toggle('hidden', tabName !== 'annots');
    if (tabName === 'thumbs') this.renderThumbnails();
    else if (tabName === 'annots') this.renderAnnotations();
  }

  refreshAnnotationsIfOpen() {
    const { state } = this.opts;
    if (state.sidebarOpen && state.sidebarTab === 'annots') {
      this.renderAnnotations();
    }
  }

  updateActiveThumb(pageNum) {
    const { els } = this.opts;
    if (this.activeThumbEl && Number(this.activeThumbEl.dataset.pageNum) === pageNum) return;
    if (this.activeThumbEl) this.activeThumbEl.classList.remove('active');
    const nextEl = els.sidebarThumbs.children[pageNum - 1] || null;
    if (nextEl) {
      nextEl.classList.add('active');
      this.activeThumbEl = nextEl;
    } else {
      this.activeThumbEl = null;
    }
  }

  async renderThumbnails() {
    const { els, state, jumpToPage } = this.opts;
    if (!state.pdfDoc || state.thumbsRendered) return;
    state.thumbsRendered = true;
    if (this.thumbObserver) {
      this.thumbObserver.disconnect();
      this.thumbObserver = null;
    }
    this.activeThumbEl = null;
    els.sidebarThumbs.innerHTML = '';

    const numPages = state.pdfDoc.numPages;
    const thumbScale = 0.28;
    const frag = document.createDocumentFragment();

    for (let p = 1; p <= numPages; p += 1) {
      const pv = state.pageViews[p - 1];
      const w = Math.max(40, Math.floor((pv ? pv.baseWidth : 600) * thumbScale));
      const h = Math.max(40, Math.floor((pv ? pv.baseHeight : 800) * thumbScale));

      const item = document.createElement('div');
      item.className = 'thumb-item';
      if (p === Number(els.pageInput.value)) {
        item.classList.add('active');
        this.activeThumbEl = item;
      }
      item.dataset.pageNum = String(p);

      const canvas = document.createElement('canvas');
      canvas.className = 'thumb-canvas';
      canvas.width = w;
      canvas.height = h;
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;

      const label = document.createElement('span');
      label.className = 'thumb-label';
      label.textContent = String(p);

      item.appendChild(canvas);
      item.appendChild(label);
      item.addEventListener('click', () => jumpToPage(p));
      frag.appendChild(item);
    }
    els.sidebarThumbs.appendChild(frag);

    this.thumbObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const item = entry.target;
        if (item.dataset.rendered === '1') {
          this.thumbObserver?.unobserve(item);
          continue;
        }
        item.dataset.rendered = '1';
        this.thumbObserver?.unobserve(item);
        const p = Number(item.dataset.pageNum);
        const canvas = item.querySelector('canvas');
        if (!canvas || !state.pdfDoc) continue;
        state.pdfDoc.getPage(p).then(async (page) => {
          const vp = page.getViewport({ scale: thumbScale });
          canvas.width = Math.floor(vp.width);
          canvas.height = Math.floor(vp.height);
          canvas.style.width = `${Math.floor(vp.width)}px`;
          canvas.style.height = `${Math.floor(vp.height)}px`;
          const ctx = canvas.getContext('2d');
          await page.render({ canvasContext: ctx, viewport: vp }).promise;
          if (!state.pageViews[p - 1]?.mounted) {
            page.cleanup();
          }
        }).catch(() => {});
      }
    }, { root: els.sidebarThumbs, rootMargin: '250px 0px' });

    for (const child of els.sidebarThumbs.children) {
      this.thumbObserver.observe(child);
    }
  }

  async renderOutline() {
    const { els, state, jumpToPage } = this.opts;
    if (!state.pdfDoc) return;
    els.sidebarOutline.innerHTML = '';
    const outline = await state.pdfDoc.getOutline().catch(() => null);
    if (!outline || outline.length === 0) {
      els.sidebarOutline.innerHTML = '<div class="outline-empty">此 PDF 无目录大纲</div>';
      return;
    }

    const walk = (items, depth = 0) => {
      for (const node of items) {
        const div = document.createElement('div');
        div.className = 'outline-item';
        div.style.paddingLeft = `${8 + depth * 12}px`;
        div.textContent = node.title || '(无标题)';
        div.addEventListener('click', async () => {
          try {
            let dest = node.dest;
            if (typeof dest === 'string') {
              dest = await state.pdfDoc.getDestination(dest);
            }
            if (Array.isArray(dest) && dest[0] !== null && dest[0] !== undefined) {
              if (typeof this.opts.goToDestination === 'function') {
                await this.opts.goToDestination(dest);
              } else {
                const idx = typeof dest[0] === 'number'
                  ? dest[0]
                  : await state.pdfDoc.getPageIndex(dest[0]);
                jumpToPage(idx + 1, { recordHistory: true });
              }
            }
          } catch {
            // ignore
          }
        });
        els.sidebarOutline.appendChild(div);
        if (node.items && node.items.length > 0) {
          walk(node.items, depth + 1);
        }
      }
    };
    walk(outline);
  }

  async renderAnnotations() {
    const { els, state, getSearchCtrl, jumpToPage, pushUndo, redrawPageOverlay } = this.opts;
    if (!els.sidebarAnnots) return;
    const epoch = ++this.annotsEpoch;
    if (!state.pdfDoc) {
      els.sidebarAnnots.innerHTML = '';
      return;
    }

    const searchCtrl = getSearchCtrl();
    const numPages = state.pdfDoc.numPages;
    const perPage = new Map();
    const pushEntry = (pIdx, entry) => {
      if (!perPage.has(pIdx)) perPage.set(pIdx, []);
      perPage.get(pIdx).push(entry);
    };

    for (let pIdx = 0; pIdx < numPages; pIdx += 1) {
      const deletedSet = state.deletedExistingByPage.get(pIdx);
      const list = state.existingAnnotsByPage[pIdx] || [];
      for (const ex of list) {
        if (deletedSet?.has(ex.annotIndex)) continue;
        if (ex.subtype !== 'Highlight' && ex.subtype !== 'FreeText') continue;
        let text = ex.contents || '';
        if (!text && ex.subtype === 'Highlight' && ex.visRect && searchCtrl) {
          try {
            const pv = state.pageViews[pIdx];
            if (pv) {
              const { runs } = await searchCtrl._getPageTextRuns(pv);
              if (epoch !== this.annotsEpoch) return;
              const [vx1, vy1, vx2, vy2] = ex.visRect;
              const matched = runs
                .filter((r) => r.x + r.w >= vx1 - 4 && r.x <= vx2 + 4 && r.y + r.h >= vy1 - 4 && r.y <= vy2 + 4)
                .map((r) => r.str)
                .join(' ')
                .trim();
              if (matched) text = matched;
            }
          } catch {
            // ignore
          }
        }
        pushEntry(pIdx, {
          kind: ex.subtype === 'Highlight' ? 'hl' : 'text',
          saved: true,
          color: ex.colorHex || (ex.subtype === 'Highlight' ? '#ffd500' : '#111827'),
          text: text || (ex.subtype === 'Highlight' ? '已保存的高亮' : '文本框批注'),
          yTop: ex.visRect ? ex.visRect[1] : 0
        });
      }
    }
    if (epoch !== this.annotsEpoch) return;
    els.sidebarAnnots.innerHTML = '';

    for (const h of state.addedHighlights) {
      pushEntry(h.pageIndex, {
        kind: 'hl',
        saved: false,
        id: h.id,
        color: h.color || '#ffd500',
        text: h.text || '划词高亮',
        yTop: h.rects?.[0]?.[1] ?? 0
      });
    }

    for (const t of state.addedTexts) {
      pushEntry(t.pageIndex, {
        kind: 'text',
        saved: false,
        id: t.id,
        color: t.color || '#111827',
        text: t.text || '文本框批注',
        yTop: t.y ?? 0
      });
    }

    if (perPage.size === 0) {
      els.sidebarAnnots.innerHTML = '<div class="outline-empty">暂无划词高亮或文本框笔记</div>';
      return;
    }

    const pageIndices = [...perPage.keys()].sort((a, b) => a - b);
    const frag = document.createDocumentFragment();
    for (const pIdx of pageIndices) {
      const hdr = document.createElement('div');
      hdr.className = 'annot-page-hdr';
      hdr.textContent = `第 ${pIdx + 1} 页`;
      frag.appendChild(hdr);

      const items = perPage.get(pIdx).sort((a, b) => a.yTop - b.yTop);
      for (const item of items) {
        const row = document.createElement('div');
        row.className = 'annot-list-item';

        const main = document.createElement('div');
        main.className = 'annot-item-main';

        const meta = document.createElement('div');
        meta.className = 'annot-item-meta';
        const dot = document.createElement('span');
        dot.className = 'annot-color-bar';
        dot.style.background = item.color;
        const lbl = document.createElement('span');
        lbl.textContent = `${item.kind === 'hl' ? '高亮' : '笔记'} · ${item.saved ? '已保存' : '未保存'}`;
        meta.appendChild(dot);
        meta.appendChild(lbl);

        const body = document.createElement('div');
        body.className = 'annot-item-text';
        body.textContent = item.text;

        main.appendChild(meta);
        main.appendChild(body);
        row.appendChild(main);

        if (!item.saved) {
          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'annot-item-del';
          delBtn.title = '删除这条新增批注';
          delBtn.textContent = '×';
          delBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (item.kind === 'hl') {
              const target = state.addedHighlights.find((x) => x.id === item.id);
              if (!target) return;
              state.addedHighlights = state.addedHighlights.filter((x) => x.id !== item.id);
              pushUndo({ type: 'erase-highlight', item: target });
              redrawPageOverlay(target.pageIndex);
            } else {
              const target = state.addedTexts.find((x) => x.id === item.id);
              if (!target) return;
              state.addedTexts = state.addedTexts.filter((x) => x.id !== item.id);
              pushUndo({ type: 'erase-text', item: target });
              redrawPageOverlay(target.pageIndex);
            }
          });
          row.appendChild(delBtn);
        }

        row.addEventListener('click', () => {
          jumpToPage(pIdx + 1, {
            behavior: 'auto',
            recordHistory: true,
            offsetYCss: item.yTop * state.scale
          });
        });

        frag.appendChild(row);
      }
    }
    els.sidebarAnnots.appendChild(frag);
  }
}
