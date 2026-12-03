import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import {
  checkAllLockfiles,
  findUnexpectedInstallScripts,
} from '../scripts/check-install-scripts.mjs';

const COMMIT_SHA = /^[0-9a-f]{40}$/;
const MIN_COOLDOWN_DAYS = 3;

function workflowFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) results.push(...workflowFiles(full));
    else if (/\.ya?ml$/.test(entry.name)) results.push(full);
  }
  return results.sort();
}

function collectActionUses(doc: unknown, file: string): Array<{ where: string; target: string }> {
  const uses: Array<{ where: string; target: string }> = [];
  if (!doc || typeof doc !== 'object') return uses;
  const record = doc as Record<string, unknown>;

  const checkSteps = (steps: unknown, prefix: string) => {
    if (!Array.isArray(steps)) return;
    steps.forEach((step, index) => {
      if (step && typeof step === 'object' && typeof (step as Record<string, unknown>).uses === 'string') {
        uses.push({ where: `${file} ${prefix}.steps[${index}]`, target: (step as Record<string, string>).uses.trim() });
      }
    });
  };

  if (record.jobs && typeof record.jobs === 'object' && !Array.isArray(record.jobs)) {
    for (const [jobId, job] of Object.entries(record.jobs as Record<string, unknown>)) {
      if (!job || typeof job !== 'object') continue;
      const jobRecord = job as Record<string, unknown>;
      if (typeof jobRecord.uses === 'string') {
        uses.push({ where: `${file} jobs.${jobId}`, target: jobRecord.uses.trim() });
      }
      checkSteps(jobRecord.steps, `jobs.${jobId}`);
    }
  }

  if (record.runs && typeof record.runs === 'object' && !Array.isArray(record.runs)) {
    checkSteps((record.runs as Record<string, unknown>).steps, 'runs');
  }

  return uses;
}

test('every external GitHub Action in .github is pinned to a full commit SHA', () => {
  const files = [
    ...workflowFiles(path.join('.github', 'workflows')),
    ...workflowFiles(path.join('.github', 'actions')),
  ];
  assert.ok(files.length > 0, 'expected workflow or action YAML files');
  const unpinned: string[] = [];
  let checked = 0;

  for (const file of files) {
    const doc = parseYaml(fs.readFileSync(file, 'utf8'));
    for (const { where, target } of collectActionUses(doc, file)) {
      if (target.startsWith('./')) continue;
      checked++;
      const at = target.lastIndexOf('@');
      const ref = at >= 0 ? target.slice(at + 1) : '';
      if (!COMMIT_SHA.test(ref)) unpinned.push(`${where} (${target})`);
    }
  }

  assert.ok(checked > 0, 'expected at least one external GitHub Action reference');
  assert.deepEqual(unpinned, [], `Pin external GitHub Actions to a 40-character commit SHA:\n${unpinned.join('\n')}`);
});

test('Dependabot enforces cooldown periods across every ecosystem and composite action directory', () => {
  const config = parseYaml(fs.readFileSync(path.join('.github', 'dependabot.yml'), 'utf8')) as {
    updates?: Array<{
      'package-ecosystem'?: string;
      directory?: string;
      directories?: string[];
      cooldown?: Record<string, unknown>;
    }>;
  };
  const updates = config?.updates ?? [];
  assert.ok(updates.length >= 2, 'expected github-actions and npm update rules in dependabot.yml');

  const cooldownFields = ['default-days', 'semver-major-days', 'semver-minor-days', 'semver-patch-days'] as const;
  const actionsDirs = new Set<string>();

  for (const rule of updates) {
    const eco = rule['package-ecosystem'] ?? 'unknown';
    assert.ok(rule.cooldown && typeof rule.cooldown === 'object', `Dependabot rule for ${eco} must define a cooldown block`);
    const defaultDays = rule.cooldown['default-days'];
    assert.ok(
      typeof defaultDays === 'number' && Number.isInteger(defaultDays) && defaultDays >= MIN_COOLDOWN_DAYS,
      `Dependabot cooldown default-days for ${eco} must be an integer >= ${MIN_COOLDOWN_DAYS}`,
    );
    for (const field of cooldownFields) {
      const value = rule.cooldown[field];
      if (value === undefined) continue;
      assert.ok(
        typeof value === 'number' && Number.isInteger(value) && value >= MIN_COOLDOWN_DAYS,
        `Dependabot cooldown ${field} for ${eco} must be an integer >= ${MIN_COOLDOWN_DAYS}`,
      );
    }
    if (eco === 'github-actions') {
      for (const dir of rule.directories ?? (rule.directory ? [rule.directory] : [])) {
        actionsDirs.add(dir);
      }
    }
  }

  assert.ok(actionsDirs.has('/'), 'Dependabot github-actions directories must include "/" for .github/workflows');
  const compositeActionDirs = workflowFiles(path.join('.github', 'actions'))
    .filter((file) => path.basename(file) === 'action.yml' || path.basename(file) === 'action.yaml')
    .map((file) => `/${path.dirname(file).split(path.sep).join('/')}`);
  for (const dir of compositeActionDirs) {
    assert.ok(
      actionsDirs.has(dir),
      `Dependabot github-actions directories must include composite action directory ${dir}`,
    );
  }
});

test('lockfiles do not introduce unreviewed npm install scripts', () => {
  checkAllLockfiles();

  const allowed = new Set(['esbuild']);
  assert.deepEqual(
    findUnexpectedInstallScripts(
      {
        packages: {
          '': { version: '1.0.0' },
          'node_modules/my-esbuild': { name: 'esbuild', version: '0.28.2', hasInstallScript: true },
        },
      },
      allowed,
      'alias-allowed',
    ),
    [],
  );

  assert.deepEqual(
    findUnexpectedInstallScripts(
      {
        packages: {
          '': { version: '1.0.0' },
          'node_modules/esbuild': { name: 'evil-pkg', version: '1.0.0', hasInstallScript: true },
        },
      },
      allowed,
      'alias-spoof',
    ),
    ['evil-pkg@1.0.0 (node_modules/esbuild)'],
  );

  assert.deepEqual(
    findUnexpectedInstallScripts(
      {
        packages: {
          '': { version: '1.0.0' },
          'node_modules/@evil-node_modules/esbuild': { version: '1.0.0', hasInstallScript: true },
          'node_modules/a/node_modules/@other/esbuild': { version: '1.0.0', hasInstallScript: true },
        },
      },
      allowed,
      'scoped-distinction',
    ),
    [
      '@evil-node_modules/esbuild@1.0.0 (node_modules/@evil-node_modules/esbuild)',
      '@other/esbuild@1.0.0 (node_modules/a/node_modules/@other/esbuild)',
    ],
  );

  assert.throws(
    () => findUnexpectedInstallScripts({ lockfileVersion: 1 }, allowed, 'legacy'),
    /must contain a v2\/v3 "packages" object/,
  );
  assert.throws(
    () => findUnexpectedInstallScripts({ packages: {} }, allowed, 'empty'),
    /empty "packages" object/,
  );
});
