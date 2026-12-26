// Thin adapter over direct upstream swimmingbrain/brainotes (MIT) modules
import { euro, newEuro, refit } from './brainotes-smooth.js';
import { recognize } from './brainotes-snap.js';
import { mapPressure } from './brainotes-stroke.js';

export { euro, mapPressure, newEuro, recognize, refit };

export function createEuroFilter(minCutoff = 2.5, beta = 0.1) {
  return newEuro(minCutoff, beta);
}

export function stepEuroFilter(filter, x, y, timeMs) {
  euro(filter, x, y, timeMs);
  return [filter.x, filter.y];
}

export function refitStroke(points, width = 2.2, maxMove = 1.5) {
  return refit(points, width, maxMove);
}

const HEAD_ANGLE = (28 * Math.PI) / 180;

export function snappedToPoints(snapped) {
  const { kind, x1, y1, x2, y2 } = snapped;
  if (kind === 'line') {
    const steps = 16;
    const pts = [];
    for (let i = 0; i <= steps; i += 1) {
      const t = i / steps;
      pts.push([x1 + (x2 - x1) * t, y1 + (y2 - y1) * t, 0.5]);
    }
    return pts;
  }

  if (kind === 'arrow') {
    const len = Math.hypot(x2 - x1, y2 - y1);
    const h = Math.min(len * 0.45, 16);
    const angle = Math.atan2(y2 - y1, x2 - x1) + Math.PI;
    const ax = x2 + Math.cos(angle - HEAD_ANGLE) * h;
    const ay = y2 + Math.sin(angle - HEAD_ANGLE) * h;
    const bx = x2 + Math.cos(angle + HEAD_ANGLE) * h;
    const by = y2 + Math.sin(angle + HEAD_ANGLE) * h;
    const pts = [];
    for (let i = 0; i <= 14; i += 1) {
      const t = i / 14;
      pts.push([x1 + (x2 - x1) * t, y1 + (y2 - y1) * t, 0.5]);
    }
    pts.push([ax, ay, 0.5], [x2, y2, 0.5], [bx, by, 0.5]);
    return pts;
  }

  if (kind === 'rect') {
    const pts = [];
    const segs = 6;
    const corners = [
      [x1, y1],
      [x2, y1],
      [x2, y2],
      [x1, y2],
      [x1, y1]
    ];
    for (let c = 0; c < 4; c += 1) {
      const [sx, sy] = corners[c];
      const [ex, ey] = corners[c + 1];
      for (let i = 0; i < segs; i += 1) {
        const t = i / segs;
        pts.push([sx + (ex - sx) * t, sy + (ey - sy) * t, 0.5]);
      }
    }
    pts.push([x1, y1, 0.5]);
    return pts;
  }

  // ellipse
  const cx = (x1 + x2) / 2;
  const cy = (y1 + y2) / 2;
  const rx = Math.abs(x2 - x1) / 2;
  const ry = Math.abs(y2 - y1) / 2;
  const pts = [];
  for (let i = 0; i <= 48; i += 1) {
    const a = (i / 48) * Math.PI * 2;
    pts.push([cx + Math.cos(a) * rx, cy + Math.sin(a) * ry, 0.5]);
  }
  return pts;
}

/**
 * Convert raw/smoothed points [x, y, p][] into a snapped geometric stroke via brainotes' recognize().
 * Supports line, arrow, rect, and ellipse.
 */
export function snapStrokeIfShape(points, minSize = 28) {
  if (!points || points.length < 3) return null;
  const xy = new Float64Array(points.length * 2);
  for (let i = 0; i < points.length; i += 1) {
    xy[i * 2] = points[i][0];
    xy[i * 2 + 1] = points[i][1];
  }
  const snapped = recognize(xy, minSize);
  if (!snapped) return null;
  return {
    shape: snapped.kind,
    snapped,
    points: snappedToPoints(snapped)
  };
}
