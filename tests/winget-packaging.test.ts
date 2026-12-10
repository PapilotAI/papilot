import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { renderWingetManifests, stableWindowsInstallers, WINGET_PACKAGE_ID } from '../scripts/prepare-winget.mts';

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
