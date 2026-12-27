import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { parse as parseYaml } from 'yaml';

const skip = process.platform !== 'linux' && 'these jobs run in Bash with GNU tools on Linux';
const stepScript = (workflow: string, job: string, name: string): string => {
  const steps: { name?: string; run?: string }[] = parseYaml(fs.readFileSync(`.github/workflows/${workflow}`, 'utf8')).jobs[job].steps;
  const script = steps.find(step => step.name === name)?.run;
  assert.ok(script, `${workflow}: ${name}`);
  return script;
};
const temporary = (t: { after: (fn: () => void) => void }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-release-cdn-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
// GitHub runs `shell: bash` steps with these options.
const bash = (script: string, cwd: string, env: Record<string, string>) =>
  spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, ...env } });
const bucket = 's3://papilot-downloads/releases';
const publicUrl = 'https://cdn.papilot.ai/releases';

test('the CDN job uploads only stable tags, and only with every R2 setting', { skip }, t => {
  const script = stepScript('cdn.yml', 'publish', 'Check the tag and the CDN configuration');
  const settings = { AWS_ENDPOINT_URL_S3: 'https://account.r2.cloudflarestorage.com', AWS_ACCESS_KEY_ID: 'id', AWS_SECRET_ACCESS_KEY: 'key' };
  const run = (env: Record<string, string>, tag = 'v1.2.3') => {
    const dir = temporary(t), output = path.join(dir, 'output');
    fs.writeFileSync(output, '');
    const { status } = bash(script, dir, { GITHUB_OUTPUT: output, RELEASE_TAG: tag, ...env });
    return { status, output: fs.readFileSync(output, 'utf8') };
  };
  assert.deepEqual(run(settings), { status: 0, output: 'ready=true\n' });
  for (const name of Object.keys(settings)) assert.deepEqual(run({ ...settings, [name]: '' }), { status: 0, output: '' }, `without ${name}`);
  assert.deepEqual(run(settings, 'desktop-dev'), { status: 1, output: '' });
});

test('the CDN job stops when a downloaded release file does not match GitHub', { skip }, t => {
  const script = stepScript('cdn.yml', 'publish', 'Download the release and verify its checksums');
  const files = { 'desktop.json': '{"version":"1.2.3"}', 'Papilot-1.2.3-win-x64.exe': 'installer' };
  const digest = (content: string) => 'sha256:' + createHash('sha256').update(content).digest('hex');
  const run = (assets: { name: string; digest: string | null }[], tag = 'v1.2.3') => {
    const dir = temporary(t), source = path.join(dir, 'source');
    fs.mkdirSync(source);
    for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(source, name), content);
    return bash(`
      gh() { if [[ "$1" == release ]]; then cp "$SOURCE"/* .; else jq -r "$4" <<< "$RELEASE"; fi; }
      ${script}`, dir, { RUNNER_TEMP: dir, SOURCE: source, RELEASE_TAG: tag, GITHUB_REPOSITORY: 'PapilotAI/papilot', RELEASE: JSON.stringify({ assets }) }).status;
  };
  const assets = Object.entries(files).map(([name, content]) => ({ name, digest: digest(content) }));
  assert.equal(run(assets), 0);
  assert.notEqual(run([assets[0], { ...assets[1], digest: digest('other') }]), 0, 'changed file');
  assert.notEqual(run([assets[0], { ...assets[1], digest: null }]), 0, 'no digest');
  assert.notEqual(run([...assets, { name: 'Papilot-1.2.3-mac-arm64.dmg', digest: digest('dmg') }]), 0, 'missing file');
  assert.notEqual(run(assets, 'v1.2.4'), 0, 'manifest of another version');
});

test('the CDN gets desktop.json only after every other file downloads unchanged', { skip }, t => {
  const script = stepScript('cdn.yml', 'publish', 'Upload the release, with desktop.json last');
  const deb = 'Papilot-1.2.3-linux-amd64.deb', exe = 'Papilot-1.2.3-win-x64.exe';
  // The CDN serves an old copy of one file for its first `times` downloads.
  const run = (stale = '', times = 0) => {
    const dir = temporary(t);
    fs.mkdirSync(path.join(dir, 'release'));
    for (const file of [deb, exe, 'desktop.json']) fs.writeFileSync(path.join(dir, 'release', file), file);
    const result = bash(`
      aws() { echo "$*"; }
      sleep() { :; }
      curl() {
        local url="\${*: -1}" file="\${*: -2:1}"
        echo "curl $url"
        if [[ -n "$STALE" && "$url" == *"$STALE" ]] && ((TIMES-- > 0)); then echo old > "$file"; else cp "release/\${url##*/}" "$file"; fi
      }
      ${script}`, dir, { RUNNER_TEMP: dir, GITHUB_STEP_SUMMARY: path.join(dir, 'summary'), RELEASE_TAG: 'v1.2.3', BUCKET: bucket, PUBLIC_URL: publicUrl, STALE: stale, TIMES: String(times) });
    return { status: result.status, stderr: result.stderr, calls: result.stdout.split('\n').filter(line => /^(?:s3|curl) /.test(line)) };
  };
  const folder = `${bucket}/v1.2.3`;
  const before = [
    `s3 rm ${folder}/desktop.json`,
    `s3 cp release ${folder} --recursive --exclude desktop.json --cache-control public, max-age=300 --no-progress`,
    `curl ${publicUrl}/v1.2.3/${deb}`,
    `curl ${publicUrl}/v1.2.3/${exe}`,
  ];
  const last = `s3 cp release/desktop.json ${folder}/desktop.json --cache-control public, max-age=300 --no-progress`;
  const published = run();
  assert.equal(published.status, 0, published.stderr);
  assert.deepEqual(published.calls, [...before, last]);
  const refreshed = run(exe, 2);
  assert.equal(refreshed.status, 0, refreshed.stderr);
  assert.deepEqual(refreshed.calls, [...before, before[3], before[3], last], 'waits for the cache to expire');
  const stale = run(exe, 100);
  assert.equal(stale.status, 1);
  assert.equal(stale.calls.includes(last), false, 'a stale public file keeps the release unlisted');
});

test('the CDN keeps the three newest releases by version', { skip }, t => {
  const script = stepScript('cdn.yml', 'publish', 'Keep the three newest releases');
  const run = (...folders: string[]) => {
    const dir = temporary(t);
    const result = bash(`
      aws() { if [[ "$2" == ls ]]; then printf '                           PRE %s/\\n' $FOLDERS; else echo "$*"; fi; }
      ${script}`, dir, { BUCKET: bucket, FOLDERS: folders.join(' ') });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.split('\n').filter(Boolean);
  };
  const removed = (tag: string) => [`s3 rm ${bucket}/${tag}/desktop.json`, `s3 rm ${bucket}/${tag}/ --recursive`];
  assert.deepEqual(run('v0.18.0'), []);
  assert.deepEqual(run('v0.10.0', 'v0.18.0', 'v0.9.0'), []);
  assert.deepEqual(run('v0.10.0', 'v0.17.2', 'v0.18.0', 'v0.8.1', 'v0.9.0', 'other'), [...removed('v0.8.1'), ...removed('v0.9.0')]);
});

test('the website links to the CDN only when it has the published release', { skip }, t => {
  const script = stepScript('site.yml', 'deploy', 'Link downloads to the CDN when it has this release');
  const run = (manifest: string) => {
    const dir = temporary(t), env = path.join(dir, 'env');
    fs.writeFileSync(env, '');
    const result = bash(`
      curl() { [[ -n "$MANIFEST" ]] || return 22; echo "$MANIFEST"; }
      ${script}`, dir, { GITHUB_ENV: env, PAPILOT_SITE_RELEASE: '1.2.3', MANIFEST: manifest });
    assert.equal(result.status, 0, result.stderr);
    return fs.readFileSync(env, 'utf8');
  };
  assert.equal(run('{"version":"1.2.3"}'), `PAPILOT_SITE_DOWNLOADS=${publicUrl}/v1.2.3\n`);
  assert.equal(run('{"version":"1.2.2"}'), '');
  assert.equal(run('<html>challenge</html>'), '');
  assert.equal(run(''), '');
});
