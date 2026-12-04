import test from 'node:test';
import assert from 'node:assert/strict';
import { computerMedia } from '../src/web/popout-window.ts';

test('a pop-out takes the rules for a computer, whatever its width', () => {
  assert.equal(computerMedia('(max-width: 680px)'), 'not all');
  assert.equal(computerMedia('(width <= 680px)'), 'not all', 'as the build writes it');
  assert.equal(computerMedia('(max-width: 480px)'), 'not all');
  assert.equal(computerMedia('(width <= 680px), (hover: none)'), 'not all');
  assert.equal(computerMedia('(width <= 680px) and (height <= 620px)'), 'not all');
  assert.equal(computerMedia('(min-width: 681px)'), 'all');
  assert.equal(computerMedia('(width > 680px)'), 'all');
  assert.equal(computerMedia('(max-width: 900px)'), null, 'a narrow desktop window keeps its rules');
  assert.equal(computerMedia('(width <= 900px)'), null);
  assert.equal(computerMedia('(pointer: coarse)'), null);
  assert.equal(computerMedia('(prefers-reduced-motion: reduce)'), null);
});
