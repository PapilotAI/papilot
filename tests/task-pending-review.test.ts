import test from 'node:test';
import assert from 'node:assert/strict';
import { taskHasPendingReview, taskShowsReviewComparison, type Task } from '../src/shared.ts';

const base = (): Task => ({
  id: 'task', projectId: 'paper', name: 'revision', title: 'Revise', instructions: '',
  worktree: '/unused', threadId: null, turnId: null, model: null, status: 'reviewing',
  createdAt: 1, updatedAt: 1, feedbackCursor: 0, error: null,
  review: { state: 'done', round: 1, counts: { accepted: 2 }, unsent: 0, comments: 0, files: ['main.tex'] },
});

test('taskHasPendingReview is true only while changes still need a decision', () => {
  assert.equal(taskHasPendingReview(base()), false);
  assert.equal(taskHasPendingReview({ ...base(), review: { ...base().review!, counts: { pending: 1, accepted: 1 } } }), true);
  assert.equal(taskHasPendingReview({ ...base(), review: null }), false);
});

test('taskShowsReviewComparison needs a published round and pending changes', () => {
  assert.equal(taskShowsReviewComparison(base()), false, 'decided tasks should open on the PDF');
  assert.equal(taskShowsReviewComparison({ ...base(), review: { state: 'done', round: 1, counts: { pending: 1 }, unsent: 1, comments: 0, files: [] } }), true);
  assert.equal(taskShowsReviewComparison({ ...base(), review: { state: 'done', round: null, counts: {}, unsent: 0, comments: 0, files: [] } }), false);
});