// Copied verbatim from swimmingbrain/brainotes (MIT) src/lib/engine/ink.ts
// the system ink trail (navigator.ink, chromium browsers): windows draws the newest
// bit of the line ahead of the page, which is how native note apps feel so quick

let presenter = null;
let asked = null;

// once per canvas, the answer comes some time later
export function askTrail(canvas) {
  if (asked === canvas) return;
  asked = canvas;
  presenter = null;
  const ink = navigator.ink;
  if (typeof ink?.requestPresenter !== 'function') return;
  try {
    ink.requestPresenter({ presentationArea: canvas }).then(
      (p) => {
        if (asked !== canvas) return;
        presenter = p;
      },
      () => {}
    );
  } catch {
    // an old or half done ink api
  }
}

export function dropTrail(canvas) {
  if (asked !== canvas) return;
  asked = null;
  presenter = null;
}

// e is the trusted pen event the line on the page was drawn up to
export function trailFrom(e, color, diameter) {
  if (!presenter || !e.isTrusted || !(diameter > 0)) return false;
  try {
    presenter.updateInkTrailStartPoint(e, { color, diameter });
    return true;
  } catch {
    return false;
  }
}
