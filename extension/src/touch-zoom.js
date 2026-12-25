export const PALM_MAX_DIM_PX = 36;
export const PALM_MAX_RADIUS_PX = 18;
export const PEN_COOLDOWN_MS = 600;
export const PEN_HOVER_TTL_MS = 250;
export const PAN_DEADZONE_PX = 12;
export const REVERT_WINDOW_MS = 300;
export const REVERT_MAX_SCROLL_PX = 80;

export function isPalmPointerEvent(e) {
  if (!e || e.pointerType !== 'touch') return false;
  const w = Number(e.width) || 0;
  const h = Number(e.height) || 0;
  return Math.max(w, h) > PALM_MAX_DIM_PX;
}

export function isPalmTouch(t) {
  if (!t) return false;
  const rx = Number(t.radiusX) || 0;
  const ry = Number(t.radiusY) || 0;
  return Math.max(rx, ry) > PALM_MAX_RADIUS_PX;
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

export function shouldBlockTouchForPen(
  penState,
  now,
  cooldownMs = PEN_COOLDOWN_MS,
  hoverTtlMs = PEN_HOVER_TTL_MS
) {
  if (!penState) return false;
  if (penState.downPointers && penState.downPointers.size > 0) return true;
  if (penState.lastUpAt !== null && now - penState.lastUpAt < cooldownMs) return true;
  if (penState.lastHoverAt !== null && now - penState.lastHoverAt < hoverTtlMs) return true;
  return false;
}

/**
 * Touch panning, momentum fling, two-finger pinch zoom, rAF-throttled wheel zoom,
 * and pen-priority palm/elbow rejection.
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
    this.pinchGesture = null;
    this.touchCancelers = new Set();
    this.panState = null;
    this.flingRaf = null;
    this.pendingZoomFrame = null;
    this.pendingZoomTarget = null;
    this.pendingPanX = 0;
    this.pendingPanY = 0;
    this.penDownPointers = new Set();
    this.lastPenUpAt = null;
    this.lastPenHoverAt = null;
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

  _isPenLockActive(now) {
    return shouldBlockTouchForPen(
      {
        downPointers: this.penDownPointers,
        lastUpAt: this.lastPenUpAt,
        lastHoverAt: this.lastPenHoverAt
      },
      now
    );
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

  _abortTouchGesturesForPen(now, allowRevert = true) {
    const { viewerContainer: vc } = this.opts;
    this._stopFling();
    if (this.panState) {
      const p = this.panState;
      this.panState = null;
      try { vc.releasePointerCapture(p.pointerId); } catch { /* ignore */ }
      if (allowRevert && p.engaged && now - p.startT < REVERT_WINDOW_MS) {
        const moved = Math.hypot(vc.scrollLeft - p.startScrollLeft, vc.scrollTop - p.startScrollTop);
        if (moved < REVERT_MAX_SCROLL_PX) {
          vc.scrollLeft = p.startScrollLeft;
          vc.scrollTop = p.startScrollTop;
        }
      }
    }
    if (this.pinchGesture) {
      const pg = this.pinchGesture;
      this.pinchGesture = null;
      this._clearPendingZoom();
      if (allowRevert && now - pg.startT < REVERT_WINDOW_MS) {
        this.opts.zoomToScale(pg.startScale);
        vc.scrollLeft = pg.startScrollLeft;
        vc.scrollTop = pg.startScrollTop;
      }
    } else {
      this._clearPendingZoom();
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
      this.penDownPointers.clear();
      this.lastPenHoverAt = null;
      this.panState = null;
      this.pinchGesture = null;
    };

    window.addEventListener('pointerdown', (e) => {
      if (e.pointerType !== 'pen') return;
      const now = e.timeStamp || performance.now();
      this.penDownPointers.add(e.pointerId);
      if (isPalmRejectionEnabled(state)) {
        this._abortTouchGesturesForPen(now, true);
      }
    }, true);

    window.addEventListener('pointermove', (e) => {
      if (e.pointerType !== 'pen') return;
      const now = e.timeStamp || performance.now();
      if (!this.penDownPointers.has(e.pointerId)) {
        this.lastPenHoverAt = now;
        if (isPalmRejectionEnabled(state) && this.panState && !this.panState.engaged) {
          this._abortTouchGesturesForPen(now, false);
        }
      }
    }, true);

    const endPenPoint = (e) => {
      if (e.pointerType !== 'pen') return;
      const now = e.timeStamp || performance.now();
      if (this.penDownPointers.delete(e.pointerId)) {
        this.lastPenUpAt = now;
      }
    };
    window.addEventListener('pointerup', endPenPoint, true);
    window.addEventListener('pointercancel', endPenPoint, true);
    window.addEventListener('pointerleave', (e) => {
      if (e.pointerType === 'pen') {
        this.lastPenHoverAt = null;
      }
    }, true);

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
          this._notifyRejected('palm·面积过大');
          return;
        }
        if (this._isPenLockActive(now)) {
          this.rejectedTouchIds.add(e.pointerId);
          this._notifyRejected('touch·防误触');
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
      if (this.rejectedTouchIds.has(e.pointerId)) return;
      const nowMove = e.timeStamp || performance.now();
      const palmEnabled = isPalmRejectionEnabled(state);
      if (palmEnabled && isPalmPointerEvent(e)) {
        this.rejectedTouchIds.add(e.pointerId);
        this.activeTouchPts.delete(e.pointerId);
        if (this.panState && this.panState.pointerId === e.pointerId) {
          const p = this.panState;
          this.panState = null;
          try { vc.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
          if (p.engaged && nowMove - p.startT < REVERT_WINDOW_MS) {
            const moved = Math.hypot(vc.scrollLeft - p.startScrollLeft, vc.scrollTop - p.startScrollTop);
            if (moved < REVERT_MAX_SCROLL_PX) {
              vc.scrollLeft = p.startScrollLeft;
              vc.scrollTop = p.startScrollTop;
            }
          }
        }
        this._notifyRejected('palm·面积过大');
        return;
      }
      if (this.activeTouchPts.has(e.pointerId)) {
        this.activeTouchPts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      }
      if (!this.panState || this.panState.pointerId !== e.pointerId || this.pinchGesture || this.activeTouchPts.size >= 2) {
        return;
      }
      if (palmEnabled && this._isPenLockActive(nowMove)) {
        this._abortTouchGesturesForPen(nowMove, true);
        this._notifyRejected('touch·防误触');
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
      this.activeTouchPts.delete(e.pointerId);
      if (this.rejectedTouchIds.delete(e.pointerId)) return;
      if (this.panState && this.panState.pointerId === e.pointerId) {
        const p = this.panState;
        this.panState = null;
        try { vc.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
        if (!p.engaged) return;
        const now = e.timeStamp || performance.now();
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

    const getValidTouches = (touches, palmEnabled) => {
      const list = Array.from(touches || []);
      if (!palmEnabled) return list;
      const valid = list.filter((t) => !isPalmTouch(t));
      if (valid.length < list.length) {
        this._notifyRejected('palm·面积过大');
      }
      return valid;
    };

    vc.addEventListener('touchstart', (e) => {
      if (!e.touches || e.touches.length < 2) return;
      const now = e.timeStamp || performance.now();
      const palmEnabled = isPalmRejectionEnabled(state);
      if (palmEnabled && this._isPenLockActive(now)) {
        if (e.cancelable) e.preventDefault();
        this.pinchGesture = null;
        this._notifyRejected('touch·防误触');
        return;
      }
      const validTouches = getValidTouches(e.touches, palmEnabled);
      if (validTouches.length < 2) return;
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
      if (!e.touches || e.touches.length < 2) return;
      const now = e.timeStamp || performance.now();
      const palmEnabled = isPalmRejectionEnabled(state);
      if (palmEnabled && this._isPenLockActive(now)) {
        if (e.cancelable) e.preventDefault();
        this._abortTouchGesturesForPen(now, true);
        this._notifyRejected('touch·防误触');
        return;
      }
      const validTouches = getValidTouches(e.touches, palmEnabled);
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
      if (!e.touches || e.touches.length === 0) {
        this.activeTouchPts.clear();
        this.rejectedTouchIds.clear();
        this.pinchGesture = null;
      } else if (e.touches.length < 2) {
        this.pinchGesture = null;
      }
    };
    vc.addEventListener('touchend', endTouchGesture, { passive: true });
    vc.addEventListener('touchcancel', endTouchGesture, { passive: true });
  }
}
