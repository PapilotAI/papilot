import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { realPath } from '../src/server/real-path.ts';
import { appendReference, readBibliographies } from '../src/server/writer/bibliography.ts';

const name = 'refs.bib', entry = '@book{new,title={Second}}';
function fixture(t: TestContext, before?: string) {
  // Papilot writes to the resolved path, and Windows can supply a short one.
  const root = realPath(fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-bib-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, name);
  if (before !== undefined) fs.writeFileSync(file, before);
  const bib = readBibliographies(root, [name]);
  return { root, file, append: () => appendReference(bib, name, 'new', entry) };
}

const before = '\uFEFF% café\r\n@misc{old,title={First}}';
const suffix = Buffer.from('\r\n\r\n' + entry);

for (const action of ['append', 'replace', 'truncate']) {
  test('an editor or disk interrupts the bibliography write with ' + action, t => {
    const { file, append } = fixture(t, before);
    const other = '\r\n@misc{editor,title={The author saved this}}';
    const write = fs.writeSync, rename = fs.renameSync, open = fs.openSync;
    let fired = false;
    const interrupt = () => {
      fired = true;
      if (action === 'append') fs.appendFileSync(file, other);
      if (action === 'replace') { fs.writeFileSync(file + '.new', other); rename(file + '.new', file); }
      if (action === 'truncate') fs.truncateSync(file);
    };
    // Intercept the very last operation against the author's file, whether
    // the helper publishes by rename or writes through an open descriptor.
    t.mock.method(fs, 'renameSync', (from: string, to: string) => {
      if (to === file) interrupt();
      rename(from, to);
    });
    // Windows blocks replacing an open file via rename. Swap it after the
    // last read and just before opening for append on that platform.
    if (action === 'replace' && process.platform === 'win32') {
      t.mock.method(fs, 'openSync', (path: string, flags: number | string, mode: number) => {
        if (path === file && typeof flags === 'number' && (flags & fs.constants.O_APPEND)) interrupt();
        return open(path, flags, mode);
      });
    }
    t.mock.method(fs, 'writeSync', (fd: number, data: Buffer, ...args: unknown[]) => {
      if (!fired && Buffer.isBuffer(data) && data.equals(suffix)) interrupt();
      return Reflect.apply(write, fs, [fd, data, ...args]);
    });
    assert.throws(append, /changed/i);
    assert.ok(fired);
    const result = fs.readFileSync(file, 'utf8');
    if (action === 'append') assert.equal(result, before + other + suffix);
    else if (action === 'replace') assert.equal(result, other);
    else assert.equal(result, String(suffix));
  });
}

test('a failed write leaves a matching newline appended by another editor intact', t => {
  const { file, append } = fixture(t, before);
  t.mock.method(fs, 'writeSync', () => {
    fs.appendFileSync(file, '\r\n');
    throw new Error('disk full');
  }, { times: 1 });
  assert.throws(append, /disk full/);
  assert.equal(fs.readFileSync(file, 'utf8'), before + '\r\n');
});

test('a short write continues with just the remaining bibliography bytes', t => {
  const { file, append } = fixture(t, before);
  const write = fs.writeSync;
  t.mock.method(fs, 'writeSync', (fd: number, data: Buffer) => write(fd, data, 0, 9), { times: 1 });
  append();
  assert.equal(fs.readFileSync(file, 'utf8'), before + suffix);
});

test('a short write does not continue after another editor appends', t => {
  const { file, append } = fixture(t, before);
  const write = fs.writeSync, other = '\r\n@misc{editor,title={Keep this}}';
  t.mock.method(fs, 'writeSync', (fd: number, data: Buffer) => {
    const count = write(fd, data, 0, 9);
    fs.appendFileSync(file, other);
    return count;
  }, { times: 1 });
  assert.throws(append, /changed/i);
  assert.equal(fs.readFileSync(file, 'utf8'), before + suffix.subarray(0, 9) + other);
});

test('a write reporting zero bytes stops without retrying or truncating', t => {
  const { file, append } = fixture(t, before);
  t.mock.method(fs, 'writeSync', () => 0, { times: 1 });
  assert.throws(append, /Incomplete write/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

for (const change of ['no concurrent edit', 'an editor append', 'a new hard link']) {
  test('repair after a short write and a disk error with ' + change, t => {
    const { file, append } = fixture(t, before);
    const other = change === 'a new hard link' ? fixture(t).file : undefined;
    const write = fs.writeSync, editor = '\r\n@misc{editor,title={Keep this}}';
    let count = 0;
    t.mock.method(fs, 'writeSync', (fd: number, data: Buffer) => {
      if (!count) {
        count = write(fd, data, 0, 9);
        return count;
      }
      if (change === 'an editor append') fs.appendFileSync(file, editor);
      if (other) fs.linkSync(file, other);
      throw new Error('disk full');
    }, { times: 2 });
    if (other) assert.throws(append, /refs\.bib.*hard link.*separate copy/i);
    else assert.throws(append, change === 'an editor append' ? /changed/ : /disk full/);
    const partial = before + suffix.subarray(0, count), actual = fs.readFileSync(file, 'utf8');
    if (other) {
      assert.equal(actual, partial);
      assert.equal(fs.readFileSync(other, 'utf8'), partial);
    } else assert.equal(actual, change === 'an editor append' ? partial + editor : before);
  });
}

test('a hard link shared by two papers prevents the append in either file', t => {
  const { file, append } = fixture(t, before), other = fixture(t).file;
  fs.linkSync(file, other);
  assert.throws(append, { statusCode: 400, message: /refs\.bib.*shared with another folder through a hard link.*separate copy/i });
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal(fs.readFileSync(other, 'utf8'), before);
});

test('a new bibliography can be published through a temporary hard link', t => {
  const { file, append } = fixture(t);
  append();
  assert.equal(fs.readFileSync(file, 'utf8'), entry + '\n');
  assert.equal(fs.statSync(file).nlink, 1);
});

test('the append preserves the file identity, BOM, CRLF and missing final newline', t => {
  const { file, append } = fixture(t, before);
  const stat = fs.statSync(file);
  append();
  assert.equal(fs.statSync(file).ino, stat.ino);
  assert.equal(fs.readFileSync(file, 'utf8'), before + suffix);
});

test('a newly created bibliography never replaces a concurrent creation', t => {
  const { file, append } = fixture(t);
  const link = fs.linkSync, rename = fs.renameSync;
  const wrap = (publish: typeof link) => (from: string, to: string) => {
    if (to === file) fs.writeFileSync(file, before);
    publish(from, to);
  };
  t.mock.method(fs, 'linkSync', wrap(link));
  t.mock.method(fs, 'renameSync', wrap(rename));
  assert.throws(append);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('a drive without hard links can still create a bibliography, and never replaces one', t => {
  const { file, append } = fixture(t);
  t.mock.method(fs, 'linkSync', () => { throw Object.assign(new Error('EPERM: operation not permitted, link'), { code: 'EPERM' }); });
  append();
  assert.equal(fs.readFileSync(file, 'utf8'), entry + '\n');
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [name]);

  const other = fixture(t), copy = fs.copyFileSync;
  t.mock.method(fs, 'copyFileSync', (from: string, to: string, mode: number) => {
    fs.writeFileSync(to, before);
    copy(from, to, mode);
  });
  assert.throws(other.append, /refs\.bib changed during the update/);
  assert.equal(fs.readFileSync(other.file, 'utf8'), before);
});
for (const tail of ['@comment{unclosed', '@preamble{unclosed', '@string{ab = {broken']) {
  test('an unclosed block cannot swallow the appended entry in ' + tail, t => {
    const original = before + '\r\n' + tail;
    const { file, append } = fixture(t, original);
    assert.throws(append, /unclosed.*line 3/i);
    assert.equal(fs.readFileSync(file, 'utf8'), original);
  });
}
