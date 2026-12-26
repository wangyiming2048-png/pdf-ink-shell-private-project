import * as pdfjsLib from 'pdfjs-dist';
import { AnnotationLayerBuilder, TextLayerBuilder } from 'pdfjs-dist/web/pdf_viewer.mjs';
import { listExistingAnnotations } from './pdf-serializer.js';
import {
  fetchLocalPdfBytes,
  sendRuntimeMessage
} from './transport.js';
import {
  createEuroFilter,
  refitStroke,
  snappedToPoints,
  snapStrokeIfShape,
  stepEuroFilter
} from './ink-smooth.js';
import { askTrail, trailFrom } from './brainotes-ink.js';
import { curveBetween, lengthOf, mapPressure } from './brainotes-stroke.js';
import { PdfSearchController } from './pdf-search.js';
import { initEmbedPdfTooltips, initShortcutsSheet } from './embedpdf-ui.js';
import { SelectionTranslator } from './selection-translator.js';
import { createInkRenderer, getClampedDpr, renderTextToPng } from './ink-renderer.js';
import { LassoToolController } from './lasso-tool.js';
import { SidebarController } from './sidebar-panels.js';
import { createPersistenceController } from './pdf-persistence.js';
import { TouchZoomController } from './touch-zoom.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = './pdf.worker.min.mjs';

if (window.location.protocol === 'https:' && 'serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

const MIN_SCALE = 0.5;
const MAX_SCALE = 3.5;
const DEFAULT_SCALE = 1.25;
const ZOOM_STEP = 0.25;
const MAX_MOUNTED_PAGES = 8;
const MAX_CONCURRENT_RENDERS = 2;

const PREFS_STORAGE_KEY = 'pdf_ink_bridge_prefs_v1';
const PEN_SIZE_PRESETS = [0.8, 1.5, 2.5, 4.0];
const HL_SIZE_PRESETS = [8, 12, 16, 22];
const DEFAULT_PEN_SLOTS = [
  { tool: 'pen', color: '#000000', size: 1.5, penType: 'fountain' },
  { tool: 'pen', color: '#e44234', size: 2.0, penType: 'fountain' },
  { tool: 'pen', color: '#4a90e2', size: 1.5, penType: 'ballpoint' },
  { tool: 'highlighter', color: '#ffd500', size: 12, penType: 'highlighter' }
];

const state = {
  fileUrl: '',
  pdfBytes: null,
  pdfDoc: null,
  scale: 1.25,
  mode: 'annotate', // 'view' | 'annotate'
  tool: 'pen',      // 'select' | 'pen' | 'highlighter' | 'text' | 'eraser'
  penColor: '#000000',
  hlColor: '#ffd500',
  penSize: 1.5,
  hlSize: 12,
  color: '#000000',
  size: 1.5,
  penType: 'fountain', // 'fountain' | 'ballpoint'
  taper: true,
  pressureSensitivity: 0.5, // 0.25 | 0.5 | 0.85
  shapeSnap: true,
  hlStraighten: true,
  penOnly: true,
  partialErase: false,
  altSelecting: false,
  activeSlot: 0,
  penSlots: DEFAULT_PEN_SLOTS.map((s) => ({ ...s })),
  autoTransPop: false,
  sidebarOpen: false,
  sidebarTab: 'thumbs',
  thumbsRendered: false,
  nativeHostReady: false,
  ecdictReady: false,
  targetReadOnly: false,
  readonlyPromptDismissed: false,
  pendingSaveAfterUnlock: false,
  saving: false,
  dirty: false,

  existingAnnotsByPage: [],
  deletedExistingByPage: new Map(),
  addedStrokes: [],
  addedTexts: [],
  addedHighlights: [],
  undoStack: [],
  redoStack: [],
  navHistoryStack: [],
  pageViews: []
};

function loadUserPrefs() {
  try {
    const raw = localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return;
    const saved = JSON.parse(raw);
    if (!saved || typeof saved !== 'object') return;
    if (typeof saved.penColor === 'string') state.penColor = saved.penColor;
    if (typeof saved.hlColor === 'string') state.hlColor = saved.hlColor;
    if (typeof saved.penSize === 'number' && saved.penSize >= 0.5 && saved.penSize <= 12) state.penSize = saved.penSize;
    else if (typeof saved.penSize === 'number' && saved.penSize > 12) state.penSize = 12;
    if (typeof saved.hlSize === 'number' && saved.hlSize >= 4 && saved.hlSize <= 28) state.hlSize = saved.hlSize;
    if (saved.penType === 'fountain' || saved.penType === 'ballpoint') {
      state.penType = saved.penType;
      state.taper = saved.penType === 'fountain';
    }
    if (typeof saved.pressureSensitivity === 'number' && saved.pressureSensitivity >= 0.1 && saved.pressureSensitivity <= 1.0) {
      state.pressureSensitivity = saved.pressureSensitivity;
    }
    if (typeof saved.shapeSnap === 'boolean') state.shapeSnap = saved.shapeSnap;
    if (typeof saved.hlStraighten === 'boolean') state.hlStraighten = saved.hlStraighten;
    if (typeof saved.autoTransPop === 'boolean') state.autoTransPop = saved.autoTransPop;
    if (Array.isArray(saved.penSlots) && saved.penSlots.length === 4) {
      state.penSlots = saved.penSlots.map((s, idx) => ({
        ...DEFAULT_PEN_SLOTS[idx],
        ...(s && typeof s === 'object' ? s : {})
      }));
    }
    if (typeof saved.activeSlot === 'number' && saved.activeSlot >= 0 && saved.activeSlot < 4) {
      state.activeSlot = saved.activeSlot;
      const activeSlotObj = state.penSlots[state.activeSlot];
      if (activeSlotObj && (activeSlotObj.tool === 'pen' || activeSlotObj.tool === 'highlighter')) {
        state.tool = activeSlotObj.tool;
        if (activeSlotObj.tool === 'highlighter') {
          state.hlColor = activeSlotObj.color;
          state.hlSize = activeSlotObj.size;
        } else {
          state.penColor = activeSlotObj.color;
          state.penSize = Math.min(12, Math.max(0.5, activeSlotObj.size));
          if (activeSlotObj.penType === 'ballpoint' || activeSlotObj.penType === 'fountain') {
            state.penType = activeSlotObj.penType;
            state.taper = activeSlotObj.penType === 'fountain';
          }
        }
      }
    }
    state.color = state.tool === 'highlighter' ? state.hlColor : state.penColor;
    state.size = state.tool === 'highlighter' ? state.hlSize : state.penSize;
  } catch {
    // ignore storage errors
  }
}

function saveUserPrefs() {
  try {
    localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify({
      penColor: state.penColor,
      hlColor: state.hlColor,
      penSize: state.penSize,
      hlSize: state.hlSize,
      penType: state.penType,
      pressureSensitivity: state.pressureSensitivity,
      shapeSnap: state.shapeSnap,
      hlStraighten: state.hlStraighten,
      autoTransPop: state.autoTransPop,
      activeSlot: state.activeSlot,
      penSlots: state.penSlots
    }));
  } catch {
    // ignore storage errors
  }
}

const PAGE_GAP_PX = 16;
let zoomEpoch = 0;
let zoomRenderTimer = null;
let committedScale = DEFAULT_SCALE;
let zoomPreviewActive = false;
let previewBaseScale = DEFAULT_SCALE;
let previewMaxBaseW = 0;
let previewSumBaseH = 0;
const previewBaseLefts = new Map();
const previewBaseTops = new Map();

const mountedPages = new Set();
let pageObserver = null;
let lruClock = 0;
let activeRenderCount = 0;

const els = {
  mainBar: document.getElementById('main-bar'),
  annotateBar: document.getElementById('annotate-bar'),
  leftSidebar: document.getElementById('left-sidebar'),
  sidebarThumbs: document.getElementById('sidebar-thumbs'),
  sidebarOutline: document.getElementById('sidebar-outline'),
  sidebarAnnots: document.getElementById('sidebar-annots'),
  sbTabThumbs: document.getElementById('sb-tab-thumbs'),
  sbTabOutline: document.getElementById('sb-tab-outline'),
  sbTabAnnots: document.getElementById('sb-tab-annots'),
  btnSidebar: document.getElementById('btn-sidebar'),
  btnTheme: document.getElementById('btn-theme'),
  btnTransMode: document.getElementById('btn-trans-mode'),
  ecdictPill: document.getElementById('ecdict-pill'),
  saveDot: document.getElementById('save-dot'),
  docName: document.getElementById('doc-name'),
  modeView: document.getElementById('mode-view'),
  modeAnnotate: document.getElementById('mode-annotate'),
  zoomSizer: document.getElementById('zoom-sizer'),
  pagesWrapper: document.getElementById('pages-wrapper'),
  viewerContainer: document.getElementById('viewer-container'),
  btnSave: document.getElementById('btn-save'),
  btnDownloadCopy: document.getElementById('btn-download-copy'),
  btnNativeView: document.getElementById('btn-native-view'),
  btnUndo: document.getElementById('btn-undo'),
  btnRedo: document.getElementById('btn-redo'),
  btnZoomIn: document.getElementById('btn-zoom-in'),
  btnZoomOut: document.getElementById('btn-zoom-out'),
  btnFitWidth: document.getElementById('btn-fit-width'),
  zoomLabel: document.getElementById('zoom-label'),
  pageInput: document.getElementById('page-input'),
  pageTotal: document.getElementById('page-total'),
  inputSourceBadge: document.getElementById('input-source-badge'),
  strokeSize: document.getElementById('stroke-size'),
  strokeSizeLabel: document.getElementById('stroke-size-label'),
  strokeSizeVal: document.getElementById('stroke-size-val'),
  strokeSizeBadge: document.getElementById('stroke-size-badge'),
  styleColorDot: document.getElementById('style-color-dot'),
  popoverSizeSec: document.getElementById('popover-size-sec'),
  popoverPenSec: document.getElementById('popover-pen-sec'),
  popoverOptsSec: document.getElementById('popover-opts-sec'),
  sizePresetDots: document.getElementById('size-preset-dots'),
  penTypeGroup: document.getElementById('pen-type-group'),
  pressureSensGroup: document.getElementById('pressure-sens-group'),
  snapToggle: document.getElementById('snap-toggle'),
  hlStraightenToggle: document.getElementById('hl-straighten-toggle'),
  btnPenOnly: document.getElementById('btn-pen-only'),
  partialEraseToggle: document.getElementById('partial-erase-toggle'),
  swatches: document.getElementById('color-swatches'),
  quickPresets: document.getElementById('quick-presets'),
  btnStylePopover: document.getElementById('btn-style-popover'),
  stylePopover: document.getElementById('style-popover'),
  styleAnchor: document.getElementById('style-anchor'),
  btnPrevPage: document.getElementById('btn-prev-page'),
  btnNextPage: document.getElementById('btn-next-page'),
  btnNavBack: document.getElementById('btn-nav-back'),
  navBackPage: document.getElementById('nav-back-page'),
  btnSearch: document.getElementById('btn-search'),
  btnShortcuts: document.getElementById('btn-shortcuts'),
  findBar: document.getElementById('find-bar'),
  searchInput: document.getElementById('search-input'),
  searchClear: document.getElementById('search-clear'),
  searchCounter: document.getElementById('search-counter'),
  searchPrev: document.getElementById('search-prev'),
  searchNext: document.getElementById('search-next'),
  searchOptionsBtn: document.getElementById('search-options-btn'),
  searchOptions: document.getElementById('search-options'),
  searchCase: document.getElementById('search-case'),
  searchWord: document.getElementById('search-word'),
  searchClose: document.getElementById('search-close'),
  shortcutsDialog: document.getElementById('shortcuts-dialog'),
  shortcutsClose: document.getElementById('shortcuts-close'),
  readonlyBanner: document.getElementById('readonly-banner'),
  readonlyBannerMsg: document.getElementById('readonly-banner-msg'),
  btnUnlockReadonly: document.getElementById('btn-unlock-readonly'),
  btnDismissReadonly: document.getElementById('btn-dismiss-readonly')
};

let searchCtrl = null;
let shortcutsCtrl = null;
let inkRenderer = null;
let lassoCtrl = null;
let sidebarCtrl = null;
let persistenceCtrl = null;
let touchZoomCtrl = null;

const redrawDryInk = (pageIndex) => inkRenderer?.redrawDryInk(pageIndex);
const redrawPageOverlay = (pageIndex, liveStroke = null) => inkRenderer?.redrawPageOverlay(pageIndex, liveStroke);
const clearLassoSelection = () => lassoCtrl?.clear();

function uid() {
  return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function setSaveState(dotClass, pillText, pillTone = '') {
  const dotColor = dotClass === 'dot-ok'
    ? 'bg-emerald-500'
    : dotClass === 'dot-warn'
      ? 'bg-amber-500'
      : dotClass === 'dot-err'
        ? 'bg-red-500'
        : 'bg-fg-muted';
  els.saveDot.className = `h-2 w-2 shrink-0 rounded-full ${dotColor}`;
  if (pillText !== null) {
    els.saveDot.title = pillText;
    els.ecdictPill.textContent = pillText;
    const toneClass = pillTone === 'ok'
      ? 'text-emerald-600 dark:text-emerald-400 border-emerald-500/35'
      : pillTone === 'warn'
        ? 'text-amber-600 dark:text-amber-400 border-amber-500/35'
        : pillTone === 'err'
          ? 'text-red-600 dark:text-red-400 border-red-500/35'
          : 'text-fg-muted border-border';
    els.ecdictPill.className = `inline-flex max-w-[140px] sm:max-w-[200px] xl:max-w-none truncate shrink-0 items-center rounded-full border bg-app px-2 sm:px-2.5 py-0.5 text-[11px] whitespace-nowrap ${toneClass}`;
  }
}

function applyTheme(dark) {
  document.documentElement.classList.toggle('dark', dark);
  try {
    localStorage.setItem('pdfink_theme', dark ? 'dark' : 'light');
  } catch {
    // ignore
  }
}

function initTheme() {
  let saved = null;
  try {
    saved = localStorage.getItem('pdfink_theme');
  } catch {
    // ignore
  }
  const prefersDark = window.matchMedia?.('(prefers-color-scheme: dark)').matches;
  applyTheme(saved ? saved === 'dark' : prefersDark);
}

function markDirty({ refreshAnnots = false } = {}) {
  state.dirty = true;
  setSaveState('dot-warn', '未保存 (Ctrl+S)', 'warn');
  if (state.targetReadOnly && !state.readonlyPromptDismissed) {
    persistenceCtrl?.showReadOnlyBanner({ forSave: false });
  }
  if (refreshAnnots) {
    sidebarCtrl?.refreshAnnotationsIfOpen();
  }
}

function pushUndo(action) {
  state.undoStack.push(action);
  state.redoStack = [];
  const affectsAnnotList =
    action?.type === 'add-text' ||
    action?.type === 'erase-text' ||
    action?.type === 'add-highlight' ||
    action?.type === 'erase-highlight' ||
    action?.type === 'erase-existing' ||
    action?.type === 'delete-lasso' ||
    action?.type === 'move-lasso';
  markDirty({ refreshAnnots: affectsAnnotList });
}

function syncDirtyAfterUndo() {
  if (state.undoStack.length === 0) {
    state.dirty = false;
    if (state.nativeHostReady) {
      const label = state.ecdictReady ? '写盘 + ECDICT 就绪' : '写盘就绪 (未装 ECDICT)';
      setSaveState('dot-ok', label, state.ecdictReady ? 'ok' : 'warn');
    } else {
      setSaveState('dot-err', '未注册写盘宿主', 'err');
    }
    sidebarCtrl?.refreshAnnotationsIfOpen();
    return;
  }
  markDirty();
}

function undo() {
  const action = state.undoStack.pop();
  if (!action) return;
  clearLassoSelection();
  if (action.type === 'add-stroke') {
    state.addedStrokes = state.addedStrokes.filter((s) => s.id !== action.stroke.id);
    redrawPageOverlay(action.stroke.pageIndex);
  } else if (action.type === 'add-text') {
    state.addedTexts = state.addedTexts.filter((t) => t.id !== action.item.id);
    redrawPageOverlay(action.item.pageIndex);
  } else if (action.type === 'add-highlight') {
    const rmIds = new Set(action.items.map((h) => h.id));
    state.addedHighlights = state.addedHighlights.filter((h) => !rmIds.has(h.id));
    for (const h of action.items) redrawPageOverlay(h.pageIndex);
  } else if (action.type === 'erase-stroke') {
    state.addedStrokes.push(action.stroke);
    redrawPageOverlay(action.stroke.pageIndex);
  } else if (action.type === 'cut-stroke') {
    const addedIds = new Set(action.added.map((s) => s.id));
    state.addedStrokes = state.addedStrokes.filter((s) => !addedIds.has(s.id));
    state.addedStrokes.push(action.removed);
    redrawPageOverlay(action.pageIndex);
  } else if (action.type === 'cut-stroke-batch') {
    for (let i = action.entries.length - 1; i >= 0; i -= 1) {
      const sub = action.entries[i];
      const addedIds = new Set(sub.added.map((s) => s.id));
      state.addedStrokes = state.addedStrokes.filter((s) => !addedIds.has(s.id));
      state.addedStrokes.push(sub.removed);
    }
    redrawPageOverlay(action.pageIndex);
  } else if (action.type === 'erase-text') {
    state.addedTexts.push(action.item);
    redrawPageOverlay(action.item.pageIndex);
  } else if (action.type === 'erase-highlight') {
    state.addedHighlights.push(action.item);
    redrawPageOverlay(action.item.pageIndex);
  } else if (action.type === 'erase-existing') {
    const set = state.deletedExistingByPage.get(action.pageIndex);
    if (set) set.delete(action.annotIndex);
    redrawPageOverlay(action.pageIndex);
  } else if (action.type === 'move-lasso') {
    lassoCtrl?.applyDelta(action.strokeIds, action.textIds, -action.dx, -action.dy);
    redrawPageOverlay(action.pageIndex);
  } else if (action.type === 'delete-lasso') {
    state.addedStrokes.push(...action.strokes);
    state.addedTexts.push(...action.texts);
    redrawPageOverlay(action.pageIndex);
  } else if (action.type === 'recolor-lasso') {
    for (const s of state.addedStrokes) {
      if (Object.prototype.hasOwnProperty.call(action.prevStrokeColors, s.id)) {
        s.color = action.prevStrokeColors[s.id];
      }
    }
    redrawPageOverlay(action.pageIndex);
  }
  state.redoStack.push(action);
  syncDirtyAfterUndo();
}

function redo() {
  const action = state.redoStack.pop();
  if (!action) return;
  clearLassoSelection();
  if (action.type === 'add-stroke') {
    state.addedStrokes.push(action.stroke);
    redrawPageOverlay(action.stroke.pageIndex);
  } else if (action.type === 'add-text') {
    state.addedTexts.push(action.item);
    redrawPageOverlay(action.item.pageIndex);
  } else if (action.type === 'add-highlight') {
    state.addedHighlights.push(...action.items);
    for (const h of action.items) redrawPageOverlay(h.pageIndex);
  } else if (action.type === 'erase-stroke') {
    state.addedStrokes = state.addedStrokes.filter((s) => s.id !== action.stroke.id);
    redrawPageOverlay(action.stroke.pageIndex);
  } else if (action.type === 'cut-stroke') {
    state.addedStrokes = state.addedStrokes.filter((s) => s.id !== action.removed.id);
    state.addedStrokes.push(...action.added);
    redrawPageOverlay(action.pageIndex);
  } else if (action.type === 'cut-stroke-batch') {
    for (const sub of action.entries) {
      state.addedStrokes = state.addedStrokes.filter((s) => s.id !== sub.removed.id);
      state.addedStrokes.push(...sub.added);
    }
    redrawPageOverlay(action.pageIndex);
  } else if (action.type === 'erase-text') {
    state.addedTexts = state.addedTexts.filter((t) => t.id !== action.item.id);
    redrawPageOverlay(action.item.pageIndex);
  } else if (action.type === 'erase-highlight') {
    state.addedHighlights = state.addedHighlights.filter((h) => h.id !== action.item.id);
    redrawPageOverlay(action.item.pageIndex);
  } else if (action.type === 'erase-existing') {
    if (!state.deletedExistingByPage.has(action.pageIndex)) {
      state.deletedExistingByPage.set(action.pageIndex, new Set());
    }
    state.deletedExistingByPage.get(action.pageIndex).add(action.annotIndex);
    redrawPageOverlay(action.pageIndex);
  } else if (action.type === 'move-lasso') {
    lassoCtrl?.applyDelta(action.strokeIds, action.textIds, action.dx, action.dy);
    redrawPageOverlay(action.pageIndex);
  } else if (action.type === 'delete-lasso') {
    const sIds = new Set(action.strokes.map((s) => s.id));
    const tIds = new Set(action.texts.map((t) => t.id));
    state.addedStrokes = state.addedStrokes.filter((s) => !sIds.has(s.id));
    state.addedTexts = state.addedTexts.filter((t) => !tIds.has(t.id));
    redrawPageOverlay(action.pageIndex);
  } else if (action.type === 'recolor-lasso') {
    const sIds = new Set(Object.keys(action.prevStrokeColors));
    for (const s of state.addedStrokes) {
      if (sIds.has(s.id)) s.color = action.nextColor;
    }
    redrawPageOverlay(action.pageIndex);
  }
  state.undoStack.push(action);
  const affectsAnnotList =
    action.type === 'add-text' ||
    action.type === 'erase-text' ||
    action.type === 'add-highlight' ||
    action.type === 'erase-highlight' ||
    action.type === 'erase-existing' ||
    action.type === 'delete-lasso' ||
    action.type === 'move-lasso';
  markDirty({ refreshAnnots: affectsAnnotList });
}

function syncPageModeClasses(pv) {
  const isTextSelectTool = state.tool === 'select' || state.tool === 'text-highlight';
  const penSplit = state.penOnly;
  const passToText = isTextSelectTool || penSplit || state.altSelecting;
  const lockTouchForPen = !isTextSelectTool && (penSplit || state.altSelecting);
  if (pv.inkCanvas) {
    pv.inkCanvas.classList.toggle('passthrough', passToText);
    pv.inkCanvas.classList.toggle('pen-only-touch', penSplit);
  }
  if (pv.textLayer) {
    pv.textLayer.classList.toggle('selectable', passToText);
    pv.textLayer.classList.toggle('annotate-pen-pass', lockTouchForPen);
  }
}

function updateInteractionModes() {
  const isTextSelectTool = state.tool === 'select' || state.tool === 'text-highlight';
  const penSplit = state.penOnly;
  const passToText = isTextSelectTool || penSplit || state.altSelecting;
  const lockTouchForPen = !isTextSelectTool && (penSplit || state.altSelecting);
  els.pagesWrapper.classList.toggle('mode-passthrough', passToText);
  els.pagesWrapper.classList.toggle('mode-text-highlight', state.tool === 'text-highlight');
  els.pagesWrapper.classList.toggle('mode-pen-only', penSplit);
  els.pagesWrapper.classList.toggle('mode-annotate-pen-pass', lockTouchForPen);
  for (const pv of mountedPages) {
    syncPageModeClasses(pv);
  }
}

function syncSizeControls() {
  const isTextHl = state.tool === 'text-highlight';
  const isHl = state.tool === 'highlighter';
  const presets = isHl ? HL_SIZE_PRESETS : PEN_SIZE_PRESETS;
  const curSize = isHl ? state.hlSize : state.penSize;
  state.size = curSize;

  if (els.popoverSizeSec) els.popoverSizeSec.classList.toggle('hidden', isTextHl);
  if (els.popoverPenSec) els.popoverPenSec.classList.toggle('hidden', isTextHl);
  if (els.popoverOptsSec) els.popoverOptsSec.classList.toggle('hidden', isTextHl);

  if (els.styleColorDot) {
    els.styleColorDot.classList.toggle('hidden', !isTextHl);
    els.styleColorDot.style.background = state.hlColor;
  }

  if (els.strokeSizeLabel) {
    els.strokeSizeLabel.textContent = isHl ? '荧光笔粗细' : '笔迹粗细';
  }
  if (els.strokeSize) {
    els.strokeSize.min = isHl ? '4' : '0.5';
    els.strokeSize.max = isHl ? '28' : '12';
    els.strokeSize.step = isHl ? '0.5' : '0.1';
    els.strokeSize.value = String(curSize);
  }
  const formatted = Number.isInteger(curSize) ? String(curSize) : curSize.toFixed(1);
  if (els.strokeSizeVal) els.strokeSizeVal.textContent = `${formatted} pt`;
  if (els.strokeSizeBadge) els.strokeSizeBadge.textContent = isTextHl ? '高亮' : formatted;

  if (els.sizePresetDots) {
    const dotPx = [4, 7, 10, 14];
    els.sizePresetDots.querySelectorAll('.size-dot-btn').forEach((btn, idx) => {
      const val = presets[idx];
      if (val === undefined) return;
      btn.dataset.size = String(val);
      const isActive = Math.abs(curSize - val) < 0.06;
      btn.classList.toggle('border-accent', isActive);
      btn.classList.toggle('bg-hover', isActive);
      btn.classList.toggle('text-accent', isActive);
      const dot = btn.querySelector('.size-dot');
      if (dot) {
        const d = dotPx[idx] || 8;
        dot.style.width = `${d}px`;
        dot.style.height = `${d}px`;
      }
      const lbl = btn.querySelector('.size-dot-label');
      if (lbl) lbl.textContent = String(val);
    });
  }
}

function syncPenStyleControls() {
  if (els.penTypeGroup) {
    els.penTypeGroup.querySelectorAll('.pen-type-btn').forEach((btn) => {
      const active = btn.dataset.penType === state.penType;
      btn.classList.toggle('bg-surface', active);
      btn.classList.toggle('text-fg', active);
      btn.classList.toggle('shadow-xs', active);
      btn.classList.toggle('text-fg-muted', !active);
    });
  }
  if (els.pressureSensGroup) {
    els.pressureSensGroup.querySelectorAll('.sens-btn').forEach((btn) => {
      const active = Math.abs(Number(btn.dataset.sens) - state.pressureSensitivity) < 0.05;
      btn.classList.toggle('bg-surface', active);
      btn.classList.toggle('text-fg', active);
      btn.classList.toggle('shadow-xs', active);
      btn.classList.toggle('text-fg-muted', !active);
    });
  }
}

function renderSlotChips() {
  document.querySelectorAll('.preset-chip[data-slot]').forEach((c) => {
    const idx = Number(c.dataset.slot);
    const slot = state.penSlots[idx];
    if (!slot) return;
    c.style.background = slot.color;
    const typeLabel = slot.tool === 'highlighter'
      ? '荧光笔'
      : (slot.penType === 'ballpoint' ? '圆珠笔' : '钢笔');
    c.dataset.tip = `笔槽 ${idx + 1}：${typeLabel} ${slot.size}pt`;
    const isActive = idx === state.activeSlot;
    c.classList.toggle('outline-accent', isActive);
    c.classList.toggle('outline', isActive);
    c.classList.toggle('outline-2', isActive);
    c.classList.toggle('outline-offset-2', isActive);
  });
}

function syncActiveSlotFromCurrent() {
  if (state.activeSlot < 0 || state.activeSlot >= state.penSlots.length) return;
  if (state.tool !== 'pen' && state.tool !== 'highlighter') return;
  state.penSlots[state.activeSlot] = {
    tool: state.tool,
    color: state.color,
    size: state.size,
    penType: state.tool === 'highlighter' ? 'highlighter' : state.penType
  };
  renderSlotChips();
}

function setMode(mode) {
  state.mode = mode;
  els.modeView.classList.toggle('active', mode === 'view');
  els.modeAnnotate.classList.toggle('active', mode === 'annotate');
  els.annotateBar.classList.toggle('hidden', mode === 'view');
  if (mode === 'view') {
    setTool('select', false);
  } else if (state.tool === 'select') {
    setTool('pen', false);
  }
}

let activeStrokeCancel = null;

function setTool(tool, syncMode = true, { fromSlot = false } = {}) {
  if (typeof activeStrokeCancel === 'function') {
    activeStrokeCancel();
  }
  if (state.tool === 'lasso' && tool !== 'lasso') {
    clearLassoSelection();
  }
  state.tool = tool;
  if (syncMode && tool !== 'select' && state.mode === 'view') {
    state.mode = 'annotate';
    els.modeView.classList.remove('active');
    els.modeAnnotate.classList.add('active');
    els.annotateBar.classList.remove('hidden');
  }
  document.querySelectorAll('.tool-btn[data-tool]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tool === tool);
  });
  if (tool === 'highlighter' || tool === 'text-highlight') {
    state.color = state.hlColor;
    state.size = state.hlSize;
  } else if (tool === 'pen' || tool === 'text') {
    state.color = state.penColor;
    state.size = state.penSize;
  }
  setColor(state.color, { persist: false, syncSlot: false });
  syncSizeControls();
  if (!fromSlot && (tool === 'pen' || tool === 'highlighter')) {
    const matchingIdx = state.penSlots.findIndex((s) => s.tool === tool && s.color.toLowerCase() === state.color.toLowerCase());
    state.activeSlot = matchingIdx;
    renderSlotChips();
  }
  updateInteractionModes();
}

function setColor(hex, { persist = true, syncSlot = true } = {}) {
  state.color = hex;
  if (state.tool === 'highlighter' || state.tool === 'text-highlight') state.hlColor = hex;
  else state.penColor = hex;
  if (els.styleColorDot && state.tool === 'text-highlight') {
    els.styleColorDot.style.background = hex;
  }
  document.querySelectorAll('.swatch').forEach((sw) => {
    const isActive = sw.dataset.color.toLowerCase() === hex.toLowerCase();
    sw.classList.toggle('outline-accent', isActive);
    sw.classList.toggle('outline', isActive);
    sw.classList.toggle('outline-2', isActive);
    sw.classList.toggle('outline-offset-2', isActive);
  });
  if (syncSlot) syncActiveSlotFromCurrent();
  if (persist) saveUserPrefs();
}

function setSize(nextSize, { persist = true, syncSlot = true } = {}) {
  const val = Number(nextSize);
  if (!Number.isFinite(val)) return;
  if (state.tool === 'highlighter') state.hlSize = val;
  else state.penSize = val;
  state.size = val;
  syncSizeControls();
  if (syncSlot) syncActiveSlotFromCurrent();
  if (persist) saveUserPrefs();
}

function setPenType(nextType, { persist = true, syncSlot = true } = {}) {
  state.penType = nextType === 'ballpoint' ? 'ballpoint' : 'fountain';
  state.taper = state.penType === 'fountain';
  syncPenStyleControls();
  if (syncSlot) syncActiveSlotFromCurrent();
  if (persist) saveUserPrefs();
}

function setPressureSensitivity(val, { persist = true } = {}) {
  const num = Number(val);
  if (!Number.isFinite(num)) return;
  state.pressureSensitivity = Math.max(0.15, Math.min(1.0, num));
  syncPenStyleControls();
  if (persist) saveUserPrefs();
}

function applySlot(slotIdx) {
  const slot = state.penSlots[slotIdx];
  if (!slot) return;
  state.activeSlot = slotIdx;
  if (slot.tool === 'highlighter') {
    state.hlColor = slot.color;
    state.hlSize = slot.size;
  } else {
    state.penColor = slot.color;
    state.penSize = slot.size;
    if (slot.penType === 'ballpoint' || slot.penType === 'fountain') {
      state.penType = slot.penType;
      state.taper = slot.penType === 'fountain';
    }
  }
  setTool(slot.tool, true, { fromSlot: true });
  syncPenStyleControls();
  renderSlotChips();
  saveUserPrefs();
}

function addTextHighlights(groups, colorHex = state.hlColor) {
  if (!Array.isArray(groups) || groups.length === 0) return;
  const created = [];
  for (const g of groups) {
    if (!Number.isInteger(g.pageIndex) || !Array.isArray(g.rects) || g.rects.length === 0) continue;
    const item = {
      id: uid(),
      pageIndex: g.pageIndex,
      color: colorHex || '#ffd500',
      opacity: 0.35,
      text: g.text || '',
      rects: g.rects
    };
    state.addedHighlights.push(item);
    created.push(item);
  }
  if (created.length > 0) {
    pushUndo({ type: 'add-highlight', items: created });
    for (const item of created) {
      redrawPageOverlay(item.pageIndex);
    }
  }
}

function addFreeTextAnnotation(pageIndex, ptX, ptY, text, fontSizePt = 12, colorHex = '#111827') {
  const { widthPt, heightPt, pngBytes, img } = renderTextToPng(text, fontSizePt, colorHex);
  const item = {
    id: uid(),
    pageIndex,
    x: ptX,
    y: ptY,
    width: widthPt,
    height: heightPt,
    text,
    fontSize: fontSizePt,
    color: colorHex,
    pngBytes,
    img
  };
  state.addedTexts.push(item);
  pushUndo({ type: 'add-text', item });
  redrawPageOverlay(pageIndex);
}

function openFloatingTextBox(pageIndex, ptX, ptY) {
  const pv = state.pageViews[pageIndex];
  if (!pv) return;

  const existing = pv.card.querySelector('.floating-text-input');
  if (existing) existing.blur();

  const fontSizePt = Math.max(12, Math.round(state.penSize * 6));
  const ta = document.createElement('textarea');
  ta.className = 'floating-text-input';
  ta.placeholder = '输入批注（Ctrl+Enter 确认，Esc 取消）';
  ta.dataset.ptX = String(ptX);
  ta.dataset.ptY = String(ptY);
  ta.dataset.fontSizePt = String(fontSizePt);
  ta.style.left = `${ptX * committedScale}px`;
  ta.style.top = `${ptY * committedScale}px`;
  ta.style.fontSize = `${fontSizePt * committedScale}px`;
  ta.style.color = state.color;

  let committed = false;
  const commit = () => {
    if (committed) return;
    committed = true;
    const text = ta.value.trim();
    ta.remove();
    if (!text) return;
    addFreeTextAnnotation(pageIndex, ptX, ptY, text, fontSizePt, state.color);
  };

  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      committed = true;
      ta.remove();
    } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      commit();
    }
  });
  ta.addEventListener('blur', commit);

  pv.card.appendChild(ta);
  ta.focus();
}

// Pen pipeline constants ported from swimmingbrain/brainotes (MIT) tools/pen.ts
const KEY_GAP = 0.2;
const REFIT_MOVE = 0.35;
const SPARSE = 1.5;
const CURVE_STEP = 0.75;
const LIFT_SAMPLES = 4;
const LIFT_RUN = 6;
const BOUNCE_TIME = 80;
const BOUNCE_REACH = 6;

function mirrorPt(p, q) {
  return [p[0] * 2 - q[0], p[1] * 2 - q[1], p[2]];
}

function isPenEraserButton(e) {
  return e.pointerType === 'pen' && (e.button === 5 || e.button === 2 || Boolean(e.buttons & 32) || Boolean(e.buttons & 2));
}

function attachInkHandlers(pageIndex, card) {
  let activePointerId = null;
  let activeKind = 'mouse';
  let tempEraser = false;
  let rawSeen = false;
  let liveStroke = null;
  let euroFilter = null;
  let dwellTimer = null;
  let lastDwellAnchor = null;
  let snappedObj = null;
  let snapAnchorX = 0;
  let snapAnchorY = 0;
  let snapOrigEndX = 0;
  let snapOrigEndY = 0;
  let downRect = null;

  let keys = [];
  let curvePts = [];
  let tipPt = null;
  let keyX = 0;
  let keyY = 0;
  let lastX = 0;
  let lastY = 0;
  let lastTime = 0;
  let dirX = 0;
  let dirY = 0;
  let lastErasePt = null;
  let lift = null;
  let liftX = 0;
  let liftY = 0;
  let liftTime = -Infinity;
  let downTime = 0;
  let bounce = false;
  let pressure = 0.5;
  let pressureKnown = true;

  const clearDwell = () => {
    if (dwellTimer) {
      clearTimeout(dwellTimer);
      dwellTimer = null;
    }
  };

  let downScrollLeft = 0;
  let downScrollTop = 0;
  let eraseCutBatch = null;

  const toPdfPt = (e) => {
    const pv = state.pageViews[pageIndex];
    const vc = els.viewerContainer;
    if (
      !downRect ||
      Math.abs(vc.scrollLeft - downScrollLeft) > 0.5 ||
      Math.abs(vc.scrollTop - downScrollTop) > 0.5
    ) {
      downRect = card.getBoundingClientRect();
      downScrollLeft = vc.scrollLeft;
      downScrollTop = vc.scrollTop;
    }
    const rect = downRect;
    const baseW = pv?.baseWidth || rect.width / state.scale;
    const baseH = pv?.baseHeight || rect.height / state.scale;
    return [
      ((e.clientX - rect.left) / Math.max(1, rect.width)) * baseW,
      ((e.clientY - rect.top) / Math.max(1, rect.height)) * baseH,
      typeof e.pressure === 'number' ? e.pressure : 0.5
    ];
  };

  const shouldIgnorePointer = (e) => {
    if (state.tool === 'select' || state.tool === 'text-highlight') return true;
    if (e.pointerType === 'pen') return false;
    if (e.altKey || state.altSelecting) return true;
    if (state.penOnly) return true;
    return false;
  };

  const addKey = (key) => {
    keys.push(key);
    const n = keys.length - 1;
    if (n < 2) return;
    const before = n >= 3 ? keys[n - 3] : mirrorPt(keys[n - 2], keys[n - 1]);
    const step = CURVE_STEP / state.scale;
    const sparse = SPARSE / state.scale;
    curveBetween(before, keys[n - 2], keys[n - 1], key, step, curvePts, sparse);
    curvePts.push(keys[n - 1]);
  };

  const buildLivePoints = () => {
    const out = curvePts.slice();
    const n = keys.length - 1;
    if (n >= 0) {
      const key = keys[n];
      const tip = tipPt && (tipPt[0] !== key[0] || tipPt[1] !== key[1]) ? tipPt : null;
      const step = CURVE_STEP / state.scale;
      const sparse = SPARSE / state.scale;
      if (n >= 1) {
        const before = n >= 2 ? keys[n - 2] : mirrorPt(keys[n - 1], key);
        curveBetween(before, keys[n - 1], key, tip ?? mirrorPt(key, keys[n - 1]), step, out, sparse);
        out.push(key);
      }
      if (tip) {
        const before = n >= 1 ? keys[n - 1] : mirrorPt(key, tip);
        curveBetween(before, key, tip, mirrorPt(tip, key), step, out, sparse);
        out.push(tip);
      }
    }
    return out;
  };

  const scheduleDwellSnap = (pt) => {
    if (!state.shapeSnap || snappedObj || !liveStroke || state.tool === 'eraser') return;
    if (lastDwellAnchor && Math.hypot(pt[0] - lastDwellAnchor[0], pt[1] - lastDwellAnchor[1]) < 3) {
      return;
    }
    lastDwellAnchor = pt;
    clearDwell();
    dwellTimer = setTimeout(() => {
      if (!liveStroke || snappedObj) return;
      const pts = buildLivePoints();
      const res = snapStrokeIfShape(pts, 28 / state.scale);
      if (res) {
        snappedObj = res.snapped;
        const end = pts[pts.length - 1] || pt;
        snapAnchorX = end[0];
        snapAnchorY = end[1];
        snapOrigEndX = snappedObj.x2;
        snapOrigEndY = snappedObj.y2;
        liveStroke.points = res.points;
        liveStroke.taper = false;
        redrawPageOverlay(pageIndex, liveStroke);
      }
    }, 350);
  };

  const dropLift = () => {
    const l = lift;
    lift = null;
    if (!l || l.count > LIFT_SAMPLES || l.run > LIFT_RUN) return false;
    // Never truncate very short quick strokes down to a dot if there isn't a real body before the lift
    if (l.keys < 3 || lengthOf(keys.slice(0, l.keys)) <= state.size) return false;
    keys.length = l.keys;
    curvePts.length = l.pts;
    tipPt = l.tip;
    return true;
  };

  const liftCounts = (rawPt) => {
    const dx = rawPt[0] - lastX;
    const dy = rawPt[1] - lastY;
    const d = Math.hypot(dx, dy);
    if (d === 0 || d > state.size) return false;
    return dx * dirX + dy * dirY > d * 0.5;
  };

  const processMoveSample = (ev) => {
    const rawPt = toPdfPt(ev);
    const t = ev.timeStamp || performance.now();

    if (state.tool === 'eraser' || tempEraser) {
      const prev = lastErasePt || rawPt;
      inkRenderer?.eraseAtSegment(pageIndex, prev[0], prev[1], rawPt[0], rawPt[1], eraseCutBatch);
      lastErasePt = rawPt;
      return;
    }

    if (state.tool === 'lasso') {
      lassoCtrl?.onPointerMove(pageIndex, rawPt);
      return;
    }

    if (!liveStroke || !euroFilter) return;

    if (snappedObj) {
      // Allow live endpoint adjustment for snapped line / arrow (brainotes tools/pen.ts)
      if (snappedObj.kind === 'line' || snappedObj.kind === 'arrow') {
        snappedObj = {
          ...snappedObj,
          x2: snapOrigEndX + (rawPt[0] - snapAnchorX),
          y2: snapOrigEndY + (rawPt[1] - snapAnchorY)
        };
        liveStroke.points = snappedToPoints(snappedObj);
        redrawPageOverlay(pageIndex, liveStroke);
      }
      return;
    }

    if (activeKind === 'pen') {
      if (rawPt[2] > 0) {
        lift = null;
        const p = mapPressure(rawPt[2], state.pressureSensitivity);
        if (!pressureKnown) {
          pressureKnown = true;
          if (liveStroke) liveStroke.hasHardwarePressure = true;
          pressure = p;
          for (const k of keys) k[2] = p;
          for (const c of curvePts) c[2] = p;
        } else {
          pressure = pressure + (p - pressure) * 0.5;
        }
      } else if (pressureKnown) {
        if (!lift) lift = { keys: keys.length, pts: curvePts.length, tip: tipPt, count: 0, run: 0 };
        lift.count += 1;
        lift.run += Math.hypot(rawPt[0] - lastX, rawPt[1] - lastY);
      }
    } else {
      const dist = Math.hypot(rawPt[0] - lastX, rawPt[1] - lastY);
      const speed = dist / Math.max(4, t - lastTime);
      const target = 0.62 - 0.25 * Math.min(1, speed / 2.5);
      pressure += (target - pressure) * 0.25;
    }

    const [sx, sy] = stepEuroFilter(euroFilter, rawPt[0], rawPt[1], t);
    tipPt = [rawPt[0], rawPt[1], pressure];
    if (Math.hypot(sx - keyX, sy - keyY) >= KEY_GAP / state.scale) {
      addKey([sx, sy, pressure]);
      keyX = sx;
      keyY = sy;
    }
    const step = Math.hypot(rawPt[0] - lastX, rawPt[1] - lastY);
    if (step >= 0.25) {
      dirX = (rawPt[0] - lastX) / step;
      dirY = (rawPt[1] - lastY) / step;
    }
    lastX = rawPt[0];
    lastY = rawPt[1];
    lastTime = t;
    scheduleDwellSnap([sx, sy]);
  };

  card.addEventListener('contextmenu', (e) => {
    if (e.pointerType === 'pen') e.preventDefault();
  });

  touchZoomCtrl?.addCanceler(() => {
    downRect = null;
    if (activeKind === 'touch' && activePointerId !== null) {
      clearDwell();
      try { card.releasePointerCapture(activePointerId); } catch { /* ignore */ }
      activePointerId = null;
      lastErasePt = null;
      tempEraser = false;
      lassoCtrl?.cancelTouchDrawing();
      if (liveStroke) {
        liveStroke = null;
        redrawPageOverlay(pageIndex);
      }
    }
  });

  card.addEventListener('pointerdown', (e) => {
    if (e.target instanceof Element && e.target.closest('.floating-text-input, .lasso-action-bar')) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (e.pointerType === 'touch' && touchZoomCtrl?.isPinchingOrMultiTouch()) return;

    if (e.pointerType === 'touch' && state.tool !== 'select' && state.penOnly) {
      return;
    }

    // Allow placing text boxes with mouse or pen even when penOnly is active
    if (state.tool === 'text' && !isPenEraserButton(e) && (e.pointerType === 'pen' || e.pointerType === 'mouse' || !state.penOnly)) {
      downRect = card.getBoundingClientRect();
      const rawPt = toPdfPt(e);
      e.preventDefault();
      downRect = null;
      openFloatingTextBox(pageIndex, rawPt[0], rawPt[1]);
      return;
    }

    if (shouldIgnorePointer(e)) return;

    downRect = card.getBoundingClientRect();
    downScrollLeft = els.viewerContainer.scrollLeft;
    downScrollTop = els.viewerContainer.scrollTop;
    els.inputSourceBadge.textContent =
      e.pointerType === 'pen' ? (state.penOnly ? 'pen · 仅笔' : 'pen') : (e.pointerType || 'mouse');
    const rawPt = toPdfPt(e);

    e.preventDefault();
    activePointerId = e.pointerId;
    activeKind = e.pointerType || 'mouse';
    rawSeen = false;
    tempEraser = isPenEraserButton(e);
    activeStrokeCancel = () => {
      if (!liveStroke && activePointerId === null) return;
      clearDwell();
      if (activePointerId !== null) {
        try { card.releasePointerCapture(activePointerId); } catch { /* ignore */ }
      }
      activePointerId = null;
      lastErasePt = null;
      eraseCutBatch = null;
      tempEraser = false;
      downRect = null;
      if (liveStroke) {
        liveStroke = null;
        redrawPageOverlay(pageIndex);
      }
      activeStrokeCancel = null;
    };
    try {
      card.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }

    const pv = state.pageViews[pageIndex];
    if (activeKind === 'pen' && !tempEraser && state.tool !== 'eraser' && state.tool !== 'highlighter' && state.tool !== 'lasso' && pv?.mounted) {
      const liveCanvas = inkRenderer?.ensureLiveInkCanvas(pv);
      if (liveCanvas) {
        askTrail(liveCanvas);
        trailFrom(e, state.color, Math.max(1, state.size * state.scale));
      }
    }

    if (state.tool === 'eraser' || tempEraser) {
      lastErasePt = rawPt;
      eraseCutBatch = state.partialErase ? [] : null;
      inkRenderer?.eraseAtSegment(pageIndex, rawPt[0], rawPt[1], rawPt[0], rawPt[1], eraseCutBatch);
      return;
    }

    if (state.tool === 'lasso') {
      lassoCtrl?.onPointerDown(pageIndex, rawPt);
      return;
    }

    const t = e.timeStamp || performance.now();
    downTime = t;
    bounce = activeKind === 'pen' && t - liftTime < BOUNCE_TIME && Math.hypot(rawPt[0] - liftX, rawPt[1] - liftY) < BOUNCE_REACH;
    pressureKnown = activeKind === 'pen' && rawPt[2] > 0;
    pressure = activeKind === 'pen'
      ? mapPressure(rawPt[2] > 0 ? rawPt[2] : 0.5, state.pressureSensitivity)
      : 0.5;

    euroFilter = createEuroFilter(2.5, 0.1);
    const [sx, sy] = stepEuroFilter(euroFilter, rawPt[0], rawPt[1], t);
    snappedObj = null;
    lastDwellAnchor = null;
    lift = null;
    keys = [[sx, sy, pressure]];
    curvePts = [[sx, sy, pressure]];
    tipPt = null;
    keyX = sx;
    keyY = sy;
    lastX = rawPt[0];
    lastY = rawPt[1];
    lastTime = t;
    dirX = 0;
    dirY = 0;

    const isHighlighter = state.tool === 'highlighter';
    liveStroke = {
      id: uid(),
      pageIndex,
      kind: isHighlighter ? 'highlighter' : 'pen',
      penType: isHighlighter ? 'highlighter' : state.penType,
      color: state.color,
      size: state.size,
      opacity: isHighlighter ? 0.35 : 1.0,
      taper: isHighlighter ? false : state.taper,
      hasHardwarePressure: activeKind === 'pen' && pressureKnown,
      pressureMapped: true,
      points: [[sx, sy, pressure]]
    };
    redrawPageOverlay(pageIndex, liveStroke);
  });

  if ('onpointerrawupdate' in window) {
    card.addEventListener('pointerrawupdate', (e) => {
      if (activePointerId !== e.pointerId) return;
      rawSeen = true;
      const events = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [e];
      for (const ev of events) processMoveSample(ev);
    });
  }

  card.addEventListener('pointermove', (e) => {
    if (e.pointerType === 'touch' && (touchZoomCtrl?.isPinchingOrMultiTouch() || touchZoomCtrl?.isTouchGestureActive())) {
      return;
    }
    if (activePointerId !== e.pointerId) return;
    e.preventDefault();

    if (state.tool === 'eraser' || tempEraser) {
      if (!rawSeen) {
        const events = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [e];
        for (const ev of events) processMoveSample(ev);
      }
      return;
    }

    if (state.tool === 'lasso') {
      if (!rawSeen) {
        const events = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [e];
        for (const ev of events) processMoveSample(ev);
      }
      return;
    }

    if (activeKind === 'pen' && !snappedObj && state.tool !== 'highlighter') {
      trailFrom(e, state.color, Math.max(1, state.size * state.scale));
    }

    if (!rawSeen) {
      const events = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [e];
      for (const ev of events) processMoveSample(ev);
    }

    if (liveStroke && !snappedObj) {
      liveStroke.points = buildLivePoints();
      inkRenderer?.scheduleLiveInkDraw(pageIndex, liveStroke);
    }
  });

  const endPointer = (e) => {
    if (activePointerId !== e.pointerId) return;
    clearDwell();
    activePointerId = null;
    lastErasePt = null;
    const wasTempEraser = tempEraser;
    tempEraser = false;

    try {
      card.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }

    if (wasTempEraser || state.tool === 'eraser') {
      if (eraseCutBatch && eraseCutBatch.length > 0) {
        pushUndo({ type: 'cut-stroke-batch', pageIndex, entries: eraseCutBatch });
      }
      eraseCutBatch = null;
      activeStrokeCancel = null;
      downRect = null;
      return;
    }

    if (state.tool === 'lasso') {
      activeStrokeCancel = null;
      downRect = null;
      lassoCtrl?.onPointerUp(pageIndex);
      return;
    }

    if (liveStroke) {
      const lifted = dropLift();
      if (!snappedObj && !lifted && e.type === 'pointerup') {
        const endRaw = toPdfPt(e);
        if (liftCounts(endRaw)) processMoveSample(e);
      }
      const time = e.timeStamp || lastTime;
      const finalPts = snappedObj ? liveStroke.points : buildLivePoints();

      if (bounce && time - downTime < BOUNCE_TIME && lengthOf(finalPts) < 0.8 && !snappedObj) {
        liveStroke = null;
        liftTime = time;
        downRect = null;
        redrawPageOverlay(pageIndex);
        return;
      }

      if (finalPts.length > 0) {
        let committedPts = snappedObj ? finalPts : refitStroke(finalPts, 1.6 / state.scale, REFIT_MOVE / state.scale);
        if (liveStroke.kind === 'highlighter' && state.hlStraighten && !snappedObj && committedPts.length >= 2) {
          const p0 = committedPts[0];
          const p1 = committedPts[committedPts.length - 1];
          const dx = Math.abs(p1[0] - p0[0]);
          const dy = Math.abs(p1[1] - p0[1]);
          let minY = Infinity;
          let maxY = -Infinity;
          let sumY = 0;
          for (const pt of committedPts) {
            if (pt[1] < minY) minY = pt[1];
            if (pt[1] > maxY) maxY = pt[1];
            sumY += pt[1];
          }
          if (dx >= 14 && dy / dx < 0.28 && (maxY - minY) < Math.max(14, liveStroke.size * 1.4)) {
            const avgY = sumY / committedPts.length;
            committedPts = [[p0[0], avgY, 0.5], [p1[0], avgY, 0.5]];
          }
        }
        liveStroke.points = committedPts;
        state.addedStrokes.push(liveStroke);
        pushUndo({ type: 'add-stroke', stroke: liveStroke });
      }
      liveStroke = null;
      activeStrokeCancel = null;
      liftX = lastX;
      liftY = lastY;
      liftTime = time;
      downRect = null;
      redrawPageOverlay(pageIndex);
    } else {
      activeStrokeCancel = null;
      downRect = null;
    }
  };

  card.addEventListener('pointerup', endPointer);
  card.addEventListener('pointercancel', endPointer);
  card.addEventListener('lostpointercapture', endPointer);
}

function syncNavBackBtn() {
  if (!els.btnNavBack) return;
  const top = state.navHistoryStack[state.navHistoryStack.length - 1];
  if (!top) {
    els.btnNavBack.classList.add('hidden');
    return;
  }
  if (els.navBackPage) {
    els.navBackPage.textContent = `返回 P.${top.pageNum}`;
  }
  els.btnNavBack.classList.remove('hidden');
}

function pushNavHistory() {
  if (!state.pageViews.length) return;
  const pageNum = Math.max(1, Number(els.pageInput.value) || 1);
  const top = state.navHistoryStack[state.navHistoryStack.length - 1];
  const scrollTop = els.viewerContainer.scrollTop;
  const scrollLeft = els.viewerContainer.scrollLeft;
  if (top && top.pageNum === pageNum && Math.abs(top.scrollTop - scrollTop) < 24) {
    return;
  }
  state.navHistoryStack.push({ pageNum, scrollTop, scrollLeft });
  if (state.navHistoryStack.length > 30) {
    state.navHistoryStack.shift();
  }
  syncNavBackBtn();
}

function popNavHistory() {
  const prev = state.navHistoryStack.pop();
  syncNavBackBtn();
  if (!prev) return;
  els.viewerContainer.scrollTo({
    top: prev.scrollTop,
    left: prev.scrollLeft,
    behavior: 'auto'
  });
  els.pageInput.value = String(prev.pageNum);
  sidebarCtrl?.updateActiveThumb(prev.pageNum);
}

function jumpToPage(pageNum, { behavior = 'smooth', recordHistory = false, offsetYCss = null } = {}) {
  if (recordHistory) {
    pushNavHistory();
  }
  const clamped = Math.max(1, Math.min(state.pageViews.length, pageNum));
  const pv = state.pageViews[clamped - 1];
  if (pv) {
    if (Number.isFinite(offsetYCss)) {
      const vcRect = els.viewerContainer.getBoundingClientRect();
      const cardRect = pv.card.getBoundingClientRect();
      const targetTop = els.viewerContainer.scrollTop + (cardRect.top - vcRect.top) + Math.max(0, offsetYCss) - 16;
      els.viewerContainer.scrollTo({ top: Math.max(0, targetTop), behavior });
    } else {
      pv.card.scrollIntoView({ behavior, block: 'start' });
    }
    els.pageInput.value = String(clamped);
    sidebarCtrl?.updateActiveThumb(clamped);
  }
}

const pdfLinkService = {
  externalLinkEnabled: true,
  get pagesCount() {
    return state.pdfDoc?.numPages || 0;
  },
  get page() {
    return Math.max(1, Number(els.pageInput.value) || 1);
  },
  set page(val) {
    const n = Number(val);
    if (Number.isFinite(n) && n >= 1) jumpToPage(n, { behavior: 'auto', recordHistory: true });
  },
  get rotation() {
    return 0;
  },
  setDocument() {},
  setViewer() {},
  addLinkAttributes(link, url, _newWindow = false) {
    if (!url || typeof url !== 'string') return;
    let safe = false;
    try {
      const parsed = new URL(url, window.location.href);
      safe = parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:';
    } catch {
      safe = false;
    }
    if (!safe) {
      link.href = '#';
      link.title = `已拦截不安全链接: ${url}`;
      link.onclick = (e) => { e.preventDefault(); return false; };
      return;
    }
    link.href = url;
    link.title = url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.draggable = false;
  },
  getDestinationHash(dest) {
    if (typeof dest === 'string' && dest.length > 0) return `#${encodeURIComponent(dest)}`;
    if (Array.isArray(dest)) return `#${encodeURIComponent(JSON.stringify(dest))}`;
    return '#';
  },
  getAnchorUrl(anchor) {
    return anchor || '#';
  },
  async goToDestination(dest) {
    if (!state.pdfDoc || !dest) return;
    try {
      let explicitDest = dest;
      if (typeof dest === 'string') {
        explicitDest = await state.pdfDoc.getDestination(dest);
      }
      if (!Array.isArray(explicitDest) || explicitDest[0] === null || explicitDest[0] === undefined) return;
      let pageIndex;
      if (typeof explicitDest[0] === 'object') {
        pageIndex = await state.pdfDoc.getPageIndex(explicitDest[0]);
      } else if (Number.isInteger(explicitDest[0])) {
        pageIndex = explicitDest[0];
      } else {
        return;
      }
      const pageNum = pageIndex + 1;
      const pv = state.pageViews[pageIndex];
      let offsetYCss = null;
      const destType = explicitDest[1]?.name;
      if (pv && (destType === 'XYZ' || destType === 'FitH' || destType === 'FitBH')) {
        const yPt = destType === 'XYZ' ? explicitDest[3] : explicitDest[2];
        if (typeof yPt === 'number' && Number.isFinite(yPt)) {
          const vp = pv.page.getViewport({ scale: state.scale });
          const [, yCss] = vp.convertToViewportPoint(0, yPt);
          offsetYCss = yCss;
        }
      }
      jumpToPage(pageNum, { behavior: 'auto', recordHistory: true, offsetYCss });
    } catch {
      // ignore invalid destination
    }
  },
  goToPage(val) {
    const pageNum = Number(val);
    if (!Number.isFinite(pageNum) || pageNum < 1) return;
    jumpToPage(Math.trunc(pageNum), { behavior: 'auto', recordHistory: true });
  }
};

function touchPageLru(pv) {
  pv.lastUsed = ++lruClock;
}

function unmountPage(pv) {
  if (!pv || !pv.mounted) return;
  if (lassoCtrl?.hasSelection() && lassoCtrl.getSelectedPageIndex() === pv.pageIndex) {
    clearLassoSelection();
  }
  if (pv.renderTask) {
    try { pv.renderTask.cancel(); } catch { /* ignore */ }
    pv.renderTask = null;
  }
  pv.rendering = false;
  if (pv.tlBuilder) {
    try { pv.tlBuilder.cancel(); } catch { /* ignore */ }
    pv.tlBuilder = null;
  }
  if (pv.textLayer) {
    pv.textLayer.remove();
    pv.textLayer = null;
  }
  if (pv.annotBuilder) {
    try { pv.annotBuilder.cancel(); } catch { /* ignore */ }
    pv.annotBuilder = null;
  }
  if (pv.annotLayer) {
    pv.annotLayer.remove();
    pv.annotLayer = null;
  }
  inkRenderer?.releaseDryInkCanvas(pv);
  inkRenderer?.releaseLiveInkCanvas(pv);
  if (pv.pdfCanvas) {
    pv.pdfCanvas.width = 0;
    pv.pdfCanvas.height = 0;
    pv.pdfCanvas.remove();
  }
  pv.pdfCanvas = null;
  pv.renderedScale = 0;
  pv.textRenderedScale = 0;
  pv.annotRenderedScale = 0;
  pv.mounted = false;
  delete pv.card.dataset.mounted;
  pv.card.style.transform = '';
  pv.card.style.transformOrigin = '';
  pv.card.style.willChange = '';
  mountedPages.delete(pv);
  try { pv.page.cleanup(); } catch { /* ignore */ }
}

function evictPagesIfNeeded() {
  if (mountedPages.size <= MAX_MOUNTED_PAGES) return;
  const candidates = [...mountedPages]
    .filter((p) => !p.visible && !p.card.querySelector('.floating-text-input'))
    .sort((a, b) => a.lastUsed - b.lastUsed);
  for (const victim of candidates) {
    if (mountedPages.size <= MAX_MOUNTED_PAGES) break;
    unmountPage(victim);
  }
}

function mountPage(pv) {
  if (pv.mounted) {
    touchPageLru(pv);
    return;
  }

  const w = pv.baseWidth * committedScale;
  const h = pv.baseHeight * committedScale;
  const dpr = getClampedDpr(w, h);
  pv.cssWidth = w;
  pv.cssHeight = h;
  pv.inkDpr = dpr;

  const pdfCanvas = document.createElement('canvas');
  pdfCanvas.className = 'pdf-canvas';
  pdfCanvas.width = Math.floor(w * dpr);
  pdfCanvas.height = Math.floor(h * dpr);
  pdfCanvas.style.width = `${w}px`;
  pdfCanvas.style.height = `${h}px`;

  const tlBuilder = new TextLayerBuilder({ pdfPage: pv.page });
  const textLayer = tlBuilder.div;
  textLayer.classList.add('text-layer');

  const bindAnnotGuard = (div) => {
    if (!div || div.dataset.guardBound === '1') return;
    div.dataset.guardBound = '1';
    div.addEventListener('click', (e) => {
      if (state.tool === 'text-highlight' && !(e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        e.stopPropagation();
      }
    }, true);
  };

  const annotBuilder = new AnnotationLayerBuilder({
    pdfPage: pv.page,
    linkService: pdfLinkService,
    downloadManager: null,
    renderForms: false,
    onAppend: (div) => {
      bindAnnotGuard(div);
      if (pv.mounted && div && !div.parentNode) {
        pv.annotLayer = div;
        pv.card.appendChild(div);
      }
    }
  });

  pv.pdfCanvas = pdfCanvas;
  pv.tlBuilder = tlBuilder;
  pv.textLayer = textLayer;
  pv.annotBuilder = annotBuilder;
  pv.annotLayer = annotBuilder.div || null;
  if (pv.annotLayer) bindAnnotGuard(pv.annotLayer);
  pv.annotRenderedScale = 0;
  pv.renderFailedEpoch = 0;
  pv.inkDryCanvas = null;
  pv.inkLiveCanvas = null;
  pv.inkCanvas = null;

  pv.card.insertBefore(pdfCanvas, pv.searchLayer);
  pv.card.appendChild(textLayer);
  if (pv.annotLayer) {
    pv.card.appendChild(pv.annotLayer);
  }

  pv.mounted = true;
  pv.card.dataset.mounted = '1';
  mountedPages.add(pv);
  touchPageLru(pv);
  if (zoomPreviewActive) {
    applyPreviewTransformForCard(pv, state.scale);
  }

  syncPageModeClasses(pv);
  redrawDryInk(pv.pageIndex);
  searchCtrl?.renderHitsForPage(pv);
  evictPagesIfNeeded();
}

let renderSeq = 0;

async function renderMountedPage(pv, epoch, targetScale) {
  if (!pv.mounted || !pv.pdfCanvas || epoch !== zoomEpoch) return;
  if (pv.rendering && pv.renderEpoch === epoch && Math.abs((pv.renderTargetScale || 0) - targetScale) < 1e-4 && pv.renderPromise) {
    return pv.renderPromise;
  }
  const myToken = ++renderSeq;
  pv.renderToken = myToken;
  pv.renderEpoch = epoch;
  pv.renderTargetScale = targetScale;
  pv.rendering = true;

  const run = (async () => {
    const isRescale = pv.renderedScale > 0;
    const cssW = pv.baseWidth * targetScale;
    const cssH = pv.baseHeight * targetScale;
    const dpr = getClampedDpr(cssW, cssH);
    const viewport = pv.page.getViewport({ scale: targetScale });
    const targetW = Math.floor(viewport.width * dpr);
    const targetH = Math.floor(viewport.height * dpr);

    if (pv.inkDryCanvas && (pv.inkDpr !== dpr || pv.inkDryCanvas.width !== targetW || pv.inkDryCanvas.height !== targetH)) {
      pv.inkDpr = dpr;
      pv.inkDryCanvas.width = targetW;
      pv.inkDryCanvas.height = targetH;
      redrawDryInk(pv.pageIndex);
    }
    if (pv.inkLiveCanvas && (pv.inkDpr !== dpr || pv.inkLiveCanvas.width !== targetW || pv.inkLiveCanvas.height !== targetH)) {
      pv.inkDpr = dpr;
      pv.inkLiveCanvas.width = targetW;
      pv.inkLiveCanvas.height = targetH;
    }

    if (pv.renderTask) {
      try { pv.renderTask.cancel(); } catch { /* ignore */ }
      pv.renderTask = null;
    }

    const targetCanvas = isRescale ? document.createElement('canvas') : pv.pdfCanvas;
    targetCanvas.width = targetW;
    targetCanvas.height = targetH;
    const ctx = targetCanvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const task = pv.page.render({ canvasContext: ctx, viewport });
    pv.renderTask = task;
    try {
      await task.promise;
    } catch (err) {
      if (err?.name === 'RenderingCancelledException') {
        if (isRescale) { targetCanvas.width = 0; targetCanvas.height = 0; }
        return;
      }
      throw err;
    } finally {
      if (pv.renderTask === task) pv.renderTask = null;
    }

    if (!pv.mounted || epoch !== zoomEpoch || pv.renderToken !== myToken) {
      if (isRescale) { targetCanvas.width = 0; targetCanvas.height = 0; }
      return;
    }

    if (isRescale && pv.pdfCanvas) {
      pv.pdfCanvas.width = targetW;
      pv.pdfCanvas.height = targetH;
      const pdfCtx = pv.pdfCanvas.getContext('2d');
      pdfCtx.setTransform(1, 0, 0, 1, 0, 0);
      pdfCtx.drawImage(targetCanvas, 0, 0);
      targetCanvas.width = 0;
      targetCanvas.height = 0;
    }

    pv.renderedScale = targetScale;
    touchPageLru(pv);

    // Defer TextLayerBuilder & AnnotationLayerBuilder DOM updates while finger pan/fling is actively moving
    if (!touchZoomCtrl?.isTouchGestureActive() && Math.abs((pv.textRenderedScale || 0) - targetScale) > 0.005) {
      try {
        await pv.tlBuilder?.render(viewport);
        if (pv.mounted && epoch === zoomEpoch) {
          pv.textRenderedScale = targetScale;
          if (pv.textLayer) {
            pv.textLayer.style.transform = '';
            pv.textLayer.style.transformOrigin = '';
          }
        }
      } catch {
        // ignore cancelled text layer update
      }
    }
    if (!touchZoomCtrl?.isTouchGestureActive() && pv.annotBuilder && Math.abs((pv.annotRenderedScale || 0) - targetScale) > 0.005) {
      try {
        await pv.annotBuilder.render(viewport);
        if (pv.mounted && epoch === zoomEpoch) {
          pv.annotRenderedScale = targetScale;
          if (!pv.annotLayer && pv.annotBuilder.div) {
            pv.annotLayer = pv.annotBuilder.div;
            pv.card.appendChild(pv.annotLayer);
          }
          if (pv.annotLayer) {
            pv.annotLayer.style.transform = '';
            pv.annotLayer.style.transformOrigin = '';
            pv.annotLayer.querySelectorAll('a').forEach((a) => { a.draggable = false; });
          }
        }
      } catch {
        // ignore cancelled annotation layer update
      }
    }
  })();

  pv.renderPromise = run;
  try {
    await run;
  } finally {
    if (pv.renderToken === myToken) {
      pv.rendering = false;
      pv.renderPromise = null;
    }
  }
}

function pumpRenderQueue(epoch = zoomEpoch) {
  if (epoch !== zoomEpoch || zoomPreviewActive) return;
  const targetScale = committedScale;
  while (activeRenderCount < MAX_CONCURRENT_RENDERS) {
    const vcRect = els.viewerContainer.getBoundingClientRect();
    const vcCenterY = vcRect.top + vcRect.height / 2;

    let bestPv = null;
    let bestScore = Infinity;
    for (const pv of mountedPages) {
      if (pv.rendering || pv.renderFailedEpoch === epoch) continue;
      if (Math.abs((pv.renderedScale || 0) - targetScale) < 0.005) continue;
      const r = pv.card.getBoundingClientRect();
      const dist = Math.abs((r.top + r.bottom) / 2 - vcCenterY);
      const score = (pv.visible ? 0 : 1e6) + dist;
      if (score < bestScore) {
        bestScore = score;
        bestPv = pv;
      }
    }

    if (!bestPv) break;
    activeRenderCount += 1;
    renderMountedPage(bestPv, epoch, targetScale)
      .catch(() => {
        bestPv.renderFailedEpoch = epoch;
      })
      .finally(() => {
        activeRenderCount -= 1;
        if (epoch === zoomEpoch && !zoomPreviewActive) {
          pumpRenderQueue(epoch);
        }
      });
  }
}

async function renderAllPages(opts = {}) {
  const { scrollLeft = 0, scrollTop = 0, reRunSearch = false } = opts;
  if (!state.pdfDoc) return;
  zoomEpoch += 1;
  clearTimeout(zoomRenderTimer);
  touchZoomCtrl?.clearCancelers();
  if (pageObserver) {
    pageObserver.disconnect();
    pageObserver = null;
  }
  for (const pv of [...mountedPages]) unmountPage(pv);
  mountedPages.clear();
  els.zoomSizer.style.width = '';
  els.zoomSizer.style.height = '';
  els.zoomSizer.style.overflow = '';
  els.pagesWrapper.style.width = '';
  els.pagesWrapper.style.height = '';
  els.pagesWrapper.style.transform = '';
  els.pagesWrapper.style.transformOrigin = '';
  els.pagesWrapper.classList.remove('zoom-previewing');
  zoomPreviewActive = false;
  committedScale = state.scale;
  previewMaxBaseW = 0;
  previewSumBaseH = 0;
  previewBaseLefts.clear();
  previewBaseTops.clear();

  els.pagesWrapper.innerHTML = '';
  state.pageViews = [];
  const numPages = state.pdfDoc.numPages;
  els.pageTotal.textContent = String(numPages);
  els.pageInput.max = String(numPages);
  els.zoomLabel.textContent = `${Math.round(state.scale * 100)}%`;

  const frag = document.createDocumentFragment();
  const PAGE_META_BATCH = 16;
  for (let start = 1; start <= numPages; start += PAGE_META_BATCH) {
    const end = Math.min(numPages, start + PAGE_META_BATCH - 1);
    const pages = await Promise.all(
      Array.from({ length: end - start + 1 }, (_, k) => state.pdfDoc.getPage(start + k))
    );
    for (let k = 0; k < pages.length; k += 1) {
      const pageNum = start + k;
      const pageIndex = pageNum - 1;
      const page = pages[k];
      const baseViewport = page.getViewport({ scale: 1 });
      try { page.cleanup(); } catch { /* ignore */ }
      const cssW = baseViewport.width * state.scale;
      const cssH = baseViewport.height * state.scale;

      const card = document.createElement('div');
      card.className = 'page-card';
      card.style.width = `${cssW}px`;
      card.style.height = `${cssH}px`;
      card.style.setProperty('--scale-factor', String(state.scale));
      card.dataset.pageNum = String(pageNum);

      const searchLayer = document.createElement('div');
      searchLayer.className = 'search-layer';
      card.appendChild(searchLayer);
      frag.appendChild(card);

      const pv = {
        pageNum,
        pageIndex,
        page,
        baseViewport,
        baseWidth: baseViewport.width,
        baseHeight: baseViewport.height,
        cssWidth: cssW,
        cssHeight: cssH,
        inkDpr: 1,
        card,
        searchLayer,
        mounted: false,
        visible: false,
        rendering: false,
        renderedScale: 0,
        renderTask: null,
        pdfCanvas: null,
        inkDryCanvas: null,
        inkLiveCanvas: null,
        inkCanvas: null,
        tlBuilder: null,
        textLayer: null,
        annotBuilder: null,
        annotLayer: null,
        annotRenderedScale: 0,
        lastUsed: 0
      };
      state.pageViews.push(pv);
      if (baseViewport.width > previewMaxBaseW) previewMaxBaseW = baseViewport.width;
      previewSumBaseH += baseViewport.height;
      attachInkHandlers(pageIndex, card);
    }
  }
  els.pagesWrapper.appendChild(frag);
  updateInteractionModes();

  pageObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const pageNum = Number(entry.target.dataset.pageNum);
      const pv = state.pageViews[pageNum - 1];
      if (!pv) continue;
      pv.visible = entry.isIntersecting;
      if (pv.visible) {
        mountPage(pv);
      }
    }
    evictPagesIfNeeded();
    pumpRenderQueue(zoomEpoch);
  }, { root: els.viewerContainer, rootMargin: '750px 0px' });

  for (const pv of state.pageViews) {
    pageObserver.observe(pv.card);
  }

  // Restore target scroll position BEFORE mounting/rendering so Ctrl+S never flashes Page 1
  if (scrollLeft > 0 || scrollTop > 0) {
    els.viewerContainer.scrollLeft = scrollLeft;
    els.viewerContainer.scrollTop = scrollTop;
  }

  // Synchronously mount & render the page currently in view so initial view + textLayer are immediately ready
  const epoch = zoomEpoch;
  if (numPages > 0) {
    const vcRect = els.viewerContainer.getBoundingClientRect();
    const vcMidY = vcRect.top + vcRect.height / 2;
    let startIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < state.pageViews.length; i += 1) {
      const r = state.pageViews[i].card.getBoundingClientRect();
      const d = Math.abs((r.top + r.bottom) / 2 - vcMidY);
      if (d < bestDist) {
        bestDist = d;
        startIdx = i;
      }
    }
    const pvStart = state.pageViews[startIdx];
    pvStart.visible = true;
    mountPage(pvStart);
    await renderMountedPage(pvStart, epoch, committedScale);
  }
  pumpRenderQueue(epoch);
  if (reRunSearch && !els.findBar.classList.contains('hidden') && els.searchInput.value) {
    searchCtrl?.runSearch({ preserveScroll: Boolean(opts.preserveSearchScroll) });
  } else {
    searchCtrl?.refreshIfOpen();
  }
}

function computePreviewTops(scale) {
  const tops = new Float64Array(state.pageViews.length);
  let y = 0;
  for (let i = 0; i < state.pageViews.length; i += 1) {
    tops[i] = y;
    y += state.pageViews[i].baseHeight * scale + PAGE_GAP_PX;
  }
  return tops;
}

function applyPreviewTransformForCard(pv, targetScale) {
  const x0 = previewBaseLefts.get(pv.pageIndex);
  const y0 = previewBaseTops.get(pv.pageIndex);
  if (x0 === undefined || y0 === undefined || previewBaseScale <= 0) return;
  const ratio = targetScale / previewBaseScale;
  const totalW = previewMaxBaseW * targetScale;
  const x1 = (totalW - pv.baseWidth * targetScale) / 2;
  let y1 = 0;
  for (let i = 0; i < pv.pageIndex; i += 1) {
    y1 += state.pageViews[i].baseHeight * targetScale + PAGE_GAP_PX;
  }
  pv.card.style.transformOrigin = '0 0';
  pv.card.style.willChange = 'transform';
  pv.card.style.transform = `translate3d(${x1 - x0}px, ${y1 - y0}px, 0) scale(${ratio})`;
}

function commitZoomScale(epoch) {
  clearTimeout(zoomRenderTimer);
  zoomRenderTimer = setTimeout(() => {
    if (epoch !== zoomEpoch || !state.pdfDoc || !state.pageViews.length) return;
    const vc = els.viewerContainer;
    const prevLeft = vc.scrollLeft;
    const prevTop = vc.scrollTop;
    const targetScale = state.scale;
    zoomPreviewActive = false;
    committedScale = targetScale;

    els.pagesWrapper.classList.remove('zoom-previewing');
    els.pagesWrapper.style.width = '';
    els.pagesWrapper.style.height = '';
    els.zoomSizer.style.width = '';
    els.zoomSizer.style.height = '';
    els.zoomSizer.style.overflow = '';

    for (const pv of state.pageViews) {
      const nextW = pv.baseWidth * targetScale;
      const nextH = pv.baseHeight * targetScale;
      pv.cssWidth = nextW;
      pv.cssHeight = nextH;
      pv.card.style.transform = '';
      pv.card.style.transformOrigin = '';
      pv.card.style.willChange = '';
      pv.card.style.width = `${nextW}px`;
      pv.card.style.height = `${nextH}px`;
      pv.card.style.setProperty('--scale-factor', String(targetScale));

      if (!pv.mounted) {
        pv.renderedScale = 0;
        continue;
      }
      if (pv.pdfCanvas) {
        pv.pdfCanvas.style.width = `${nextW}px`;
        pv.pdfCanvas.style.height = `${nextH}px`;
      }
      if (pv.textLayer && pv.textRenderedScale > 0) {
        const k = targetScale / pv.textRenderedScale;
        pv.textLayer.style.transformOrigin = '0 0';
        pv.textLayer.style.transform = Math.abs(k - 1) > 0.002 ? `scale(${k})` : '';
      }
      if (pv.annotLayer && pv.annotRenderedScale > 0) {
        const kA = targetScale / pv.annotRenderedScale;
        pv.annotLayer.style.transformOrigin = '0 0';
        pv.annotLayer.style.transform = Math.abs(kA - 1) > 0.002 ? `scale(${kA})` : '';
      }
      const nextDpr = getClampedDpr(nextW, nextH);
      const targetW = Math.max(1, Math.floor(nextW * nextDpr));
      const targetH = Math.max(1, Math.floor(nextH * nextDpr));
      pv.inkDpr = nextDpr;
      if (pv.inkDryCanvas) {
        pv.inkDryCanvas.style.width = `${nextW}px`;
        pv.inkDryCanvas.style.height = `${nextH}px`;
        pv.inkDryCanvas.width = targetW;
        pv.inkDryCanvas.height = targetH;
        redrawDryInk(pv.pageIndex);
      }
      if (pv.inkLiveCanvas) {
        pv.inkLiveCanvas.style.width = `${nextW}px`;
        pv.inkLiveCanvas.style.height = `${nextH}px`;
        pv.inkLiveCanvas.width = targetW;
        pv.inkLiveCanvas.height = targetH;
      }
      searchCtrl?.renderHitsForPage(pv);
    }

    vc.scrollLeft = prevLeft;
    vc.scrollTop = prevTop;

    if (lassoCtrl?.hasSelection()) {
      lassoCtrl.drawOverlay(lassoCtrl.getSelectedPageIndex());
      lassoCtrl.positionBar();
    }
    document.querySelectorAll('.floating-text-input').forEach((ta) => {
      const ptX = Number(ta.dataset.ptX);
      const ptY = Number(ta.dataset.ptY);
      const fontSizePt = Number(ta.dataset.fontSizePt);
      if (Number.isFinite(ptX) && Number.isFinite(ptY) && Number.isFinite(fontSizePt)) {
        ta.style.left = `${ptX * committedScale}px`;
        ta.style.top = `${ptY * committedScale}px`;
        ta.style.fontSize = `${fontSizePt * committedScale}px`;
      }
    });

    pumpRenderQueue(epoch);
  }, 150);
}

function zoomToScale(rawNextScale, anchorClientX = null, anchorClientY = null) {
  if (!state.pdfDoc || !state.pageViews.length) return;
  const nextScale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, rawNextScale));
  if (Math.abs(nextScale - state.scale) < 1e-4) {
    els.zoomLabel.textContent = `${Math.round(state.scale * 100)}%`;
    return;
  }

  const vc = els.viewerContainer;
  const vcRect = vc.getBoundingClientRect();
  const zsRect = els.zoomSizer.getBoundingClientRect();
  const ax = Number.isFinite(anchorClientX) ? anchorClientX : vcRect.left + vcRect.width / 2;
  const ay = Number.isFinite(anchorClientY) ? anchorClientY : vcRect.top + vcRect.height / 2;

  const prevScale = state.scale;
  const n = state.pageViews.length;
  const prevTops = computePreviewTops(prevScale);
  const prevTotalW = Math.max(1, previewMaxBaseW * prevScale);
  const relSizerX = (ax - zsRect.left) / prevTotalW;
  const localY = ay - zsRect.top;

  // O(log N) pure-math binary search on page tops (zero DOM layout reads!)
  let lo = 0;
  let hi = n - 1;
  let anchorIdx = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const top = prevTops[mid];
    const bot = top + state.pageViews[mid].baseHeight * prevScale + PAGE_GAP_PX;
    if (localY >= top && localY <= bot) {
      anchorIdx = mid;
      break;
    }
    if (localY < top) hi = mid - 1;
    else {
      anchorIdx = mid;
      lo = mid + 1;
    }
  }
  const anchorPv = state.pageViews[anchorIdx];
  const anchorRelY = (localY - prevTops[anchorIdx]) / Math.max(1, anchorPv.baseHeight * prevScale);

  if (!zoomPreviewActive) {
    zoomPreviewActive = true;
    previewBaseScale = committedScale;
    previewBaseLefts.clear();
    previewBaseTops.clear();
    const baseTotalW = previewMaxBaseW * committedScale;
    let baseY = 0;
    for (const pv of state.pageViews) {
      const w0 = pv.baseWidth * committedScale;
      const h0 = pv.baseHeight * committedScale;
      previewBaseLefts.set(pv.pageIndex, (baseTotalW - w0) / 2);
      previewBaseTops.set(pv.pageIndex, baseY);
      baseY += h0 + PAGE_GAP_PX;
    }
    els.pagesWrapper.style.width = `${baseTotalW}px`;
    els.pagesWrapper.style.height = `${Math.max(0, baseY - PAGE_GAP_PX)}px`;
    els.pagesWrapper.classList.add('zoom-previewing');
  }

  state.scale = nextScale;
  els.zoomLabel.textContent = `${Math.round(nextScale * 100)}%`;

  // Per-mounted-card GPU transform avoids BOTH 83-card layout reflow AND any 200k-px #pages-wrapper GPU layer
  const nextTotalW = previewMaxBaseW * nextScale;
  const nextTotalH = previewSumBaseH * nextScale + Math.max(0, n - 1) * PAGE_GAP_PX;
  const ratio = nextScale / previewBaseScale;
  els.zoomSizer.style.width = `${nextTotalW}px`;
  els.zoomSizer.style.height = `${nextTotalH}px`;
  els.zoomSizer.style.overflow = ratio < 1 ? 'hidden' : '';

  const nextTops = computePreviewTops(nextScale);
  for (const pv of mountedPages) {
    const x0 = previewBaseLefts.get(pv.pageIndex);
    const y0 = previewBaseTops.get(pv.pageIndex);
    if (x0 === undefined || y0 === undefined) continue;
    const x1 = (nextTotalW - pv.baseWidth * nextScale) / 2;
    const y1 = nextTops[pv.pageIndex];
    pv.card.style.transformOrigin = '0 0';
    pv.card.style.willChange = 'transform';
    pv.card.style.transform = `translate3d(${x1 - x0}px, ${y1 - y0}px, 0) scale(${ratio})`;
  }

  const newZsRect = els.zoomSizer.getBoundingClientRect();
  const targetInSizerX = relSizerX * nextTotalW;
  const targetInSizerY = nextTops[anchorIdx] + anchorRelY * (anchorPv.baseHeight * nextScale);
  vc.scrollLeft = Math.max(0, vc.scrollLeft + (newZsRect.left + targetInSizerX - ax));
  vc.scrollTop = Math.max(0, vc.scrollTop + (newZsRect.top + targetInSizerY - ay));

  zoomEpoch += 1;
  commitZoomScale(zoomEpoch);
}

function zoomByStep(delta) {
  const next = Number((state.scale + delta).toFixed(2));
  zoomToScale(next);
}

function fitPageWidth() {
  if (!state.pageViews.length) return;
  const curNum = Number(els.pageInput.value) || 1;
  const pv = state.pageViews[Math.max(0, Math.min(state.pageViews.length - 1, curNum - 1))] || state.pageViews[0];
  const availW = Math.max(240, els.viewerContainer.clientWidth - 48);
  const nextScale = Number((availW / Math.max(1, pv.baseWidth)).toFixed(2));
  zoomToScale(nextScale);
}

async function loadPdfFromBytes(bytes, opts = {}) {
  const prevDoc = state.pdfDoc;
  state.pdfBytes = bytes;
  state.thumbsRendered = false;
  sidebarCtrl?.disconnectThumbObserver();
  state.navHistoryStack = [];
  syncNavBackBtn();
  try {
    state.existingAnnotsByPage = await listExistingAnnotations(bytes);
  } catch {
    state.existingAnnotsByPage = [];
  }
  const loadingTask = pdfjsLib.getDocument({
    data: bytes.slice(0),
    cMapUrl: new URL('./cmaps/', window.location.href).href,
    cMapPacked: true,
    standardFontDataUrl: new URL('./standard_fonts/', window.location.href).href
  });
  state.pdfDoc = await loadingTask.promise;
  await renderAllPages(opts);
  if (prevDoc && prevDoc !== state.pdfDoc) {
    prevDoc.destroy().catch(() => {});
  }
  sidebarCtrl?.renderOutline();
  if (state.sidebarOpen && state.sidebarTab === 'thumbs') {
    sidebarCtrl?.renderThumbnails();
  } else if (state.sidebarOpen && state.sidebarTab === 'annots') {
    sidebarCtrl?.renderAnnotations();
  }
}

async function flushMountedOverlays() {
  const epoch = zoomEpoch;
  const targetScale = committedScale;
  for (const pv of mountedPages) {
    if (touchZoomCtrl?.isTouchGestureActive() || epoch !== zoomEpoch) return;
    if (!pv.mounted) continue;
    if (Math.abs((pv.textRenderedScale || 0) - targetScale) > 0.005) {
      try {
        const vp = pv.page.getViewport({ scale: targetScale });
        await pv.tlBuilder?.render(vp);
        if (pv.mounted && epoch === zoomEpoch) {
          pv.textRenderedScale = targetScale;
          if (pv.textLayer) {
            pv.textLayer.style.transform = '';
            pv.textLayer.style.transformOrigin = '';
          }
        }
      } catch {
        // ignore
      }
    }
    if (Math.abs((pv.annotRenderedScale || 0) - targetScale) > 0.005 && pv.annotBuilder) {
      try {
        const vp = pv.page.getViewport({ scale: targetScale });
        await pv.annotBuilder.render(vp);
        if (pv.mounted && epoch === zoomEpoch) {
          pv.annotRenderedScale = targetScale;
          if (pv.annotLayer) {
            pv.annotLayer.style.transform = '';
            pv.annotLayer.style.transformOrigin = '';
            pv.annotLayer.querySelectorAll('a').forEach((a) => { a.draggable = false; });
          }
        }
      } catch {
        // ignore
      }
    }
  }
}

function bindEvents(translator) {
  els.btnSidebar.addEventListener('click', () => { sidebarCtrl?.toggle(); els.btnSidebar.blur(); });

  els.sbTabThumbs.addEventListener('click', () => sidebarCtrl?.setTab('thumbs'));
  els.sbTabOutline.addEventListener('click', () => sidebarCtrl?.setTab('outline'));
  els.sbTabAnnots?.addEventListener('click', () => sidebarCtrl?.setTab('annots'));

  els.modeView.addEventListener('click', () => { setMode('view'); els.modeView.blur(); });
  els.modeAnnotate.addEventListener('click', () => { setMode('annotate'); els.modeAnnotate.blur(); });

  document.querySelectorAll('.tool-btn[data-tool]').forEach((btn) => {
    btn.addEventListener('click', () => { setTool(btn.dataset.tool); btn.blur(); });
  });

  els.quickPresets.addEventListener('click', (e) => {
    const chip = e.target.closest('.preset-chip[data-slot]');
    if (chip) {
      applySlot(Number(chip.dataset.slot));
      chip.blur();
    }
  });

  els.swatches.addEventListener('click', (e) => {
    const btn = e.target.closest('.swatch');
    if (btn) { setColor(btn.dataset.color); btn.blur(); }
  });

  els.sizePresetDots?.addEventListener('click', (e) => {
    const btn = e.target.closest('.size-dot-btn');
    if (btn && btn.dataset.size) {
      setSize(Number(btn.dataset.size));
      btn.blur();
    }
  });

  els.strokeSize.addEventListener('input', () => {
    setSize(Number(els.strokeSize.value));
  });
  els.strokeSize.addEventListener('change', () => els.strokeSize.blur());

  els.penTypeGroup?.addEventListener('click', (e) => {
    const btn = e.target.closest('.pen-type-btn');
    if (btn && btn.dataset.penType) {
      setPenType(btn.dataset.penType);
      btn.blur();
    }
  });

  els.pressureSensGroup?.addEventListener('click', (e) => {
    const btn = e.target.closest('.sens-btn');
    if (btn && btn.dataset.sens) {
      setPressureSensitivity(Number(btn.dataset.sens));
      btn.blur();
    }
  });

  const toggleStylePopover = (open) => {
    const next = open !== undefined ? open : els.stylePopover.classList.contains('hidden');
    els.stylePopover.classList.toggle('hidden', !next);
    els.btnStylePopover.classList.toggle('active', next);
    els.btnStylePopover.setAttribute('aria-expanded', String(next));
  };

  els.btnStylePopover.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleStylePopover();
    els.btnStylePopover.blur();
  });

  document.addEventListener('pointerdown', (e) => {
    if (!els.stylePopover.classList.contains('hidden') && !els.styleAnchor.contains(e.target)) {
      toggleStylePopover(false);
    }
  });

  els.btnPrevPage.addEventListener('click', () => {
    const cur = Number(els.pageInput.value) || 1;
    jumpToPage(cur - 1);
    els.btnPrevPage.blur();
  });

  els.btnNextPage.addEventListener('click', () => {
    const cur = Number(els.pageInput.value) || 1;
    jumpToPage(cur + 1);
    els.btnNextPage.blur();
  });

  els.btnNavBack?.addEventListener('click', () => {
    popNavHistory();
    els.btnNavBack.blur();
  });

  els.snapToggle.addEventListener('change', () => {
    state.shapeSnap = els.snapToggle.checked;
    saveUserPrefs();
    els.snapToggle.blur();
  });

  els.hlStraightenToggle?.addEventListener('change', () => {
    state.hlStraighten = els.hlStraightenToggle.checked;
    saveUserPrefs();
    els.hlStraightenToggle.blur();
  });

  const syncPenOnlyBtn = () => {
    if (!els.btnPenOnly) return;
    els.btnPenOnly.classList.toggle('active', state.penOnly);
    els.btnPenOnly.setAttribute('aria-pressed', String(state.penOnly));
  };

  els.btnPenOnly?.addEventListener('click', () => {
    state.penOnly = !state.penOnly;
    syncPenOnlyBtn();
    updateInteractionModes();
    els.btnPenOnly.blur();
  });

  els.partialEraseToggle.addEventListener('change', () => {
    state.partialErase = els.partialEraseToggle.checked;
    els.partialEraseToggle.blur();
  });

  // Sync UI controls from loaded prefs (and prevent browser form restoration drift)
  els.snapToggle.checked = state.shapeSnap;
  if (els.hlStraightenToggle) els.hlStraightenToggle.checked = state.hlStraighten;
  els.partialEraseToggle.checked = state.partialErase;
  syncPenOnlyBtn();
  setColor(state.color, { persist: false, syncSlot: false });
  syncSizeControls();
  syncPenStyleControls();
  renderSlotChips();

  els.btnSearch.addEventListener('click', () => {
    searchCtrl?.toggle();
    els.btnSearch.blur();
  });

  els.btnTheme.addEventListener('click', () => {
    applyTheme(!document.documentElement.classList.contains('dark'));
    els.btnTheme.blur();
  });

  translator.setAutoPopup(state.autoTransPop);
  els.btnTransMode.textContent = state.autoTransPop ? '划词：自动弹' : '划词：点『译』';
  els.btnTransMode.addEventListener('click', () => {
    state.autoTransPop = !state.autoTransPop;
    translator.setAutoPopup(state.autoTransPop);
    els.btnTransMode.textContent = state.autoTransPop ? '划词：自动弹' : '划词：点『译』';
    saveUserPrefs();
    els.btnTransMode.blur();
  });

  els.btnUndo.addEventListener('click', () => { undo(); els.btnUndo.blur(); });
  els.btnRedo.addEventListener('click', () => { redo(); els.btnRedo.blur(); });
  els.btnSave.addEventListener('click', () => { persistenceCtrl?.saveInPlace(); els.btnSave.blur(); });
  els.btnDownloadCopy?.addEventListener('click', () => { persistenceCtrl?.downloadAnnotatedCopy(); els.btnDownloadCopy.blur(); });

  persistenceCtrl?.bindReadOnlyBannerButtons();

  els.btnZoomIn.addEventListener('click', () => {
    zoomByStep(ZOOM_STEP);
    els.btnZoomIn.blur();
  });

  els.btnZoomOut.addEventListener('click', () => {
    zoomByStep(-ZOOM_STEP);
    els.btnZoomOut.blur();
  });

  els.btnFitWidth?.addEventListener('click', () => {
    fitPageWidth();
    els.btnFitWidth.blur();
  });

  // Yield annotation links while user drags inside textLayer
  let textDragInfo = null;
  els.pagesWrapper.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    const tl = e.target instanceof Element
      ? (e.target.closest('.textLayer, .text-layer') || e.target.closest('.page-card')?.querySelector('.textLayer, .text-layer'))
      : null;
    if (tl) textDragInfo = { x: e.clientX, y: e.clientY, tl };
  }, true);
  window.addEventListener('mousemove', (e) => {
    if (!textDragInfo) return;
    if (Math.hypot(e.clientX - textDragInfo.x, e.clientY - textDragInfo.y) >= 4) {
      textDragInfo.tl.classList.add('selecting');
    }
  }, true);
  window.addEventListener('mouseup', () => {
    if (!textDragInfo) return;
    textDragInfo.tl.classList.remove('selecting');
    textDragInfo = null;
  }, true);

  els.btnNativeView.addEventListener('click', async () => {
    if (!state.fileUrl) return;
    if (state.dirty && !window.confirm('当前有未保存的批注，直接切换到原生预览将丢失未保存修改，确定继续吗？')) {
      return;
    }
    const curPage = Math.max(1, Number(els.pageInput.value) || 1);
    const prevDirty = state.dirty;
    state.dirty = false;
    try {
      const res = await sendRuntimeMessage({
        type: 'OPEN_NATIVE_VIEWER',
        fileUrl: state.fileUrl,
        page: curPage
      });
      if (!res?.ok) {
        state.dirty = prevDirty;
        setSaveState('dot-err', `切回原生失败: ${res?.error || '未知错误'}`, 'err');
      }
    } catch (err) {
      state.dirty = prevDirty;
      setSaveState('dot-err', `切回原生失败: ${err?.message || err}`, 'err');
    }
  });

  window.addEventListener('beforeunload', (e) => {
    if (state.dirty || state.saving) {
      e.preventDefault();
      e.returnValue = '';
    }
  });

  els.pageInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      const target = Number(els.pageInput.value);
      if (Number.isFinite(target)) jumpToPage(target);
      els.pageInput.blur();
    }
  });

  let scrollRafPending = false;
  els.viewerContainer.addEventListener('scroll', () => {
    if (!state.pageViews.length || scrollRafPending) return;
    scrollRafPending = true;
    requestAnimationFrame(() => {
      scrollRafPending = false;
      if (!state.pageViews.length) return;
      const containerTop = els.viewerContainer.getBoundingClientRect().top + 40;
      let bestPage = 1;
      let bestDist = Infinity;
      if (zoomPreviewActive) {
        for (const pv of mountedPages) {
          const r = pv.card.getBoundingClientRect();
          const dist = Math.abs(r.top - containerTop);
          if (dist < bestDist) {
            bestDist = dist;
            bestPage = pv.pageNum;
          }
        }
      } else {
        let lo = 0;
        let hi = state.pageViews.length - 1;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          const pv = state.pageViews[mid];
          const r = pv.card.getBoundingClientRect();
          const dist = Math.abs(r.top - containerTop);
          if (dist < bestDist) {
            bestDist = dist;
            bestPage = pv.pageNum;
          }
          if (r.top < containerTop) lo = mid + 1;
          else hi = mid - 1;
        }
      }
      if (document.activeElement !== els.pageInput) {
        els.pageInput.value = String(bestPage);
      }
      sidebarCtrl?.updateActiveThumb(bestPage);
    });
  }, { passive: true });

  let altDragged = false;
  document.addEventListener('pointerdown', (e) => {
    if (e.altKey || state.altSelecting) altDragged = true;
  }, true);

  window.addEventListener('blur', () => {
    if (state.altSelecting) {
      state.altSelecting = false;
      updateInteractionModes();
    }
    altDragged = false;
  });

  window.addEventListener('keyup', (e) => {
    if (e.key === 'Alt') {
      state.altSelecting = false;
      updateInteractionModes();
      if (altDragged) {
        e.preventDefault();
        altDragged = false;
      }
    }
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Alt' && !e.repeat) {
      state.altSelecting = true;
      updateInteractionModes();
      return;
    }

    const mod = e.ctrlKey || e.metaKey;
    const code = e.code;
    const keyLower = (e.key || '').toLowerCase();
    const isZoomInKey = e.key === '+' || e.key === '=' || code === 'Equal' || code === 'NumpadAdd';
    const isZoomOutKey = e.key === '-' || e.key === '_' || code === 'Minus' || code === 'NumpadSubtract';
    const isZoomResetKey = e.key === '0' || code === 'Digit0' || code === 'Numpad0';

    if (mod && (isZoomInKey || isZoomOutKey || isZoomResetKey)) {
      e.preventDefault();
      if (isZoomResetKey) zoomToScale(DEFAULT_SCALE);
      else zoomByStep(isZoomInKey ? ZOOM_STEP : -ZOOM_STEP);
      return;
    }

    if (mod && (code === 'KeyS' || keyLower === 's')) {
      e.preventDefault();
      persistenceCtrl?.saveInPlace();
      return;
    }

    if (mod && (code === 'KeyF' || keyLower === 'f')) {
      e.preventDefault();
      searchCtrl?.open();
      return;
    }

    if (e.key === 'Escape') {
      if (shortcutsCtrl?.isOpen()) {
        shortcutsCtrl.close();
        return;
      }
      if (els.stylePopover && !els.stylePopover.classList.contains('hidden')) {
        els.stylePopover.classList.add('hidden');
        els.btnStylePopover?.classList.remove('active');
        els.btnStylePopover?.setAttribute('aria-expanded', 'false');
        return;
      }
      if (lassoCtrl?.hasSelection()) {
        clearLassoSelection();
        return;
      }
      if (!els.findBar.classList.contains('hidden')) {
        searchCtrl?.close();
        return;
      }
    }

    if (shortcutsCtrl?.isOpen()) return;
    const activeEl = document.activeElement;
    const isTypingText =
      activeEl?.tagName === 'TEXTAREA' ||
      activeEl?.isContentEditable ||
      (activeEl?.tagName === 'INPUT' &&
        ['text', 'search', 'email', 'url', 'password', 'number'].includes(activeEl.type));
    if (isTypingText) return;

    if (!mod && !e.altKey && isZoomInKey) {
      e.preventDefault();
      zoomByStep(ZOOM_STEP);
      return;
    }
    if (!mod && !e.altKey && isZoomOutKey) {
      e.preventDefault();
      zoomByStep(-ZOOM_STEP);
      return;
    }

    if (e.key === '?' && !mod) {
      e.preventDefault();
      shortcutsCtrl?.toggle();
      return;
    }

    if (mod && (code === 'KeyZ' || keyLower === 'z')) {
      e.preventDefault();
      if (e.shiftKey) redo();
      else undo();
    } else if (mod && (code === 'KeyY' || keyLower === 'y')) {
      e.preventDefault();
      redo();
    } else if (!mod && !e.altKey && (code === 'KeyP' || keyLower === 'p')) {
      setTool('pen');
    } else if (!mod && !e.altKey && (code === 'KeyH' || keyLower === 'h')) {
      setTool('highlighter');
    } else if (!mod && !e.altKey && (code === 'KeyM' || keyLower === 'm')) {
      setTool('text-highlight');
    } else if (!mod && !e.altKey && (code === 'KeyT' || keyLower === 't')) {
      setTool('text');
    } else if (!mod && !e.altKey && (code === 'KeyE' || keyLower === 'e')) {
      setTool('eraser');
    } else if (!mod && !e.altKey && (code === 'KeyL' || keyLower === 'l')) {
      setTool('lasso');
    } else if (!mod && !e.altKey && (code === 'KeyV' || keyLower === 'v')) {
      setTool('select');
    } else if (!mod && !e.altKey && (code === 'KeyB' || keyLower === 'b')) {
      sidebarCtrl?.toggle();
    } else if (!mod && !e.altKey && (e.key === 'Delete' || e.key === 'Backspace') && lassoCtrl?.hasSelection()) {
      e.preventDefault();
      lassoCtrl.deleteSelection();
    }
  });
}

async function init() {
  loadUserPrefs();
  initTheme();
  initEmbedPdfTooltips();

  searchCtrl = new PdfSearchController({
    findBar: els.findBar,
    input: els.searchInput,
    clearBtn: els.searchClear,
    counterEl: els.searchCounter,
    prevBtn: els.searchPrev,
    nextBtn: els.searchNext,
    optionsBtn: els.searchOptionsBtn,
    optionsPanel: els.searchOptions,
    matchCaseInput: els.searchCase,
    wholeWordInput: els.searchWord,
    closeBtn: els.searchClose,
    getPageViews: () => state.pageViews,
    getScale: () => committedScale
  });

  shortcutsCtrl = initShortcutsSheet({
    dialog: els.shortcutsDialog,
    closeBtn: els.shortcutsClose,
    openBtn: els.btnShortcuts
  });

  const translator = new SelectionTranslator({
    container: els.viewerContainer,
    sendRuntimeMessage,
    getScale: () => state.scale,
    onPinAnnotation: ({ pageIndex, xPt, yPt, text }) => {
      addFreeTextAnnotation(pageIndex, xPt, yPt, text, 11.5, '#111827');
    },
    onHighlightSelection: (groups) => {
      addTextHighlights(groups, state.hlColor);
    },
    isAutoHighlightMode: () => state.tool === 'text-highlight'
  });

  inkRenderer = createInkRenderer({
    state,
    getCommittedScale: () => committedScale,
    syncPageModeClasses,
    pushUndo,
    uid
  });

  lassoCtrl = new LassoToolController({
    state,
    getCommittedScale: () => committedScale,
    getLiveScale: () => state.scale,
    ensureLiveInkCanvas: (pv) => inkRenderer.ensureLiveInkCanvas(pv),
    releaseLiveInkCanvas: (pv) => inkRenderer.releaseLiveInkCanvas(pv),
    getClampedDpr,
    redrawDryInk,
    pushUndo,
    invalidateStrokePath: (s) => inkRenderer.invalidateStrokePath(s)
  });

  sidebarCtrl = new SidebarController({
    els,
    state,
    getSearchCtrl: () => searchCtrl,
    jumpToPage,
    goToDestination: (dest) => pdfLinkService.goToDestination(dest),
    pushUndo,
    redrawPageOverlay
  });

  persistenceCtrl = createPersistenceController({
    els,
    state,
    sendRuntimeMessage,
    setSaveState,
    loadPdfFromBytes,
    clearLassoSelection,
    redrawAllMountedOverlays: () => {
      for (const pv of mountedPages) {
        if (pv.mounted) redrawPageOverlay(pv.pageIndex);
      }
    }
  });

  let rejectBadgeTimer = null;
  let lastAcceptedInputText = '—';
  const showRejectedTouchBadge = (reason) => {
    if (!els.inputSourceBadge) return;
    const cur = els.inputSourceBadge.textContent || '—';
    if (!cur.startsWith('palm·')) {
      lastAcceptedInputText = cur;
    }
    els.inputSourceBadge.textContent = reason;
    if (rejectBadgeTimer) clearTimeout(rejectBadgeTimer);
    rejectBadgeTimer = setTimeout(() => {
      rejectBadgeTimer = null;
      if (els.inputSourceBadge && els.inputSourceBadge.textContent === reason) {
        els.inputSourceBadge.textContent = lastAcceptedInputText;
      }
    }, 1500);
  };

  touchZoomCtrl = new TouchZoomController({
    viewerContainer: els.viewerContainer,
    state,
    zoomToScale,
    onPanSettled: flushMountedOverlays,
    onRejectTouch: showRejectedTouchBadge
  });

  bindEvents(translator);
  window.__PDF_INK_BRIDGE_VIEWER__ = true;
  if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (msg?.type === 'GET_VIEWER_PAGE') {
        const p = Number(els.pageInput?.value);
        sendResponse({ page: Number.isFinite(p) && p >= 1 ? Math.trunc(p) : 1 });
      }
    });
  }
  const params = new URLSearchParams(window.location.search);
  const rawFileUrl = params.get('file') || '';
  const parsePageFromStr = (str) => {
    if (!str) return null;
    const m = String(str).match(/(?:^|[#&?])page=(\d+)/i);
    return m ? Number(m[1]) : null;
  };
  const requestedPage =
    Number(params.get('page')) ||
    parsePageFromStr(window.location.hash) ||
    parsePageFromStr(rawFileUrl) ||
    1;
  state.fileUrl = rawFileUrl ? rawFileUrl.split('#')[0] : '';

  persistenceCtrl.checkNativeHost();

  if (!state.fileUrl) {
    els.docName.textContent = 'Chrome PDF Ink Bridge';
    els.pagesWrapper.innerHTML = `
      <div class="border-border bg-surface mx-auto my-16 max-w-lg rounded-xl border p-7 text-center leading-relaxed shadow">
        <h2 class="text-fg mb-2 text-lg font-semibold">Chrome PDF Ink Bridge</h2>
        <p class="text-fg-muted text-sm">请直接把本地 <code class="bg-hover rounded px-1">.pdf</code> 文件拖入 Chrome，或双击本地 PDF 打开。</p>
        <p class="text-fg-muted mt-1 text-sm">确保已在 <code class="bg-hover rounded px-1">chrome://extensions</code> 详情页开启 <strong class="text-fg">“允许访问文件网址”</strong>。</p>
      </div>
    `;
    return;
  }

  let bytes = null;
  try {
    const decodedName = decodeURIComponent(state.fileUrl.split('/').pop() || 'PDF');
    els.docName.textContent = decodedName;
    els.docName.title = decodedName;
    document.title = `${decodedName} - PDF Ink Bridge`;
    bytes = await fetchLocalPdfBytes(state.fileUrl);
    await loadPdfFromBytes(bytes);
    if (Number.isFinite(requestedPage) && requestedPage > 1) {
      jumpToPage(requestedPage, { behavior: 'auto', recordHistory: false });
    }
  } catch (err) {
    const isReadErr = !bytes;
    const wrap = document.createElement('div');
    wrap.className = 'border-border bg-surface mx-auto my-16 max-w-lg rounded-xl border p-7 text-center leading-relaxed shadow';
    const h2 = document.createElement('h2');
    h2.className = 'mb-2 text-lg font-semibold text-red-500';
    h2.textContent = isReadErr ? '无法读取本地 PDF 文件' : 'PDF 解析失败';
    const msgP = document.createElement('p');
    msgP.className = 'text-fg text-sm';
    msgP.textContent = err?.message || String(err);
    const hintP = document.createElement('p');
    hintP.className = 'text-fg-muted mt-1 text-sm';
    hintP.innerHTML = isReadErr
      ? '请检查是否已在 <code class="bg-hover rounded px-1">chrome://extensions</code> → 详细信息中开启 <strong class="text-fg">“允许访问文件网址 (Allow access to file URLs)”</strong>。'
      : '该 PDF 可能存在非标准加密或损坏结构。';
    wrap.append(h2, msgP, hintP);
    els.pagesWrapper.innerHTML = '';
    els.pagesWrapper.appendChild(wrap);
  }
}

init();
