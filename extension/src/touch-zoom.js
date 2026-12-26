export const PALM_MAX_DIM_PX = 22;
export const PALM_MAX_RADIUS_PX = 11;
export const PALM_MAX_AREA_PX2 = 380;
export const PALM_HALO_PX = 180;
export const PALM_HOLD_MS = 600;
export const PAN_DEADZONE_PX = 12;
export const PALM_REVERT_WINDOW_MS = 600;
export const PALM_REVERT_MAX_SCROLL_PX = 120;

export function isPalmPointerEvent(e) {
  if (!e || e.pointerType !== 'touch') return false;
  const w = Number(e.width) || 0;
  const h = Number(e.height) || 0;
  if (Math.max(w, h) > PALM_MAX_DIM_PX) return true;
  if (w > 0 && h > 0 && (Math.PI / 4) * w * h > PALM_MAX_AREA_PX2) return true;
  return false;
}

export function isPalmTouch(t) {
  if (!t) return false;
  const rx = Number(t.radiusX) || 0;
  const ry = Number(t.radiusY) || 0;
  if (Math.max(rx, ry) > PALM_MAX_RADIUS_PX) return true;
  if (rx > 0 && ry > 0 && Math.PI * rx * ry > PALM_MAX_AREA_PX2) return true;
  return false;
}

export function isPalmRejectionEnabled(state) {
  return Boolean(
    state &&
    state.mode !== 'view' &&
    state.penOnly &&
    state.tool !== 'select' &&
    state.tool !== 'text-highlight'
  );
}

export function isNearPalmZone(x, y, now, activePalms, recentPalmZones, haloPx = PALM_HALO_PX) {
  if (activePalms) {
    for (const zone of activePalms.values()) {
      if (Math.hypot(x - zone.x, y - zone.y) <= haloPx) return true;
    }
  }
  if (recentPalmZones) {
    for (const zone of recentPalmZones) {
      if (zone.expiresAt > now && Math.hypot(x - zone.x, y - zone.y) <= haloPx) return true;
    }
  }
  return false;
}

export function formatPalmBadge(source) {
  if (!source) return 'palm·邻近屏蔽';
  if (typeof source.width === 'number' || typeof source.height === 'number') {
    const w = Math.round(Number(source.width) || 0);
    const h = Math.round(Number(source.height) || 0);
    if (w > 0 || h > 0) return `palm·${w}×${h}`;
  }
  if (typeof source.radiusX === 'number' || typeof source.radiusY === 'number') {
    const rx = Math.round(Number(source.radiusX) || 0);
    const ry = Math.round(Number(source.radiusY) || 0);
    if (rx > 0 || ry > 0) return `palm·r${rx}×${ry}`;
  }
  return 'palm·面积过大';
}

/**
 * Touch panning, momentum fling, two-finger pinch zoom, rAF-throttled wheel zoom,
 * and large-area palm/elbow rejection with proximity halo & late-expansion revert.
 */
export class TouchZoomController {
  /**
   * @param {{
   *   viewerContainer: HTMLElement,
   *   state: any,
   *   zoomToScale: (nextScale: number, ax?: number | null, ay?: number | null) => void,
   *   onPanSettled: () => void,
   *   onRejectTouch?: (reason: string) => void
   * }} opts
   */
  constructor(opts) {
    this.opts = opts;
    this.activeTouchPts = new Map();
    this.rejectedTouchIds = new Set();
    this.activePalms = new Map();
    this.recentPalmZones = [];
    this.pinchGesture = null;
    this.touchCancelers = new Set();
    this.panState = null;
    this.flingRaf = null;
    this.pendingZoomFrame = null;
    this.pendingZoomTarget = null;
    this.pendingPanX = 0;
    this.pendingPanY = 0;
    this._bindEvents();
  }

  isPinchingOrMultiTouch() {
    return Boolean(this.pinchGesture || this.activeTouchPts.size >= 2);
  }

  isTouchGestureActive() {
    return Boolean((this.panState && this.panState.engaged) || this.flingRaf !== null);
  }

  _notifyRejected(reason) {
    if (typeof this.opts.onRejectTouch === 'function') {
      this.opts.onRejectTouch(reason);
    }
  }

  _prunePalmZones(now) {
    if (this.recentPalmZones.length === 0) return;
    this.recentPalmZones = this.recentPalmZones.filter((z) => z.expiresAt > now);
  }

  _recordPalm(key, x, y, now) {
    this.activePalms.set(key, { x, y, updatedAt: now });
    this._prunePalmZones(now);
  }

  _releasePalm(key, now) {
    const zone = this.activePalms.get(key);
    if (!zone) return;
    this.activePalms.delete(key);
    this._prunePalmZones(now);
    this.recentPalmZones.push({ x: zone.x, y: zone.y, expiresAt: now + PALM_HOLD_MS });
    if (this.recentPalmZones.length > 16) {
      this.recentPalmZones.splice(0, this.recentPalmZones.length - 16);
    }
  }

  _isInPalmHalo(x, y, now) {
    this._prunePalmZones(now);
    return isNearPalmZone(x, y, now, this.activePalms, this.recentPalmZones);
  }

  _clearPendingZoom() {
    if (this.pendingZoomFrame !== null) {
      cancelAnimationFrame(this.pendingZoomFrame);
      this.pendingZoomFrame = null;
    }
    this.pendingZoomTarget = null;
    this.pendingPanX = 0;
    this.pendingPanY = 0;
  }

  _revertPanIfRecent(p, now) {
    const { viewerContainer: vc } = this.opts;
    if (p.engaged && now - p.startT < PALM_REVERT_WINDOW_MS) {
      const moved = Math.hypot(vc.scrollLeft - p.startScrollLeft, vc.scrollTop - p.startScrollTop);
      if (moved < PALM_REVERT_MAX_SCROLL_PX) {
        vc.scrollLeft = p.startScrollLeft;
        vc.scrollTop = p.startScrollTop;
      }
    }
  }

  _abortTouchGesturesForPalm(now, palmX = null, palmY = null) {
    const { viewerContainer: vc } = this.opts;
    if (this.panState) {
      const p = this.panState;
      const near =
        palmX === null ||
        palmY === null ||
        Math.hypot(p.lastX - palmX, p.lastY - palmY) <= PALM_HALO_PX;
      if (near) {
        this.panState = null;
        try { vc.releasePointerCapture(p.pointerId); } catch { /* ignore */ }
        this._revertPanIfRecent(p, now);
      }
    }
    if (this.pinchGesture) {
      const pg = this.pinchGesture;
      this.pinchGesture = null;
      this._clearPendingZoom();
      if (now - pg.startT < PALM_REVERT_WINDOW_MS) {
        this.opts.zoomToScale(pg.startScale);
        vc.scrollLeft = pg.startScrollLeft;
        vc.scrollTop = pg.startScrollTop;
      }
    }
  }

  addCanceler(fn) {
    this.touchCancelers.add(fn);
  }

  clearCancelers() {
    this.touchCancelers.clear();
  }

  scheduleZoom(nextScale, ax, ay, panDx = 0, panDy = 0) {
    this.pendingZoomTarget = { nextScale, ax, ay };
    this.pendingPanX += panDx;
    this.pendingPanY += panDy;
    if (this.pendingZoomFrame !== null) return;
    this.pendingZoomFrame = requestAnimationFrame(() => {
      this.pendingZoomFrame = null;
      const req = this.pendingZoomTarget;
      const dx = this.pendingPanX;
      const dy = this.pendingPanY;
      this.pendingZoomTarget = null;
      this.pendingPanX = 0;
      this.pendingPanY = 0;
      const { viewerContainer: vc } = this.opts;
      if (dx || dy) {
        vc.scrollLeft = Math.max(0, vc.scrollLeft - dx);
        vc.scrollTop = Math.max(0, vc.scrollTop - dy);
      }
      if (req) this.opts.zoomToScale(req.nextScale, req.ax, req.ay);
    });
  }

  _stopFling() {
    if (this.flingRaf !== null) {
      cancelAnimationFrame(this.flingRaf);
      this.flingRaf = null;
    }
  }

  _startFling(initVx, initVy) {
    const { viewerContainer: vc, onPanSettled } = this.opts;
    this._stopFling();
    let vx = initVx;
    let vy = initVy;
    let subX = vc.scrollLeft;
    let subY = vc.scrollTop;
    let prevT = performance.now();

    const step = (now) => {
      const dt = Math.min(48, Math.max(1, now - prevT));
      prevT = now;
      const decay = Math.exp(-dt / 320);
      const avgVx = vx * (1 + decay) * 0.5;
      const avgVy = vy * (1 + decay) * 0.5;
      subX = Math.max(0, Math.min(vc.scrollWidth - vc.clientWidth, subX - avgVx * dt));
      subY = Math.max(0, Math.min(vc.scrollHeight - vc.clientHeight, subY - avgVy * dt));
      vc.scrollLeft = subX;
      vc.scrollTop = subY;

      vx *= decay;
      vy *= decay;
      if (Math.hypot(vx, vy) < 0.025) {
        this.flingRaf = null;
        onPanSettled();
        return;
      }
      this.flingRaf = requestAnimationFrame(step);
    };
    this.flingRaf = requestAnimationFrame(step);
  }

  _getPairMetrics(touches) {
    if (!touches || touches.length < 2) return null;
    const t0 = touches[0];
    const t1 = touches[1];
    return {
      midX: (t0.clientX + t1.clientX) / 2,
      midY: (t0.clientY + t1.clientY) / 2,
      dist: Math.max(8, Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY))
    };
  }

  _bindEvents() {
    const { viewerContainer: vc, state, onPanSettled } = this.opts;

    window.addEventListener('wheel', (e) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      if (!vc.contains(e.target) && e.target !== vc) return;
      let dy = e.deltaY;
      if (!dy) return;
      if (e.deltaMode === 1) dy *= 24;
      else if (e.deltaMode === 2) dy *= 120;
      const baseScale = this.pendingZoomTarget ? this.pendingZoomTarget.nextScale : state.scale;
      // Smooth monotonic exponential step without cliff discontinuities across touchpad pinch vs discrete wheel
      const step = (-dy * 0.0045) / (1 + Math.abs(dy) * 0.012);
      this.scheduleZoom(baseScale * Math.exp(step), e.clientX, e.clientY);
    }, { passive: false });

    const resetPointerTracking = () => {
      this.activeTouchPts.clear();
      this.rejectedTouchIds.clear();
      this.activePalms.clear();
      this.recentPalmZones = [];
      this.panState = null;
      this.pinchGesture = null;
    };

    vc.addEventListener('pointerdown', (e) => {
      if (e.pointerType !== 'touch') {
        this._stopFling();
        return;
      }
      const now = e.timeStamp || performance.now();
      const palmEnabled = isPalmRejectionEnabled(state);
      if (palmEnabled) {
        if (isPalmPointerEvent(e)) {
          this.rejectedTouchIds.add(e.pointerId);
          this._recordPalm(`p:${e.pointerId}`, e.clientX, e.clientY, now);
          this._abortTouchGesturesForPalm(now, e.clientX, e.clientY);
          this._notifyRejected(formatPalmBadge(e));
          return;
        }
        if (this._isInPalmHalo(e.clientX, e.clientY, now)) {
          this.rejectedTouchIds.add(e.pointerId);
          this._notifyRejected(formatPalmBadge(null));
          return;
        }
      }
      this._stopFling();
      this.activeTouchPts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (this.activeTouchPts.size >= 2) {
        if (this.panState) {
          try { vc.releasePointerCapture(this.panState.pointerId); } catch { /* ignore */ }
          this.panState = null;
        }
        for (const cancel of this.touchCancelers) cancel();
        return;
      }
      if (
        state.tool !== 'select' &&
        state.tool !== 'text-highlight' &&
        state.penOnly &&
        !this.pinchGesture &&
        !(e.target instanceof Element && e.target.closest('.floating-text-input, .lasso-action-bar'))
      ) {
        this.panState = {
          pointerId: e.pointerId,
          startX: e.clientX,
          startY: e.clientY,
          lastX: e.clientX,
          lastY: e.clientY,
          startT: now,
          lastT: now,
          moveT: now,
          vx: 0,
          vy: 0,
          startScrollLeft: vc.scrollLeft,
          startScrollTop: vc.scrollTop,
          subX: vc.scrollLeft,
          subY: vc.scrollTop,
          engaged: !palmEnabled
        };
        try { vc.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      }
    }, true);

    vc.addEventListener('pointermove', (e) => {
      if (e.pointerType !== 'touch') return;
      const nowMove = e.timeStamp || performance.now();
      const palmEnabled = isPalmRejectionEnabled(state);
      if (this.rejectedTouchIds.has(e.pointerId)) {
        if (this.activePalms.has(`p:${e.pointerId}`)) {
          this._recordPalm(`p:${e.pointerId}`, e.clientX, e.clientY, nowMove);
        }
        return;
      }
      if (palmEnabled && isPalmPointerEvent(e)) {
        this.rejectedTouchIds.add(e.pointerId);
        this.activeTouchPts.delete(e.pointerId);
        this._recordPalm(`p:${e.pointerId}`, e.clientX, e.clientY, nowMove);
        if (this.panState && this.panState.pointerId === e.pointerId) {
          const p = this.panState;
          this.panState = null;
          try { vc.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
          this._revertPanIfRecent(p, nowMove);
        } else {
          this._abortTouchGesturesForPalm(nowMove, e.clientX, e.clientY);
        }
        this._notifyRejected(formatPalmBadge(e));
        return;
      }
      if (this.activeTouchPts.has(e.pointerId)) {
        this.activeTouchPts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      }
      if (!this.panState || this.panState.pointerId !== e.pointerId || this.pinchGesture || this.activeTouchPts.size >= 2) {
        return;
      }

      const rawCoalesced = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : null;
      const events = rawCoalesced && rawCoalesced.length > 0 ? rawCoalesced : [e];
      for (const ev of events) {
        const now = ev.timeStamp || performance.now();
        if (!this.panState.engaged) {
          if (Math.hypot(ev.clientX - this.panState.startX, ev.clientY - this.panState.startY) < PAN_DEADZONE_PX) {
            this.panState.lastX = ev.clientX;
            this.panState.lastY = ev.clientY;
            this.panState.lastT = now;
            continue;
          }
          this.panState.engaged = true;
          this.panState.startT = now;
          this.panState.lastX = ev.clientX;
          this.panState.lastY = ev.clientY;
          this.panState.lastT = now;
          this.panState.moveT = now;
          continue;
        }
        const dx = ev.clientX - this.panState.lastX;
        const dy = ev.clientY - this.panState.lastY;
        const dt = Math.max(1, now - this.panState.lastT);
        this.panState.lastX = ev.clientX;
        this.panState.lastY = ev.clientY;
        this.panState.lastT = now;
        if (Math.abs(dx) > 0.2 || Math.abs(dy) > 0.2) {
          this.panState.moveT = now;
          const ivx = Math.max(-4.5, Math.min(4.5, dx / dt));
          const ivy = Math.max(-4.5, Math.min(4.5, dy / dt));
          this.panState.vx = this.panState.vx * 0.6 + ivx * 0.4;
          this.panState.vy = this.panState.vy * 0.6 + ivy * 0.4;
        }
        this.panState.subX = Math.max(0, Math.min(vc.scrollWidth - vc.clientWidth, this.panState.subX - dx));
        this.panState.subY = Math.max(0, Math.min(vc.scrollHeight - vc.clientHeight, this.panState.subY - dy));
      }
      if (this.panState.engaged) {
        vc.scrollLeft = this.panState.subX;
        vc.scrollTop = this.panState.subY;
      }
    }, true);

    const endTouchPoint = (e) => {
      if (e.pointerType !== 'touch') return;
      const now = e.timeStamp || performance.now();
      this.activeTouchPts.delete(e.pointerId);
      this._releasePalm(`p:${e.pointerId}`, now);
      if (this.rejectedTouchIds.delete(e.pointerId)) return;
      if (this.panState && this.panState.pointerId === e.pointerId) {
        const p = this.panState;
        this.panState = null;
        try { vc.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
        if (!p.engaged) return;
        if (e.type === 'pointerup' && now - p.moveT < 85 && Math.hypot(p.vx, p.vy) > 0.12) {
          this._startFling(p.vx, p.vy);
        } else {
          onPanSettled();
        }
      }
    };
    window.addEventListener('pointerup', endTouchPoint, true);
    window.addEventListener('pointercancel', endTouchPoint, true);
    window.addEventListener('blur', resetPointerTracking);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) resetPointerTracking();
    });

    const scanAndFilterTouches = (touches, palmEnabled, now) => {
      const list = Array.from(touches || []);
      if (!palmEnabled) return list;
      const valid = [];
      let sawPalm = null;
      let sawHalo = false;
      for (const t of list) {
        const tKey = `t:${t.identifier}`;
        if (isPalmTouch(t)) {
          this._recordPalm(tKey, t.clientX, t.clientY, now);
          this._abortTouchGesturesForPalm(now, t.clientX, t.clientY);
          sawPalm = t;
          continue;
        }
        if (this._isInPalmHalo(t.clientX, t.clientY, now)) {
          sawHalo = true;
          continue;
        }
        valid.push(t);
      }
      if (sawPalm) {
        this._notifyRejected(formatPalmBadge(sawPalm));
      } else if (sawHalo) {
        this._notifyRejected(formatPalmBadge(null));
      }
      return valid;
    };

    vc.addEventListener('touchstart', (e) => {
      if (!e.touches || e.touches.length === 0) return;
      const now = e.timeStamp || performance.now();
      const palmEnabled = isPalmRejectionEnabled(state);
      const validTouches = scanAndFilterTouches(e.touches, palmEnabled, now);
      // Critical: prevent native browser scroll/pan when an elbow/palm is down
      // so the resting palm neither drags the page nor hijacks focus from pen input.
      if (palmEnabled && (this.activePalms.size > 0 || validTouches.length < e.touches.length)) {
        if (validTouches.length < 2) {
          if (e.cancelable) e.preventDefault();
          return;
        }
      }
      if (e.touches.length < 2 || validTouches.length < 2) return;
      if (e.cancelable) e.preventDefault();
      for (const cancel of this.touchCancelers) cancel();
      const m = this._getPairMetrics(validTouches);
      if (m) {
        this.pinchGesture = {
          startDist: m.dist,
          startScale: state.scale,
          startScrollLeft: vc.scrollLeft,
          startScrollTop: vc.scrollTop,
          startT: now,
          prevMidX: m.midX,
          prevMidY: m.midY
        };
      }
    }, { passive: false });

    vc.addEventListener('touchmove', (e) => {
      if (!e.touches || e.touches.length === 0) return;
      const now = e.timeStamp || performance.now();
      const palmEnabled = isPalmRejectionEnabled(state);
      const validTouches = scanAndFilterTouches(e.touches, palmEnabled, now);
      if (palmEnabled && (this.activePalms.size > 0 || validTouches.length < e.touches.length) && validTouches.length < 2) {
        if (e.cancelable) e.preventDefault();
        this.pinchGesture = null;
        return;
      }
      if (e.touches.length < 2) return;
      if (validTouches.length < 2) {
        if (e.cancelable && this.pinchGesture) e.preventDefault();
        this.pinchGesture = null;
        return;
      }
      if (e.cancelable) e.preventDefault();
      const m = this._getPairMetrics(validTouches);
      if (!m) return;
      if (!this.pinchGesture) {
        for (const cancel of this.touchCancelers) cancel();
        this.pinchGesture = {
          startDist: m.dist,
          startScale: state.scale,
          startScrollLeft: vc.scrollLeft,
          startScrollTop: vc.scrollTop,
          startT: now,
          prevMidX: m.midX,
          prevMidY: m.midY
        };
        return;
      }
      const panDx = m.midX - this.pinchGesture.prevMidX;
      const panDy = m.midY - this.pinchGesture.prevMidY;
      this.scheduleZoom(
        this.pinchGesture.startScale * (m.dist / this.pinchGesture.startDist),
        m.midX,
        m.midY,
        panDx,
        panDy
      );
      this.pinchGesture.prevMidX = m.midX;
      this.pinchGesture.prevMidY = m.midY;
    }, { passive: false });

    const endTouchGesture = (e) => {
      const now = e.timeStamp || performance.now();
      if (e.changedTouches) {
        for (const t of Array.from(e.changedTouches)) {
          this._releasePalm(`t:${t.identifier}`, now);
        }
      }
      if (!e.touches || e.touches.length === 0) {
        this.activeTouchPts.clear();
        this.rejectedTouchIds.clear();
        for (const key of Array.from(this.activePalms.keys())) {
          this._releasePalm(key, now);
        }
        this.pinchGesture = null;
      } else if (e.touches.length < 2) {
        this.pinchGesture = null;
      }
    };
    vc.addEventListener('touchend', endTouchGesture, { passive: true });
    vc.addEventListener('touchcancel', endTouchGesture, { passive: true });
  }
}
