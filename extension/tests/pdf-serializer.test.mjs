import test from 'node:test';
import assert from 'node:assert/strict';
import { degrees, PDFArray, PDFDocument, PDFHexString, PDFName } from '@cantoo/pdf-lib';
import {
  applyAnnotationsToPdf,
  buildStrokeOutline,
  listExistingAnnotations
} from '../src/pdf-serializer.js';

// Minimal valid 1x1 transparent PNG
const TINY_PNG_BYTES = Uint8Array.from(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
    'base64'
  )
);

async function createBlankPdf() {
  const doc = await PDFDocument.create();
  doc.addPage([595, 842]); // A4
  return doc.save();
}

test('writes pressure-taper /Ink with /AP stream, highlighter, and Chinese /FreeText', async () => {
  const basePdf = await createBlankPdf();

  const updated = await applyAnnotationsToPdf(basePdf, {
    addedStrokes: [
      {
        pageIndex: 0,
        kind: 'pen',
        color: '#dc2626',
        size: 4,
        opacity: 1,
        taper: true,
        points: [
          [100, 120, 0.2],
          [130, 125, 0.7],
          [160, 140, 0.9],
          [190, 145, 0.3]
        ]
      },
      {
        pageIndex: 0,
        kind: 'highlighter',
        color: '#facc15',
        size: 6,
        opacity: 0.35,
        taper: false,
        points: [
          [100, 200, 0.5],
          [240, 200, 0.5]
        ]
      }
    ],
    addedTexts: [
      {
        pageIndex: 0,
        x: 100,
        y: 300,
        width: 140,
        height: 28,
        text: '格氏试剂亲核加成重点',
        fontSize: 14,
        color: '#111827',
        pngBytes: TINY_PNG_BYTES
      }
    ],
    addedHighlights: [
      {
        pageIndex: 0,
        color: '#ffd500',
        opacity: 0.35,
        text: 'Important mechanism highlight',
        rects: [
          [72, 100, 320, 114],
          [72, 118, 210, 132]
        ]
      }
    ]
  });

  // Verify reloadable and contains all 4 standard annotations with /AP streams
  const reloaded = await PDFDocument.load(updated);
  const page = reloaded.getPages()[0];
  const annots = page.node.lookup(PDFName.of('Annots'), PDFArray);
  assert.equal(annots.size(), 4);

  const inkDict = annots.lookup(0);
  assert.equal(inkDict.lookup(PDFName.of('Subtype'), PDFName).decodeText(), 'Ink');
  assert.ok(inkDict.get(PDFName.of('AP')), 'Ink annotation must contain /AP appearance stream');
  assert.ok(inkDict.get(PDFName.of('InkList')), 'Ink annotation must contain fallback /InkList');

  const freeTextDict = annots.lookup(2);
  assert.equal(freeTextDict.lookup(PDFName.of('Subtype'), PDFName).decodeText(), 'FreeText');
  assert.ok(freeTextDict.get(PDFName.of('AP')), 'FreeText must contain /AP appearance stream');
  const contentsObj = freeTextDict.lookup(PDFName.of('Contents'), PDFHexString);
  assert.equal(contentsObj.decodeText(), '格氏试剂亲核加成重点');

  const hlDict = annots.lookup(3);
  assert.equal(hlDict.lookup(PDFName.of('Subtype'), PDFName).decodeText(), 'Highlight');
  assert.ok(hlDict.get(PDFName.of('AP')), 'Highlight must contain /AP appearance stream');
  const qpArr = hlDict.lookup(PDFName.of('QuadPoints'), PDFArray);
  assert.equal(qpArr.size(), 16);
  const hlContents = hlDict.lookup(PDFName.of('Contents'), PDFHexString);
  assert.equal(hlContents.decodeText(), 'Important mechanism highlight');

  // Verify listExistingAnnotations detects all 4 (with contents + visRect) and deletion removes index 0 cleanly
  const listed = await listExistingAnnotations(updated);
  assert.equal(listed[0].length, 4);
  assert.equal(listed[0][3].contents, 'Important mechanism highlight');
  assert.equal(listed[0][3].visRect.length, 4);

  const afterErase = await applyAnnotationsToPdf(updated, {
    deletedAnnotIndicesByPage: { 0: [0] }
  });
  const listedAfter = await listExistingAnnotations(afterErase);
  assert.equal(listedAfter[0].length, 3);
});

test('maps visual coordinates accurately on /Rotate 90, 180, 270 pages', async () => {
  const doc = await PDFDocument.create();
  for (const angle of [90, 180, 270]) {
    const p = doc.addPage([400, 600]);
    p.setRotation(degrees(angle));
  }
  const basePdf = await doc.save();

  const updated = await applyAnnotationsToPdf(basePdf, {
    addedHighlights: [
      { pageIndex: 0, color: '#ffd500', text: 'rot90', rects: [[50, 40, 220, 60]] },
      { pageIndex: 1, color: '#00cc66', text: 'rot180', rects: [[50, 40, 220, 60]] },
      { pageIndex: 2, color: '#4a90e2', text: 'rot270', rects: [[50, 40, 220, 60]] }
    ],
    addedTexts: [
      { pageIndex: 0, x: 50, y: 100, width: 120, height: 24, text: 'note90', pngBytes: TINY_PNG_BYTES },
      { pageIndex: 2, x: 50, y: 100, width: 120, height: 24, text: 'note270', pngBytes: TINY_PNG_BYTES }
    ]
  });

  const listed = await listExistingAnnotations(updated);
  assert.equal(listed[0].length, 2);
  assert.equal(listed[1].length, 1);
  assert.equal(listed[2].length, 2);

  for (const pIdx of [0, 1, 2]) {
    const hl = listed[pIdx].find((a) => a.subtype === 'Highlight');
    assert.ok(hl, `page ${pIdx} must contain Highlight`);
    assert.ok(Math.abs(hl.visRect[0] - 50) < 0.2, `page ${pIdx} x1=${hl.visRect[0]}`);
    assert.ok(Math.abs(hl.visRect[1] - 40) < 0.2, `page ${pIdx} y1=${hl.visRect[1]}`);
    assert.ok(Math.abs(hl.visRect[2] - 220) < 0.2, `page ${pIdx} x2=${hl.visRect[2]}`);
    assert.ok(Math.abs(hl.visRect[3] - 60) < 0.2, `page ${pIdx} y2=${hl.visRect[3]}`);
  }
  const ft0 = listed[0].find((a) => a.subtype === 'FreeText');
  assert.ok(ft0 && Math.abs(ft0.visRect[0] - 50) < 0.2 && Math.abs(ft0.visRect[1] - 100) < 0.2);
});

test('decrypts owner-locked empty-password PDF and writes /Ink annotations cleanly', async () => {
  const doc = await PDFDocument.create();
  doc.addPage([595, 842]);
  await doc.encrypt({
    userPassword: '',
    ownerPassword: 'owner-secret-password',
    permissions: { printing: 'highResolution', modifying: false, copying: false, annotating: false }
  });
  const encryptedPdf = await doc.save();

  const listedBefore = await listExistingAnnotations(encryptedPdf);
  assert.equal(listedBefore.length, 1);

  const updated = await applyAnnotationsToPdf(encryptedPdf, {
    addedStrokes: [
      {
        pageIndex: 0,
        kind: 'pen',
        color: '#000000',
        size: 2,
        opacity: 1,
        points: [[80, 120, 0.5], [160, 140, 0.6]]
      }
    ]
  });

  const listedAfter = await listExistingAnnotations(updated);
  assert.equal(listedAfter[0].length, 1);
  assert.equal(listedAfter[0][0].subtype, 'Ink');
});

test('maps visual coordinates accurately on non-zero /CropBox origin pages', async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([500, 700]);
  page.setCropBox(50, 80, 400, 500);
  const basePdf = await doc.save();

  const updated = await applyAnnotationsToPdf(basePdf, {
    addedHighlights: [
      { pageIndex: 0, color: '#ffd500', text: 'cropbox-hl', rects: [[30, 40, 180, 60]] }
    ],
    addedTexts: [
      { pageIndex: 0, x: 30, y: 100, width: 100, height: 24, text: 'cropbox-note', pngBytes: TINY_PNG_BYTES }
    ]
  });

  const listed = await listExistingAnnotations(updated);
  assert.equal(listed[0].length, 2);
  const hl = listed[0].find((a) => a.subtype === 'Highlight');
  assert.ok(hl);
  assert.ok(Math.abs(hl.visRect[0] - 30) < 0.2, `x1=${hl.visRect[0]}`);
  assert.ok(Math.abs(hl.visRect[1] - 40) < 0.2, `y1=${hl.visRect[1]}`);
  assert.ok(Math.abs(hl.visRect[2] - 180) < 0.2, `x2=${hl.visRect[2]}`);
  assert.ok(Math.abs(hl.visRect[3] - 60) < 0.2, `y2=${hl.visRect[3]}`);
  const ft = listed[0].find((a) => a.subtype === 'FreeText');
  assert.ok(ft && Math.abs(ft.visRect[0] - 30) < 0.2 && Math.abs(ft.visRect[1] - 100) < 0.2);
});

test('rejects user-password encrypted PDF on in-place save but allows copy export fallback', async () => {
  const doc = await PDFDocument.create();
  doc.addPage([595, 842]);
  await doc.encrypt({
    userPassword: 'open-secret-password',
    ownerPassword: 'owner-secret-password',
    permissions: { printing: 'highResolution', modifying: false, copying: false, annotating: false }
  });
  const lockedPdf = await doc.save();

  await assert.rejects(
    () => applyAnnotationsToPdf(lockedPdf, { addedStrokes: [] }),
    (err) => err?.code === 'ENCRYPTED_PDF'
  );

  // Copy export fallback uses allowIgnoreEncryption: true and does not throw ENCRYPTED_PDF
  const copyOut = await applyAnnotationsToPdf(
    lockedPdf,
    { addedStrokes: [] },
    { allowIgnoreEncryption: true }
  );
  assert.ok(copyOut instanceof Uint8Array && copyOut.length > 0);
});

test('mouse fallback short stroke outline produces finite coordinates without NaN', () => {
  const outline = buildStrokeOutline(
    [
      [100, 100, 0.5],
      [102, 101, 0.5],
      [102, 101, 0.5]
    ],
    { size: 2, penType: 'fountain', taper: true, hasHardwarePressure: false }
  );
  assert.ok(outline.length > 0);
  for (const [x, y] of outline) {
    assert.ok(Number.isFinite(x) && Number.isFinite(y), `non-finite point (${x}, ${y})`);
  }
});
