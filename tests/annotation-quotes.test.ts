import assert from 'node:assert/strict';
import test from 'node:test';
import { placeQuotes } from '../src/server/annotation-placement.ts';

type Pages = Parameters<typeof placeQuotes>[0];
const book = (...pages: string[]): Pages => ({ length: pages.length, page: index => ({
  bounds: [0, 0, 100, 100], raster: () => { throw new Error('Placing quotes reads text only'); },
  lines: pages[index].split('\n').map((line, row) => ({ chars: [...line].map((text, column) => ({ text, rect: [column, row, column + 1, row + 1] })) })),
}) });
const quote = 'The census supports the seasonal claim.';

test('a quote split over two pages is a second occurrence, with or without running heads', () => {
  const [start, end] = ['The census supports the', 'seasonal claim.'];
  assert.equal(placeQuotes(book('Introduction', quote), [quote])[0]?.page, 1);
  for (const [foot, head] of [['', ''], ['\n12', 'Bird counts · May Reed\n']]) {
    const split = ['Results. ' + start + foot, head + end + ' More text.'];
    assert.deepEqual(placeQuotes(book(...split), [quote]), [null]);
    assert.deepEqual(placeQuotes(book(...split, 'Appendix. ' + quote), [quote]), [null]);
    assert.deepEqual(placeQuotes(book(quote, ...split), [quote]), [null]);
  }
  // The running head is the quote, and the text it stands on continues after it.
  assert.deepEqual(placeQuotes(book('Results. ' + start, quote + '\n' + end + ' More text.'), [quote]), [null]);
  assert.deepEqual(placeQuotes(book('Results. ' + start + '\n' + quote, end + ' More text.'), [quote]), [null]);
});

test('a unique quote beside a page break stays placed', () => {
  assert.equal(placeQuotes(book('Notes on the census', quote + ' Next.'), [quote])[0]?.page, 1);
  assert.equal(placeQuotes(book('Before. ' + quote, 'Seasonal claims are common.'), [quote])[0]?.page, 0);
  // Its neighbours share its ending or its beginning, but not the whole.
  assert.equal(placeQuotes(book('Before. ' + quote, 'This is another seasonal claim.'), [quote])[0]?.page, 0);
  assert.equal(placeQuotes(book('Before. ' + quote, 'The seasonal claim. ' + 'It holds.'), [quote])[0]?.page, 0);
  assert.equal(placeQuotes(book('The census supports more.', quote + ' After.'), [quote])[0]?.page, 1);
  // The page before happens to end with the words the quote starts with.
  assert.equal(placeQuotes(book('We trust The census supports', quote), [quote])[0]?.page, 1);
  assert.deepEqual(placeQuotes(book(quote, quote), [quote, 'missing', '']), [null, null, null]);
});