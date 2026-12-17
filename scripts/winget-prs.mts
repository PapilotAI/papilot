import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { WINGET_PACKAGE_ID } from './prepare-winget.mts';
import { compareSemver } from './stable-release.mts';

export const WINGET_PKGS_REPO = 'microsoft/winget-pkgs';
const SEMVER_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

export interface WingetOpenPr {
  number: number;
  url: string;
  version: string;
}

export type WingetSubmissionPlan =
  | { action: 'skip'; reason: 'already-open' | 'newer-open'; existingPr: WingetOpenPr }
  | { action: 'submit'; supersededPrs: WingetOpenPr[] };

export interface WingetFailedClosure {
  pr: WingetOpenPr;
  error: string;
}

export type WingetSubmissionResult =
  | {
      status: 'skipped';
      reason: 'already-open' | 'newer-open';
      existingPr: WingetOpenPr;
      closedPrs: WingetOpenPr[];
      failedClosures: WingetFailedClosure[];
    }
  | {
      status: 'submitted';
      submittedPr: { number: number; url: string } | null;
      closedPrs: WingetOpenPr[];
      failedClosures: WingetFailedClosure[];
    };

export interface WingetGitHubClient {
  listOpenPackagePrs(packageId?: string): Promise<WingetOpenPr[]>;
  closeSupersededPr(prNumber: number, replacementPrNumber: number, replacementVersion: string): Promise<void>;
}

export function packageManifestPrefix(packageId = WINGET_PACKAGE_ID) {
  const segments = packageId.split('.');
  if (segments.length < 2 || segments.some((segment) => !segment || /[/\\]/.test(segment))) {
    throw new Error(`Invalid WinGet package identifier: ${packageId}`);
  }
  return `manifests/${segments[0][0].toLowerCase()}/${segments.join('/')}/`;
}

export function extractWingetPrVersion(files: readonly string[], packageId = WINGET_PACKAGE_ID): string | null {
  if (!files.length) return null;
  const prefix = packageManifestPrefix(packageId);
  let version: string | null = null;
  for (const file of files) {
    if (!file.startsWith(prefix)) return null;
    const remainder = file.slice(prefix.length);
    const parts = remainder.split('/');
    if (parts.length !== 2 || !parts[1] || !SEMVER_RE.test(parts[0])) return null;
    if (version === null) {
      version = parts[0];
    } else if (version !== parts[0]) {
      return null;
    }
  }
  return version;
}

export function parseWingetPrUrl(output: string): { number: number; url: string } | null {
  const matches = [...output.matchAll(/https:\/\/github\.com\/microsoft\/winget-pkgs\/pull\/(\d+)/gi)];
  const last = matches.at(-1);
  if (!last) return null;
  const number = Number(last[1]);
  if (!Number.isSafeInteger(number) || number <= 0) return null;
  return { number, url: `https://github.com/${WINGET_PKGS_REPO}/pull/${number}` };
}

export function planWingetSubmission(targetVersion: string, openPrs: readonly WingetOpenPr[]): WingetSubmissionPlan {
  if (!SEMVER_RE.test(targetVersion)) {
    throw new Error(`Invalid version: ${targetVersion}`);
  }
  const byHighestVersion = [...openPrs].sort(
    (a, b) => compareSemver(b.version, a.version) || b.number - a.number,
  );
  const sameVersion = byHighestVersion.find((pr) => compareSemver(pr.version, targetVersion) === 0);
  if (sameVersion) {
    return { action: 'skip', reason: 'already-open', existingPr: sameVersion };
  }
  const newerVersion = byHighestVersion.find((pr) => compareSemver(pr.version, targetVersion) > 0);
  if (newerVersion) {
    return { action: 'skip', reason: 'newer-open', existingPr: newerVersion };
  }
  return {
    action: 'submit',
    supersededPrs: [...openPrs].sort((a, b) => a.number - b.number),
  };
}

export function selectSupersededWingetPrs(
  targetVersion: string,
  currentPrNumber: number,
  openPrs: readonly WingetOpenPr[],
): WingetOpenPr[] {
  if (!SEMVER_RE.test(targetVersion)) {
    throw new Error(`Invalid version: ${targetVersion}`);
  }
  return openPrs
    .filter((pr) => pr.number !== currentPrNumber && compareSemver(pr.version, targetVersion) < 0)
    .sort((a, b) => a.number - b.number);
}

export function createGitHubClient(token: string, fetchImpl: typeof fetch = fetch): WingetGitHubClient {
  if (!token) {
    throw new Error('WINGET_CREATE_GITHUB_TOKEN is required.');
  }
  async function requestJson<T>(url: string, init: RequestInit = {}): Promise<T> {
    const response = await fetchImpl(url, {
      ...init,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'User-Agent': 'papilot-winget-release',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...init.headers,
      },
    });
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).trim().slice(0, 300);
      throw new Error(`GitHub API ${init.method ?? 'GET'} ${url} failed (${response.status}): ${detail}`);
    }
    return (await response.json()) as T;
  }

  return {
    async listOpenPackagePrs(packageId = WINGET_PACKAGE_ID) {
      const viewer = await requestJson<{ login: string }>('https://api.github.com/user');
      if (!viewer.login) {
        throw new Error('Could not resolve GitHub login for WinGet token.');
      }
      const query = `repo:${WINGET_PKGS_REPO} is:pr is:open author:${viewer.login} "${packageId}"`;
      const search = await requestJson<{
        items?: Array<{
          number: number;
          html_url: string;
          state: string;
          pull_request?: unknown;
          user?: { login?: string };
        }>;
      }>(`https://api.github.com/search/issues?q=${encodeURIComponent(query)}&per_page=100`);

      const openPrs: WingetOpenPr[] = [];
      for (const item of search.items ?? []) {
        if (
          item.state !== 'open' ||
          !item.pull_request ||
          item.user?.login?.toLowerCase() !== viewer.login.toLowerCase()
        ) {
          continue;
        }
        const files = await requestJson<Array<{ filename: string }>>(
          `https://api.github.com/repos/${WINGET_PKGS_REPO}/pulls/${item.number}/files?per_page=100`,
        );
        if (files.length >= 100) continue;
        const version = extractWingetPrVersion(
          files.map((file) => file.filename),
          packageId,
        );
        if (!version) continue;
        openPrs.push({ number: item.number, url: item.html_url, version });
      }
      return openPrs;
    },

    async closeSupersededPr(prNumber: number, replacementPrNumber: number, replacementVersion: string) {
      await requestJson(`https://api.github.com/repos/${WINGET_PKGS_REPO}/pulls/${prNumber}`, {
        method: 'PATCH',
        body: JSON.stringify({ state: 'closed' }),
      });
      await requestJson(`https://api.github.com/repos/${WINGET_PKGS_REPO}/issues/${prNumber}/comments`, {
        method: 'POST',
        body: JSON.stringify({ body: `Superseded by #${replacementPrNumber} (${replacementVersion}).` }),
      });
    },
  };
}

export async function submitWingetPackage(options: {
  version: string;
  client: WingetGitHubClient;
  runSubmit: () => Promise<string>;
  packageId?: string;
  warn?: (message: string) => void;
}): Promise<WingetSubmissionResult> {
  const packageId = options.packageId ?? WINGET_PACKAGE_ID;
  const warn = options.warn ?? ((message: string) => console.warn(`::warning::${message}`));
  const openPrs = await options.client.listOpenPackagePrs(packageId);
  const plan = planWingetSubmission(options.version, openPrs);
  if (plan.action === 'skip') {
    return {
      status: 'skipped',
      reason: plan.reason,
      existingPr: plan.existingPr,
      closedPrs: [],
      failedClosures: [],
    };
  }

  const submitOutput = await options.runSubmit();
  const submittedPr = parseWingetPrUrl(submitOutput);
  if (!submittedPr) {
    warn(`Submitted ${packageId} ${options.version}, but could not detect the PR URL; skipped closing superseded PRs.`);
    return { status: 'submitted', submittedPr: null, closedPrs: [], failedClosures: [] };
  }

  const superseded = selectSupersededWingetPrs(options.version, submittedPr.number, openPrs);
  const closedPrs: WingetOpenPr[] = [];
  const failedClosures: WingetFailedClosure[] = [];
  for (const pr of superseded) {
    try {
      await options.client.closeSupersededPr(pr.number, submittedPr.number, options.version);
      closedPrs.push(pr);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      warn(`Failed to close superseded WinGet PR #${pr.number}: ${message}`);
      failedClosures.push({ pr, error: message });
    }
  }

  return { status: 'submitted', submittedPr, closedPrs, failedClosures };
}

export function formatWingetSummary(
  version: string,
  result: WingetSubmissionResult,
  packageId = WINGET_PACKAGE_ID,
) {
  if (result.status === 'skipped') {
    if (result.reason === 'already-open') {
      return `Skipped WinGet submission for ${packageId} ${version}: open PR already exists (${result.existingPr.url}).`;
    }
    return `Skipped WinGet submission for ${packageId} ${version}: newer version ${result.existingPr.version} already has an open PR (${result.existingPr.url}).`;
  }
  if (!result.submittedPr) {
    return `Submitted ${packageId} ${version} to ${WINGET_PKGS_REPO} (PR URL not detected in wingetcreate output; skipped superseded PR cleanup).`;
  }
  const parts = [`Submitted ${packageId} ${version} to ${WINGET_PKGS_REPO} (${result.submittedPr.url}).`];
  if (result.closedPrs.length) {
    const numbers = result.closedPrs.map((pr) => `#${pr.number}`).join(', ');
    parts.push(`Closed superseded PR(s): ${numbers}.`);
  }
  if (result.failedClosures.length) {
    const numbers = result.failedClosures.map(({ pr }) => `#${pr.number}`).join(', ');
    parts.push(`Failed to close superseded PR(s): ${numbers}.`);
  }
  return parts.join(' ');
}

function runWingetCreate(exePath: string, manifestsDir: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(exePath, ['submit', '--no-open', manifestsDir], {
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      output += text;
      process.stdout.write(text);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      output += text;
      process.stderr.write(text);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve(output);
      } else {
        reject(new Error(`wingetcreate submit exited with code ${code ?? 'null'}`));
      }
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, version, exePath, manifestsDir] = process.argv.slice(2);
  if (command !== 'submit' || !version || !exePath || !manifestsDir) {
    throw new Error('Usage: node scripts/winget-prs.mts submit <version> <wingetcreate-path> <manifests-dir>');
  }
  const token = process.env.WINGET_CREATE_GITHUB_TOKEN ?? '';
  const client = createGitHubClient(token);
  const result = await submitWingetPackage({
    version,
    client,
    runSubmit: () => runWingetCreate(exePath, manifestsDir),
  });
  const summary = formatWingetSummary(version, result);
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  }
}
