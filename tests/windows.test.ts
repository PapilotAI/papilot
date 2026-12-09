import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from '../engine/src/core/commands.mjs';
import { findCommand, npmCli, terminateTree } from '../engine/src/core/platform.mjs';
import { cleanPath } from '../engine/src/core/git.ts';
import { relocate } from '../engine/src/core/build.ts';
import { unwrapLog } from '../engine/src/core/tex-log.ts';
import { opcodesWithin } from '../engine/src/core/diff.ts';
import { PdfDocument, containsCenter } from '../engine/src/render/pdf.ts';
import { SynctexIndex, windowsSynctex } from '../engine/src/render/synctex.ts';
import { collectProblems } from '../src/server/build-problems.ts';
import { placeCompiledSource } from '../src/server/manuscript-source.ts';
import { PdfReader } from '../src/server/pdf-reader.ts';
import { locateMark, relativeInside, resolveSynctexInput } from '../src/server/note-location.ts';
import { backendEnvironment, linkBundle, startBackend } from '../desktop/runtime.ts';
import { gzipSync, gunzipSync } from 'node:zlib';
import { findExecutable, spawnSyncCommand, execCommand } from '../bin/agent-paths.mjs';
import { createRequire } from 'node:module';

const windows = process.platform === 'win32';
const temporary = () => fs.mkdtempSync(path.join(os.tmpdir(), 'papilot 中文 & spaces '));

test('repository paths accept Windows separators and reject drive paths', () => {
  assert.equal(cleanPath('chapters\\intro.tex'), 'chapters/intro.tex');
  for (const name of ['C:\\paper\\main.tex', 'C:main.tex', '\\\\server\\paper', '..\\main.tex', '.GIT\\config']) assert.throws(() => cleanPath(name));
});

test('npm is a Node entry point and returns a version', () => {
  const result = spawnSync(process.execPath, [npmCli(), '--version'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr); assert.match(result.stdout, /^\d+\./);
});

test('Windows Path and PATHEXT find native commands instead of POSIX npm shims', { skip: !windows }, () => {
  const dir = temporary();
  try {
    fs.writeFileSync(path.join(dir, 'example'), '#!/bin/sh');
    fs.writeFileSync(path.join(dir, 'example.cmd'), '@echo off');
    assert.equal(findCommand('example', { Path: dir, PATHEXT: '.EXE;.CMD' })?.toLowerCase(), path.join(dir, 'example.cmd').toLowerCase());
    for (const find of [findCommand, findExecutable]) {
      assert.equal(find('example.cmd', { Path: dir, PATHEXT: '.EXE;.CMD' })?.toLowerCase(), path.join(dir, 'example.cmd').toLowerCase());
    }
    const env = backendEnvironment(process.execPath, dir, dir, { Path: dir });
    assert.ok(env.PATH.split(';').includes(dir)); assert.equal('Path' in env, false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Windows detects installed Antigravity and DeepSeek CLIs before PATH is refreshed', { skip: !windows }, () => {
  const dir = temporary();
  try {
    const env = { USERPROFILE: dir, LOCALAPPDATA: path.join(dir, 'Local'), APPDATA: path.join(dir, 'Roaming'), PATH: '', PATHEXT: '.EXE;.CMD' };
    const agy = path.join(env.LOCALAPPDATA, 'agy/bin/agy.exe');
    const dsh = path.join(env.LOCALAPPDATA, 'Programs/DeepSeek Harness/resources/runtime/cli/bin/dsh.cmd');
    for (const file of [agy, dsh]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'fixture');
    }
    assert.equal(findExecutable('agy', env)?.toLowerCase(), agy.toLowerCase());
    assert.equal(findExecutable('dsh', env)?.toLowerCase(), dsh.toLowerCase());
    // An explicitly selected installation on PATH still wins over discovery.
    const custom = path.join(dir, 'preferred/dsh.cmd');
    fs.mkdirSync(path.dirname(custom), { recursive: true });
    fs.writeFileSync(custom, 'fixture');
    assert.equal(findExecutable('dsh', { ...env, PATH: path.dirname(custom) })?.toLowerCase(), custom.toLowerCase());
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// Regression from https://github.com/PapilotAI/papilot/pull/13 (blessedcursed).
test('desktop retains every inherited Windows PATH casing variant', { skip: !windows }, () => {
  const inherited = { Path: 'C:\\TeXLive\\bin\\windows', PATH: 'C:\\custom-bin', pAtH: 'C:\\extra-tools', KEEP: 'yes' };
  const env = backendEnvironment(process.execPath, process.cwd(), process.cwd(), inherited);
  assert.deepEqual(Object.keys(env).filter(key => key.toLowerCase() === 'path'), ['PATH']);
  for (const dir of [inherited.Path, inherited.PATH, inherited.pAtH]) assert.ok(env.PATH.split(path.delimiter).includes(dir));
  assert.equal((env as NodeJS.ProcessEnv).KEEP, 'yes');
  assert.equal(inherited.Path, 'C:\\TeXLive\\bin\\windows');
});

test('npm agent shims preserve Unicode, spaces, quotes, shell characters and multiline prompts', { skip: !windows }, () => {
  const dir = temporary();
  try {
    fs.writeFileSync(path.join(dir, 'agent.cjs'), 'process.stdout.write(JSON.stringify(process.argv.slice(2)))');
    fs.writeFileSync(path.join(dir, 'agent.cmd'), '@echo off\r\nSET dp0=%~dp0\r\nnode "%dp0%\\agent.cjs" %*\r\n');
    const args = ['中文路径', 'a b', '"quoted"', 'x & whoami', '%PATH%', '!x!', 'first\nsecond'];
    for (const launch of [spawnSync, spawnSyncCommand]) {
      const result = launch(path.join(dir, 'agent.cmd'), args, { encoding: 'utf8' });
      assert.equal(result.status, 0, String(result.stderr)); assert.deepEqual(JSON.parse(String(result.stdout)), args);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('native Windows wrappers keep their interpreter even when they quote a JavaScript data file', { skip: !windows }, () => {
  const dir = temporary();
  try {
    const script = path.join(dir, 'data.js'), wrapper = path.join(dir, 'native.cmd');
    fs.writeFileSync(script, 'not JavaScript; this is data');
    const where = path.join(process.env.SystemRoot!, 'System32', 'where.exe');
    fs.writeFileSync(wrapper, `@echo off\r\nrem "${script}"\r\n"${where}" cmd.exe\r\n`);
    const result = spawnSyncCommand(wrapper, [], { encoding: 'utf8' });
    assert.equal(result.status, 0, String(result.stderr));
    assert.match(String(result.stdout), /cmd\.exe/i);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('custom Windows Node wrappers preserve environment setup and JSON arguments', { skip: !windows }, async () => {
  const dir = temporary();
  try {
    const script = path.join(dir, 'agent.cjs'), wrapper = path.join(dir, 'agent.cmd');
    fs.writeFileSync(script, 'console.log(JSON.stringify({env:process.env.PAPILOT_WRAPPER_CUSTOM,args:process.argv.slice(2)}))');
    fs.writeFileSync(wrapper, `@echo off\r\nset "PAPILOT_WRAPPER_CUSTOM=prepared"\r\n"${process.execPath}" "${script}" %*\r\n`);
    const args = ['--settings', JSON.stringify({ permissions: { allow: ['read_file(C:\\论文 with space\\image & 1.png)'] } }), '%PAPILOT_WRAPPER_CUSTOM%', '"quoted"'];
    const env = { ...process.env, PAPILOT_WRAPPER_CUSTOM: 'inherited' }, expected = { env: 'prepared', args };
    const result = spawnSyncCommand(wrapper, args, { encoding: 'utf8', env });
    assert.equal(result.status, 0, String(result.stderr)); assert.deepEqual(JSON.parse(String(result.stdout)), expected);
    assert.deepEqual(JSON.parse(await execCommand(wrapper, args, { env })), expected);
    // cmd cannot carry literal newlines through %*. Report that limitation
    // instead of bypassing the setup or silently truncating the argument.
    assert.throws(() => spawnSyncCommand(wrapper, ['first\nsecond']), /cannot accept multiline arguments/);
    await assert.rejects(execCommand(wrapper, ['first\nsecond']), /cannot accept multiline arguments/);
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
});

test('custom Windows wrappers keep control flow instead of running an unreachable Node line', { skip: !windows }, () => {
  const dir = temporary();
  try {
    const wrong = path.join(dir, 'wrong.cjs'), right = path.join(dir, 'right.cjs'), wrapper = path.join(dir, 'agent.cmd');
    fs.writeFileSync(wrong, 'console.log("unreachable")');
    fs.writeFileSync(right, 'console.log("correct branch")');
    fs.writeFileSync(wrapper, `@echo off\r\ngoto :actual\r\n"${process.execPath}" "${wrong}" %*\r\n:actual\r\n"${process.execPath}" "${right}" %*\r\n`);
    const result = spawnSyncCommand(wrapper, [], { encoding: 'utf8' });
    assert.equal(result.status, 0, String(result.stderr)); assert.equal(String(result.stdout).trim(), 'correct branch');
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
});

test('legacy npm Node wrappers retain multiline arguments', { skip: !windows }, () => {
  const dir = temporary();
  try {
    const script = path.join(dir, 'agent.cjs'), wrapper = path.join(dir, 'agent.cmd');
    fs.writeFileSync(script, 'console.log(JSON.stringify(process.argv.slice(2)))');
    fs.writeFileSync(wrapper, '@IF EXIST "%~dp0\\node.exe" (\r\n "%~dp0\\node.exe" "%~dp0\\agent.cjs" %*\r\n) ELSE (\r\n @SETLOCAL\r\n @SET PATHEXT=%PATHEXT:;.JS;=;%\r\n node "%~dp0\\agent.cjs" %*\r\n)\r\n');
    const args = ['中文路径', 'first\nsecond', 'a & b', '%PATH%'];
    const result = spawnSyncCommand(wrapper, args, { encoding: 'utf8' });
    assert.equal(result.status, 0, String(result.stderr)); assert.deepEqual(JSON.parse(String(result.stdout)), args);
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
});

test('npm shims with Node flags preserve attachment JSON in local and global bins', { skip: !windows }, async () => {
  const dir = temporary();
  try {
    // Use npm's actual generator, including its second cmd.exe parse.
    const require = createRequire(import.meta.url);
    const cmdShim = require(path.join(path.dirname(npmCli()), '../node_modules/cmd-shim/lib/index.js'));
    const entry = path.join(dir, 'agent.cjs');
    fs.writeFileSync(entry, '#!/usr/bin/env node --no-warnings --title "Papilot fixture"\nconsole.log(JSON.stringify({args:process.argv.slice(2),flags:process.execArgv}))');
    const args = ['--settings', JSON.stringify({ permissions: { allow: ['read_file(C:\\论文 with space\\image & 1.png)'] } }), 'first\nsecond', '%PATH%'];
    const flags = ['--no-warnings', '--title', 'Papilot fixture'];
    for (const bin of ['node_modules/.bin/agent', 'global/agent']) {
      const shim = path.join(dir, bin);
      await cmdShim(entry, shim);
      const result = spawnSyncCommand(shim + '.cmd', args, { encoding: 'utf8' });
      assert.equal(result.status, 0, String(result.stderr));
      assert.deepEqual(JSON.parse(String(result.stdout)), { args, flags });
      assert.deepEqual(JSON.parse(await execCommand(shim + '.cmd', args)), { args, flags });
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
});

test('npm shims that expand Node flags in cmd preserve JSON through the shell fallback', { skip: !windows }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-npm-expanded-flags-'));
  try {
    const require = createRequire(import.meta.url);
    const cmdShim = require(path.join(path.dirname(npmCli()), '../node_modules/cmd-shim/lib/index.js'));
    const entry = path.join(dir, 'agent.cjs');
    fs.writeFileSync(entry, '#!/usr/bin/env node %PAPILOT_TEST_NODE_FLAGS%\nconsole.log(JSON.stringify({args:process.argv.slice(2),flags:process.execArgv}))');
    const args = ['--settings', JSON.stringify({ permissions: { allow: ['read_file(C:\\论文 with space\\image & 1.png)'] } })];
    const env = { ...process.env, PAPILOT_TEST_NODE_FLAGS: '--no-warnings' };
    for (const bin of ['node_modules/.bin/agent', 'global/agent']) {
      const shim = path.join(dir, bin);
      await cmdShim(entry, shim);
      const result = spawnSyncCommand(shim + '.cmd', args, { encoding: 'utf8', env });
      assert.equal(result.status, 0, String(result.stderr));
      assert.deepEqual(JSON.parse(String(result.stdout)), { args, flags: ['--no-warnings'] });
      assert.deepEqual(JSON.parse(await execCommand(shim + '.cmd', args, { env })), { args, flags: ['--no-warnings'] });
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
});

test('npm _prog wrappers only bypass cmd when both branches invoke Node', { skip: !windows }, () => {
  const dir = temporary();
  try {
    const script = path.join(dir, 'agent.cjs'), wrapper = path.join(dir, 'agent.cmd');
    fs.writeFileSync(script, 'process.stdout.write(JSON.stringify(process.argv.slice(2)))');
    fs.writeFileSync(wrapper, '@echo off\r\nSET dp0=%~dp0\r\nIF EXIST "%dp0%\\node.exe" (\r\n SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n SET "_prog=node"\r\n)\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" "%dp0%\\agent.cjs" %*\r\n');
    const args = ['first\nsecond', 'a & b', '%PATH%'];
    const result = spawnSyncCommand(wrapper, args, { encoding: 'utf8' });
    assert.equal(result.status, 0, String(result.stderr)); assert.deepEqual(JSON.parse(String(result.stdout)), args);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('SyncTeX reads adjacent data from paths with spaces and Unicode', () => {
  const dir = temporary(), pdf = path.join(dir, 'main.pdf');
  try {
    const data = gunzipSync(fs.readFileSync('examples/papilot-paper/preview/main.synctex.gz')).toString().replaceAll('@PAPILOT_EXAMPLE@', dir.split(path.sep).join('/'));
    fs.writeFileSync(pdf.replace(/\.pdf$/, '.synctex.gz'), gzipSync(data));
    const index = new SynctexIndex(pdf);
    try {
      let matches = 0;
      for (let line = 1; line <= 100; line++) matches += index.view(path.join(dir, 'main.tex'), line).length;
      assert.ok(matches > 0, 'source lines should locate PDF positions');
    } finally { index.close(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Windows SyncTeX maps MiKTeX Input separators without rewriting compiler files', () => {
  const dir = temporary(), pdf = path.join(dir, 'main.pdf');
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const template = gunzipSync(fs.readFileSync('examples/papilot-paper/preview/main.synctex.gz')).toString();
  try {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    for (const compressed of [true, false]) {
      const sync = pdf.replace(/\.pdf$/, compressed ? '.synctex.gz' : '.synctex');
      for (const root of ['E:/paper with spaces/论文', '//server/share/paper']) {
        const forward = template.replaceAll('@PAPILOT_EXAMPLE@', root);
        const query = root + '/main.tex';
        const lookup = (text: string) => {
          const bytes = compressed ? gzipSync(text) : Buffer.from(text);
          fs.writeFileSync(sync, bytes);
          const index = new SynctexIndex(pdf);
          try {
            const rows = Array.from({ length: 100 }, (_, i) => index.view(query.replaceAll('/', '\\'), i + 1));
            assert.deepEqual(fs.readFileSync(sync), bytes, 'compiler output stays unchanged');
            return rows;
          } finally { index.close(); }
        };
        const expected = lookup(forward);
        assert.ok(expected.some(rows => rows.length), 'forward-slash control must locate text');
        for (const mixed of [false, true]) {
          const miktex = forward.replace(/^(Input:\d+:)([^\r\n]*)/gm, (_, head, input: string) =>
            head + (mixed ? input.replaceAll('/', '\\').replace('E:\\', 'E:/') : input.replaceAll('/', '\\')));
          assert.deepEqual(lookup(miktex), expected, `${compressed ? 'gzip' : 'plain'} ${root} mixed=${mixed}`);
        }
      }
      fs.unlinkSync(sync);
    }
  } finally {
    Object.defineProperty(process, 'platform', platform);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('update dependency links work without symlink privileges', () => {
  const dir = temporary(), bundle = path.join(dir, 'bundle'), layer = path.join(dir, 'layer');
  try {
    for (const folder of [path.join(bundle, 'node_modules'), path.join(bundle, 'engine/node_modules'), path.join(layer, 'engine')]) fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(bundle, 'node_modules/marker'), 'bundled');
    linkBundle(layer, bundle);
    assert.equal(fs.readFileSync(path.join(layer, 'node_modules/marker'), 'utf8'), 'bundled');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('stopping a compiler kills its descendant process too', { timeout: 20000 }, async () => {
  const dir = temporary(), marker = path.join(dir, 'child.pid');
  const code = `const {spawn}=require('node:child_process'); const fs=require('node:fs'); const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'}); fs.writeFileSync(${JSON.stringify(marker)},String(child.pid)); setInterval(()=>{},1000);`;
  const child = spawn(process.execPath, ['-e', code], { detached: !windows, stdio: 'ignore' });
  let descendant = 0;
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  try {
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(marker) && Date.now() < deadline) await new Promise(r => setTimeout(r, 50));
    descendant = Number(fs.readFileSync(marker, 'utf8'));
    terminateTree(child, 'SIGKILL');
    for (let i = 0; i < 100 && alive(descendant); i++) await new Promise(r => setTimeout(r, 50));
    assert.equal(alive(descendant), false);
  } finally {
    terminateTree(child, 'SIGKILL');
    if (descendant && alive(descendant)) process.kill(descendant, 'SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop backend opens SQLite and exits cleanly through IPC', { timeout: 90000 }, async () => {
  const data = temporary(), root = process.cwd();
  const backend = startBackend({ node: process.execPath, root, data, log: path.join(data, 'backend.log'), env: { ...backendEnvironment(process.execPath, root, data), PAPILOT_UPDATE_PROBE: '1' } });
  try {
    const origin = await backend.ready;
    assert.equal((await (await fetch(origin + '/api/health')).json()).name, 'Papilot');
    assert.ok(fs.existsSync(path.join(data, 'papilot.sqlite')));
    assert.equal(await backend.idle(), true, 'Environment switching checks the live backend');
    await backend.stop();
    assert.equal(backend.child.exitCode, 0);
  } finally { await backend.stop(); fs.rmSync(data, { recursive: true, force: true }); }
});

test('legacy Windows SyncTeX paths are decoded without changing UTF-8 output', () => {
  const legacy = Buffer.concat([Buffer.from('Input:1:C:/'), Buffer.from([0xc2, 0xdb, 0xce, 0xc4]), Buffer.from('/main.tex\n')]);
  assert.equal(gunzipSync(windowsSynctex(gzipSync(legacy), () => 'gbk')).toString(), 'Input:1:C:/论文/main.tex\n');
  const utf8 = gzipSync(Buffer.from('Input:1:C:/论文/main.tex\n'));
  assert.equal(windowsSynctex(utf8, () => { throw new Error('Do not reinterpret valid UTF-8'); }), utf8);
});

test('Windows SyncTeX normalizes only Input paths after decoding, preserving line endings', () => {
  for (const compressed of [false, true]) {
    const pack = (data: Buffer) => compressed ? gzipSync(data) : data;
    const unpack = (data: Uint8Array) => Buffer.from(compressed ? gunzipSync(data) : data).toString('utf8');
    const text = 'SyncTeX Version:1\r\nInput:1:C:/paper\\论文\\main.tex\r\nInput:12:\\\\server\\share\\part.tex\nContent:\r\n!123\nComment:keep\\this\n';
    const expected = 'SyncTeX Version:1\r\nInput:1:C:/paper/论文/main.tex\r\nInput:12://server/share/part.tex\nContent:\r\n!123\nComment:keep\\this\n';
    const result = windowsSynctex(pack(Buffer.from(text)), () => { throw new Error('Valid UTF-8'); });
    assert.equal(unpack(result), expected);
    assert.equal(windowsSynctex(result), result, 'already-normalized data is returned unchanged');
    // 表 is 0x95 0x5c in Shift-JIS: normalize the decoded slash, not this byte.
    const legacy = Buffer.concat([Buffer.from('Input:1:C:\\'), Buffer.from([0x95, 0x5c]), Buffer.from('\\main.tex\r\n')]);
    assert.equal(unpack(windowsSynctex(pack(legacy), () => 'shift_jis')), 'Input:1:C:/表/main.tex\r\n');
  }
});

test('reused SyncTeX relocates cache keys while preserving legacy path bytes', async () => {
  const dir = temporary(), oldKey = 'a'.repeat(32), newKey = 'b'.repeat(32);
  const prefix = Buffer.concat([Buffer.from('Input:1:C:/'), Buffer.from([0xc2, 0xdb, 0xce, 0xc4]), Buffer.from('/cache/builds')]);
  const file = path.join(dir, 'main.synctex.gz');
  try {
    for (const [left, right] of [['/', '/'], ['\\', '\\'], ['/', '\\'], ['\\', '/']] as const) {
      fs.writeFileSync(file, gzipSync(Buffer.concat([prefix, Buffer.from(`${left}${oldKey}${right}src/main.tex\n`)])));
      await relocate(file, path.join(dir, oldKey), path.join(dir, newKey));
      assert.deepEqual(gunzipSync(fs.readFileSync(file)), Buffer.concat([prefix, Buffer.from(`${left}${newKey}${right}src/main.tex\n`)]), `separators ${left}..${right}`);
    }
    // Cross-parent relocation handles Windows drive-letter casing, mixed separators, and legacy GBK prefixes.
    const cross = path.join(dir, 'cross.synctex.gz');
    fs.writeFileSync(cross, gzipSync(Buffer.from('Input:1:c:/old/cache/src/main.tex\nInput:2:C:\\old\\cache\\src\\part.tex\nInput:3:c:\\old/cache/src/mixed.tex\n')));
    await relocate(cross, 'C:/old/cache', 'D:/new/location', () => 'windows-1252');
    assert.equal(
      gunzipSync(fs.readFileSync(cross)).toString(),
      'Input:1:D:/new/location/src/main.tex\nInput:2:D:\\new\\location\\src\\part.tex\nInput:3:D:/new/location/src/mixed.tex\n',
    );
    const gbkCross = path.join(dir, 'gbk-cross.log');
    // Both UTF-8 and GBK copies of the old prefix relocate without corrupting UTF-8 text on the same line.
    const mixedLog = Buffer.concat([
      Buffer.from('Input:1:C:/论文/old/src/utf8.tex\n', 'utf8'),
      Buffer.from('Input:2:C:/'), Buffer.from([0xc2, 0xdb, 0xce, 0xc4]), Buffer.from('/old/src/gbk.tex:3: '), Buffer.from('中文保持不变\n', 'utf8'),
    ]);
    fs.writeFileSync(gbkCross, mixedLog);
    await relocate(gbkCross, 'C:/论文/old', 'D:/new/cache', () => 'gbk');
    assert.equal(
      fs.readFileSync(gbkCross, 'utf8'),
      'Input:1:D:/new/cache/src/utf8.tex\nInput:2:D:/new/cache/src/gbk.tex:3: 中文保持不变\n',
    );
    // Moving a GBK SyncTeX file with a GBK filename (丂 = 81 40) to a non-ASCII destination stays readable by SynctexIndex.
    const gbkSyncPdf = path.join(dir, 'relocated.pdf');
    const gbkSync = path.join(dir, 'relocated.synctex.gz');
    const template = gunzipSync(fs.readFileSync('examples/papilot-paper/preview/main.synctex.gz'));
    const replaceBuf = (src: Buffer, from: Buffer, to: Buffer) => {
      const chunks: Buffer[] = [];
      for (let cursor = 0, at = src.indexOf(from); ; at = src.indexOf(from, cursor)) {
        if (at < 0) { chunks.push(src.subarray(cursor)); break; }
        chunks.push(src.subarray(cursor, at), to);
        cursor = at + from.length;
      }
      return Buffer.concat(chunks);
    };
    const gbkSrc = replaceBuf(
      replaceBuf(template, Buffer.from('@PAPILOT_EXAMPLE@'), Buffer.concat([Buffer.from('C:/'), Buffer.from([0xc2, 0xdb, 0xce, 0xc4]), Buffer.from('/old/src')])),
      Buffer.from('/main.tex'),
      Buffer.concat([Buffer.from('/'), Buffer.from([0x81, 0x40]), Buffer.from('.tex')]),
    );
    fs.writeFileSync(gbkSync, gzipSync(gbkSrc));
    await relocate(gbkSync, 'C:/论文/old', 'D:/新/cache', () => 'gbk');
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    try {
      Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
      const idx = new SynctexIndex(gbkSyncPdf, { encoding: () => 'gbk', exists: () => false });
      try {
        const hits = Array.from({ length: 100 }, (_, i) => idx.view('D:/新/cache/src/丂.tex', i + 1));
        assert.ok(hits.some(rows => rows.length > 0), 'relocated GBK SyncTeX with non-ASCII destination and filename remains readable');
      } finally { idx.close(); }
      // Moving a CP936 SyncTeX with an ASCII old prefix and valid-UTF-8-looking GBK filename (D0 A1 = 小) to a non-ASCII destination preserves 小.tex.
      const asciiBase = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-relocate-ascii-'));
      try {
        const xiaoFrom = path.join(asciiBase, 'old-ascii'), xiaoTo = path.join(asciiBase, '新', 'cache');
        fs.mkdirSync(path.join(xiaoTo, 'src'), { recursive: true });
        fs.writeFileSync(path.join(xiaoTo, 'src', '小.tex'), 'content\n');
        const xiaoSyncPdf = path.join(xiaoTo, 'xiao.pdf'), xiaoSync = path.join(xiaoTo, 'xiao.synctex.gz');
        const xiaoSrc = replaceBuf(
          replaceBuf(template, Buffer.from('@PAPILOT_EXAMPLE@'), Buffer.from(xiaoFrom.split(path.sep).join('/') + '/src')),
          Buffer.from('/main.tex'),
          Buffer.concat([Buffer.from('/'), Buffer.from([0xd0, 0xa1]), Buffer.from('.tex')]),
        );
        fs.writeFileSync(xiaoSync, gzipSync(xiaoSrc));
        await relocate(xiaoSync, xiaoFrom, xiaoTo, () => 'gbk');
        const relocatedText = gunzipSync(fs.readFileSync(xiaoSync)).toString('utf8');
        assert.ok(relocatedText.includes(`Input:1:${xiaoTo.split(path.sep).join('/')}/src/小.tex`), 'relocated bytes decode D0 A1 to 小.tex');
        const xiaoIdx = new SynctexIndex(xiaoSyncPdf, { root: path.join(xiaoTo, 'src'), encoding: () => 'gbk' });
        try {
          const hits = Array.from({ length: 100 }, (_, i) => xiaoIdx.view(path.join(xiaoTo, 'src', '小.tex'), i + 1));
          assert.ok(hits.some(rows => rows.length > 0), 'relocated ASCII-prefix + D0 A1 filename resolves to 小.tex rather than С.tex');
        } finally { xiaoIdx.close(); }
      } finally { fs.rmSync(asciiBase, { recursive: true, force: true }); }
    } finally { Object.defineProperty(process, 'platform', platform); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Windows SyncTeX disambiguates GBK D0 A1 (小 vs UTF-8 С) and matches drive casing in forward and reverse lookups', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-synctex-gbk-'));
  const paper = path.join(base, '小'), pdf = path.join(paper, 'main.pdf');
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const template = gunzipSync(fs.readFileSync('examples/papilot-paper/preview/main.synctex.gz'));
  const replaceBytes = (source: Buffer, needle: Buffer, replacement: Buffer) => {
    const chunks: Buffer[] = [];
    for (let cursor = 0, at = source.indexOf(needle); ; at = source.indexOf(needle, cursor)) {
      if (at < 0) { chunks.push(source.subarray(cursor)); break; }
      chunks.push(source.subarray(cursor, at), replacement);
      cursor = at + needle.length;
    }
    return Buffer.concat(chunks);
  };
  try {
    fs.mkdirSync(paper, { recursive: true });
    fs.copyFileSync('examples/papilot-paper/preview/main.pdf', pdf);
    fs.copyFileSync('examples/papilot-paper/main.tex', path.join(paper, 'main.tex'));
    // D0 A1 is GBK for 小, and also valid UTF-8 for Cyrillic С.
    const gbkXiao = Buffer.from([0xd0, 0xa1]);
    const gbkLine = Buffer.concat([Buffer.from('Input:1:C:/'), gbkXiao, Buffer.from('/main.tex\n')]);
    assert.equal(new TextDecoder('utf-8', { fatal: true }).decode(gbkLine), 'Input:1:C:/С/main.tex\n');
    assert.equal(
      windowsSynctex(gbkLine, () => 'gbk', file => file === 'C:/小/main.tex').toString(),
      'Input:1:C:/小/main.tex\n',
      'existing GBK path wins over valid-UTF-8 mojibake',
    );
    const utf8Xiao = Buffer.from('Input:1:C:/小/main.tex\n', 'utf8');
    let acpCalls = 0;
    assert.equal(
      windowsSynctex(utf8Xiao, () => { acpCalls++; return 'gbk'; }, file => file === 'C:/小/main.tex'),
      utf8Xiao,
    );
    assert.equal(acpCalls, 0, 'must not query ACP when UTF-8 path exists');
    // One matching UTF-8 path must not suppress GBK when another Input only resolves in GBK.
    const twoInputs = Buffer.concat([
      Buffer.from('Input:1:C:/'), gbkXiao, Buffer.from('/a.tex\nInput:2:C:/'), gbkXiao, Buffer.from('/b.tex\n'),
    ]);
    assert.equal(
      windowsSynctex(twoInputs, () => 'gbk', file => file === 'C:/С/a.tex' || file === 'C:/小/a.tex' || file === 'C:/小/b.tex' ? 2 : 0).toString(),
      'Input:1:C:/小/a.tex\nInput:2:C:/小/b.tex\n',
    );
    // A genuine UTF-8 path outside the snapshot (score 1) must not be rewritten to an unrelated in-snapshot GBK path (score 2).
    acpCalls = 0;
    assert.equal(
      windowsSynctex(gbkLine, () => { acpCalls++; return 'gbk'; }, file => file === 'C:/С/main.tex' ? 1 : file === 'C:/小/main.tex' ? 2 : 0),
      gbkLine,
    );
    assert.equal(acpCalls, 0, 'must not query ACP when every UTF-8 non-ASCII Input exists');

    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    const gbkPrefix = Buffer.concat([Buffer.from(base.split(path.sep).join('/') + '/'), gbkXiao]);
    const gbkSynctex = replaceBytes(template, Buffer.from('@PAPILOT_EXAMPLE@'), gbkPrefix);
    for (const compressed of [true, false]) {
      const sync = pdf.replace(/\.pdf$/, compressed ? '.synctex.gz' : '.synctex');
      fs.writeFileSync(sync, compressed ? gzipSync(gbkSynctex) : gbkSynctex);
      const index = new SynctexIndex(pdf, { root: paper, encoding: () => 'gbk' });
      const doc = new PdfDocument(pdf);
      try {
        let hit: [number, number, number] | undefined;
        for (let line = 1; line <= 120 && !hit; line++) {
          for (const [pageNum, x, y] of index.view(path.join(paper, 'main.tex'), line)) {
            if (index.edit(pageNum, x, y)[0]?.input === path.join(paper, 'main.tex').split(path.sep).join('/')) {
              hit = [pageNum, x, y];
              break;
            }
          }
        }
        assert.ok(hit, `${compressed ? 'gzip' : 'plain'} forward & reverse lookup resolves GBK D0 A1 path to 小/main.tex`);
        const [pageNum, x, y] = hit!;
        const reversed = index.edit(pageNum, x, y);
        assert.equal(reversed[0].input, path.join(paper, 'main.tex').split(path.sep).join('/'));

        const page = doc.page(pageNum - 1);
        const [x0, y0, x1, y1] = page.bounds;
        const fx = (x - x0) / (x1 - x0), fy = (y - y0) / (y1 - y0);
        const rect: [number, number, number, number] = [Math.max(0, fx - 0.005), Math.max(0, fy - 0.005), Math.min(1, fx + 0.005), Math.min(1, fy + 0.005)];
        const located = await locateMark(doc, { pdf, page: pageNum - 1, rect, rects: [rect], selected: '', root: paper, cwd: paper, working: paper }, { containsCenter, opcodesWithin, synctex: index });
        assert.ok(located?.source, 'locateMark resolves GBK D0 A1 path to real source file');
        assert.equal(located!.source!.file, 'main.tex');
      } finally {
        doc.close();
        index.close();
        fs.unlinkSync(sync);
      }
    }

    // Drive-letter casing and relative Input records match case-insensitively on Windows.
    const driveData = template.toString('utf8').replaceAll('@PAPILOT_EXAMPLE@', 'E:/Paper/小');
    const driveSync = pdf.replace(/\.pdf$/, '.synctex.gz');
    fs.writeFileSync(driveSync, gzipSync(driveData));
    const driveIndex = new SynctexIndex(pdf, { encoding: () => 'gbk', exists: () => false });
    try {
      const upper = Array.from({ length: 100 }, (_, i) => driveIndex.view('E:/Paper/小/main.tex', i + 1));
      const lower = Array.from({ length: 100 }, (_, i) => driveIndex.view('e:\\paper\\小\\main.tex', i + 1));
      assert.ok(upper.some(rows => rows.length > 0));
      assert.deepEqual(lower, upper, 'Windows forward lookup ignores drive-letter and path case');
    } finally {
      driveIndex.close();
      fs.unlinkSync(driveSync);
    }

    const relativeData = template.toString('utf8').replaceAll('@PAPILOT_EXAMPLE@', '.');
    fs.writeFileSync(driveSync, gzipSync(relativeData));
    const relIndex = new SynctexIndex(pdf, { cwd: 'D:\\work\\sub', encoding: () => 'gbk', exists: () => false });
    try {
      const hits = Array.from({ length: 100 }, (_, i) => relIndex.view('d:/work/sub/main.tex', i + 1));
      assert.ok(hits.some(rows => rows.length > 0), 'relative Input records resolve against compiler cwd');
      const outsideHits = Array.from({ length: 100 }, (_, i) => relIndex.view('d:/snapshot/main.tex', i + 1));
      assert.ok(outsideHits.every(rows => rows.length === 0), 'forward lookup must not match an unrelated folder by suffix');
    } finally {
      relIndex.close();
      fs.unlinkSync(driveSync);
    }

    // Drive-relative rooted Input inherits compiler drive; UNC .. clamps at the share root.
    fs.writeFileSync(driveSync, gzipSync(template.toString('utf8').replaceAll('@PAPILOT_EXAMPLE@', '/paper')));
    const rootedIndex = new SynctexIndex(pdf, { cwd: 'D:\\work\\doc', encoding: () => 'gbk', exists: () => false });
    try {
      const hits = Array.from({ length: 100 }, (_, i) => rootedIndex.view('D:\\paper\\main.tex', i + 1));
      assert.ok(hits.some(rows => rows.length > 0), 'drive-relative rooted Input inherits compiler drive');
    } finally {
      rootedIndex.close();
      fs.unlinkSync(driveSync);
    }

    fs.writeFileSync(driveSync, gzipSync(template.toString('utf8').replaceAll('@PAPILOT_EXAMPLE@', '\\\\server\\share\\a\\..\\..\\paper')));
    const uncIndex = new SynctexIndex(pdf, { encoding: () => 'gbk', exists: () => false });
    try {
      const hits = Array.from({ length: 100 }, (_, i) => uncIndex.view('//server/share/paper/main.tex', i + 1));
      assert.ok(hits.some(rows => rows.length > 0), 'UNC Input containing .. preserves share root');
    } finally {
      uncIndex.close();
      fs.unlinkSync(driveSync);
    }

    // With an explicit nested compiler cwd, an unrelated С/main.tex under root must not suppress GBK 小/main.tex under cwd.
    const nestedRoot = path.join(base, 'nested'), nestedCwd = path.join(nestedRoot, 'doc');
    const decoy = path.join(nestedRoot, 'С'), realDir = path.join(nestedCwd, '小');
    fs.mkdirSync(decoy, { recursive: true });
    fs.mkdirSync(realDir, { recursive: true });
    fs.copyFileSync('examples/papilot-paper/main.tex', path.join(decoy, 'main.tex'));
    fs.copyFileSync('examples/papilot-paper/main.tex', path.join(realDir, 'main.tex'));
    fs.writeFileSync(driveSync, gzipSync(replaceBytes(template, Buffer.from('@PAPILOT_EXAMPLE@'), Buffer.concat([Buffer.from('./'), gbkXiao]))));
    const nestedIndex = new SynctexIndex(pdf, { root: nestedRoot, cwd: nestedCwd, encoding: () => 'gbk' });
    try {
      const hits = Array.from({ length: 100 }, (_, i) => nestedIndex.view(path.join(realDir, 'main.tex'), i + 1));
      assert.ok(hits.some(rows => rows.length > 0), 'explicit cwd disambiguates ./小/main.tex even when root/С/main.tex exists');
    } finally {
      nestedIndex.close();
      fs.unlinkSync(driveSync);
    }
  } finally {
    Object.defineProperty(process, 'platform', platform);
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('SyncTeX reverse path resolution handles nested cwd, ..draft.tex, duplicate basenames, and cross-drive hits', async () => {
  assert.equal(resolveSynctexInput('./sections/intro.tex', 'D:\\paper\\doc'), 'D:\\paper\\doc\\sections\\intro.tex');
  assert.equal(resolveSynctexInput('/paper/main.tex', 'D:\\work\\doc'), 'D:\\paper\\main.tex');
  assert.equal(relativeInside('D:\\paper', 'D:\\paper\\..draft.tex'), '..draft.tex');
  assert.equal(relativeInside('D:\\paper', 'D:\\other\\main.tex'), null);
  assert.equal(relativeInside('D:\\paper', 'C:\\texlive\\article.cls'), null);

  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-synctex-paths-'));
  const root = path.join(base, 'root'), nested = path.join(root, 'doc'), outside = path.join(base, 'outside');
  const pdf = path.join(nested, 'main.pdf'), sync = path.join(nested, 'main.synctex.gz');
  const template = gunzipSync(fs.readFileSync('examples/papilot-paper/preview/main.synctex.gz')).toString('utf8');
  try {
    fs.mkdirSync(nested, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.copyFileSync('examples/papilot-paper/preview/main.pdf', pdf);
    fs.copyFileSync('examples/papilot-paper/main.tex', path.join(nested, 'main.tex'));
    fs.copyFileSync('examples/papilot-paper/main.tex', path.join(root, 'main.tex'));
    fs.copyFileSync('examples/papilot-paper/main.tex', path.join(outside, 'main.tex'));

    // Relative Input resolved against nested compiler cwd (not process.cwd()).
    fs.writeFileSync(sync, gzipSync(template.replaceAll('@PAPILOT_EXAMPLE@', '.')));
    const doc = new PdfDocument(pdf);
    try {
      const idx = new SynctexIndex(pdf, { root, cwd: nested });
      let hitPoint: [number, number, number] | undefined;
      try {
        for (let line = 1; line <= 120 && !hitPoint; line++) {
          for (const [p, x, y] of idx.view(path.join(nested, 'main.tex'), line)) {
            const back = idx.edit(p, x, y);
            if (back[0]?.input.endsWith('/main.tex')) { hitPoint = [p - 1, x, y]; break; }
          }
        }
      } finally { idx.close(); }
      assert.ok(hitPoint, 'should find a PDF coordinate owned by main.tex');
      const page = doc.page(hitPoint![0]);
      const [x0, y0, x1, y1] = page.bounds;
      const fx = (hitPoint![1] - x0) / (x1 - x0), fy = (hitPoint![2] - y0) / (y1 - y0);
      const rect: [number, number, number, number] = [Math.max(0, fx - 0.005), Math.max(0, fy - 0.005), Math.min(1, fx + 0.005), Math.min(1, fy + 0.005)];
      const located = await locateMark(doc, { pdf, page: hitPoint![0], rect, rects: [rect], selected: '', root, cwd: nested, working: root }, { containsCenter, opcodesWithin });
      assert.equal(located?.source?.file, 'doc/main.tex');

      // Forward placement for a task review build with nested compiler cwd locates relative Input records.
      const reader = new PdfReader();
      try {
        const placed = await placeCompiledSource(reader, { pdf, root, cwd: nested, sourceDir: '' }, 'doc/main.tex', located!.source!.lines[0] - 1, located!.source!.lines[1], 0, undefined, root);
        assert.ok(placed.place, 'placeCompiledSource resolves relative Input records against nested cwd');
      } finally { await reader.stop(); }

      // An outside-root file with the same basename as root/main.tex must be rejected.
      fs.writeFileSync(sync, gzipSync(template.replaceAll('@PAPILOT_EXAMPLE@', outside.split(path.sep).join('/'))));
      const rejected = await locateMark(doc, { pdf, page: hitPoint![0], rect, rects: [rect], selected: '', root, cwd: nested, working: root }, { containsCenter, opcodesWithin });
      assert.equal(rejected?.source, null, 'outside-root hit must not fall back to duplicate basename inside root');

      // Symlinked filesystem aliases (such as macOS /var -> /private/var) match in both forward and reverse lookup.
      if (!windows) {
        const alias = path.join(base, 'alias-root');
        fs.symlinkSync(root, alias);
        fs.writeFileSync(sync, gzipSync(template.replaceAll('@PAPILOT_EXAMPLE@', fs.realpathSync(nested).split(path.sep).join('/'))));
        const aliasIndex = new SynctexIndex(pdf, { root: alias, cwd: path.join(alias, 'doc') });
        try {
          const hits = Array.from({ length: 120 }, (_, i) => aliasIndex.view(path.join(alias, 'doc', 'main.tex'), i + 1));
          assert.ok(hits.some(rows => rows.length > 0), 'forward lookup matches canonical realpath against symlinked query path');
        } finally { aliasIndex.close(); }
        const aliasLocated = await locateMark(doc, { pdf, page: hitPoint![0], rect, rects: [rect], selected: '', root: alias, cwd: path.join(alias, 'doc'), working: alias }, { containsCenter, opcodesWithin });
        assert.equal(aliasLocated?.source?.file, 'doc/main.tex');
      }
    } finally { doc.close(); }
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('unwrapLog and collectProblems decode Windows GBK log paths while keeping UTF-8 source quotes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-log-gbk-'));
  const sub = path.join(dir, '论文'), xiaoDir = path.join(dir, '小');
  const file = path.join(sub, 'main.tex'), xiaoFile = path.join(xiaoDir, 'main.tex');
  const parentFile = path.join(dir, 'main.tex');
  try {
    fs.mkdirSync(sub, { recursive: true });
    fs.mkdirSync(xiaoDir, { recursive: true });
    fs.writeFileSync(parentFile, '\\documentclass{article}\n\\begin{document}\n\\input{小/main}\n\\end{document}\n');
    fs.writeFileSync(file, '\\documentclass{article}\n\\begin{document}\n\\ref{missing}\n\\end{document}\n');
    fs.writeFileSync(xiaoFile, '\\documentclass{article}\n\\begin{document}\n\\ref{missing}\n\\end{document}\n');
    const gbkSub = Buffer.from([0xc2, 0xdb, 0xce, 0xc4]);
    const gbkXiao = Buffer.from([0xd0, 0xa1]);
    // Same-line mix: GBK file path + UTF-8 error message on one logical line.
    const sameLineLog = Buffer.concat([
      Buffer.from(`${dir.split(path.sep).join('/')}/`),
      gbkSub,
      Buffer.from('/main.tex:3: '),
      Buffer.from('未定义命令中文\n', 'utf8'),
    ]);
    const sameLineProblems = collectProblems(sameLineLog, { cwd: dir, root: dir, sourceDir: '', encoding: () => 'gbk' });
    assert.equal(sameLineProblems.length, 1);
    assert.equal(sameLineProblems[0].file, '论文/main.tex');
    assert.equal(sameLineProblems[0].line, 3);
    assert.equal(sameLineProblems[0].message, '未定义命令中文');

    // Raw GBK D0 A1 (小) children opened on the same line as a UTF-8 parent ./中文.tex.
    fs.writeFileSync(path.join(dir, '中文.tex'), '\\documentclass{article}\n\\begin{document}\n\\end{document}\n');
    fs.writeFileSync(path.join(xiaoDir, 'a.tex'), '\\input{小/b}\n');
    fs.writeFileSync(path.join(xiaoDir, 'b.tex'), '\\ref{missing}\n');
    const multiLog = Buffer.concat([
      Buffer.from('(./中文.tex (./', 'utf8'), gbkXiao, Buffer.from('/a.tex (./'), gbkXiao,
      Buffer.from('/b.tex\nLaTeX Warning: Reference `missing\' on page 1 undefined on input line 1.\n)))\n'),
    ]);
    const multiProblems = collectProblems(multiLog, { cwd: dir, root: dir, sourceDir: '', encoding: () => 'gbk' });
    assert.equal(multiProblems.length, 1);
    assert.equal(multiProblems[0].file, '小/b.tex');
    assert.equal(multiProblems[0].line, 1);

    // DBCS characters whose trail byte is < 0x80 (GBK 81 40 = 丂, Shift-JIS 83 5C = ソ), including adjacent to UTF-8.
    const gbkTrailAscii = Buffer.concat([Buffer.from('(./'), Buffer.from([0x81, 0x40]), Buffer.from('/main.tex)\n')]);
    assert.equal(unwrapLog(gbkTrailAscii, () => 'gbk')[0], '(./丂/main.tex)');
    const adjacentMixed = Buffer.concat([Buffer.from('中文', 'utf8'), Buffer.from([0x81, 0x40]), Buffer.from('\n')]);
    assert.equal(unwrapLog(adjacentMixed, () => 'gbk')[0], '中文丂');
    const reverseAdjacentMixed = Buffer.concat([Buffer.from([0x81, 0x40]), Buffer.from('中文\n', 'utf8')]);
    assert.equal(unwrapLog(reverseAdjacentMixed, () => 'gbk')[0], '丂中文');
    // Pure GBK E4 B8 AD 40 (涓瑻) looks like 3-byte UTF-8 中 + ASCII @; file matching recovers ./涓瑻.tex.
    fs.writeFileSync(path.join(dir, '涓瑻.tex'), '\\documentclass{article}\n\\begin{document}\n\\ref{missing}\n\\end{document}\n');
    const gbkSplitLog = Buffer.concat([
      Buffer.from('(./'), Buffer.from([0xe4, 0xb8, 0xad, 0x40]),
      Buffer.from('.tex\nLaTeX Warning: Reference `missing\' on page 1 undefined on input line 3.\n)\n'),
    ]);
    const gbkSplitProblems = collectProblems(gbkSplitLog, { cwd: dir, root: dir, sourceDir: '', encoding: () => 'gbk' });
    assert.equal(gbkSplitProblems.length, 1);
    assert.equal(gbkSplitProblems[0].file, '涓瑻.tex');
    assert.equal(gbkSplitProblems[0].line, 3);
    const sjisTrailBackslash = Buffer.concat([Buffer.from('(.\\'), Buffer.from([0x83, 0x5c]), Buffer.from('\\main.tex)\n')]);
    assert.equal(unwrapLog(sjisTrailBackslash, () => 'shift_jis')[0], '(.\\ソ\\main.tex)');

    // A 79-byte wrap cutting a 2-byte GBK character in half is rejoined before decoding.
    const prefix = '(' + 'a'.repeat(77);
    const wrapped = Buffer.concat([Buffer.from(prefix), Buffer.from([0xc2, 0x0a, 0xdb, 0xce, 0xc4]), Buffer.from('.tex)\n')]);
    assert.equal(unwrapLog(wrapped, () => 'gbk')[0], `${prefix}论文.tex)`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
