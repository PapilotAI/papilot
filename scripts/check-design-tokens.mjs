import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PRESETS, appearanceVariables, DEFAULT_APPEARANCE } from '../src/web/appearance.ts';

function read(relPath) {
  return fs.readFileSync(path.resolve(relPath), 'utf8');
}

function parseRootBlock(css, selectorPattern) {
  const match = css.match(selectorPattern);
  assert.ok(match, `Missing CSS block matching ${selectorPattern}`);
  const vars = {};
  for (const [, name, value] of match[1].matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    vars[name] = value.trim().replace(/\s+/g, ' ');
  }
  return vars;
}

const themeCss = read('src/web/theme.css');
const engineCss = read('engine/src/web/style.css');

const lightThemeVars = parseRootBlock(themeCss, /:root\s*\{([\s\S]*?)\}/);
const darkThemeVars = parseRootBlock(themeCss, /:root\[data-theme="dark"\]\s*\{([\s\S]*?)\}/);
const engineLightVars = parseRootBlock(engineCss, /:root\s*\{([\s\S]*?)\}/);

// 1. Keep shared light tokens synchronized between workspace and review viewer.
for (const token of ['--bg', '--canvas', '--bg-muted', '--text', '--text-2', '--text-3', '--accent', '--primary', '--primary-hover', '--primary-fg', '--r-sm', '--r', '--r-md', '--r-lg']) {
  assert.equal(engineLightVars[token], lightThemeVars[token], `engine/src/web/style.css ${token} should match src/web/theme.css`);
}

// 2. Keep default appearance preset synchronized with theme.css in both modes.
const lightVars = appearanceVariables(DEFAULT_APPEARANCE, 'light');
const darkVars = appearanceVariables(DEFAULT_APPEARANCE, 'dark');
for (const token of ['--bg', '--sidebar', '--canvas', '--bg-muted', '--text', '--text-2', '--text-3', '--primary', '--primary-hover', '--primary-fg', '--switch-on', '--switch-knob', '--accent']) {
  assert.equal(lightVars[token], lightThemeVars[token], `appearanceVariables(light) ${token} should match theme.css`);
  assert.equal(darkVars[token], darkThemeVars[token], `appearanceVariables(dark) ${token} should match theme.css dark`);
}

// 3. Every preset must define valid light & dark hex colors and preview triples.
for (const [id, spec] of Object.entries(PRESETS)) {
  for (const mode of ['light', 'dark']) {
    for (const key of ['background', 'foreground', 'accent', 'primary']) {
      assert.match(spec[mode][key], /^#[0-9a-f]{6}$/i, `Preset ${id}.${mode}.${key} must be 6-digit hex`);
    }
    for (const key of ['canvas', 'accent', 'action']) {
      assert.match(spec[mode].preview[key], /^#[0-9a-f]{6}$/i, `Preset ${id}.${mode}.preview.${key} must be 6-digit hex`);
    }
  }
}

// 4. Guard against hardcoded white text on var(--primary), which breaks dark monochrome buttons.
const cssDirs = ['src/web', 'engine/src/web'];
const violations = [];
for (const dir of cssDirs) {
  for (const entry of fs.readdirSync(path.resolve(dir), { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.css')) continue;
    const file = path.join(dir, entry.name);
    const content = read(file);
    for (const match of content.matchAll(/\{[^{}]*background\s*:\s*var\(--primary(?:-hover)?\)[^{}]*color\s*:\s*#fff(?:fff)?\b[^{}]*\}/gi)) {
      violations.push(`${file}: ${match[0].slice(0, 120)}`);
    }
  }
}
assert.deepEqual(violations, [], `Hardcoded white text on var(--primary) found:\n${violations.join('\n')}`);

console.log(`PASS: Design tokens synced across theme.css, appearance.ts (${Object.keys(PRESETS).length} presets), and engine/src/web/style.css`);
