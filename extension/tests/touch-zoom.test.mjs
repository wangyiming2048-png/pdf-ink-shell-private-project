import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PALM_MAX_DIM_PX,
  PALM_MAX_RADIUS_PX,
  PEN_COOLDOWN_MS,
  PEN_HOVER_TTL_MS,
  isPalmPointerEvent,
  isPalmRejectionEnabled,
  isPalmTouch,
  shouldBlockTouchForPen
} from '../src/touch-zoom.js';

test('isPalmPointerEvent flags oversized touch contacts only', () => {
  assert.equal(isPalmPointerEvent({ pointerType: 'touch', width: PALM_MAX_DIM_PX + 1, height: 10 }), true);
  assert.equal(isPalmPointerEvent({ pointerType: 'touch', width: 10, height: PALM_MAX_DIM_PX + 2 }), true);
  assert.equal(isPalmPointerEvent({ pointerType: 'touch', width: PALM_MAX_DIM_PX, height: PALM_MAX_DIM_PX }), false);
  assert.equal(isPalmPointerEvent({ pointerType: 'touch', width: 1, height: 1 }), false);
  assert.equal(isPalmPointerEvent({ pointerType: 'pen', width: 80, height: 80 }), false);
  assert.equal(isPalmPointerEvent({ pointerType: 'mouse', width: 80, height: 80 }), false);
});

test('isPalmTouch flags oversized TouchEvent radiusX/radiusY', () => {
  assert.equal(isPalmTouch({ radiusX: PALM_MAX_RADIUS_PX + 0.5, radiusY: 5 }), true);
  assert.equal(isPalmTouch({ radiusX: 5, radiusY: PALM_MAX_RADIUS_PX + 1 }), true);
  assert.equal(isPalmTouch({ radiusX: PALM_MAX_RADIUS_PX, radiusY: PALM_MAX_RADIUS_PX }), false);
  assert.equal(isPalmTouch({}), false);
});

test('isPalmRejectionEnabled applies only to penOnly annotate tools', () => {
  assert.equal(isPalmRejectionEnabled({ mode: 'annotate', penOnly: true, tool: 'pen' }), true);
  assert.equal(isPalmRejectionEnabled({ mode: 'annotate', penOnly: true, tool: 'highlighter' }), true);
  assert.equal(isPalmRejectionEnabled({ mode: 'annotate', penOnly: true, tool: 'eraser' }), true);
  assert.equal(isPalmRejectionEnabled({ mode: 'annotate', penOnly: true, tool: 'lasso' }), true);
  assert.equal(isPalmRejectionEnabled({ mode: 'annotate', penOnly: true, tool: 'select' }), false);
  assert.equal(isPalmRejectionEnabled({ mode: 'annotate', penOnly: true, tool: 'text-highlight' }), false);
  assert.equal(isPalmRejectionEnabled({ mode: 'annotate', penOnly: false, tool: 'pen' }), false);
  assert.equal(isPalmRejectionEnabled({ mode: 'view', penOnly: true, tool: 'pen' }), false);
});

test('shouldBlockTouchForPen respects active pen, 600ms cooldown, and hover TTL', () => {
  assert.equal(shouldBlockTouchForPen({ downPointers: new Set([1]), lastUpAt: null, lastHoverAt: null }, 1000), true);
  assert.equal(shouldBlockTouchForPen({ downPointers: new Set(), lastUpAt: 1000, lastHoverAt: null }, 1000 + PEN_COOLDOWN_MS - 1), true);
  assert.equal(shouldBlockTouchForPen({ downPointers: new Set(), lastUpAt: 1000, lastHoverAt: null }, 1000 + PEN_COOLDOWN_MS), false);
  assert.equal(shouldBlockTouchForPen({ downPointers: new Set(), lastUpAt: null, lastHoverAt: 2000 }, 2000 + PEN_HOVER_TTL_MS - 1), true);
  assert.equal(shouldBlockTouchForPen({ downPointers: new Set(), lastUpAt: null, lastHoverAt: 2000 }, 2000 + PEN_HOVER_TTL_MS), false);
  assert.equal(shouldBlockTouchForPen({ downPointers: new Set(), lastUpAt: null, lastHoverAt: null }, 5000), false);
});
