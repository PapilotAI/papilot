import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { parse as parseYaml } from 'yaml';
import {
  APPIMAGE_HOMEPAGE,
  APPIMAGE_UPDATE_URL,
  appImageArch,
  appImageDesktopEntry,
  appImageUpdateInfo,
  embedAppImageUpdateInfo,
  finalizeAppImages,
  findElfSection,
  generateAppImageZsync,
  parseZsyncHeaders,
  readAppImageUpdateInfo,
} from '../scripts/desktop-appimage.mjs';

const require = createRequire(import.meta.url);

interface SyntheticElfOptions {
  bits?: 32 | 64;
  littleEndian?: boolean;
  includeUpdInfo?: boolean;
  updInfoSize?: number;
  updInfoType?: number;
  trailingPayload?: Buffer;
}

function buildSyntheticElf({
  bits = 64,
  littleEndian = true,
  includeUpdInfo = true,
  updInfoSize = 1024,
  updInfoType = 1,
  trailingPayload = Buffer.from('hsqs-fake-squashfs-payload'),
}: SyntheticElfOptions = {}) {
  const is64 = bits === 64;
  const headerSize = is64 ? 64 : 52;
  const shEntSize = is64 ? 64 : 40;
  const names = includeUpdInfo ? ['', '.upd_info', '.shstrtab'] : ['', '.shstrtab'];
  const nameOffsets: number[] = [];
  const strChunks: Buffer[] = [];
  let cursor = 0;
  for (const name of names) {
    nameOffsets.push(cursor);
    const bytes = Buffer.from(`${name}\0`, 'utf8');
    strChunks.push(bytes);
    cursor += bytes.length;
  }
  const shstrtab = Buffer.concat(strChunks);
  const updOffset = headerSize;
  const shstrOffset = updOffset + (includeUpdInfo ? updInfoSize : 0);
  const shoff = shstrOffset + shstrtab.length;
  const shnum = names.length;
  const shstrndx = shnum - 1;
  const totalSize = shoff + shnum * shEntSize + trailingPayload.length;
  const buf = Buffer.alloc(totalSize);

  const writeU16 = (off: number, value: number) => (littleEndian ? buf.writeUInt16LE(value, off) : buf.writeUInt16BE(value, off));
  const writeU32 = (off: number, value: number) => (littleEndian ? buf.writeUInt32LE(value, off) : buf.writeUInt32BE(value, off));
  const writeU64 = (off: number, value: number) => (littleEndian ? buf.writeBigUInt64LE(BigInt(value), off) : buf.writeBigUInt64BE(BigInt(value), off));

  buf[0] = 0x7f;
  buf[1] = 0x45;
  buf[2] = 0x4c;
  buf[3] = 0x46;
  buf[4] = is64 ? 2 : 1;
  buf[5] = littleEndian ? 1 : 2;
  buf[6] = 1;
  // Type 2 AppImage magic bytes at offset 8
  buf[8] = 0x41;
  buf[9] = 0x49;
  buf[10] = 0x02;

  if (is64) {
    writeU64(40, shoff);
    writeU16(58, shEntSize);
    writeU16(60, shnum);
    writeU16(62, shstrndx);
  } else {
    writeU32(32, shoff);
    writeU16(46, shEntSize);
    writeU16(48, shnum);
    writeU16(50, shstrndx);
  }

  shstrtab.copy(buf, shstrOffset);

  const writeSectionHeader = (index: number, nameOff: number, type: number, offset: number, size: number) => {
    const base = shoff + index * shEntSize;
    writeU32(base, nameOff);
    writeU32(base + 4, type);
    if (is64) {
      writeU64(base + 24, offset);
      writeU64(base + 32, size);
    } else {
      writeU32(base + 16, offset);
      writeU32(base + 20, size);
    }
  };

  if (includeUpdInfo) {
    writeSectionHeader(1, nameOffsets[1], updInfoType, updOffset, updInfoSize);
    writeSectionHeader(2, nameOffsets[2], 3, shstrOffset, shstrtab.length);
  } else {
    writeSectionHeader(1, nameOffsets[1], 3, shstrOffset, shstrtab.length);
  }

  trailingPayload.copy(buf, shoff + shnum * shEntSize);
  return { buffer: buf, updOffset, updSize: updInfoSize, trailingOffset: shoff + shnum * shEntSize, trailingPayload };
}

function writeFakeZsyncmake(dir: string) {
  const helperPath = path.join(dir, 'fake-zsyncmake.mjs');
  fs.writeFileSync(helperPath, `
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
let filename = '';
let url = '';
let output = '';
let input = '';
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '-f') filename = args[++i];
  else if (args[i] === '-u') url = args[++i];
  else if (args[i] === '-o') output = args[++i];
  else input = args[i];
}
const bytes = fs.readFileSync(input);
const sha1 = crypto.createHash('sha1').update(bytes).digest('hex');
const header = [
  'zsync: 0.6.2',
  'Filename: ' + (filename || path.basename(input)),
  'URL: ' + url,
  'Blocksize: 2048',
  'Length: ' + bytes.length,
  'SHA-1: ' + sha1,
  '',
  'FAKE-ZSYNC-BLOCKS',
].join('\\n');
fs.writeFileSync(output, header);
`);
  return { zsyncmake: process.execPath, zsyncmakeArgs: [helperPath] };
}

test('AppImage desktop entry and builder config expose required X-AppImage metadata without hardcoding version', () => {
  assert.equal(appImageArch('x64'), 'x86_64');
  assert.equal(appImageArch('arm64'), 'aarch64');
  assert.equal(appImageArch('ia32'), 'i686');
  assert.equal(appImageArch('arm'), 'armhf');

  const entry = appImageDesktopEntry('x64', { revision: '' });
  assert.deepEqual(entry, {
    'X-AppImage-Homepage': APPIMAGE_HOMEPAGE,
    'X-AppImage-Name': 'Papilot',
    'X-AppImage-Arch': 'x86_64',
    'X-AppImage-UpdateURL': APPIMAGE_UPDATE_URL,
  });
  assert.equal('X-AppImage-Version' in entry, false, 'X-AppImage-Version must be generated by electron-builder, not hardcoded');

  const devEntry = appImageDesktopEntry('x64', { revision: 'a'.repeat(40) });
  assert.deepEqual(devEntry, {
    'X-AppImage-Homepage': APPIMAGE_HOMEPAGE,
    'X-AppImage-Name': 'Papilot',
    'X-AppImage-Arch': 'x86_64',
  });
  assert.equal('X-AppImage-UpdateURL' in devEntry, false, 'Dev builds must omit stable X-AppImage-UpdateURL');

  const builder = require('../desktop/builder.cjs');
  assert.deepEqual(builder.appImage?.desktop?.entry, appImageDesktopEntry(process.arch));
  assert.equal(builder.linux?.desktop, undefined, 'X-AppImage-* keys stay scoped to the AppImage target, not deb');
  assert.equal(typeof builder.afterAllArtifactBuild, 'function');
});

test('appImageUpdateInfo derives the gh-releases-zsync pattern from Papilot AppImage filenames', () => {
  assert.equal(
    appImageUpdateInfo('/tmp/release/Papilot-0.18.0-linux-x86_64.AppImage'),
    'gh-releases-zsync|PapilotAI|papilot|latest|Papilot-*-linux-x86_64.AppImage.zsync',
  );
  assert.equal(
    appImageUpdateInfo('Papilot-1.2.3-linux-arm64.AppImage'),
    'gh-releases-zsync|PapilotAI|papilot|latest|Papilot-*-linux-arm64.AppImage.zsync',
  );
  assert.throws(() => appImageUpdateInfo('OtherApp-1.0.0.AppImage'), /Unexpected AppImage filename/);
});

test('release uploads keep zsync paired with the available AppImage, including on retries', {
  skip: process.platform === 'win32' && 'the release job runs in Bash on Linux',
}, () => {
  const workflow = parseYaml(fs.readFileSync('.github/workflows/release.yml', 'utf8'));
  const steps: { name: string; run?: string }[] = workflow.jobs.release.steps;
  const script = steps.find(step => step.name === 'Attach tested desktop installers')?.run;
  assert.ok(script);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-appimage-release-'));
  const image = 'Papilot-1.2.3-linux-x86_64.AppImage';
  const zsync = image + '.zsync';
  try {
    fs.mkdirSync(path.join(dir, 'release/desktop'), { recursive: true });
    for (const file of [image, zsync, 'desktop.json']) fs.writeFileSync(path.join(dir, 'release/desktop', file), 'fixture');
    // Record each gh call as one batch. Files in the same batch upload concurrently.
    const run = (existing: string, fail = '') => {
      const result = spawnSync('bash', ['-eo', 'pipefail', '-c', `
        gh() {
          if [[ "$2" == view ]]; then echo "$EXISTING"; return; fi
          echo "$*"
          [[ -z "$FAIL" || "$*" != *"$FAIL"* ]]
        }
        ${script}`], {
        cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH, GITHUB_REF_NAME: 'v1.2.3', EXISTING: existing, FAIL: fail },
      });
      assert.equal(result.status, fail ? 1 : 0, result.stderr);
      return result.stdout.trim().split('\n');
    };
    const uploads = [image, zsync, 'desktop.json'].map(file => `release upload v1.2.3 release/desktop/${file} --clobber`);
    const remove = `release delete-asset v1.2.3 ${zsync} --yes`;
    assert.deepEqual(run('other.AppImage.zsync'), uploads);
    assert.deepEqual(run(zsync), [remove, ...uploads]);
    assert.deepEqual(run(zsync, 'delete-asset'), [remove]);
    assert.deepEqual(run(zsync, 'upload'), [remove, uploads[0]]);
    assert.deepEqual(run('', zsync), uploads.slice(0, 2));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ELF .upd_info embedding works across ELF64/ELF32 and preserves payload and file size', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-appimage-elf-'));
  try {
    const cases: Array<[string, SyntheticElfOptions]> = [
      ['elf64-le', { bits: 64, littleEndian: true }],
      ['elf64-be', { bits: 64, littleEndian: false }],
      ['elf32-le', { bits: 32, littleEndian: true }],
    ];
    for (const [label, opts] of cases) {
      const elf = buildSyntheticElf(opts);
      const filePath = path.join(dir, `Papilot-0.18.0-${label}.AppImage`);
      fs.writeFileSync(filePath, elf.buffer);

      const section = findElfSection(filePath);
      assert.deepEqual(section, { offset: elf.updOffset, size: elf.updSize }, label);
      assert.equal(readAppImageUpdateInfo(filePath), '', `${label} starts empty`);

      const first = 'gh-releases-zsync|PapilotAI|papilot|latest|Papilot-*-linux-x86_64.AppImage.zsync';
      embedAppImageUpdateInfo(filePath, first);
      assert.equal(readAppImageUpdateInfo(filePath), first, label);

      // Overwriting with a shorter string must zero-pad the remainder so stale bytes cannot leak.
      const shorter = 'zsync|https://papilot.ai/latest.AppImage.zsync';
      embedAppImageUpdateInfo(filePath, shorter);
      assert.equal(readAppImageUpdateInfo(filePath), shorter, `${label} overwrite`);

      const updated = fs.readFileSync(filePath);
      assert.equal(updated.length, elf.buffer.length, `${label} file size unchanged`);
      assert.deepEqual(
        updated.subarray(elf.trailingOffset),
        elf.trailingPayload,
        `${label} squashfs payload untouched`,
      );
      const remainder = updated.subarray(elf.updOffset + Buffer.byteLength(shorter), elf.updOffset + elf.updSize);
      assert.ok(remainder.every(byte => byte === 0), `${label} remainder zero-padded`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('embedAppImageUpdateInfo rejects missing sections, malformed ELF, unsupported transports, and oversized strings', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-appimage-err-'));
  try {
    const truncatedPath = path.join(dir, 'truncated.AppImage');
    fs.writeFileSync(truncatedPath, Buffer.from('tiny'));
    assert.throws(() => findElfSection(truncatedPath), /too small/);

    const nonElfPath = path.join(dir, 'non-elf.AppImage');
    fs.writeFileSync(nonElfPath, Buffer.alloc(128, 0x41));
    assert.throws(() => findElfSection(nonElfPath), /not a valid ELF/);

    const nobitsPath = path.join(dir, 'nobits.AppImage');
    fs.writeFileSync(nobitsPath, buildSyntheticElf({ updInfoType: 8 }).buffer);
    assert.throws(() => findElfSection(nobitsPath), /Invalid ELF section \.upd_info/);

    const noSectionPath = path.join(dir, 'no-section.AppImage');
    fs.writeFileSync(noSectionPath, buildSyntheticElf({ includeUpdInfo: false }).buffer);
    assert.equal(findElfSection(noSectionPath), null);
    assert.throws(() => readAppImageUpdateInfo(noSectionPath), /\.upd_info/);
    assert.throws(
      () => embedAppImageUpdateInfo(noSectionPath, 'gh-releases-zsync|PapilotAI|papilot|latest|Papilot-*-linux-x86_64.AppImage.zsync'),
      /\.upd_info/,
    );

    const tinyPath = path.join(dir, 'tiny.AppImage');
    fs.writeFileSync(tinyPath, buildSyntheticElf({ updInfoSize: 32 }).buffer);
    assert.throws(
      () => embedAppImageUpdateInfo(tinyPath, 'gh-releases-zsync|PapilotAI|papilot|latest|Papilot-*-linux-x86_64.AppImage.zsync'),
      /exceeds \.upd_info capacity/,
    );
    assert.throws(() => embedAppImageUpdateInfo(tinyPath, 'https://example.com/nope'), /Unsupported AppImage update/);
    assert.throws(() => embedAppImageUpdateInfo(tinyPath, 'zsync|a\nb'), /NUL or newline/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('finalizeAppImages embeds .upd_info before running zsyncmake, skips dev builds, and ignores non-AppImage artifacts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-appimage-finalize-'));
  try {
    const fakeZsync = writeFakeZsyncmake(dir);
    const appImagePath = path.join(dir, 'Papilot-0.18.0-linux-x86_64.AppImage');
    const debPath = path.join(dir, 'Papilot-0.18.0-linux-amd64.deb');
    const dmgPath = path.join(dir, 'Papilot-0.18.0-mac-arm64.dmg');
    const exePath = path.join(dir, 'Papilot-0.18.0-win-x64.exe');
    fs.writeFileSync(appImagePath, buildSyntheticElf().buffer);
    fs.writeFileSync(debPath, 'fake-deb');

    assert.deepEqual(finalizeAppImages([], fakeZsync), []);
    assert.deepEqual(finalizeAppImages([dmgPath, exePath, debPath], fakeZsync), []);

    // Dev builds leave .upd_info empty and remove any stale .AppImage.zsync.
    fs.writeFileSync(`${appImagePath}.zsync`, 'stale-zsync');
    assert.deepEqual(
      finalizeAppImages([appImagePath, debPath], { revision: ` ${'a'.repeat(40)} `, ...fakeZsync }),
      [],
    );
    assert.equal(readAppImageUpdateInfo(appImagePath), '');
    assert.equal(fs.existsSync(`${appImagePath}.zsync`), false);

    // Stable builds embed .upd_info first, then hash the finalized AppImage into .AppImage.zsync.
    const generated = finalizeAppImages([appImagePath, debPath], { revision: '   ', ...fakeZsync });
    const zsyncPath = `${appImagePath}.zsync`;
    assert.deepEqual(generated, [zsyncPath]);
    assert.equal(
      readAppImageUpdateInfo(appImagePath),
      'gh-releases-zsync|PapilotAI|papilot|latest|Papilot-*-linux-x86_64.AppImage.zsync',
    );

    const headers = parseZsyncHeaders(zsyncPath);
    const expectedSha1 = crypto.createHash('sha1').update(fs.readFileSync(appImagePath)).digest('hex');
    assert.equal(headers.Filename, 'Papilot-0.18.0-linux-x86_64.AppImage');
    assert.equal(headers.URL, 'Papilot-0.18.0-linux-x86_64.AppImage');
    assert.equal(Number(headers.Length), fs.statSync(appImagePath).size);
    assert.equal(headers['SHA-1'], expectedSha1);

    // Missing zsyncmake surfaces an actionable install message.
    assert.throws(
      () => generateAppImageZsync(appImagePath, { zsyncmake: path.join(dir, 'missing-zsyncmake') }),
      /Install the zsync package/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
