/**
 * Touch panning, momentum fling, two-finger pinch zoom, and rAF-throttled wheel zoom.
 */
export class TouchZoomController {
  /**
   * @param {{
   *   viewerContainer: HTMLElement,
   *   state: any,
   *   zoomToScale: (nextScale: number, ax?: number | null, ay?: number | null) => void,
   *   onPanSettled: () => void
   * }} opts
   */
  constructor(opts) {
    this.opts = opts;
    this.activeTouchPts = new Map();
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
    return Boolean(this.panState || this.flingRaf !== null);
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

    vc.addEventListener('pointerdown', (e) => {
      this._stopFling();
      if (e.pointerType !== 'touch') return;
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
        const now = e.timeStamp || performance.now();
        this.panState = {
          pointerId: e.pointerId,
          lastX: e.clientX,
          lastY: e.clientY,
          lastT: now,
          moveT: now,
          vx: 0,
          vy: 0,
          subX: vc.scrollLeft,
          subY: vc.scrollTop
        };
        try { vc.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      }
    }, true);

    vc.addEventListener('pointermove', (e) => {
      if (e.pointerType !== 'touch') return;
      if (this.activeTouchPts.has(e.pointerId)) {
        this.activeTouchPts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      }
      if (!this.panState || this.panState.pointerId !== e.pointerId || this.pinchGesture || this.activeTouchPts.size >= 2) {
        return;
      }

      const events = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [e];
      for (const ev of events) {
        const now = ev.timeStamp || performance.now();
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
      vc.scrollLeft = this.panState.subX;
      vc.scrollTop = this.panState.subY;
    }, true);

    const endTouchPoint = (e) => {
      if (e.pointerType !== 'touch') return;
      this.activeTouchPts.delete(e.pointerId);
      if (this.panState && this.panState.pointerId === e.pointerId) {
        const p = this.panState;
        this.panState = null;
        try { vc.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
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
    window.addEventListener('blur', () => this.activeTouchPts.clear());
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) this.activeTouchPts.clear();
    });

    vc.addEventListener('touchstart', (e) => {
      if (!e.touches || e.touches.length < 2) return;
      if (e.cancelable) e.preventDefault();
      for (const cancel of this.touchCancelers) cancel();
      const m = this._getPairMetrics(e.touches);
      if (m) {
        this.pinchGesture = {
          startDist: m.dist,
          startScale: state.scale,
          prevMidX: m.midX,
          prevMidY: m.midY
        };
      }
    }, { passive: false });

    vc.addEventListener('touchmove', (e) => {
      if (!e.touches || e.touches.length < 2) return;
      if (e.cancelable) e.preventDefault();
      const m = this._getPairMetrics(e.touches);
      if (!m) return;
      if (!this.pinchGesture) {
        for (const cancel of this.touchCancelers) cancel();
        this.pinchGesture = {
          startDist: m.dist,
          startScale: state.scale,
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
        this.pinchGesture = null;
      } else if (e.touches.length < 2) {
        this.pinchGesture = null;
      }
    };
    vc.addEventListener('touchend', endTouchGesture, { passive: true });
    vc.addEventListener('touchcancel', endTouchGesture, { passive: true });
  }
}
