import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PALM_HALO_PX,
  PALM_HOLD_MS,
  PALM_MAX_AREA_PX2,
  PALM_MAX_DIM_PX,
  PALM_MAX_RADIUS_PX,
  formatPalmBadge,
  isNearPalmZone,
  isPalmPointerEvent,
  isPalmRejectionEnabled,
  isPalmTouch
} from '../src/touch-zoom.js';

test('isPalmPointerEvent flags oversized dimension and ellipse area on touch only', () => {
  assert.equal(isPalmPointerEvent({ pointerType: 'touch', width: PALM_MAX_DIM_PX + 1, height: 8 }), true);
  assert.equal(isPalmPointerEvent({ pointerType: 'touch', width: 8, height: PALM_MAX_DIM_PX + 2 }), true);
  // 23x23 ellipse area = pi/4 * 529 ≈ 415 > 380 even though max dim <= 22? No, 22x22 -> pi/4 * 484 ≈ 380.13 > 380
  assert.equal(isPalmPointerEvent({ pointerType: 'touch', width: 22, height: 22 }), true);
  // 20x20 ellipse area = pi/4 * 400 ≈ 314 <= 380 -> fingertip allowed
  assert.equal(isPalmPointerEvent({ pointerType: 'touch', width: 20, height: 20 }), false);
  assert.equal(isPalmPointerEvent({ pointerType: 'touch', width: 1, height: 1 }), false);
  assert.equal(isPalmPointerEvent({ pointerType: 'pen', width: 80, height: 80 }), false);
  assert.equal(isPalmPointerEvent({ pointerType: 'mouse', width: 80, height: 80 }), false);
  assert.ok(PALM_MAX_AREA_PX2 > 0);
});

test('isPalmTouch flags oversized radius and ellipse area', () => {
  assert.equal(isPalmTouch({ radiusX: PALM_MAX_RADIUS_PX + 0.5, radiusY: 4 }), true);
  assert.equal(isPalmTouch({ radiusX: 4, radiusY: PALM_MAX_RADIUS_PX + 1 }), true);
  // r=11x11 ellipse area = pi * 121 ≈ 380.13 > 380
  assert.equal(isPalmTouch({ radiusX: 11, radiusY: 11 }), true);
  // r=10x10 ellipse area = pi * 100 ≈ 314 <= 380
  assert.equal(isPalmTouch({ radiusX: 10, radiusY: 10 }), false);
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

test('isNearPalmZone matches active palms and unexpired hold zones within halo', () => {
  const active = new Map([['p:1', { x: 400, y: 500 }]]);
  const recent = [{ x: 100, y: 100, expiresAt: 1000 + PALM_HOLD_MS }];
  assert.equal(isNearPalmZone(400 + PALM_HALO_PX, 500, 1000, active, []), true);
  assert.equal(isNearPalmZone(400 + PALM_HALO_PX + 1, 500, 1000, active, []), false);
  assert.equal(isNearPalmZone(120, 120, 1000 + PALM_HOLD_MS - 1, new Map(), recent), true);
  assert.equal(isNearPalmZone(120, 120, 1000 + PALM_HOLD_MS, new Map(), recent), false);
});

test('formatPalmBadge prints exact contact size or halo label', () => {
  assert.equal(formatPalmBadge({ width: 42.4, height: 37.8 }), 'palm·42×38');
  assert.equal(formatPalmBadge({ radiusX: 19.6, radiusY: 16.2 }), 'palm·r20×16');
  assert.equal(formatPalmBadge(null), 'palm·邻近屏蔽');
});
