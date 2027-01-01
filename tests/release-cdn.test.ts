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
  assert.deepEqual(run('v0.10.0', 'v0.17.2', 'v0.18.0', 'v0.8.1', 'v0.9.0', 'other', 'latest'), [...removed('v0.8.1'), ...removed('v0.9.0')]);
});

test('the CDN updates latest/desktop.json from the highest retained valid release', { skip }, t => {
  const pruneScript = stepScript('cdn.yml', 'publish', 'Keep the three newest releases');
  const latestScript = stepScript('cdn.yml', 'publish', 'Update latest/desktop.json for the newest release');
  const upload = `s3 cp candidate-latest.json ${bucket}/latest/desktop.json --cache-control public, max-age=300 --no-progress`;
  const run = (options: {
    tag: string;
    folders: string[];
    manifests: Record<string, { body?: string; error?: string }>;
    latest?: { body?: string; error?: string };
    withPrune?: boolean;
  }) => {
    const dir = temporary(t);
    const stateFile = path.join(dir, 'state.json');
    fs.writeFileSync(stateFile, JSON.stringify({
      folders: options.folders,
      manifests: options.manifests,
      latest: options.latest ?? { error: 'fatal error: An error occurred (404) when calling the HeadObject operation: Not Found' },
      uploadedLatest: null,
    }));
    const script = options.withPrune ? `${pruneScript}\n${latestScript}` : latestScript;
    const result = bash(`
      aws() {
        node -e '
          const fs = require("node:fs");
          const [statePath, bucket, ...args] = process.argv.slice(1);
          const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
          const save = () => fs.writeFileSync(statePath, JSON.stringify(state));
          if (args[1] === "ls") {
            for (const folder of state.folders) console.log("                           PRE " + folder + "/");
            process.exit(0);
          }
          if (args[1] === "rm") {
            const target = args[2];
            if (target.endsWith("/")) {
              const tag = target.slice(bucket.length + 1, -1);
              state.folders = state.folders.filter(f => f !== tag);
              delete state.manifests[tag];
              save();
            }
            process.exit(0);
          }
          if (args[1] === "cp" && args[2].startsWith(bucket + "/")) {
            const rel = args[2].slice(bucket.length + 1);
            const dest = args[3];
            const entry = rel === "latest/desktop.json"
              ? state.latest
              : state.manifests[rel.split("/")[0]] || { error: "fatal error: An error occurred (404) when calling the HeadObject operation: Not Found" };
            if (entry.error) {
              console.error(entry.error);
              process.exit(1);
            }
            fs.writeFileSync(dest, entry.body || "");
            process.exit(0);
          }
          if (args[1] === "cp" && args[3] === bucket + "/latest/desktop.json") {
            state.uploadedLatest = fs.readFileSync(args[2], "utf8");
            save();
            console.log(args.join(" "));
            process.exit(0);
          }
          console.log(args.join(" "));
        ' "$STATE_FILE" "$BUCKET" "$@"
      }
      ${script}`, dir, {
      RUNNER_TEMP: dir,
      GITHUB_STEP_SUMMARY: path.join(dir, 'summary'),
      BUCKET: bucket,
      PUBLIC_URL: publicUrl,
      RELEASE_TAG: options.tag,
      STATE_FILE: stateFile,
    });
    const finalState = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    return {
      status: result.status,
      stdout: result.stdout.split('\n').filter(Boolean),
      stderr: result.stderr,
      uploadedLatest: finalState.uploadedLatest,
    };
  };

  // First publish creates latest/desktop.json.
  assert.deepEqual(
    run({ tag: 'v0.18.0', folders: ['v0.18.0'], manifests: { 'v0.18.0': { body: '{"format":1,"version":"0.18.0"}' } } }),
    { status: 0, stdout: [upload], stderr: '', uploadedLatest: '{"format":1,"version":"0.18.0"}' },
  );
  // Newer release advances latest (including numeric version comparison).
  assert.deepEqual(
    run({
      tag: 'v0.10.0',
      folders: ['v0.9.0', 'v0.10.0'],
      manifests: { 'v0.9.0': { body: '{"format":1,"version":"0.9.0"}' }, 'v0.10.0': { body: '{"format":1,"version":"0.10.0"}' } },
      latest: { body: '{"format":1,"version":"0.9.0"}' },
    }),
    { status: 0, stdout: [upload], stderr: '', uploadedLatest: '{"format":1,"version":"0.10.0"}' },
  );
  // Rerunning the newest release refreshes latest.
  assert.deepEqual(
    run({
      tag: 'v0.18.0',
      folders: ['v0.18.0'],
      manifests: { 'v0.18.0': { body: '{"format":1,"version":"0.18.0"}' } },
      latest: { body: '{"format":1,"version":"0.18.0"}' },
    }),
    { status: 0, stdout: [upload], stderr: '', uploadedLatest: '{"format":1,"version":"0.18.0"}' },
  );
  // Backfilling an older retained release when latest is already current does not write latest.
  assert.deepEqual(
    run({
      tag: 'v0.17.2',
      folders: ['v0.17.2', 'v0.18.0'],
      manifests: { 'v0.17.2': { body: '{"format":1,"version":"0.17.2"}' }, 'v0.18.0': { body: '{"format":1,"version":"0.18.0"}' } },
      latest: { body: '{"format":1,"version":"0.18.0"}' },
    }),
    { status: 0, stdout: [], stderr: '', uploadedLatest: null },
  );
  // Combined backfill + retention: backfilling v0.15.0 when latest is missing, malformed, or
  // dangling to a removed/unretained v0.20.0 prunes v0.15.0 and repairs latest to v0.18.0.
  for (const brokenLatest of [
    { error: 'fatal error: An error occurred (404) when calling the HeadObject operation: Not Found' },
    { body: 'not-json' },
    { body: '{"format":2,"version":"0.18.0"}' },
    { body: '{"format":1,"version":"0.20.0"}' },
  ]) {
    const combined = run({
      tag: 'v0.15.0',
      folders: ['v0.15.0', 'v0.16.0', 'v0.17.0', 'v0.18.0'],
      manifests: {
        'v0.15.0': { body: '{"format":1,"version":"0.15.0"}' },
        'v0.16.0': { body: '{"format":1,"version":"0.16.0"}' },
        'v0.17.0': { body: '{"format":1,"version":"0.17.0"}' },
        'v0.18.0': { body: '{"format":1,"version":"0.18.0"}' },
      },
      latest: brokenLatest,
      withPrune: true,
    });
    assert.deepEqual(combined, { status: 0, stdout: [upload], stderr: '', uploadedLatest: '{"format":1,"version":"0.18.0"}' });
  }
  // An incomplete or invalid-format newer folder is skipped in favor of the highest valid release.
  assert.deepEqual(
    run({
      tag: 'v0.18.0',
      folders: ['v0.18.0', 'v0.19.0', 'v0.20.0'],
      manifests: {
        'v0.18.0': { body: '{"format":1,"version":"0.18.0"}' },
        'v0.19.0': { body: '{"format":2,"version":"0.19.0"}' },
      },
      latest: { body: '{"format":1,"version":"0.20.0"}' },
    }),
    { status: 0, stdout: [upload], stderr: '', uploadedLatest: '{"format":1,"version":"0.18.0"}' },
  );
  // Transient R2 read errors fail rather than downgrading or corrupting latest.
  const transientLatest = run({
    tag: 'v0.17.2',
    folders: ['v0.17.2', 'v0.18.0'],
    manifests: { 'v0.17.2': { body: '{"format":1,"version":"0.17.2"}' }, 'v0.18.0': { body: '{"format":1,"version":"0.18.0"}' } },
    latest: { error: 'fatal error: An error occurred (503) when calling the GetObject operation: Slow Down' },
  });
  assert.equal(transientLatest.status, 1);
  assert.equal(transientLatest.uploadedLatest, null);
  const transientCandidate = run({
    tag: 'v0.17.2',
    folders: ['v0.17.2', 'v0.18.0'],
    manifests: {
      'v0.17.2': { body: '{"format":1,"version":"0.17.2"}' },
      'v0.18.0': { error: 'fatal error: An error occurred (503) when calling the GetObject operation: Slow Down' },
    },
    latest: { body: '{"format":1,"version":"0.18.0"}' },
  });
  assert.equal(transientCandidate.status, 1);
  assert.equal(transientCandidate.uploadedLatest, null);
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
