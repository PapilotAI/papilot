import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  PDF_HISTORY_LIMIT,
  clampPdfHistory,
  emptyPdfHistory,
  jumpThresholdForViewport,
  pdfDocumentIdentity,
  pdfHistoryMouseButtonDirection,
  pdfHistoryShortcutDirection,
  recordPdfJump,
  samePdfPosition,
  stepPdfHistory,
} from '../src/web/pdf-history.ts';

describe('pdf jump navigation history', () => {
  it('records jumps, steps back and forward, and clears forward on a new jump', () => {
    let history = emptyPdfHistory();
    const p1 = { page: 1, left: 0, top: 720 };
    const p4 = { page: 4, left: 0, top: 680 };
    const p2 = { page: 2, left: 0, top: 600 };

    history = recordPdfJump(history, p1, p4);
    assert.deepEqual(history, { back: [p1], forward: [] });

    const back1 = stepPdfHistory(history, 'back', p4, { pageCount: 6 });
    assert.ok(back1);
    assert.deepEqual(back1.target, p1);
    assert.deepEqual(back1.history, { back: [], forward: [p4] });

    const fwd1 = stepPdfHistory(back1.history, 'forward', p1, { pageCount: 6 });
    assert.ok(fwd1);
    assert.deepEqual(fwd1.target, p4);
    assert.deepEqual(fwd1.history, { back: [p1], forward: [] });

    const back2 = stepPdfHistory(fwd1.history, 'back', p4, { pageCount: 6 });
    assert.ok(back2);
    // A new jump from p1 to p2 clears Forward.
    const branched = recordPdfJump(back2.history, p1, p2);
    assert.deepEqual(branched, { back: [p1], forward: [] });
  });

  it('ignores trivial jumps within threshold on the same page and records significant ones', () => {
    const start = emptyPdfHistory();
    const a = { page: 2, left: 10, top: 700 };
    const nearby = { page: 2, left: 20, top: 610 };
    const farVertical = { page: 2, left: 10, top: 450 };
    const farHorizontal = { page: 2, left: 260, top: 700 };

    assert.equal(samePdfPosition(a, nearby, 150), true);
    assert.equal(recordPdfJump(start, a, nearby, { threshold: 150 }), start);

    const vertical = recordPdfJump(start, a, farVertical, { threshold: 150 });
    assert.deepEqual(vertical.back, [a]);

    const horizontal = recordPdfJump(start, a, farHorizontal, { threshold: 150 });
    assert.deepEqual(horizontal.back, [a]);
  });

  it('deduplicates adjacent similar Back entries and enforces the stack bound', () => {
    let history = emptyPdfHistory();
    const a1 = { page: 1, left: 0, top: 700 };
    const a2 = { page: 1, left: 0, top: 680 };
    const p5 = { page: 5, left: 0, top: 700 };
    const p6 = { page: 6, left: 0, top: 700 };

    history = recordPdfJump(history, a1, p5, { threshold: 100 });
    history = recordPdfJump(history, a2, p6, { threshold: 100 });
    assert.deepEqual(history.back, [a2]);

    let bounded = emptyPdfHistory();
    for (let i = 1; i <= PDF_HISTORY_LIMIT + 15; i++) {
      bounded = recordPdfJump(bounded, { page: i, left: 0, top: 700 }, { page: i + 1, left: 0, top: 700 });
    }
    assert.equal(bounded.back.length, PDF_HISTORY_LIMIT);
    assert.equal(bounded.back[0].page, 16);
    assert.equal(bounded.back.at(-1)?.page, PDF_HISTORY_LIMIT + 15);
  });

  it('clamps history entries when a recompiled PDF shrinks or resets when empty', () => {
    const history = {
      back: [{ page: 1, left: 0, top: 700 }, { page: 9, left: 12, top: 400 }],
      forward: [{ page: 12, left: 4, top: 500 }],
    };
    const clamped = clampPdfHistory(history, 5);
    assert.deepEqual(clamped, {
      back: [{ page: 1, left: 0, top: 700 }, { page: 5, left: 12, top: 400 }],
      forward: [{ page: 5, left: 4, top: 500 }],
    });
    assert.equal(clampPdfHistory(clamped, 5), clamped);
    assert.deepEqual(clampPdfHistory(history, 0), emptyPdfHistory());

    const stepped = stepPdfHistory(history, 'back', { page: 10, left: 0, top: 300 }, { pageCount: 4 });
    assert.ok(stepped);
    assert.equal(stepped.target.page, 4);
    assert.equal(stepped.history.forward.at(-1)?.page, 4);
  });

  it('returns null when stepping an empty stack and rejects invalid positions', () => {
    const empty = emptyPdfHistory();
    assert.equal(stepPdfHistory(empty, 'back', { page: 1, left: 0, top: 700 }), null);
    assert.equal(stepPdfHistory(empty, 'forward', { page: 1, left: 0, top: 700 }), null);
    assert.equal(recordPdfJump(empty, { page: 0, left: 0, top: 700 }, { page: 2, left: 0, top: 700 }), empty);
    assert.equal(recordPdfJump(empty, { page: 1, left: Number.NaN, top: 700 }, { page: 2, left: 0, top: 700 }), empty);
  });

  it('computes viewport threshold and logical document identity across recompilations', () => {
    // 800 CSS px at scale 1.0 => 600 PDF pt => 25% = 150 PDF pt.
    assert.equal(jumpThresholdForViewport(800, 1), 150);
    assert.equal(jumpThresholdForViewport(800, 2), 75);
    assert.equal(jumpThresholdForViewport(0, 1), 150);

    assert.equal(
      pdfDocumentIdentity('pdf:paper:main.tex', '/api/projects/paper/manuscript.pdf?key=a'),
      pdfDocumentIdentity('pdf:paper:main.tex', '/api/projects/paper/manuscript.pdf?key=b'),
    );
    assert.notEqual(
      pdfDocumentIdentity('pdf:paper:main.tex', '/api/projects/paper/manuscript.pdf?key=a'),
      pdfDocumentIdentity('pdf:paper:appendix.tex', '/api/projects/paper/manuscript.pdf?key=a'),
    );
    assert.equal(
      pdfDocumentIdentity(undefined, '/api/projects/paper/manuscript.pdf?key=a'),
      pdfDocumentIdentity(undefined, '/api/projects/paper/manuscript.pdf?key=b'),
    );
    assert.notEqual(
      pdfDocumentIdentity(undefined, '/api/projects/paper/git/history/abc/manuscript.pdf?key=a'),
      pdfDocumentIdentity(undefined, '/api/projects/paper/git/history/def/manuscript.pdf?key=b'),
    );
  });

  it('maps keyboard shortcuts and mouse side buttons per platform', () => {
    const base = { metaKey: false, ctrlKey: false, altKey: false, shiftKey: false };
    assert.equal(pdfHistoryShortcutDirection({ ...base, metaKey: true, key: '[' }, true), 'back');
    assert.equal(pdfHistoryShortcutDirection({ ...base, metaKey: true, key: ']' }, true), 'forward');
    assert.equal(pdfHistoryShortcutDirection({ ...base, metaKey: true, key: '[' }, false), null);
    assert.equal(pdfHistoryShortcutDirection({ ...base, metaKey: true, key: ']' }, false), null);
    assert.equal(pdfHistoryShortcutDirection({ ...base, altKey: true, key: 'ArrowLeft' }, true), 'back');
    assert.equal(pdfHistoryShortcutDirection({ ...base, altKey: true, key: 'ArrowRight' }, true), 'forward');
    assert.equal(pdfHistoryShortcutDirection({ ...base, altKey: true, key: 'ArrowLeft' }, false), 'back');
    assert.equal(pdfHistoryShortcutDirection({ ...base, altKey: true, key: 'ArrowRight' }, false), 'forward');
    assert.equal(pdfHistoryShortcutDirection({ ...base, key: '[' }, true), null);
    assert.equal(pdfHistoryShortcutDirection({ ...base, ctrlKey: true, altKey: true, key: 'ArrowLeft' }, false), null);
    assert.equal(pdfHistoryShortcutDirection({ ...base, shiftKey: true, altKey: true, key: 'ArrowLeft' }, false), null);

    assert.equal(pdfHistoryMouseButtonDirection(3), 'back');
    assert.equal(pdfHistoryMouseButtonDirection(4), 'forward');
    assert.equal(pdfHistoryMouseButtonDirection(0), null);
    assert.equal(pdfHistoryMouseButtonDirection(2), null);
  });
});
