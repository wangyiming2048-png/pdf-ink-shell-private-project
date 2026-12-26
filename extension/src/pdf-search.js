// Cross-page PDF text search controller styled after embedpdf/embed-pdf-viewer ui/search-panel.tsx (FindBar)
import * as pdfjsLib from 'pdfjs-dist';

export class PdfSearchController {
  /**
   * @param {{
   *   findBar: HTMLElement,
   *   input: HTMLInputElement,
   *   clearBtn: HTMLElement,
   *   counterEl: HTMLElement,
   *   prevBtn: HTMLButtonElement,
   *   nextBtn: HTMLButtonElement,
   *   optionsBtn: HTMLButtonElement,
   *   optionsPanel: HTMLElement,
   *   matchCaseInput: HTMLInputElement,
   *   wholeWordInput: HTMLInputElement,
   *   closeBtn: HTMLElement,
   *   getPageViews: () => Array<any>,
   *   getScale: () => number
   * }} opts
   */
  constructor(opts) {
    this.els = opts;
    this.matches = [];
    this.hitsByPage = new Map();
    this.textCache = new WeakMap();
    this.activeIdx = -1;
    this.searchEpoch = 0;
    this.debounceTimer = null;
    this._bindEvents();
  }

  _bindEvents() {
    const {
      input,
      clearBtn,
      prevBtn,
      nextBtn,
      optionsBtn,
      optionsPanel,
      matchCaseInput,
      wholeWordInput,
      closeBtn
    } = this.els;

    input.addEventListener('input', () => {
      clearBtn.classList.toggle('hidden', !input.value);
      clearTimeout(this.debounceTimer);
      this.debounceTimer = setTimeout(() => this.runSearch(), 180);
    });

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        if (this.matches.length === 0 && input.value) {
          this.runSearch();
        } else if (e.shiftKey) {
          this.prevHit();
        } else {
          this.nextHit();
        }
      } else if (e.key === 'Escape') {
        e.preventDefault();
        this.close();
      }
    });

    clearBtn.addEventListener('click', () => {
      input.value = '';
      clearBtn.classList.add('hidden');
      this.clearHighlights();
      this._updateCounter();
      input.focus();
    });

    prevBtn.addEventListener('click', () => this.prevHit());
    nextBtn.addEventListener('click', () => this.nextHit());

    optionsBtn.addEventListener('click', () => {
      const open = optionsPanel.classList.toggle('hidden');
      optionsBtn.classList.toggle('active', !open);
      optionsBtn.setAttribute('aria-expanded', String(!open));
    });

    matchCaseInput.addEventListener('change', () => this.runSearch());
    wholeWordInput.addEventListener('change', () => this.runSearch());
    closeBtn.addEventListener('click', () => this.close());
  }

  open() {
    const mainBar = document.getElementById('main-bar');
    const annotateBar = document.getElementById('annotate-bar');
    const readonlyBanner = document.getElementById('readonly-banner');
    let topPx = 8;
    if (mainBar) topPx += mainBar.getBoundingClientRect().height;
    if (annotateBar && !annotateBar.classList.contains('hidden')) {
      topPx += annotateBar.getBoundingClientRect().height;
    }
    if (readonlyBanner && !readonlyBanner.classList.contains('hidden')) {
      topPx += readonlyBanner.getBoundingClientRect().height;
    }
    this.els.findBar.style.top = `${Math.round(topPx)}px`;
    this.els.findBar.classList.remove('hidden');
    this.els.input.focus();
    this.els.input.select();
    if (this.els.input.value && this.matches.length === 0) {
      this.runSearch();
    }
  }

  close() {
    clearTimeout(this.debounceTimer);
    this.debounceTimer = null;
    this.els.findBar.classList.add('hidden');
    this.clearHighlights();
    this.els.counterEl.textContent = '';
  }

  toggle() {
    if (this.els.findBar.classList.contains('hidden')) this.open();
    else this.close();
  }

  clearHighlights() {
    this.searchEpoch += 1;
    this.matches = [];
    this.hitsByPage.clear();
    this.activeIdx = -1;
    for (const pv of this.els.getPageViews()) {
      if (pv.searchLayer) pv.searchLayer.innerHTML = '';
    }
  }

  async _getPageTextRuns(pv) {
    const cached = this.textCache.get(pv.page);
    if (cached) return cached;
    const tc = await pv.page.getTextContent();
    const vpTransform = pv.baseViewport.transform;
    const runs = [];
    let fullText = '';
    for (const item of tc.items) {
      if (!item.str) continue;
      const m = pdfjsLib.Util.transform(vpTransform, item.transform);
      const rawH = item.height > 0 ? item.height : Math.hypot(m[2], m[3]) || Math.hypot(m[0], m[1]) || 12;
      const rawW = item.width || 0;
      const x1 = m[4];
      const y1 = m[5];
      // Transform the text box corners using the text baseline direction so /Rotate 90/180/270 align cleanly
      const lenM01 = Math.hypot(m[0], m[1]);
      const ux = lenM01 > 1e-6 ? m[0] / lenM01 : 1;
      const uy = lenM01 > 1e-6 ? m[1] / lenM01 : 0;
      const vx = -uy;
      const vy = ux;
      const p1x = x1 - vx * rawH * 0.85;
      const p1y = y1 - vy * rawH * 0.85;
      const p2x = p1x + ux * rawW;
      const p2y = p1y + uy * rawW;
      const p3x = p2x + vx * rawH;
      const p3y = p2y + vy * rawH;
      const p4x = p1x + vx * rawH;
      const p4y = p1y + vy * rawH;
      const x = Math.min(p1x, p2x, p3x, p4x);
      const y = Math.min(p1y, p2y, p3y, p4y);
      const w = Math.max(1, Math.max(p1x, p2x, p3x, p4x) - x);
      const h = Math.max(1, Math.max(p1y, p2y, p3y, p4y) - y);
      if (runs.length > 0) {
        const prev = runs[runs.length - 1];
        const lineJump = Math.abs(y - prev.y) > Math.max(4, prev.h * 0.5);
        const gap = x - (prev.x + prev.w);
        if (lineJump || gap > Math.max(1.5, h * 0.14)) {
          fullText += ' ';
        }
      }
      const startOffset = fullText.length;
      fullText += item.str;
      runs.push({
        str: item.str,
        x,
        y,
        w,
        h,
        startOffset,
        endOffset: fullText.length
      });
    }
    const payload = { runs, fullText };
    this.textCache.set(pv.page, payload);
    return payload;
  }

  renderHitsForPage(pv) {
    if (!pv?.searchLayer) return;
    pv.searchLayer.innerHTML = '';
    const hits = this.hitsByPage.get(pv.pageIndex);
    if (!hits || hits.length === 0) return;
    const scale = this.els.getScale();
    const frag = document.createDocumentFragment();
    for (const hit of hits) {
      const box = document.createElement('div');
      box.className = 'search-hit';
      if (hit.matchIdx === this.activeIdx) box.classList.add('active');
      box.dataset.matchIdx = String(hit.matchIdx);
      box.style.left = `${hit.x * scale}px`;
      box.style.top = `${hit.y * scale}px`;
      box.style.width = `${hit.w * scale}px`;
      box.style.height = `${hit.h * scale}px`;
      frag.appendChild(box);
    }
    pv.searchLayer.appendChild(frag);
  }

  renderAllMountedHits() {
    for (const pv of this.els.getPageViews()) {
      if (pv.mounted) this.renderHitsForPage(pv);
    }
  }

  async runSearch({ preserveScroll = false } = {}) {
    const query = this.els.input.value;
    this.clearHighlights();
    const epoch = this.searchEpoch;
    if (!query) {
      this._updateCounter();
      return;
    }

    const matchCase = this.els.matchCaseInput.checked;
    const wholeWord = this.els.wholeWordInput.checked;
    const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = wholeWord ? `(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])` : escaped;
    const regex = new RegExp(pattern, matchCase ? 'gu' : 'giu');

    const pageViews = this.els.getPageViews();
    for (const pv of pageViews) {
      if (epoch !== this.searchEpoch) return;
      const { runs, fullText } = await this._getPageTextRuns(pv);
      if (epoch !== this.searchEpoch) return;

      const pageHits = [];
      regex.lastIndex = 0;
      let m;
      while ((m = regex.exec(fullText)) !== null) {
        if (m[0].length === 0) {
          regex.lastIndex += 1;
          continue;
        }
        const mStart = m.index;
        const mEnd = mStart + m[0].length;
        const matchIdx = this.matches.length;
        let firstHitForMatch = null;
        for (const run of runs) {
          if (run.endOffset <= mStart) continue;
          if (run.startOffset >= mEnd) break;
          const overlapStart = Math.max(0, mStart - run.startOffset);
          const overlapEnd = Math.min(run.str.length, mEnd - run.startOffset);
          if (overlapEnd <= overlapStart) continue;
          const len = Math.max(1, run.str.length);
          const x = run.x + run.w * (overlapStart / len);
          const w = Math.max(4, run.w * ((overlapEnd - overlapStart) / len));
          const hit = { matchIdx, pageView: pv, x, y: run.y, w, h: run.h };
          pageHits.push(hit);
          if (!firstHitForMatch) firstHitForMatch = hit;
        }
        if (firstHitForMatch) {
          this.matches.push(firstHitForMatch);
        }
      }
      if (pageHits.length > 0) {
        this.hitsByPage.set(pv.pageIndex, pageHits);
        if (pv.mounted) this.renderHitsForPage(pv);
      }
    }

    if (epoch !== this.searchEpoch) return;
    if (this.matches.length > 0) {
      if (preserveScroll) {
        this.activeIdx = 0;
        this._updateCounter();
      } else {
        this.goToHit(0);
      }
    } else {
      this._updateCounter();
    }
  }

  refreshIfOpen() {
    if (!this.els.findBar.classList.contains('hidden') && this.els.input.value) {
      this.renderAllMountedHits();
    }
  }

  goToHit(index) {
    if (this.matches.length === 0) return;
    const prev = this.matches[this.activeIdx];
    if (prev && prev.pageView.searchLayer) {
      prev.pageView.searchLayer.querySelectorAll(`.search-hit[data-match-idx="${this.activeIdx}"]`).forEach((el) => {
        el.classList.remove('active');
      });
    }

    const total = this.matches.length;
    this.activeIdx = ((index % total) + total) % total;
    const next = this.matches[this.activeIdx];
    if (next.pageView.mounted) {
      const nextEls = next.pageView.searchLayer?.querySelectorAll(`.search-hit[data-match-idx="${this.activeIdx}"]`);
      if (nextEls && nextEls.length > 0) {
        nextEls.forEach((el) => el.classList.add('active'));
        nextEls[0].scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
      } else {
        next.pageView.card.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
      }
    } else {
      next.pageView.card.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
    }
    this._updateCounter();
  }

  nextHit() {
    this.goToHit(this.activeIdx + 1);
  }

  prevHit() {
    this.goToHit(this.activeIdx - 1);
  }

  _updateCounter() {
    const query = this.els.input.value;
    const total = this.matches.length;
    this.els.prevBtn.disabled = total === 0;
    this.els.nextBtn.disabled = total === 0;
    if (!query) {
      this.els.counterEl.textContent = '';
    } else if (total === 0) {
      this.els.counterEl.textContent = '0 结果';
    } else {
      this.els.counterEl.textContent = `${this.activeIdx + 1} / ${total}`;
    }
  }
}
