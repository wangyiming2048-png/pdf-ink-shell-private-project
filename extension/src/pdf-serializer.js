import {
  PDFArray,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFString
} from '@cantoo/pdf-lib';
import { getStroke } from 'perfect-freehand';
import { mapPressure, unscaledOutlineOf } from './brainotes-stroke.js';

export function hexToRgb01(hex) {
  const clean = (hex || '#111827').replace('#', '').trim();
  const full = clean.length === 3
    ? clean.split('').map((c) => c + c).join('')
    : clean.padEnd(6, '0').slice(0, 6);
  const num = parseInt(full, 16);
  return {
    r: ((num >> 16) & 255) / 255,
    g: ((num >> 8) & 255) / 255,
    b: (num & 255) / 255
  };
}

/**
 * Generate a closed polygon outline in CSS/top-left unscaled PDF-point coordinates.
 * @param {Array<[number, number, number]>} points - [x, y, pressure] in PDF points (top-left origin)
 * @param {{ size?: number, taper?: boolean, isHighlighter?: boolean }} opts
 * @returns {Array<[number, number]>}
 */
export function buildStrokeOutline(points, opts = {}) {
  if (!points || points.length === 0) return [];
  const size = opts.size ?? 3.5;
  const isHighlighter = Boolean(opts.isHighlighter);
  const taper = isHighlighter ? false : opts.taper !== false;
  const penType = isHighlighter ? 'highlighter' : (opts.penType || (taper ? 'fountain' : 'ballpoint'));

  const inferredPressure = points.some(
    (p) => typeof p[2] === 'number' && p[2] > 0 && Math.abs(p[2] - 0.5) > 0.01
  );
  const hasRealPressure = typeof opts.hasHardwarePressure === 'boolean'
    ? opts.hasHardwarePressure
    : inferredPressure;

  // If only a single dot, duplicate slightly so outline renders a clean tap dot
  const normalizedPoints = points.length === 1
    ? [points[0], [points[0][0] + 0.01, points[0][1] + 0.01, points[0][2] ?? 0.5]]
    : points;

  if (isHighlighter) {
    return unscaledOutlineOf(normalizedPoints, 'highlighter', Math.max(size, 6));
  }

  if (hasRealPressure) {
    // Avoid double-mapping when viewer.js already ran mapPressure(raw, sensitivity)
    const mapped = opts.pressureMapped
      ? normalizedPoints
      : normalizedPoints.map(([x, y, p]) => [x, y, mapPressure(p ?? 0.5, opts.sensitivity ?? 0.5)]);
    return unscaledOutlineOf(mapped, penType, size);
  }

  // Fallback simulatePressure for mouse without stylus hardware pressure,
  // scaled by PF_SCALE (4) to match brainotes-stroke.js and avoid short-stroke truncation.
  const PF_SCALE = 4;
  const isFountain = penType === 'fountain' && taper;
  const scaledPts = normalizedPoints.map(([x, y, p]) => [x * PF_SCALE, y * PF_SCALE, p ?? 0.5]);
  let pathLen = 0;
  for (let i = 1; i < scaledPts.length; i += 1) {
    pathLen += Math.hypot(scaledPts[i][0] - scaledPts[i - 1][0], scaledPts[i][1] - scaledPts[i - 1][1]);
  }
  const scaledSize = size * PF_SCALE;
  const room = pathLen * 0.4;
  const startTaper = isFountain ? Math.min(scaledSize * 1.5, room * 0.4) : 0;
  const endTaper = isFountain ? Math.min(scaledSize * 3.5, room * 0.6) : 0;
  return getStroke(scaledPts, {
    size: scaledSize,
    thinning: isFountain ? 0.6 : 0.15,
    smoothing: 0.25,
    streamline: 0,
    simulatePressure: isFountain,
    start: { cap: true, taper: startTaper },
    end: { cap: true, taper: endTaper }
  }).map(([x, y]) => [x / PF_SCALE, y / PF_SCALE]);
}

function getPageTransformHelpers(page) {
  const media = typeof page.getMediaBox === 'function' ? page.getMediaBox() : { x: 0, y: 0, ...page.getSize() };
  const crop = typeof page.getCropBox === 'function' ? page.getCropBox() : null;
  let boxX = media.x || 0;
  let boxY = media.y || 0;
  let rawW = media.width;
  let rawH = media.height;
  if (crop) {
    const x1 = Math.max(media.x || 0, crop.x || 0);
    const y1 = Math.max(media.y || 0, crop.y || 0);
    const x2 = Math.min((media.x || 0) + media.width, (crop.x || 0) + crop.width);
    const y2 = Math.min((media.y || 0) + media.height, (crop.y || 0) + crop.height);
    if (x2 > x1 && y2 > y1) {
      boxX = x1;
      boxY = y1;
      rawW = x2 - x1;
      rawH = y2 - y1;
    }
  }
  const rot = (((page.getRotation()?.angle || 0) % 360) + 360) % 360;
  const visW = rot === 90 || rot === 270 ? rawH : rawW;
  const visH = rot === 90 || rot === 270 ? rawW : rawH;

  const visToPdf = (vx, vy) => {
    if (rot === 90) return [boxX + vy, boxY + vx];
    if (rot === 180) return [boxX + rawW - vx, boxY + vy];
    if (rot === 270) return [boxX + rawW - vy, boxY + rawH - vx];
    return [boxX + vx, boxY + rawH - vy];
  };

  const pdfToVis = (px, py) => {
    const lx = px - boxX;
    const ly = py - boxY;
    if (rot === 90) return [ly, lx];
    if (rot === 180) return [rawW - lx, ly];
    if (rot === 270) return [rawH - ly, rawW - lx];
    return [lx, rawH - ly];
  };

  return { boxX, boxY, rawW, rawH, rot, visW, visH, visToPdf, pdfToVis };
}

function rgbArrayToHex(colorArr) {
  if (!colorArr || typeof colorArr.size !== 'function' || colorArr.size() < 3) return '';
  const comps = [];
  for (let i = 0; i < 3; i += 1) {
    const n = colorArr.lookupMaybe(i, PDFNumber);
    const v = n ? Math.max(0, Math.min(255, Math.round(n.asNumber() * 255))) : 0;
    comps.push(v.toString(16).padStart(2, '0'));
  }
  return `#${comps.join('')}`;
}

async function loadPdfDocument(pdfBytes, { allowIgnoreEncryption = false } = {}) {
  try {
    return await PDFDocument.load(pdfBytes, {
      password: '',
      updateMetadata: false
    });
  } catch (err) {
    if (!allowIgnoreEncryption) {
      const encErr = new Error('该 PDF 受密码或加密保护，禁止原地覆盖保存（请使用「下载副本」尝试导出）');
      encErr.code = 'ENCRYPTED_PDF';
      encErr.cause = err;
      throw encErr;
    }
    return PDFDocument.load(pdfBytes, {
      ignoreEncryption: true,
      updateMetadata: false
    });
  }
}

/**
 * Inspect existing /Ink, /FreeText, and /Highlight annotations on each page so
 * the eraser and Annotations sidebar work consistently even on rotated pages.
 */
export async function listExistingAnnotations(pdfBytes) {
  const pdfDoc = await loadPdfDocument(pdfBytes, { allowIgnoreEncryption: true });
  const pages = pdfDoc.getPages();
  const result = [];

  for (let pIdx = 0; pIdx < pages.length; pIdx += 1) {
    const page = pages[pIdx];
    const { rawH: pageHeight, rot, pdfToVis } = getPageTransformHelpers(page);
    const annots = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
    const pageItems = [];

    if (annots) {
      for (let i = 0; i < annots.size(); i += 1) {
        const dict = annots.lookupMaybe(i, Object);
        if (!dict || typeof dict.lookupMaybe !== 'function') continue;
        const subtypeObj = dict.lookupMaybe(PDFName.of('Subtype'), PDFName);
        const subtype = subtypeObj ? subtypeObj.decodeText() : '';
        if (subtype !== 'Ink' && subtype !== 'FreeText' && subtype !== 'Highlight') continue;

        const rectArr = dict.lookupMaybe(PDFName.of('Rect'), PDFArray);
        if (!rectArr || rectArr.size() < 4) continue;
        const nums = [];
        for (let k = 0; k < 4; k += 1) {
          const n = rectArr.lookupMaybe(k, PDFNumber);
          nums.push(n ? n.asNumber() : 0);
        }
        const [v1x, v1y] = pdfToVis(nums[0], nums[1]);
        const [v2x, v2y] = pdfToVis(nums[2], nums[3]);
        const visRect = [
          Math.min(v1x, v2x),
          Math.min(v1y, v2y),
          Math.max(v1x, v2x),
          Math.max(v1y, v2y)
        ];

        let contents = '';
        const cObj = dict.lookupMaybe(PDFName.of('Contents'), PDFHexString) || dict.lookupMaybe(PDFName.of('Contents'), PDFString);
        if (cObj && typeof cObj.decodeText === 'function') {
          try {
            contents = cObj.decodeText().trim();
          } catch {
            contents = '';
          }
        }
        const cArr = dict.lookupMaybe(PDFName.of('C'), PDFArray);
        const colorHex = rgbArrayToHex(cArr);

        pageItems.push({
          annotIndex: i,
          subtype,
          rectPdf: nums,
          visRect,
          pageHeight,
          rotation: rot,
          contents,
          colorHex
        });
      }
    }
    result.push(pageItems);
  }
  return result;
}

/**
 * Apply added ink strokes, added FreeText notes, and deleted existing annotations
 * directly into the PDF using standard /Ink + /AP and /FreeText + /AP objects.
 */
export async function applyAnnotationsToPdf(originalPdfBytes, changes, options = {}) {
  const {
    addedStrokes = [],
    addedTexts = [],
    addedHighlights = [],
    deletedAnnotIndicesByPage = {}
  } = changes || {};

  const pdfDoc = await loadPdfDocument(originalPdfBytes, {
    allowIgnoreEncryption: Boolean(options.allowIgnoreEncryption)
  });
  const pages = pdfDoc.getPages();

  // 1. Remove erased pre-existing annotations (descending order per page)
  for (const [pageIdxStr, indices] of Object.entries(deletedAnnotIndicesByPage)) {
    const pageIdx = Number(pageIdxStr);
    if (!Number.isInteger(pageIdx) || pageIdx < 0 || pageIdx >= pages.length) continue;
    const page = pages[pageIdx];
    const annots = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
    if (!annots) continue;

    const uniqueSortedDesc = [...new Set(indices)].sort((a, b) => b - a);
    for (const idx of uniqueSortedDesc) {
      if (idx >= 0 && idx < annots.size()) {
        annots.remove(idx);
      }
    }
  }

  // Helper to ensure page has /Annots PDFArray
  const getOrCreateAnnots = (page) => {
    let annots = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
    if (!annots) {
      annots = pdfDoc.context.obj([]);
      page.node.set(PDFName.of('Annots'), annots);
    }
    return annots;
  };

  // 2. Embed added Ink strokes as standard /Subtype /Ink with variable-width /AP stream
  for (const stroke of addedStrokes) {
    const page = pages[stroke.pageIndex];
    if (!page || !stroke.points || stroke.points.length === 0) continue;

    const { visToPdf } = getPageTransformHelpers(page);
    const isHighlighter = stroke.kind === 'highlighter';
    const opacity = typeof stroke.opacity === 'number'
      ? stroke.opacity
      : (isHighlighter ? 0.35 : 1.0);
    const { r, g, b } = hexToRgb01(stroke.color);

    const outlineCss = buildStrokeOutline(stroke.points, {
      size: stroke.size,
      taper: stroke.taper,
      penType: stroke.penType,
      hasHardwarePressure: stroke.hasHardwarePressure,
      pressureMapped: stroke.pressureMapped,
      isHighlighter
    });
    if (outlineCss.length < 3) continue;

    // Convert outline points from top-left visual CSS PDF-pt coords to PDF MediaBox coords (handling /Rotate)
    const outlinePdf = outlineCss.map(([x, y]) => visToPdf(x, y));

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const [px, py] of outlinePdf) {
      if (px < minX) minX = px;
      if (py < minY) minY = py;
      if (px > maxX) maxX = px;
      if (py > maxY) maxY = py;
    }

    const pad = 2;
    const rect = [minX - pad, minY - pad, maxX + pad, maxY + pad];

    // Exact cubic elevation of quadratic midpoint Bezier curves (matches Canvas2D live preview)
    const nPts = outlinePdf.length;
    const first = outlinePdf[0];
    const last = outlinePdf[nPts - 1];
    let prevX = (last[0] + first[0]) / 2;
    let prevY = (last[1] + first[1]) / 2;
    const cmdParts = [`${prevX.toFixed(2)} ${prevY.toFixed(2)} m`];
    for (let i = 0; i < nPts; i += 1) {
      const a = outlinePdf[i];
      const b = outlinePdf[i + 1 === nPts ? 0 : i + 1];
      const endX = (a[0] + b[0]) / 2;
      const endY = (a[1] + b[1]) / 2;
      const c1x = prevX + (2 / 3) * (a[0] - prevX);
      const c1y = prevY + (2 / 3) * (a[1] - prevY);
      const c2x = endX + (2 / 3) * (a[0] - endX);
      const c2y = endY + (2 / 3) * (a[1] - endY);
      cmdParts.push(
        `${c1x.toFixed(2)} ${c1y.toFixed(2)} ${c2x.toFixed(2)} ${c2y.toFixed(2)} ${endX.toFixed(2)} ${endY.toFixed(2)} c`
      );
      prevX = endX;
      prevY = endY;
    }
    const pathCmds = `${cmdParts.join(' ')} h f`;

    let resourcesDict;
    let gsPrefix = '';
    if (opacity < 0.999) {
      const gsDict = pdfDoc.context.obj({
        Type: 'ExtGState',
        ca: opacity,
        CA: opacity,
        BM: isHighlighter ? PDFName.of('Multiply') : PDFName.of('Normal')
      });
      resourcesDict = pdfDoc.context.obj({
        ExtGState: { GS1: gsDict }
      });
      gsPrefix = '/GS1 gs ';
    }

    const streamStr = `q ${gsPrefix}${r.toFixed(4)} ${g.toFixed(4)} ${b.toFixed(4)} rg ${pathCmds} Q`;

    const formProps = {
      Type: 'XObject',
      Subtype: 'Form',
      FormType: 1,
      BBox: rect,
      Matrix: [1, 0, 0, 1, 0, 0]
    };
    if (resourcesDict) {
      formProps.Resources = resourcesDict;
    }

    const appStream = pdfDoc.context.flateStream(streamStr, formProps);
    const appStreamRef = pdfDoc.context.register(appStream);

    // Standard fallback /InkList centerline coordinates
    const flatCenterline = [];
    for (const pt of stroke.points) {
      const [px, py] = visToPdf(pt[0], pt[1]);
      flatCenterline.push(Number(px.toFixed(2)), Number(py.toFixed(2)));
    }
    if (flatCenterline.length === 2) {
      flatCenterline.push(flatCenterline[0] + 0.1, flatCenterline[1] + 0.1);
    }

    const inkAnnotDict = pdfDoc.context.obj({
      Type: 'Annot',
      Subtype: 'Ink',
      Rect: rect,
      C: [r, g, b],
      CA: opacity,
      BS: {
        W: isHighlighter ? Math.max(stroke.size || 2, 6) : (stroke.size || 2),
        S: 'S'
      },
      InkList: [flatCenterline],
      AP: {
        N: appStreamRef
      },
      F: 4,
      T: PDFHexString.fromText('Chrome PDF Ink Bridge')
    });

    const annotRef = pdfDoc.context.register(inkAnnotDict);
    getOrCreateAnnots(page).push(annotRef);
  }

  // 3. Embed added FreeText notes as standard /Subtype /FreeText with Unicode /Contents + crisp PNG /AP
  for (const item of addedTexts) {
    const page = pages[item.pageIndex];
    if (!page || !item.text || !item.pngBytes) continue;

    const { visToPdf } = getPageTransformHelpers(page);
    const w = Math.max(item.width || 60, 10);
    const h = Math.max(item.height || 20, 10);
    const [blX, blY] = visToPdf(item.x, item.y + h);
    const [brX, brY] = visToPdf(item.x + w, item.y + h);
    const [tlX, tlY] = visToPdf(item.x, item.y);
    const [trX, trY] = visToPdf(item.x + w, item.y);
    const rect = [
      Math.min(blX, brX, tlX, trX),
      Math.min(blY, brY, tlY, trY),
      Math.max(blX, brX, tlX, trX),
      Math.max(blY, brY, tlY, trY)
    ];

    const embeddedPng = await pdfDoc.embedPng(item.pngBytes);
    const imageRef = embeddedPng.ref;

    const xObjResources = pdfDoc.context.obj({
      XObject: {
        Im0: imageRef
      }
    });

    const a = brX - blX;
    const b = brY - blY;
    const c = tlX - blX;
    const d = tlY - blY;
    const apContent = `q ${a.toFixed(3)} ${b.toFixed(3)} ${c.toFixed(3)} ${d.toFixed(3)} ${blX.toFixed(3)} ${blY.toFixed(3)} cm /Im0 Do Q`;
    const formStream = pdfDoc.context.flateStream(apContent, {
      Type: 'XObject',
      Subtype: 'Form',
      FormType: 1,
      BBox: rect,
      Matrix: [1, 0, 0, 1, 0, 0],
      Resources: xObjResources
    });
    const formRef = pdfDoc.context.register(formStream);

    const { r, g, b: blue } = hexToRgb01(item.color);
    const daStr = `/Helv ${item.fontSize || 14} Tf ${r.toFixed(3)} ${g.toFixed(3)} ${blue.toFixed(3)} rg`;

    const freeTextDict = pdfDoc.context.obj({
      Type: 'Annot',
      Subtype: 'FreeText',
      Rect: rect,
      Contents: PDFHexString.fromText(item.text),
      DA: PDFString.of(daStr),
      AP: {
        N: formRef
      },
      F: 4,
      T: PDFHexString.fromText('Chrome PDF Ink Bridge')
    });

    const annotRef = pdfDoc.context.register(freeTextDict);
    getOrCreateAnnots(page).push(annotRef);
  }

  // 4. Embed text-selection highlights as standard /Subtype /Highlight with /QuadPoints + /Contents + /AP
  for (const hl of addedHighlights) {
    const page = pages[hl.pageIndex];
    if (!page || !Array.isArray(hl.rects) || hl.rects.length === 0) continue;

    const { visW, visH, visToPdf } = getPageTransformHelpers(page);
    const opacity = typeof hl.opacity === 'number' ? hl.opacity : 0.35;
    const { r, g, b } = hexToRgb01(hl.color || '#ffd500');

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    const quadPoints = [];
    const drawOps = [];

    for (const box of hl.rects) {
      if (!Array.isArray(box) || box.length < 4) continue;
      const x1 = Math.max(0, Math.min(visW, box[0]));
      const yTop = Math.max(0, Math.min(visH, box[1]));
      const x2 = Math.max(x1, Math.min(visW, box[2]));
      const yBottom = Math.max(yTop, Math.min(visH, box[3]));
      if (x2 - x1 < 0.5 || yBottom - yTop < 0.5) continue;

      const tl = visToPdf(x1, yTop);
      const tr = visToPdf(x2, yTop);
      const bl = visToPdf(x1, yBottom);
      const br = visToPdf(x2, yBottom);

      for (const [px, py] of [tl, tr, bl, br]) {
        if (px < minX) minX = px;
        if (py < minY) minY = py;
        if (px > maxX) maxX = px;
        if (py > maxY) maxY = py;
      }

      // PDF /QuadPoints spec: TopLeft, TopRight, BottomLeft, BottomRight (visual space)
      quadPoints.push(
        Number(tl[0].toFixed(2)), Number(tl[1].toFixed(2)),
        Number(tr[0].toFixed(2)), Number(tr[1].toFixed(2)),
        Number(bl[0].toFixed(2)), Number(bl[1].toFixed(2)),
        Number(br[0].toFixed(2)), Number(br[1].toFixed(2))
      );
      drawOps.push(
        `${tl[0].toFixed(2)} ${tl[1].toFixed(2)} m ` +
        `${tr[0].toFixed(2)} ${tr[1].toFixed(2)} l ` +
        `${br[0].toFixed(2)} ${br[1].toFixed(2)} l ` +
        `${bl[0].toFixed(2)} ${bl[1].toFixed(2)} l h f`
      );
    }

    if (quadPoints.length === 0) continue;
    const rect = [minX, minY, maxX, maxY];

    const gsDict = pdfDoc.context.obj({
      Type: 'ExtGState',
      ca: opacity,
      CA: opacity,
      BM: PDFName.of('Multiply')
    });
    const resourcesDict = pdfDoc.context.obj({
      ExtGState: { GS1: gsDict }
    });
    const streamStr = `q /GS1 gs ${r.toFixed(4)} ${g.toFixed(4)} ${b.toFixed(4)} rg ${drawOps.join(' ')} Q`;
    const formStream = pdfDoc.context.flateStream(streamStr, {
      Type: 'XObject',
      Subtype: 'Form',
      FormType: 1,
      BBox: rect,
      Matrix: [1, 0, 0, 1, 0, 0],
      Resources: resourcesDict
    });
    const formRef = pdfDoc.context.register(formStream);

    const hlProps = {
      Type: 'Annot',
      Subtype: 'Highlight',
      Rect: rect,
      QuadPoints: quadPoints,
      C: [r, g, b],
      CA: opacity,
      AP: {
        N: formRef
      },
      F: 4,
      T: PDFHexString.fromText('Chrome PDF Ink Bridge')
    };
    if (hl.text && String(hl.text).trim()) {
      hlProps.Contents = PDFHexString.fromText(String(hl.text).trim().slice(0, 500));
    }

    const hlAnnotDict = pdfDoc.context.obj(hlProps);
    const annotRef = pdfDoc.context.register(hlAnnotDict);
    getOrCreateAnnots(page).push(annotRef);
  }

  return pdfDoc.save({ useObjectStreams: false });
}
