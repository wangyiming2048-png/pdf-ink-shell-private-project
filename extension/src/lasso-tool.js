import { pointInPolygon } from './brainotes-hit.js';

/**
 * Freehand lasso selection controller for moving, recoloring, and deleting
 * unsaved strokes and text annotations on the active page.
 */
export class LassoToolController {
  /**
   * @param {{
   *   state: any,
   *   getCommittedScale: () => number,
   *   getLiveScale: () => number,
   *   ensureLiveInkCanvas: (pv: any) => HTMLCanvasElement | null,
   *   releaseLiveInkCanvas: (pv: any) => void,
   *   getClampedDpr: (w: number, h: number) => number,
   *   redrawDryInk: (pageIndex: number) => void,
   *   pushUndo: (action: any) => void,
   *   invalidateStrokePath: (stroke: any) => void
   * }} opts
   */
  constructor(opts) {
    this.opts = opts;
    this.selection = null;
    this.barEl = null;
    this.loopPts = null;
    this.dragState = null;
    this.dragRafId = null;
    this.dragRafPage = -1;
  }

  hasSelection() {
    return Boolean(this.selection);
  }

  getSelectedPageIndex() {
    return this.selection ? this.selection.pageIndex : -1;
  }

  _ensureBar() {
    if (this.barEl) return this.barEl;
    const bar = document.createElement('div');
    bar.className = 'lasso-action-bar hidden';
    const colors = ['#000000', '#e44234', '#4a90e2', '#00cc66', '#ffd500'];
    for (const c of colors) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'lasso-color-btn';
      btn.style.background = c;
      btn.title = `套索变色 ${c}`;
      btn.addEventListener('pointerdown', (e) => e.stopPropagation());
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.recolorSelection(c);
      });
      bar.appendChild(btn);
    }
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'lasso-del-btn';
    del.textContent = '删除';
    del.addEventListener('pointerdown', (e) => e.stopPropagation());
    del.addEventListener('click', (e) => {
      e.stopPropagation();
      this.deleteSelection();
    });
    bar.appendChild(del);
    this.barEl = bar;
    return bar;
  }

  applyDelta(strokeIds, textIds, dx, dy) {
    const { state, invalidateStrokePath } = this.opts;
    const sSet = new Set(strokeIds);
    const tSet = new Set(textIds);
    for (const s of state.addedStrokes) {
      if (!sSet.has(s.id)) continue;
      for (const pt of s.points) {
        pt[0] += dx;
        pt[1] += dy;
      }
      invalidateStrokePath(s);
    }
    for (const t of state.addedTexts) {
      if (!tSet.has(t.id)) continue;
      t.x += dx;
      t.y += dy;
    }
  }

  drawOverlay(pageIndex, polyPts = null) {
    const { state, getCommittedScale, ensureLiveInkCanvas, releaseLiveInkCanvas, getClampedDpr } = this.opts;
    const pv = state.pageViews[pageIndex];
    if (!pv || !pv.mounted) return;
    const hasPoly = polyPts && polyPts.length >= 2;
    const hasSel = this.selection && this.selection.pageIndex === pageIndex;
    if (!hasPoly && !hasSel) {
      releaseLiveInkCanvas(pv);
      return;
    }
    const liveCanvas = ensureLiveInkCanvas(pv);
    if (!liveCanvas) return;
    const ctx = liveCanvas.getContext('2d');
    const dpr = pv.inkDpr || getClampedDpr(pv.cssWidth, pv.cssHeight);
    const scale = getCommittedScale();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, pv.cssWidth, pv.cssHeight);

    if (hasPoly) {
      ctx.save();
      ctx.strokeStyle = '#2563eb';
      ctx.fillStyle = 'rgba(37, 99, 235, 0.08)';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      ctx.moveTo(polyPts[0][0] * scale, polyPts[0][1] * scale);
      for (let i = 1; i < polyPts.length; i += 1) {
        ctx.lineTo(polyPts[i][0] * scale, polyPts[i][1] * scale);
      }
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }

    if (hasSel) {
      const { minX, minY, maxX, maxY } = this.selection;
      ctx.save();
      ctx.strokeStyle = '#2563eb';
      ctx.fillStyle = 'rgba(37, 99, 235, 0.05)';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([5, 4]);
      ctx.fillRect(minX * scale, minY * scale, (maxX - minX) * scale, (maxY - minY) * scale);
      ctx.strokeRect(minX * scale, minY * scale, (maxX - minX) * scale, (maxY - minY) * scale);
      ctx.restore();
    }
  }

  positionBar() {
    if (!this.selection) {
      this.barEl?.classList.add('hidden');
      return;
    }
    const { state, getCommittedScale } = this.opts;
    const pv = state.pageViews[this.selection.pageIndex];
    if (!pv || !pv.mounted) return;
    const scale = getCommittedScale();
    const bar = this._ensureBar();
    const hasStrokes = this.selection.strokeIds.length > 0;
    bar.querySelectorAll('.lasso-color-btn').forEach((btn) => {
      btn.classList.toggle('hidden', !hasStrokes);
    });
    if (bar.parentNode !== pv.card) {
      pv.card.appendChild(bar);
    }
    bar.style.left = `${Math.max(8, Math.min(pv.cssWidth - 180, this.selection.minX * scale))}px`;
    bar.style.top = `${Math.max(8, this.selection.minY * scale - 36)}px`;
    bar.classList.remove('hidden');
  }

  clear() {
    const prevPage = this.selection?.pageIndex;
    if (this.dragRafId !== null) {
      cancelAnimationFrame(this.dragRafId);
      this.dragRafId = null;
    }
    this.selection = null;
    this.loopPts = null;
    this.dragState = null;
    if (this.barEl) this.barEl.classList.add('hidden');
    if (Number.isInteger(prevPage) && prevPage >= 0) {
      const pv = this.opts.state.pageViews[prevPage];
      if (pv?.mounted) this.opts.releaseLiveInkCanvas(pv);
    }
  }

  cancelTouchDrawing() {
    if (this.dragRafId !== null) {
      cancelAnimationFrame(this.dragRafId);
      this.dragRafId = null;
    }
    if (this.dragState && this.selection) {
      const { totalDx, totalDy } = this.dragState;
      const pageIndex = this.selection.pageIndex;
      if (Math.hypot(totalDx, totalDy) > 0) {
        this.applyDelta(this.selection.strokeIds, this.selection.textIds, -totalDx, -totalDy);
        this.selection.minX -= totalDx;
        this.selection.maxX -= totalDx;
        this.selection.minY -= totalDy;
        this.selection.maxY -= totalDy;
        this.opts.redrawDryInk(pageIndex);
      }
      this.dragState = null;
      this.drawOverlay(pageIndex);
      this.positionBar();
      return;
    }
    if (this.loopPts) {
      this.loopPts = null;
      this.clear();
    }
  }

  _strokeIntersectsPolygon(points, flatPoly) {
    for (let i = 0; i < points.length; i += 1) {
      if (pointInPolygon(points[i][0], points[i][1], flatPoly)) return true;
      if (i > 0) {
        const ax = points[i - 1][0];
        const ay = points[i - 1][1];
        const bx = points[i][0];
        const by = points[i][1];
        const segLen = Math.hypot(bx - ax, by - ay);
        const samples = Math.min(20, Math.floor(segLen / 12));
        for (let k = 1; k <= samples; k += 1) {
          const t = k / (samples + 1);
          if (pointInPolygon(ax + (bx - ax) * t, ay + (by - ay) * t, flatPoly)) return true;
        }
      }
    }
    return false;
  }

  _computeSelection(pageIndex, polyPts) {
    if (!polyPts || polyPts.length < 3) return null;
    const { state } = this.opts;
    const flatPoly = [];
    for (const [x, y] of polyPts) flatPoly.push(x, y);

    const strokeIds = [];
    const textIds = [];
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    for (const s of state.addedStrokes) {
      if (s.pageIndex !== pageIndex || !s.points?.length) continue;
      if (!this._strokeIntersectsPolygon(s.points, flatPoly)) continue;
      strokeIds.push(s.id);
      for (const pt of s.points) {
        if (pt[0] < minX) minX = pt[0];
        if (pt[1] < minY) minY = pt[1];
        if (pt[0] > maxX) maxX = pt[0];
        if (pt[1] > maxY) maxY = pt[1];
      }
    }

    for (const t of state.addedTexts) {
      if (t.pageIndex !== pageIndex) continue;
      const hit =
        pointInPolygon(t.x + t.width / 2, t.y + t.height / 2, flatPoly) ||
        pointInPolygon(t.x, t.y, flatPoly) ||
        pointInPolygon(t.x + t.width, t.y, flatPoly) ||
        pointInPolygon(t.x, t.y + t.height, flatPoly) ||
        pointInPolygon(t.x + t.width, t.y + t.height, flatPoly);
      if (!hit) continue;
      textIds.push(t.id);
      if (t.x < minX) minX = t.x;
      if (t.y < minY) minY = t.y;
      if (t.x + t.width > maxX) maxX = t.x + t.width;
      if (t.y + t.height > maxY) maxY = t.y + t.height;
    }

    if (strokeIds.length === 0 && textIds.length === 0) return null;
    const pad = 6;
    return {
      pageIndex,
      strokeIds,
      textIds,
      minX: Math.max(0, minX - pad),
      minY: Math.max(0, minY - pad),
      maxX: maxX + pad,
      maxY: maxY + pad
    };
  }

  recolorSelection(nextColor) {
    if (!this.selection || this.selection.strokeIds.length === 0) return;
    const { state, pushUndo, redrawDryInk } = this.opts;
    const sSet = new Set(this.selection.strokeIds);
    const prevStrokeColors = {};
    for (const s of state.addedStrokes) {
      if (sSet.has(s.id)) {
        prevStrokeColors[s.id] = s.color;
        s.color = nextColor;
      }
    }
    pushUndo({
      type: 'recolor-lasso',
      pageIndex: this.selection.pageIndex,
      prevStrokeColors,
      nextColor
    });
    redrawDryInk(this.selection.pageIndex);
  }

  deleteSelection() {
    if (!this.selection) return;
    const { state, pushUndo, redrawDryInk } = this.opts;
    const sSet = new Set(this.selection.strokeIds);
    const tSet = new Set(this.selection.textIds);
    const strokes = state.addedStrokes.filter((s) => sSet.has(s.id));
    const texts = state.addedTexts.filter((t) => tSet.has(t.id));
    state.addedStrokes = state.addedStrokes.filter((s) => !sSet.has(s.id));
    state.addedTexts = state.addedTexts.filter((t) => !tSet.has(t.id));
    const pageIndex = this.selection.pageIndex;
    this.clear();
    pushUndo({ type: 'delete-lasso', pageIndex, strokes, texts });
    redrawDryInk(pageIndex);
  }

  onPointerDown(pageIndex, rawPt) {
    const s = this.selection;
    if (
      s &&
      s.pageIndex === pageIndex &&
      rawPt[0] >= s.minX &&
      rawPt[0] <= s.maxX &&
      rawPt[1] >= s.minY &&
      rawPt[1] <= s.maxY
    ) {
      this.dragState = { prevX: rawPt[0], prevY: rawPt[1], totalDx: 0, totalDy: 0 };
      this.barEl?.classList.add('hidden');
      return;
    }
    this.clear();
    this.loopPts = [[rawPt[0], rawPt[1]]];
    this.drawOverlay(pageIndex, this.loopPts);
  }

  _scheduleDragDraw(pageIndex) {
    this.dragRafPage = pageIndex;
    if (this.dragRafId !== null) return;
    this.dragRafId = requestAnimationFrame(() => {
      this.dragRafId = null;
      const pIdx = this.dragRafPage;
      if (pIdx >= 0) {
        this.opts.redrawDryInk(pIdx);
        this.drawOverlay(pIdx);
      }
    });
  }

  onPointerMove(pageIndex, rawPt) {
    if (this.dragState && this.selection) {
      const stepDx = rawPt[0] - this.dragState.prevX;
      const stepDy = rawPt[1] - this.dragState.prevY;
      if (Math.hypot(stepDx, stepDy) > 0.05) {
        this.applyDelta(this.selection.strokeIds, this.selection.textIds, stepDx, stepDy);
        this.selection.minX += stepDx;
        this.selection.maxX += stepDx;
        this.selection.minY += stepDy;
        this.selection.maxY += stepDy;
        this.dragState.totalDx += stepDx;
        this.dragState.totalDy += stepDy;
        this.dragState.prevX = rawPt[0];
        this.dragState.prevY = rawPt[1];
        this._scheduleDragDraw(pageIndex);
      }
      return;
    }
    if (this.loopPts) {
      const last = this.loopPts[this.loopPts.length - 1];
      if (!last || Math.hypot(rawPt[0] - last[0], rawPt[1] - last[1]) >= 2.5 / this.opts.getLiveScale()) {
        this.loopPts.push([rawPt[0], rawPt[1]]);
        this.drawOverlay(pageIndex, this.loopPts);
      }
    }
  }

  onPointerUp(pageIndex) {
    if (this.dragState) {
      if (this.dragRafId !== null) {
        cancelAnimationFrame(this.dragRafId);
        this.dragRafId = null;
      }
      const { totalDx, totalDy } = this.dragState;
      this.dragState = null;
      if (Math.hypot(totalDx, totalDy) > 0.25 && this.selection) {
        this.opts.pushUndo({
          type: 'move-lasso',
          pageIndex,
          strokeIds: this.selection.strokeIds.slice(),
          textIds: this.selection.textIds.slice(),
          dx: totalDx,
          dy: totalDy
        });
      }
      this.opts.redrawDryInk(pageIndex);
      this.drawOverlay(pageIndex);
      this.positionBar();
      return;
    }
    if (this.loopPts) {
      const pts = this.loopPts;
      this.loopPts = null;
      this.selection = this._computeSelection(pageIndex, pts);
      this.drawOverlay(pageIndex);
      this.positionBar();
    }
  }
}
