import { buildStrokeOutline } from './pdf-serializer.js';
import { dropTrail } from './brainotes-ink.js';
import { cutStroke, fromFlatPts, strokeNear, toFlatPts } from './brainotes-hit.js';

const MAX_CANVAS_PIXELS = 8 * 1024 * 1024;

/**
 * Renders multi-line text onto an offscreen canvas with a subtle backing card
 * and returns its point dimensions, PNG bytes, and cached HTMLImageElement.
 */
export function renderTextToPng(text, fontSizePt, colorHex) {
  const dpiScale = 3;
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const lineHeightPt = fontSizePt * 1.35;
  const padPt = 5;

  const measureCanvas = document.createElement('canvas');
  const mctx = measureCanvas.getContext('2d');
  mctx.font = `${fontSizePt * dpiScale}px "Microsoft YaHei", "Segoe UI", sans-serif`;

  let maxLinePx = 40 * dpiScale;
  for (const line of lines) {
    const w = mctx.measureText(line || ' ').width;
    if (w > maxLinePx) maxLinePx = w;
  }

  const widthPt = Math.ceil(maxLinePx / dpiScale) + padPt * 2;
  const heightPt = Math.ceil(lines.length * lineHeightPt) + padPt * 2;

  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(widthPt * dpiScale));
  canvas.height = Math.max(1, Math.round(heightPt * dpiScale));

  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  // Subtle translucent backing card so pinned dictionary notes stay readable over dense text
  ctx.fillStyle = 'rgba(255, 253, 240, 0.92)';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  ctx.font = `${fontSizePt * dpiScale}px "Microsoft YaHei", "Segoe UI", sans-serif`;
  ctx.fillStyle = colorHex;
  ctx.textBaseline = 'top';

  lines.forEach((line, idx) => {
    ctx.fillText(line, padPt * dpiScale, (padPt + idx * lineHeightPt) * dpiScale);
  });

  const dataUrl = canvas.toDataURL('image/png');
  const binStr = atob(dataUrl.split(',')[1]);
  const pngBytes = new Uint8Array(binStr.length);
  for (let i = 0; i < binStr.length; i += 1) {
    pngBytes[i] = binStr.charCodeAt(i);
  }

  const img = new Image();
  img.src = dataUrl;
  return { widthPt, heightPt, pngBytes, img };
}

/**
 * Liang-Barsky segment vs axis-aligned box intersection test in PDF point space.
 */
export function segIntersectsRect(ax, ay, bx, by, x1, y1, x2, y2) {
  let t0 = 0;
  let t1 = 1;
  const dx = bx - ax;
  const dy = by - ay;
  const checks = [
    [-dx, ax - x1],
    [dx, x2 - ax],
    [-dy, ay - y1],
    [dy, y2 - ay]
  ];
  for (const [p, q] of checks) {
    if (p === 0) {
      if (q < 0) return false;
    } else {
      const r = q / p;
      if (p < 0) {
        if (r > t1) return false;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return false;
        if (r < t1) t1 = r;
      }
    }
  }
  return t0 <= t1;
}

/**
 * Computes a DPR clamped to keep backing canvas pixel area within GPU/RAM budgets.
 */
export function getClampedDpr(cssWidth, cssHeight) {
  const rawDpr = window.devicePixelRatio || 1;
  const area = Math.max(1, cssWidth * cssHeight);
  return Math.max(0.75, Math.min(rawDpr, Math.sqrt(MAX_CANVAS_PIXELS / area)));
}

// Quadratic midpoint curve fill copied from swimmingbrain/brainotes (MIT) src/lib/engine/stroke.ts traceOutline
function drawPolygonOnCtx(ctx, outlineCss, scale, color, opacity, isHighlighter) {
  const n = outlineCss ? outlineCss.length : 0;
  if (n < 3) return;
  ctx.save();
  ctx.globalAlpha = opacity;
  if (isHighlighter) {
    ctx.globalCompositeOperation = 'multiply';
  }
  ctx.fillStyle = color;
  ctx.beginPath();
  const first = outlineCss[0];
  const last = outlineCss[n - 1];
  ctx.moveTo(((last[0] + first[0]) / 2) * scale, ((last[1] + first[1]) / 2) * scale);
  for (let i = 0; i < n; i += 1) {
    const a = outlineCss[i];
    const b = outlineCss[i + 1 === n ? 0 : i + 1];
    ctx.quadraticCurveTo(
      a[0] * scale,
      a[1] * scale,
      ((a[0] + b[0]) / 2) * scale,
      ((a[1] + b[1]) / 2) * scale
    );
  }
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

/**
 * Creates the controller managing dual dry/live ink overlay canvases, Path2D caching,
 * requestAnimationFrame live stroke redraws, and segment hit-testing for the eraser.
 */
export function createInkRenderer({
  state,
  getCommittedScale,
  syncPageModeClasses,
  pushUndo,
  uid
}) {
  const strokePathCache = new WeakMap();
  let liveRafId = null;
  let pendingLivePageIndex = -1;
  let pendingLiveStroke = null;

  function invalidateStrokePath(stroke) {
    if (stroke) strokePathCache.delete(stroke);
  }

  function getStrokePath1x(stroke) {
    let path = strokePathCache.get(stroke);
    if (path) return path;
    const outline = buildStrokeOutline(stroke.points, {
      size: stroke.size,
      taper: stroke.taper,
      penType: stroke.penType,
      hasHardwarePressure: stroke.hasHardwarePressure,
      pressureMapped: stroke.pressureMapped,
      isHighlighter: stroke.kind === 'highlighter'
    });
    path = new Path2D();
    const n = outline ? outline.length : 0;
    if (n >= 3) {
      const first = outline[0];
      const last = outline[n - 1];
      path.moveTo((last[0] + first[0]) / 2, (last[1] + first[1]) / 2);
      for (let i = 0; i < n; i += 1) {
        const a = outline[i];
        const b = outline[i + 1 === n ? 0 : i + 1];
        path.quadraticCurveTo(a[0], a[1], (a[0] + b[0]) / 2, (a[1] + b[1]) / 2);
      }
      path.closePath();
    }
    strokePathCache.set(stroke, path);
    return path;
  }

  function drawCachedStroke(ctx, stroke, scale) {
    const path = getStrokePath1x(stroke);
    ctx.save();
    ctx.globalAlpha = stroke.opacity ?? 1;
    if (stroke.kind === 'highlighter') {
      ctx.globalCompositeOperation = 'multiply';
    }
    ctx.scale(scale, scale);
    ctx.fillStyle = stroke.color;
    ctx.fill(path);
    ctx.restore();
  }

  function pageHasDryOverlay(pageIndex) {
    const deletedSet = state.deletedExistingByPage.get(pageIndex);
    if (deletedSet && deletedSet.size > 0) return true;
    if (state.addedHighlights.some((h) => h.pageIndex === pageIndex)) return true;
    if (state.addedStrokes.some((s) => s.pageIndex === pageIndex)) return true;
    if (state.addedTexts.some((t) => t.pageIndex === pageIndex)) return true;
    return false;
  }

  function ensureDryInkCanvas(pv) {
    if (!pv || !pv.mounted) return null;
    if (pv.inkDryCanvas) return pv.inkDryCanvas;
    const scale = getCommittedScale();
    const w = pv.cssWidth || pv.baseWidth * scale;
    const h = pv.cssHeight || pv.baseHeight * scale;
    const dpr = getClampedDpr(w, h);
    pv.inkDpr = dpr;
    const c = document.createElement('canvas');
    c.className = 'ink-canvas';
    c.width = Math.max(1, Math.floor(w * dpr));
    c.height = Math.max(1, Math.floor(h * dpr));
    c.style.width = `${w}px`;
    c.style.height = `${h}px`;
    pv.inkDryCanvas = c;
    pv.inkCanvas = c;
    if (pv.inkLiveCanvas && pv.inkLiveCanvas.parentNode === pv.card) {
      pv.card.insertBefore(c, pv.inkLiveCanvas);
    } else {
      pv.card.appendChild(c);
    }
    syncPageModeClasses(pv);
    return c;
  }

  function releaseDryInkCanvas(pv) {
    if (!pv || !pv.inkDryCanvas) return;
    pv.inkDryCanvas.width = 0;
    pv.inkDryCanvas.height = 0;
    pv.inkDryCanvas.remove();
    pv.inkDryCanvas = null;
    pv.inkCanvas = null;
  }

  function ensureLiveInkCanvas(pv) {
    if (!pv || !pv.mounted) return null;
    if (pv.inkLiveCanvas) return pv.inkLiveCanvas;
    const scale = getCommittedScale();
    const w = pv.cssWidth || pv.baseWidth * scale;
    const h = pv.cssHeight || pv.baseHeight * scale;
    const dpr = getClampedDpr(w, h);
    pv.inkDpr = dpr;
    const c = document.createElement('canvas');
    c.className = 'ink-live-canvas';
    c.width = Math.max(1, Math.floor(w * dpr));
    c.height = Math.max(1, Math.floor(h * dpr));
    c.style.width = `${w}px`;
    c.style.height = `${h}px`;
    pv.inkLiveCanvas = c;
    pv.card.appendChild(c);
    return c;
  }

  function releaseLiveInkCanvas(pv) {
    if (!pv || !pv.inkLiveCanvas) return;
    dropTrail(pv.inkLiveCanvas);
    pv.inkLiveCanvas.width = 0;
    pv.inkLiveCanvas.height = 0;
    pv.inkLiveCanvas.remove();
    pv.inkLiveCanvas = null;
  }

  function redrawDryInk(pageIndex) {
    const pv = state.pageViews[pageIndex];
    if (!pv || !pv.mounted) return;
    if (!pageHasDryOverlay(pageIndex)) {
      releaseDryInkCanvas(pv);
      return;
    }
    const canvas = ensureDryInkCanvas(pv);
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const scale = getCommittedScale();
    const dpr = pv.inkDpr || getClampedDpr(pv.cssWidth, pv.cssHeight);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, pv.cssWidth, pv.cssHeight);

    const deletedSet = state.deletedExistingByPage.get(pageIndex);
    if (deletedSet && deletedSet.size > 0) {
      const existingList = state.existingAnnotsByPage[pageIndex] || [];
      for (const ex of existingList) {
        if (!deletedSet.has(ex.annotIndex)) continue;
        const [vx1, vy1, vx2, vy2] = ex.visRect || [
          ex.rectPdf[0],
          ex.pageHeight - ex.rectPdf[3],
          ex.rectPdf[2],
          ex.pageHeight - ex.rectPdf[1]
        ];
        const cssX = vx1 * scale;
        const cssY = vy1 * scale;
        const cssW = Math.max(2, (vx2 - vx1) * scale);
        const cssH = Math.max(2, (vy2 - vy1) * scale);
        ctx.save();
        ctx.fillStyle = ex.subtype === 'Highlight'
          ? 'rgba(239, 68, 68, 0.12)'
          : 'rgba(255, 255, 255, 0.85)';
        ctx.fillRect(cssX, cssY, cssW, cssH);
        ctx.strokeStyle = '#ef4444';
        ctx.setLineDash([4, 3]);
        ctx.strokeRect(cssX, cssY, cssW, cssH);
        ctx.restore();
      }
    }

    for (const h of state.addedHighlights) {
      if (h.pageIndex !== pageIndex) continue;
      ctx.save();
      ctx.globalCompositeOperation = 'multiply';
      ctx.fillStyle = h.color || '#ffd500';
      ctx.globalAlpha = typeof h.opacity === 'number' ? h.opacity : 0.35;
      for (const [x1, yTop, x2, yBottom] of h.rects) {
        ctx.fillRect(
          x1 * scale,
          yTop * scale,
          Math.max(1, (x2 - x1) * scale),
          Math.max(1, (yBottom - yTop) * scale)
        );
      }
      ctx.restore();
    }

    for (const s of state.addedStrokes) {
      if (s.pageIndex !== pageIndex) continue;
      drawCachedStroke(ctx, s, scale);
    }

    for (const t of state.addedTexts) {
      if (t.pageIndex !== pageIndex) continue;
      if (t.img && t.img.complete) {
        ctx.drawImage(
          t.img,
          t.x * scale,
          t.y * scale,
          t.width * scale,
          t.height * scale
        );
      } else if (t.img) {
        t.img.onload = () => redrawDryInk(pageIndex);
      }
    }
  }

  function clearLiveInkCanvas(pv) {
    if (!pv || !pv.inkLiveCanvas) return;
    const ctx = pv.inkLiveCanvas.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, pv.inkLiveCanvas.width, pv.inkLiveCanvas.height);
  }

  function redrawLiveInk(pageIndex, liveStroke = null) {
    const pv = state.pageViews[pageIndex];
    if (!pv || !pv.mounted) return;
    if (!liveStroke || liveStroke.pageIndex !== pageIndex) {
      clearLiveInkCanvas(pv);
      return;
    }
    const liveCanvas = ensureLiveInkCanvas(pv);
    if (!liveCanvas) return;
    const ctx = liveCanvas.getContext('2d');
    const dpr = pv.inkDpr || getClampedDpr(pv.cssWidth, pv.cssHeight);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, pv.cssWidth, pv.cssHeight);

    const outline = buildStrokeOutline(liveStroke.points, {
      size: liveStroke.size,
      taper: liveStroke.taper,
      penType: liveStroke.penType,
      hasHardwarePressure: liveStroke.hasHardwarePressure,
      pressureMapped: liveStroke.pressureMapped,
      isHighlighter: liveStroke.kind === 'highlighter'
    });
    drawPolygonOnCtx(
      ctx,
      outline,
      getCommittedScale(),
      liveStroke.color,
      liveStroke.opacity,
      liveStroke.kind === 'highlighter'
    );
  }

  function scheduleLiveInkDraw(pageIndex, liveStroke) {
    pendingLivePageIndex = pageIndex;
    pendingLiveStroke = liveStroke;
    if (liveRafId !== null) return;
    liveRafId = requestAnimationFrame(() => {
      liveRafId = null;
      const pIdx = pendingLivePageIndex;
      const st = pendingLiveStroke;
      pendingLiveStroke = null;
      if (pIdx >= 0 && st) redrawLiveInk(pIdx, st);
    });
  }

  function redrawPageOverlay(pageIndex, liveStroke = null) {
    if (!liveStroke) {
      if (pendingLivePageIndex === pageIndex) {
        pendingLiveStroke = null;
      }
      redrawDryInk(pageIndex);
      redrawLiveInk(pageIndex, null);
      return;
    }
    redrawLiveInk(pageIndex, liveStroke);
  }

  function strokePointsBBox(points) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const pt of points) {
      if (pt[0] < minX) minX = pt[0];
      if (pt[1] < minY) minY = pt[1];
      if (pt[0] > maxX) maxX = pt[0];
      if (pt[1] > maxY) maxY = pt[1];
    }
    return [minX, minY, maxX, maxY];
  }

  function eraseAtSegment(pageIndex, ax, ay, bx, by, cutBatch = null) {
    let changed = false;
    const scale = Math.max(0.25, getCommittedScale());
    const eraserR = Math.max(4, Math.min(14, 10 / scale));
    const segMinX = Math.min(ax, bx) - eraserR;
    const segMaxX = Math.max(ax, bx) + eraserR;
    const segMinY = Math.min(ay, by) - eraserR;
    const segMaxY = Math.max(ay, by) + eraserR;

    for (let i = state.addedStrokes.length - 1; i >= 0; i -= 1) {
      const s = state.addedStrokes[i];
      if (s.pageIndex !== pageIndex || !s.points?.length) continue;
      const hitR = eraserR + (s.size || 3) / 2;
      const [sMinX, sMinY, sMaxX, sMaxY] = strokePointsBBox(s.points);
      if (sMaxX + hitR < segMinX || sMinX - hitR > segMaxX || sMaxY + hitR < segMinY || sMinY - hitR > segMaxY) {
        continue;
      }
      const flat = toFlatPts(s.points);

      if (state.partialErase) {
        const pieces = cutStroke(flat, ax, ay, bx, by, hitR);
        if (pieces !== null) {
          state.addedStrokes.splice(i, 1);
          const fragments = pieces.map((fragFlat) => ({
            ...s,
            id: uid(),
            taper: false,
            points: fromFlatPts(fragFlat)
          }));
          state.addedStrokes.push(...fragments);
          const entry = { type: 'cut-stroke', pageIndex, removed: s, added: fragments };
          if (Array.isArray(cutBatch)) cutBatch.push(entry);
          else pushUndo(entry);
          changed = true;
        }
      } else if (strokeNear(flat, ax, ay, bx, by, hitR)) {
        state.addedStrokes.splice(i, 1);
        pushUndo({ type: 'erase-stroke', stroke: s });
        changed = true;
        break;
      }
    }

    if (!changed) {
      for (let i = state.addedTexts.length - 1; i >= 0; i -= 1) {
        const t = state.addedTexts[i];
        if (t.pageIndex !== pageIndex) continue;
        if (segIntersectsRect(ax, ay, bx, by, t.x - 4, t.y - 4, t.x + t.width + 4, t.y + t.height + 4)) {
          state.addedTexts.splice(i, 1);
          pushUndo({ type: 'erase-text', item: t });
          changed = true;
          break;
        }
      }
    }

    if (!changed) {
      for (let i = state.addedHighlights.length - 1; i >= 0; i -= 1) {
        const h = state.addedHighlights[i];
        if (h.pageIndex !== pageIndex) continue;
        const hit = h.rects.some(([x1, y1, x2, y2]) => segIntersectsRect(ax, ay, bx, by, x1 - 3, y1 - 3, x2 + 3, y2 + 3));
        if (hit) {
          state.addedHighlights.splice(i, 1);
          pushUndo({ type: 'erase-highlight', item: h });
          changed = true;
          break;
        }
      }
    }

    if (!changed) {
      const existingList = state.existingAnnotsByPage[pageIndex] || [];
      const deletedSet = state.deletedExistingByPage.get(pageIndex) || new Set();
      for (let i = existingList.length - 1; i >= 0; i -= 1) {
        const ex = existingList[i];
        if (deletedSet.has(ex.annotIndex)) continue;
        const [vx1, topY, vx2, bottomY] = ex.visRect || [
          ex.rectPdf[0],
          ex.pageHeight - ex.rectPdf[3],
          ex.rectPdf[2],
          ex.pageHeight - ex.rectPdf[1]
        ];
        if (segIntersectsRect(ax, ay, bx, by, vx1 - 4, topY - 4, vx2 + 4, bottomY + 4)) {
          if (!state.deletedExistingByPage.has(pageIndex)) {
            state.deletedExistingByPage.set(pageIndex, new Set());
          }
          state.deletedExistingByPage.get(pageIndex).add(ex.annotIndex);
          pushUndo({ type: 'erase-existing', pageIndex, annotIndex: ex.annotIndex });
          changed = true;
          break;
        }
      }
    }

    if (changed) {
      redrawPageOverlay(pageIndex);
    }
  }

  return {
    invalidateStrokePath,
    ensureDryInkCanvas,
    releaseDryInkCanvas,
    ensureLiveInkCanvas,
    releaseLiveInkCanvas,
    redrawDryInk,
    redrawLiveInk,
    scheduleLiveInkDraw,
    redrawPageOverlay,
    eraseAtSegment
  };
}
