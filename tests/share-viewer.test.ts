import assert from 'node:assert/strict';
import test from 'node:test';
import { SHARE_LIMITS, type ShareGuestComment, type ShareGuestCommentCreate } from '../src/share-contract.ts';
import { commentToAnnotation, normalizeBody, normalizeDisplayName, normalizeQuote, normalizeRect, normalizeRects } from '../src/web/share/comment-model.ts';
import {
  enqueueCreate,
  enqueueDelete,
  enqueueEdit,
  markQueuedOpFailed,
  mergeServerAndQueuedComments,
  removeQueuedOp,
  retryQueuedOps,
  type CommentQueue,
} from '../src/web/share/storage.ts';
import { parseShareLinkInput, readTokenFromHash } from '../src/web/share/token.ts';

test('token parsing reads fragments and pasted links locally', () => {
  const token = 'Xk3_aB9cD0eF1gH2iJ3kL4';
  assert.equal(readTokenFromHash(`#${token}`), token);
  assert.equal(readTokenFromHash(''), null);
  assert.equal(readTokenFromHash('#bad token!'), null);
  assert.equal(parseShareLinkInput(`https://papilot.ai/s/#${token}`), token);
  assert.equal(parseShareLinkInput(`https://share.papilot.ai/s/#${token}`), token);
  assert.equal(parseShareLinkInput(`  #${token}  `), token);
  assert.equal(parseShareLinkInput(token), token);
  assert.equal(parseShareLinkInput('https://papilot.ai/s/'), null);
  assert.equal(parseShareLinkInput('not a link'), null);
});

test('retry queue preserves create/edit/delete revision semantics', () => {
  const payload: ShareGuestCommentCreate = {
    snapshotId: 'snp_1',
    kind: null,
    page: 0,
    rect: [0.1, 0.2, 0.5, 0.25],
    rects: [[0.1, 0.2, 0.5, 0.25]],
    quote: 'Original passage',
    body: 'First draft',
  };

  let queue: CommentQueue = {};
  queue = enqueueCreate(queue, 'cli-1', payload, '2026-01-01T00:00:00Z');
  assert.equal(queue['cli-1'].op, 'create');

  // Editing an unsent create stays a create (no baseRevision) with updated body.
  queue = enqueueEdit(queue, 'cli-1', 'Revised draft', 0, '2026-01-01T00:01:00Z');
  assert.equal(queue['cli-1'].op, 'create');
  assert.equal(queue['cli-1'].payload.body, 'Revised draft');

  // Deleting an unsent create cancels locally without a network request.
  const cancelled = enqueueDelete(queue, 'cli-1', 0);
  assert.equal(cancelled.cancelledLocalCreate, true);
  assert.deepEqual(cancelled.queue, {});

  // Editing a server-confirmed comment twice offline keeps the server's baseRevision.
  queue = enqueueEdit({}, 'cli-2', 'Edit A', 3, '2026-01-01T00:02:00Z');
  queue = enqueueEdit(queue, 'cli-2', 'Edit B', 99, '2026-01-01T00:03:00Z');
  assert.equal(queue['cli-2'].op, 'edit');
  assert.equal(queue['cli-2'].baseRevision, 3);
  assert.equal(queue['cli-2'].body, 'Edit B');

  // Deleting a comment with a pending edit uses the server-confirmed baseRevision.
  const del = enqueueDelete(queue, 'cli-2', 99);
  assert.equal(del.cancelledLocalCreate, false);
  assert.equal(del.queue['cli-2'].op, 'delete');
  assert.equal(del.queue['cli-2'].revision, 3);

  // Marking failed & retrying clears error and paused state.
  let failed = markQueuedOpFailed(del.queue, 'cli-2', 'Network error', true);
  assert.equal(failed['cli-2'].attempts, 1);
  assert.equal(failed['cli-2'].paused, true);
  failed = retryQueuedOps(failed, 'cli-2');
  assert.equal(failed['cli-2'].paused, false);
  assert.equal(failed['cli-2'].lastError, undefined);
  assert.deepEqual(removeQueuedOp(failed, 'cli-2'), {});
});

test('mergeServerAndQueuedComments overlays pending creates, edits, and deletes', () => {
  const server: ShareGuestComment[] = [
    {
      commentId: 'cmt_1',
      clientId: 'cli-1',
      snapshotId: 'snp_1',
      kind: null,
      page: 0,
      rect: [0.1, 0.1, 0.4, 0.2],
      rects: [[0.1, 0.1, 0.4, 0.2]],
      quote: 'Alpha',
      body: 'Server body 1',
      revision: 1,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    },
    {
      commentId: 'cmt_2',
      clientId: 'cli-2',
      snapshotId: 'snp_1',
      kind: 'delete',
      page: 1,
      rect: [0.2, 0.2, 0.5, 0.3],
      rects: [[0.2, 0.2, 0.5, 0.3]],
      quote: 'Beta',
      body: '',
      revision: 2,
      createdAt: '2026-01-01T00:01:00Z',
      updatedAt: '2026-01-01T00:01:00Z',
    },
  ];
  let queue: CommentQueue = {};
  queue = enqueueEdit(queue, 'cli-1', 'Updated offline', 1, '2026-01-01T00:05:00Z');
  queue = enqueueDelete(queue, 'cli-2', 2).queue;
  queue = enqueueCreate(queue, 'cli-3', {
    snapshotId: 'snp_1',
    kind: 'point',
    page: 2,
    rect: [0.5, 0.5, 0.51, 0.51],
    rects: [],
    quote: 'Gamma',
    body: 'Offline point',
  }, '2026-01-01T00:06:00Z');

  const merged = mergeServerAndQueuedComments(server, queue);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].clientId, 'cli-1');
  assert.equal(merged[0].body, 'Updated offline');
  assert.equal(merged[0].pending, 'edit');
  assert.equal(merged[1].clientId, 'cli-3');
  assert.equal(merged[1].pending, 'create');
  assert.equal(merged[1].kind, 'point');

  const ann = commentToAnnotation(merged[1]);
  assert.equal(ann.id, 'cli-3');
  assert.equal(ann.key, 'snp_1');
  assert.equal(ann.kind, 'point');
  assert.equal(ann.comment, 'Offline point');
});

test('comment normalization enforces share contract bounds', () => {
  assert.deepEqual(normalizeRect([-0.5, 0.9, 1.5, 0.2]), [0, 0.2, 1, 0.9]);
  assert.equal(normalizeRects(Array.from({ length: 100 }, () => [0, 0, 1, 1])).length, SHARE_LIMITS.rectsPerComment);
  assert.equal(normalizeDisplayName('  Dr.\nAda\tLovelace\x00  '), 'Dr. Ada Lovelace');
  assert.equal(normalizeDisplayName('a'.repeat(120)).length, SHARE_LIMITS.displayNameChars);
  assert.equal(normalizeQuote('q'.repeat(5000)).length, SHARE_LIMITS.quoteChars);
  assert.equal(normalizeBody('b'.repeat(12000)).length, SHARE_LIMITS.bodyChars);
});
