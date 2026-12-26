import {
  classifySelectionQuery,
  cleanPdfSelectionText,
  extractConciseChineseNote,
  formatExamTags
} from './translator-utils.js';

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function speakEnglish(text) {
  try {
    if (!window.speechSynthesis) return;
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = 'en-US';
    utter.rate = 0.95;
    window.speechSynthesis.speak(utter);
  } catch {
    // ignore
  }
}

function mergeLineRects(rects) {
  if (!rects.length) return [];
  const sorted = rects.slice().sort((a, b) => (Math.abs(a[1] - b[1]) < 2.5 ? a[0] - b[0] : a[1] - b[1]));
  const merged = [sorted[0].slice()];
  for (let i = 1; i < sorted.length; i += 1) {
    const cur = sorted[i];
    const prev = merged[merged.length - 1];
    const prevH = prev[3] - prev[1];
    const curH = cur[3] - cur[1];
    const overlapY = Math.min(prev[3], cur[3]) - Math.max(prev[1], cur[1]);
    const sameLine = overlapY >= Math.min(prevH, curH) * 0.45;
    if (sameLine && cur[0] <= prev[2] + 6 && cur[2] >= prev[0] - 6) {
      prev[0] = Math.min(prev[0], cur[0]);
      prev[1] = Math.min(prev[1], cur[1]);
      prev[2] = Math.max(prev[2], cur[2]);
      prev[3] = Math.max(prev[3], cur[3]);
    } else {
      merged.push(cur.slice());
    }
  }
  return merged;
}

export function extractSelectionHighlightGroups(range, scaleFallback = 1, fallbackText = '') {
  if (!range || range.collapsed) return [];
  const toEl = (node) => (node?.nodeType === 1 ? node : node?.parentElement);
  const rootEl = toEl(range.commonAncestorContainer);
  const byPage = new Map();
  const textByPage = new Map();

  const pushClientRect = (r, cardEl) => {
    if (!r || r.width < 1.5 || r.height < 2 || !cardEl) return;
    const pageIndex = Number(cardEl.dataset.pageNum) - 1;
    if (!Number.isInteger(pageIndex) || pageIndex < 0) return;

    const cardRect = cardEl.getBoundingClientRect();
    const cssScaleX = Number(cardEl.style.getPropertyValue('--scale-factor')) || scaleFallback || 1;
    const x1 = Math.max(0, (r.left - cardRect.left) / cssScaleX);
    const y1 = Math.max(0, (r.top - cardRect.top) / cssScaleX);
    const x2 = Math.max(x1, (r.right - cardRect.left) / cssScaleX);
    const y2 = Math.max(y1, (r.bottom - cardRect.top) / cssScaleX);
    if (x2 - x1 < 0.5 || y2 - y1 < 1) return;
    if (!byPage.has(pageIndex)) byPage.set(pageIndex, []);
    byPage.get(pageIndex).push([x1, y1, x2, y2]);
  };

  if (range.commonAncestorContainer?.nodeType === Node.TEXT_NODE) {
    const cardEl = rootEl?.closest?.('.page-card') || null;
    if (cardEl) {
      const pageIndex = Number(cardEl.dataset.pageNum) - 1;
      for (const r of range.getClientRects()) pushClientRect(r, cardEl);
      const t = range.toString();
      if (t && Number.isInteger(pageIndex) && pageIndex >= 0) {
        textByPage.set(pageIndex, t);
      }
    }
  } else if (rootEl) {
    const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT);
    const tmpRange = document.createRange();
    let node;
    while ((node = walker.nextNode())) {
      if (!node.nodeValue || !node.nodeValue.trim()) continue;
      const el = toEl(node);
      if (!el?.closest?.('.textLayer, .text-layer')) continue;
      if (!range.intersectsNode(node)) continue;
      const cardEl = el.closest('.page-card');
      if (!cardEl) continue;
      const startOff = node === range.startContainer ? range.startOffset : 0;
      const endOff = node === range.endContainer ? range.endOffset : node.nodeValue.length;
      if (endOff <= startOff) continue;
      tmpRange.setStart(node, startOff);
      tmpRange.setEnd(node, endOff);
      for (const r of tmpRange.getClientRects()) pushClientRect(r, cardEl);
      const pIdx = Number(cardEl.dataset.pageNum) - 1;
      if (Number.isInteger(pIdx) && pIdx >= 0) {
        const sub = node.nodeValue.slice(startOff, endOff);
        textByPage.set(pIdx, (textByPage.get(pIdx) || '') + ' ' + sub);
      }
    }
  }

  const out = [];
  for (const [pageIndex, rects] of byPage.entries()) {
    const merged = mergeLineRects(rects);
    if (merged.length) {
      const rawText = byPage.size === 1 && fallbackText
        ? fallbackText
        : cleanPdfSelectionText(textByPage.get(pageIndex) || fallbackText);
      out.push({ pageIndex, rects: merged, text: rawText });
    }
  }
  return out;
}

export class SelectionTranslator {
  /**
   * @param {{
   *   container: HTMLElement,
   *   sendRuntimeMessage: (msg: any) => Promise<any>,
   *   getScale: () => number,
   *   onPinAnnotation: (opts: { pageIndex: number, xPt: number, yPt: number, text: string }) => void,
   *   onHighlightSelection?: (groups: Array<{ pageIndex: number, rects: number[][] }>) => void,
   *   isAutoHighlightMode?: () => boolean
   * }} opts
   */
  constructor(opts) {
    this.container = opts.container;
    this.sendRuntimeMessage = opts.sendRuntimeMessage;
    this.getScale = opts.getScale;
    this.onPinAnnotation = opts.onPinAnnotation;
    this.onHighlightSelection = opts.onHighlightSelection || null;
    this.isAutoHighlightMode = opts.isAutoHighlightMode || (() => false);

    this.autoPopup = false;
    this.lookupSeq = 0;
    this.lastQuery = null;
    this.lastPlacement = null;
    this.lastHighlightGroups = [];
    this.lastConciseNote = '';

    this.triggerGroup = document.createElement('div');
    this.triggerGroup.className = 'trans-trigger-group hidden';

    this.triggerBtn = document.createElement('button');
    this.triggerBtn.className = 'trans-trigger-pill';
    this.triggerBtn.type = 'button';
    this.triggerBtn.title = '查词 / 机翻选区文本';
    this.triggerBtn.textContent = '译';

    this.highlightBtn = document.createElement('button');
    this.highlightBtn.className = 'trans-highlight-pill';
    this.highlightBtn.type = 'button';
    this.highlightBtn.title = '高亮选中文本';
    this.highlightBtn.textContent = '标亮';

    this.triggerGroup.appendChild(this.triggerBtn);
    this.triggerGroup.appendChild(this.highlightBtn);

    this.card = document.createElement('div');
    this.card.className = 'trans-card hidden';

    document.body.appendChild(this.triggerGroup);
    document.body.appendChild(this.card);

    this._bindEvents();
  }

  setAutoPopup(enabled) {
    this.autoPopup = Boolean(enabled);
  }

  hideAll() {
    this.lookupSeq += 1;
    this.triggerGroup.classList.add('hidden');
    this.card.classList.add('hidden');
  }

  _bindEvents() {
    this.triggerGroup.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });

    this.triggerBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (this.lastQuery && this.lastPlacement) {
        this.triggerGroup.classList.add('hidden');
        this._lookupAndShow(this.lastQuery, this.lastPlacement);
      }
    });

    this.highlightBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (this.onHighlightSelection && this.lastHighlightGroups.length > 0) {
        this.onHighlightSelection(this.lastHighlightGroups);
        window.getSelection()?.removeAllRanges();
        this.hideAll();
      }
    });

    this.card.addEventListener('mousedown', (e) => {
      e.stopPropagation();
    });

    document.addEventListener('pointerdown', (e) => {
      if (this.card.contains(e.target) || this.triggerGroup.contains(e.target)) return;
      this.hideAll();
    });

    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') this.hideAll();
    });

    this.container.addEventListener('scroll', () => {
      this.hideAll();
    });

    const handleSelectionEnd = () => {
      // Wait one tick so browser finalizes selection range on mouseup
      setTimeout(() => this._inspectCurrentSelection(), 10);
    };

    window.addEventListener('mouseup', handleSelectionEnd);
    this.container.addEventListener('touchend', handleSelectionEnd);
  }

  _inspectCurrentSelection() {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;

    const range = sel.getRangeAt(0);
    const toEl = (node) => (node?.nodeType === 1 ? node : node?.parentElement);
    const layerEl =
      toEl(range.commonAncestorContainer)?.closest('.textLayer, .text-layer') ||
      toEl(sel.anchorNode)?.closest('.textLayer, .text-layer') ||
      toEl(sel.focusNode)?.closest('.textLayer, .text-layer');
    if (!layerEl) return;

    const cleaned = cleanPdfSelectionText(sel.toString());
    const classified = classifySelectionQuery(cleaned);
    if (classified.mode === 'empty') return;

    const hlGroups = extractSelectionHighlightGroups(range, this.getScale(), cleaned);
    if (this.isAutoHighlightMode() && this.onHighlightSelection && hlGroups.length > 0) {
      this.onHighlightSelection(hlGroups);
      sel.removeAllRanges();
      this.hideAll();
      return;
    }

    const rect = range.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) return;

    const cardEl = layerEl.closest('.page-card');
    const pageIndex = cardEl ? Number(cardEl.dataset.pageNum) - 1 : 0;
    const cardRect = cardEl ? cardEl.getBoundingClientRect() : rect;
    const scale = this.getScale();

    this.lastQuery = classified;
    this.lastHighlightGroups = hlGroups;
    this.lastPlacement = {
      viewportRect: rect,
      pageIndex,
      xPt: Math.max(12, (rect.left - cardRect.left) / scale),
      yPt: Math.max(12, (rect.bottom - cardRect.top + 6) / scale)
    };

    if (this.autoPopup) {
      this.triggerGroup.classList.add('hidden');
      this._lookupAndShow(classified, this.lastPlacement);
    } else {
      this._positionTrigger(rect);
    }
  }

  _positionTrigger(rect) {
    const left = Math.min(window.innerWidth - 96, Math.max(8, rect.right + 4));
    const top = Math.max(54, rect.top - 30);
    this.triggerGroup.style.left = `${left}px`;
    this.triggerGroup.style.top = `${top}px`;
    this.triggerGroup.classList.remove('hidden');
    this.card.classList.add('hidden');
  }

  _positionCard(rect) {
    this.card.classList.remove('hidden');
    const cardW = Math.min(340, window.innerWidth - 24);
    this.card.style.maxWidth = `${cardW}px`;
    const cardH = this.card.offsetHeight || 180;

    const left = Math.max(12, Math.min(window.innerWidth - cardW - 14, rect.left));
    let top = rect.bottom + 8;
    if (top + cardH > window.innerHeight - 16) {
      top = Math.max(54, rect.top - cardH - 8);
    }
    this.card.style.left = `${left}px`;
    this.card.style.top = `${top}px`;
  }

  async _lookupAndShow(classified, placement) {
    const seq = ++this.lookupSeq;
    this.lastConciseNote = '';
    this.card.innerHTML = `
      <div class="trans-head">
        <span class="trans-title">${escapeHtml(classified.query.slice(0, 48))}${classified.query.length > 48 ? '...' : ''}</span>
        <span class="trans-badge">${classified.mode === 'word' ? 'ECDICT 词典' : '传统机翻'}</span>
      </div>
      <div class="trans-loading">正在查询...</div>
    `;
    this._positionCard(placement.viewportRect);

    try {
      if (classified.mode === 'word') {
        const dictRes = await this.sendRuntimeMessage({
          type: 'DICT_LOOKUP',
          word: classified.query
        }).catch(() => null);
        if (seq !== this.lookupSeq) return;

        if (dictRes?.ok && dictRes.found && dictRes.entry) {
          this._renderEcdictCard(dictRes, placement);
          return;
        }

        // Fallback to online NMT + phonetic if ecdict.db missing or ultra-rare word
        const onlineRes = await this.sendRuntimeMessage({
          type: 'TRANSLATE_TEXT',
          text: classified.query,
          targetLang: 'zh-CN',
          wantPhonetic: true
        });
        if (seq !== this.lookupSeq) return;
        if (!onlineRes?.ok) {
          throw new Error(onlineRes?.error || '查询失败');
        }
        const missingDbHint =
          !dictRes || dictRes.ok === false
            ? '本地宿主未连接，已自动切换在线翻译兜底'
            : dictRes.dbReady === false
              ? '离线词库未下载（运行 setup_ecdict.ps1 启用 77万词条），已自动切换在线兜底'
              : '离线词库未收录该生僻词，已自动切换在线兜底';
        this._renderOnlineFallbackWordCard(classified.query, onlineRes, missingDbHint, placement);
        return;
      }

      // Sentence / paragraph -> traditional NMT
      const nmtRes = await this.sendRuntimeMessage({
        type: 'TRANSLATE_TEXT',
        text: classified.query,
        targetLang: 'zh-CN',
        wantPhonetic: false
      });
      if (seq !== this.lookupSeq) return;
      if (!nmtRes?.ok) {
        throw new Error(nmtRes?.error || '机翻请求失败');
      }
      this._renderSentenceCard(classified.query, nmtRes, placement);
    } catch (err) {
      if (seq !== this.lookupSeq) return;
      const rawMsg = err?.message || String(err);
      const friendlyMsg = /failed to fetch|abort|network|timeout/i.test(rawMsg)
        ? '当前网络不可用或翻译服务超时，请检查网络连接后重试'
        : rawMsg;
      this.card.innerHTML = `
        <div class="trans-head">
          <span class="trans-title">查询失败</span>
          <button class="trans-close" title="关闭">✕</button>
        </div>
        <div class="trans-err">${escapeHtml(friendlyMsg)}</div>
      `;
      this.card.querySelector('.trans-close')?.addEventListener('click', () => this.hideAll());
      this._positionCard(placement.viewportRect);
    }
  }

  _renderEcdictCard(res, placement) {
    const { entry, lemma, matchedVia } = res;
    const tags = formatExamTags(entry.tag);
    const stars = entry.collins > 0 ? '★'.repeat(Math.min(5, entry.collins)) : '';
    const transLines = (entry.translation || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const defLines = (entry.definition || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(0, 3);

    this.lastConciseNote = extractConciseChineseNote(entry, entry.word);

    this.card.innerHTML = `
      <div class="trans-head">
        <div class="trans-word-row">
          <span class="trans-word">${escapeHtml(entry.word)}</span>
          ${entry.phonetic ? `<span class="trans-phonetic">/${escapeHtml(entry.phonetic)}/</span>` : ''}
          <button class="trans-speak-btn" title="发音朗读">🔊</button>
        </div>
        <span class="trans-badge trans-badge-offline">离线 ECDICT</span>
      </div>
      ${
        stars || tags.length > 0 || entry.oxford
          ? `<div class="trans-meta-row">
              ${stars ? `<span class="trans-stars" title="柯林斯星级">${stars}</span>` : ''}
              ${entry.oxford ? `<span class="trans-tag">牛津3000</span>` : ''}
              ${tags.map((t) => `<span class="trans-tag">${escapeHtml(t)}</span>`).join('')}
            </div>`
          : ''
      }
      <div class="trans-body">
        ${transLines.map((l) => `<div class="trans-zh-line">${escapeHtml(l)}</div>`).join('')}
        ${
          defLines.length > 0
            ? `<div class="trans-en-block">${defLines.map((d) => `<div>• ${escapeHtml(d)}</div>`).join('')}</div>`
            : ''
        }
        ${
          lemma
            ? `<div class="trans-lemma">原形关联：<strong>${escapeHtml(lemma.word)}</strong> ${
                lemma.translation ? `— ${escapeHtml(lemma.translation.split(/\r?\n/)[0])}` : ''
              }</div>`
            : matchedVia && matchedVia.startsWith('stem:')
              ? `<div class="trans-lemma">已自动词形还原匹配</div>`
              : ''
        }
      </div>
      ${this._buildFooterHtml()}
    `;

    this.card.querySelector('.trans-speak-btn')?.addEventListener('click', () => {
      speakEnglish(entry.word);
    });
    this._wireFooterButtons(this.lastConciseNote, placement);
    this._positionCard(placement.viewportRect);
  }

  _renderOnlineFallbackWordCard(query, res, hintText, placement) {
    const phonetic = res.onlineDict?.phonetic || '';
    const dictTerms = res.dictTerms || [];
    const meanings = res.onlineDict?.meanings || [];
    this.lastConciseNote = `${query}${phonetic ? ` [${phonetic}]` : ''}: ${res.translated}`;

    this.card.innerHTML = `
      <div class="trans-head">
        <div class="trans-word-row">
          <span class="trans-word">${escapeHtml(query)}</span>
          ${phonetic ? `<span class="trans-phonetic">${escapeHtml(phonetic)}</span>` : ''}
          <button class="trans-speak-btn" title="发音朗读">🔊</button>
        </div>
        <span class="trans-badge">${escapeHtml(res.provider)}</span>
      </div>
      <div class="trans-body">
        <div class="trans-zh-line">${escapeHtml(res.translated)}</div>
        ${dictTerms.map((d) => `<div class="trans-zh-sub">${escapeHtml(d)}</div>`).join('')}
        ${
          meanings.length > 0
            ? `<div class="trans-en-block">${meanings
                .map((m) => `<div><em>${escapeHtml(m.pos)}</em> ${escapeHtml(m.def)}</div>`)
                .join('')}</div>`
            : ''
        }
        <div class="trans-hint">${escapeHtml(hintText)}</div>
      </div>
      ${this._buildFooterHtml()}
    `;

    this.card.querySelector('.trans-speak-btn')?.addEventListener('click', () => {
      speakEnglish(query);
    });
    this._wireFooterButtons(res.translated, placement);
    this._positionCard(placement.viewportRect);
  }

  _renderSentenceCard(query, res, placement) {
    this.lastConciseNote = res.translated;
    const targetLabel = (res.targetLang || 'zh-CN').toLowerCase().startsWith('en') ? 'English' : '中文';
    const truncNote = res.truncated ? '<div class="trans-hint">文本超过 500 字，已按前 500 字进行回退翻译</div>' : '';
    this.card.innerHTML = `
      <div class="trans-head">
        <span class="trans-title">句子翻译 (${escapeHtml(res.sourceLang || 'auto')} → ${targetLabel})</span>
        <span class="trans-badge">${escapeHtml(res.provider)} · 非AI</span>
      </div>
      <div class="trans-body">
        ${truncNote}
        <div class="trans-sentence-zh">${escapeHtml(res.translated)}</div>
        <div class="trans-sentence-src">${escapeHtml(query)}</div>
      </div>
      ${this._buildFooterHtml()}
    `;
    this._wireFooterButtons(res.translated, placement);
    this._positionCard(placement.viewportRect);
  }

  _buildFooterHtml() {
    const canHl = Boolean(this.onHighlightSelection && this.lastHighlightGroups.length > 0);
    return `
      <div class="trans-footer">
        ${canHl ? '<button class="trans-action-btn" data-act="highlight">标亮</button>' : ''}
        <button class="trans-action-btn" data-act="copy">复制</button>
        <button class="trans-action-btn trans-action-primary" data-act="pin">📌 贴为批注</button>
      </div>
    `;
  }

  _wireFooterButtons(copyText, placement) {
    const hlBtn = this.card.querySelector('[data-act="highlight"]');
    const copyBtn = this.card.querySelector('[data-act="copy"]');
    const pinBtn = this.card.querySelector('[data-act="pin"]');

    hlBtn?.addEventListener('click', () => {
      if (this.onHighlightSelection && this.lastHighlightGroups.length > 0) {
        this.onHighlightSelection(this.lastHighlightGroups);
        window.getSelection()?.removeAllRanges();
        this.hideAll();
      }
    });

    copyBtn?.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(copyText);
        copyBtn.textContent = '已复制 ✓';
        setTimeout(() => { copyBtn.textContent = '复制'; }, 1200);
      } catch {
        copyBtn.textContent = '复制失败';
        setTimeout(() => { copyBtn.textContent = '复制'; }, 1500);
      }
    });

    pinBtn?.addEventListener('click', () => {
      this.onPinAnnotation({
        pageIndex: placement.pageIndex,
        xPt: placement.xPt,
        yPt: placement.yPt,
        text: this.lastConciseNote || copyText
      });
      this.hideAll();
    });
  }
}
