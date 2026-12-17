import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { renderWingetManifests, stableWindowsInstallers, WINGET_PACKAGE_ID } from '../scripts/prepare-winget.mts';
import {
  createGitHubClient,
  extractWingetPrVersion,
  formatWingetSummary,
  packageManifestPrefix,
  parseWingetPrUrl,
  planWingetSubmission,
  selectSupersededWingetPrs,
  submitWingetPackage,
  type WingetOpenPr,
} from '../scripts/winget-prs.mts';

test('WinGet packaging validates stable Windows installers and renders 1.10.0 manifests', () => {
  const tag = 'v0.14.1';
  const manifest = JSON.stringify({ version: '0.14.1' });
  const x64Digest = 'e'.repeat(64);
  const arm64Digest = 'a'.repeat(64);
  const release = {
    tagName: tag,
    isDraft: false,
    isPrerelease: false,
    publishedAt: '2026-11-23T15:59:04Z',
    assets: [
      {
        name: 'desktop.json',
        state: 'uploaded',
        size: 284,
        digest: 'sha256:' + createHash('sha256').update(manifest).digest('hex'),
      },
      {
        name: 'Papilot-0.14.1-win-x64.exe',
        state: 'uploaded',
        size: 220_346_650,
        digest: 'sha256:' + x64Digest,
      },
    ],
  };

  const x64Only = stableWindowsInstallers(tag, release, manifest);
  assert.deepEqual(x64Only, { version: '0.14.1', installers: [{ arch: 'x64', sha256: x64Digest }] });
  assert.throws(() => stableWindowsInstallers('v0.14.1-dev', release, manifest), /stable release tag/);
  assert.throws(() => stableWindowsInstallers(tag, { ...release, assets: release.assets.slice(0, 1) }, manifest), /win-x64.exe/);

  const x64Files = renderWingetManifests(x64Only.version, x64Only.installers);
  assert.deepEqual(Object.keys(x64Files).sort(), [
    `${WINGET_PACKAGE_ID}.installer.yaml`,
    `${WINGET_PACKAGE_ID}.locale.en-US.yaml`,
    `${WINGET_PACKAGE_ID}.yaml`,
  ]);
  assert.match(x64Files[`${WINGET_PACKAGE_ID}.yaml`], /^PackageVersion: 0\.14\.1$/m);
  assert.match(x64Files[`${WINGET_PACKAGE_ID}.installer.yaml`], /^InstallerType: nullsoft$/m);
  assert.match(x64Files[`${WINGET_PACKAGE_ID}.installer.yaml`], /^Scope: user$/m);
  assert.match(x64Files[`${WINGET_PACKAGE_ID}.installer.yaml`], new RegExp(`InstallerSha256: ${'E'.repeat(64)}`));
  assert.match(
    x64Files[`${WINGET_PACKAGE_ID}.installer.yaml`],
    /InstallerUrl: https:\/\/github\.com\/PapilotAI\/papilot\/releases\/download\/v0\.14\.1\/Papilot-0\.14\.1-win-x64\.exe/,
  );
  assert.doesNotMatch(x64Files[`${WINGET_PACKAGE_ID}.installer.yaml`], /Architecture: arm64/);
  assert.match(x64Files[`${WINGET_PACKAGE_ID}.locale.en-US.yaml`], /^License: MIT$/m);

  const dualArchRelease = {
    ...release,
    assets: [
      ...release.assets,
      {
        name: 'Papilot-0.14.1-win-arm64.exe',
        state: 'uploaded',
        size: 215_000_000,
        digest: 'sha256:' + arm64Digest,
      },
    ],
  };
  const both = stableWindowsInstallers(tag, dualArchRelease, manifest);
  assert.deepEqual(both, {
    version: '0.14.1',
    installers: [
      { arch: 'x64', sha256: x64Digest },
      { arch: 'arm64', sha256: arm64Digest },
    ],
  });
  const dualFiles = renderWingetManifests(both.version, both.installers);
  assert.match(dualFiles[`${WINGET_PACKAGE_ID}.installer.yaml`], /Architecture: x64[\s\S]*Architecture: arm64/);
  assert.match(
    dualFiles[`${WINGET_PACKAGE_ID}.installer.yaml`],
    /InstallerUrl: https:\/\/github\.com\/PapilotAI\/papilot\/releases\/download\/v0\.14\.1\/Papilot-0\.14\.1-win-arm64\.exe/,
  );
  assert.match(dualFiles[`${WINGET_PACKAGE_ID}.installer.yaml`], new RegExp(`InstallerSha256: ${'A'.repeat(64)}`));

  assert.throws(
    () =>
      stableWindowsInstallers(
        tag,
        {
          ...release,
          assets: [
            ...release.assets,
            { name: 'Papilot-0.14.1-win-arm64.exe', state: 'starter', size: 0, digest: '' },
          ],
        },
        manifest,
      ),
    /win-arm64.exe/,
  );
  assert.throws(() => renderWingetManifests('0.14.1', []), /At least one Windows installer/);
  assert.throws(
    () =>
      renderWingetManifests('0.14.1', [
        { arch: 'x64', sha256: x64Digest },
        { arch: 'x64', sha256: x64Digest },
      ]),
    /Duplicate Windows architecture/,
  );
});

test('WinGet PR helpers extract versions, parse URLs, and plan deduplicated submissions', () => {
  assert.equal(packageManifestPrefix(), 'manifests/p/PapilotAI/Papilot/');
  assert.equal(
    extractWingetPrVersion([
      'manifests/p/PapilotAI/Papilot/0.18.0/PapilotAI.Papilot.yaml',
      'manifests/p/PapilotAI/Papilot/0.18.0/PapilotAI.Papilot.installer.yaml',
      'manifests/p/PapilotAI/Papilot/0.18.0/PapilotAI.Papilot.locale.en-US.yaml',
    ]),
    '0.18.0',
  );
  assert.equal(extractWingetPrVersion([]), null);
  assert.equal(
    extractWingetPrVersion([
      'manifests/p/PapilotAI/Papilot/0.17.2/PapilotAI.Papilot.yaml',
      'manifests/p/PapilotAI/Papilot/0.18.0/PapilotAI.Papilot.yaml',
    ]),
    null,
  );
  assert.equal(
    extractWingetPrVersion([
      'manifests/p/PapilotAI/Papilot/0.18.0/PapilotAI.Papilot.yaml',
      'manifests/o/Other/App/1.0.0/Other.App.yaml',
    ]),
    null,
  );
  assert.equal(
    extractWingetPrVersion(['manifests/p/PapilotAI/Papilot/0.18.0/nested/PapilotAI.Papilot.yaml']),
    null,
  );
  assert.equal(
    extractWingetPrVersion(['manifests/p/PapilotAI/Papilot/0.18.0-beta.1/PapilotAI.Papilot.yaml']),
    null,
  );

  assert.deepEqual(
    parseWingetPrUrl('Submitting pull request...\nPull request can be found here: https://github.com/microsoft/winget-pkgs/pull/509167\n'),
    { number: 509167, url: 'https://github.com/microsoft/winget-pkgs/pull/509167' },
  );
  assert.equal(parseWingetPrUrl('Manifest validation succeeded: True'), null);

  const openPrs: WingetOpenPr[] = [
    { number: 491608, url: 'https://github.com/microsoft/winget-pkgs/pull/491608', version: '0.15.0' },
    { number: 491024, url: 'https://github.com/microsoft/winget-pkgs/pull/491024', version: '0.14.1' },
    { number: 507117, url: 'https://github.com/microsoft/winget-pkgs/pull/507117', version: '0.17.2' },
  ];

  assert.deepEqual(planWingetSubmission('0.18.0', openPrs), {
    action: 'submit',
    supersededPrs: [openPrs[1], openPrs[0], openPrs[2]],
  });
  assert.deepEqual(planWingetSubmission('0.17.2', openPrs), {
    action: 'skip',
    reason: 'already-open',
    existingPr: openPrs[2],
  });
  assert.deepEqual(planWingetSubmission('0.16.0', openPrs), {
    action: 'skip',
    reason: 'newer-open',
    existingPr: openPrs[2],
  });
  assert.deepEqual(
    selectSupersededWingetPrs('0.18.0', 509167, [
      ...openPrs,
      { number: 509167, url: 'https://github.com/microsoft/winget-pkgs/pull/509167', version: '0.18.0' },
    ]),
    [openPrs[1], openPrs[0], openPrs[2]],
  );
});

test('submitWingetPackage skips duplicate submissions, closes superseded PRs after success, and handles partial failures', async () => {
  const existing: WingetOpenPr[] = [
    { number: 491024, url: 'https://github.com/microsoft/winget-pkgs/pull/491024', version: '0.14.1' },
    { number: 507117, url: 'https://github.com/microsoft/winget-pkgs/pull/507117', version: '0.17.2' },
  ];

  let ranSubmit = false;
  const skipped = await submitWingetPackage({
    version: '0.17.2',
    client: {
      listOpenPackagePrs: async () => existing,
      closeSupersededPr: async () => {
        throw new Error('should not close when skipped');
      },
    },
    runSubmit: async () => {
      ranSubmit = true;
      return '';
    },
  });
  assert.equal(ranSubmit, false);
  assert.equal(skipped.status, 'skipped');
  assert.match(formatWingetSummary('0.17.2', skipped), /open PR already exists.*pull\/507117/);

  const closedCalls: Array<[number, number, string]> = [];
  const warnings: string[] = [];
  const submitted = await submitWingetPackage({
    version: '0.18.0',
    client: {
      listOpenPackagePrs: async () => existing,
      closeSupersededPr: async (prNumber, replacementPrNumber, replacementVersion) => {
        if (prNumber === 491024) {
          throw new Error('GitHub API PATCH failed (422): already merged');
        }
        closedCalls.push([prNumber, replacementPrNumber, replacementVersion]);
      },
    },
    runSubmit: async () => 'Pull request can be found here: https://github.com/microsoft/winget-pkgs/pull/509167\n',
    warn: (message) => warnings.push(message),
  });
  assert.equal(submitted.status, 'submitted');
  assert.deepEqual(closedCalls, [[507117, 509167, '0.18.0']]);
  assert.equal(submitted.closedPrs.length, 1);
  assert.equal(submitted.failedClosures.length, 1);
  assert.equal(warnings.length, 1);
  assert.match(
    formatWingetSummary('0.18.0', submitted),
    /Submitted PapilotAI\.Papilot 0\.18\.0.*pull\/509167.*Closed superseded PR\(s\): #507117.*Failed to close superseded PR\(s\): #491024/,
  );

  let closedAfterFailure = false;
  await assert.rejects(
    () =>
      submitWingetPackage({
        version: '0.18.0',
        client: {
          listOpenPackagePrs: async () => existing,
          closeSupersededPr: async () => {
            closedAfterFailure = true;
          },
        },
        runSubmit: async () => {
          throw new Error('wingetcreate failed');
        },
      }),
    /wingetcreate failed/,
  );
  assert.equal(closedAfterFailure, false);

  const missingUrlWarnings: string[] = [];
  const missingUrlResult = await submitWingetPackage({
    version: '0.18.0',
    client: {
      listOpenPackagePrs: async () => existing,
      closeSupersededPr: async () => {
        throw new Error('should not close when PR URL is missing');
      },
    },
    runSubmit: async () => 'Submitted successfully without URL',
    warn: (message) => missingUrlWarnings.push(message),
  });
  assert.equal(missingUrlResult.status, 'submitted');
  assert.equal(missingUrlResult.submittedPr, null);
  assert.equal(missingUrlWarnings.length, 1);
});

test('createGitHubClient lists matching open package PRs and closes before commenting', async () => {
  const requests: Array<{ method: string; url: string; body?: string }> = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? init.body : undefined;
    requests.push({ method, url, body });

    if (url === 'https://api.github.com/user') {
      return new Response(JSON.stringify({ login: 'cu1ch3n' }), { status: 200 });
    }
    if (url.startsWith('https://api.github.com/search/issues?')) {
      return new Response(
        JSON.stringify({
          items: [
            {
              number: 507117,
              html_url: 'https://github.com/microsoft/winget-pkgs/pull/507117',
              state: 'open',
              pull_request: {},
              user: { login: 'cu1ch3n' },
            },
            {
              number: 507999,
              html_url: 'https://github.com/microsoft/winget-pkgs/pull/507999',
              state: 'open',
              pull_request: {},
              user: { login: 'someone-else' },
            },
            {
              number: 508000,
              html_url: 'https://github.com/microsoft/winget-pkgs/pull/508000',
              state: 'open',
              pull_request: {},
              user: { login: 'cu1ch3n' },
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (url.includes('/pulls/507117/files')) {
      return new Response(
        JSON.stringify([
          { filename: 'manifests/p/PapilotAI/Papilot/0.17.2/PapilotAI.Papilot.yaml' },
          { filename: 'manifests/p/PapilotAI/Papilot/0.17.2/PapilotAI.Papilot.installer.yaml' },
          { filename: 'manifests/p/PapilotAI/Papilot/0.17.2/PapilotAI.Papilot.locale.en-US.yaml' },
        ]),
        { status: 200 },
      );
    }
    if (url.includes('/pulls/508000/files')) {
      return new Response(
        JSON.stringify([{ filename: 'manifests/o/Other/Tool/1.0.0/Other.Tool.yaml' }]),
        { status: 200 },
      );
    }
    if (url.endsWith('/pulls/507117') && method === 'PATCH') {
      return new Response(JSON.stringify({ state: 'closed' }), { status: 200 });
    }
    if (url.endsWith('/issues/507117/comments') && method === 'POST') {
      return new Response(JSON.stringify({ id: 1 }), { status: 201 });
    }
    if (url.endsWith('/pulls/491024') && method === 'PATCH') {
      return new Response(JSON.stringify({ message: 'Pull request is already merged' }), { status: 422 });
    }
    return new Response('unexpected request', { status: 500 });
  };

  const client = createGitHubClient('test-token', fakeFetch);
  const openPrs = await client.listOpenPackagePrs();
  assert.deepEqual(openPrs, [
    { number: 507117, url: 'https://github.com/microsoft/winget-pkgs/pull/507117', version: '0.17.2' },
  ]);

  await client.closeSupersededPr(507117, 509167, '0.18.0');
  const closeRequests = requests.slice(-2);
  assert.equal(closeRequests[0].method, 'PATCH');
  assert.match(closeRequests[0].url, /\/pulls\/507117$/);
  assert.equal(closeRequests[1].method, 'POST');
  assert.match(closeRequests[1].url, /\/issues\/507117\/comments$/);
  assert.deepEqual(JSON.parse(closeRequests[1].body ?? '{}'), {
    body: 'Superseded by #509167 (0.18.0).',
  });

  const beforeFailedClose = requests.length;
  await assert.rejects(() => client.closeSupersededPr(491024, 509167, '0.18.0'), /422/);
  assert.equal(requests.length, beforeFailedClose + 1);
});
