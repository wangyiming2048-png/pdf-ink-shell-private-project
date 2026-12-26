import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifySelectionQuery,
  cleanPdfSelectionText,
  extractConciseChineseNote,
  formatExamTags
} from '../src/translator-utils.js';
import {
  createEuroFilter,
  refitStroke,
  snapStrokeIfShape,
  stepEuroFilter
} from '../src/ink-smooth.js';
import { cutStroke, fromFlatPts, strokeNear, toFlatPts } from '../src/brainotes-hit.js';
import { curveBetween } from '../src/brainotes-stroke.js';

test('cleanPdfSelectionText rejoins hyphenated PDF line breaks', () => {
  const raw = 'In an SN2 reaction, the nucleo-\nphilic reagent attacks\r\nfrom the back side.';
  assert.equal(
    cleanPdfSelectionText(raw),
    'In an SN2 reaction, the nucleophilic reagent attacks from the back side.'
  );
});

test('classifySelectionQuery routes 1-2 words to word dict and sentences to NMT', () => {
  assert.deepEqual(classifySelectionQuery('nucleophilic,'), {
    mode: 'word',
    query: 'nucleophilic'
  });
  assert.deepEqual(classifySelectionQuery('steric hindrance'), {
    mode: 'word',
    query: 'steric hindrance'
  });
  assert.equal(
    classifySelectionQuery('Steric hindrance decreases the rate.').mode,
    'sentence'
  );
  assert.equal(classifySelectionQuery('亲核取代反应机理').mode, 'sentence');
  assert.equal(classifySelectionQuery('こんにちは').mode, 'sentence');
  assert.equal(classifySelectionQuery('12345').mode, 'sentence');
});

test('formatExamTags & extractConciseChineseNote format academic metadata', () => {
  assert.deepEqual(formatExamTags('cet4 cet6 gre'), ['CET4', 'CET6', 'GRE']);
  const note = extractConciseChineseNote({
    word: 'nucleophilic',
    phonetic: 'ˌnjuːkliəˈfɪlɪk',
    translation: 'adj. [化] 亲核的\nadj. 亲核试剂的'
  });
  assert.equal(note, 'nucleophilic [ˌnjuːkliəˈfɪlɪk]: adj. [化] 亲核的；adj. 亲核试剂的');
});

test('One Euro filter + refit + shape snapping work cleanly', () => {
  const f = createEuroFilter();
  const p1 = stepEuroFilter(f, 10, 10, 0);
  const p2 = stepEuroFilter(f, 20, 12, 16);
  assert.deepEqual(p1, [10, 10]);
  assert.ok(p2[0] > 10 && p2[0] <= 20);

  const line = [];
  for (let i = 0; i <= 10; i += 1) {
    line.push([100 + i * 15, 200 + (i % 2 === 0 ? 1 : -1), 0.6]);
  }
  const refitted = refitStroke(line);
  assert.equal(refitted.length, line.length);

  const snappedLine = snapStrokeIfShape(line);
  assert.equal(snappedLine?.shape, 'line');

  const circle = [];
  for (let i = 0; i <= 32; i += 1) {
    const a = (i / 32) * Math.PI * 2;
    circle.push([200 + Math.cos(a) * 50, 200 + Math.sin(a) * 50, 0.5]);
  }
  const snappedCircle = snapStrokeIfShape(circle);
  assert.equal(snappedCircle?.shape, 'ellipse');
});

test('brainotes hit.ts strokeNear, cutStroke, and curveBetween work cleanly', () => {
  const flat = toFlatPts([
    [0, 10, 0.5],
    [100, 10, 0.5],
    [200, 10, 0.5]
  ]);
  assert.equal(strokeNear(flat, 100, 0, 100, 20, 6), true);
  assert.equal(strokeNear(flat, 100, 50, 100, 80, 6), false);

  const pieces = cutStroke(flat, 100, 0, 100, 20, 10);
  assert.ok(Array.isArray(pieces) && pieces.length === 2);
  const left = fromFlatPts(pieces[0]);
  const right = fromFlatPts(pieces[1]);
  assert.ok(left[left.length - 1][0] < 95);
  assert.ok(right[0][0] > 105);

  const curveOut = [];
  curveBetween([0, 0, 0.5], [10, 0, 0.5], [30, 10, 0.7], [40, 10, 0.5], 5, curveOut, 1);
  assert.ok(curveOut.length >= 2);
});
