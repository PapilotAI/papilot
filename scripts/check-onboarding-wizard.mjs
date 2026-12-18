import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium, expect } from './playwright.mjs';

// Verifies the T3-style first-run Onboarding Wizard:
// 1. Direct landing on the single-page two-column checklist (Environment, Agents, Appearance, optional Connect)
// 2. Start disabled until an agent is ready, with "Start without an agent" escape hatch
// 3. Inline lightweight Git install + inline Papilot Writer setup enabling "Start"
// 4. Light/dark & desktop/mobile layout, landing on WelcomeHome, plus reopening from Settings -> General
fs.mkdirSync('test-results', { recursive: true });
const server = Fastify();
await server.register(staticFiles, { root: path.resolve('dist') });
await server.listen({ host: '127.0.0.1', port: 0 });
const origin = `http://127.0.0.1:${server.server.address().port}`;
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });

const errors = [];
let gitInstalled = false;
let writerAuthenticated = false;
let claudeAuthenticated = false;
const hiddenAgents = new Set();
let typstInstalled = true;
let connectSignedIn = false;

function requirementsPayload() {
  return {
    platform: 'darwin',
    checks: [
      { id: 'git', ok: gitInstalled },
      { id: 'latexmk', ok: true },
      { id: 'synctex', ok: true },
      { id: 'tex-engine', ok: true },
    ],
    gitInstall: {
      supported: true,
      installing: false,
      progress: null,
      version: 'v2.56.1',
      ...(gitInstalled ? {
        source: 'managed',
        activeVersion: '2.56.1',
        activePath: '/fixture/data/tools/git/v2.56.1/bin/git',
        managedInstalled: true,
      } : {}),
    },
  };
}

function writerAuthPayload() {
  return {
    providers: [
      { id: 'openai-codex', name: 'ChatGPT', kind: 'login', configured: false },
      { id: 'github-copilot', name: 'GitHub Copilot', kind: 'login', configured: false },
      { id: 'anthropic', name: 'Anthropic', kind: 'key', env: 'ANTHROPIC_API_KEY', configured: writerAuthenticated, source: writerAuthenticated ? 'stored' : undefined },
      { id: 'openai', name: 'OpenAI', kind: 'key', env: 'OPENAI_API_KEY', configured: false },
    ],
    logins: [],
  };
}

function statePayload() {
  const unready = { connected: false, authenticated: false, account: null, error: null, models: [], installed: false };
  return {
    version: '0.18.0',
    csrf: 'fixture',
    gitAvailable: gitInstalled,
    projects: [],
    tasks: [],
    requests: [],
    runtime: writerAuthenticated
      ? { connected: true, authenticated: true, account: null, error: null, models: [{ id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', isDefault: true, efforts: ['medium', 'high'], defaultEffort: 'high' }], installed: true }
      : { connected: true, authenticated: false, account: null, error: null, models: [], installed: true },
    runtimes: {
      papilot: writerAuthenticated
        ? { connected: true, authenticated: true, account: null, error: null, models: [{ id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', isDefault: true, efforts: ['medium', 'high'], defaultEffort: 'high' }], installed: true, hidden: hiddenAgents.has('papilot') }
        : { connected: true, authenticated: false, account: null, error: null, models: [], installed: true, hidden: hiddenAgents.has('papilot') },
      codex: unready,
      antigravity: unready,
      claude: claudeAuthenticated
        ? { connected: true, authenticated: true, account: 'author@example.com', error: null, models: [{ id: 'claude-opus-4-6', name: 'Claude Opus 4.6', isDefault: true, efforts: ['medium', 'high'], defaultEffort: 'high' }], installed: true, hidden: hiddenAgents.has('claude') }
        : { connected: true, authenticated: false, account: null, error: null, models: [], installed: true, hidden: hiddenAgents.has('claude') },
      opencode: unready,
      kimi: unready,
      deepseek: unready,
    },
    connect: {
      enabled: true,
      environmentId: 'env_onboarding_test',
      label: 'Lab MacBook',
      clerkPublishableKey: 'pk_live_Y2xlcmsucGFwaWxvdC5haSQ',
      clerkJwtTemplate: 'papilot-relay',
      relayUrl: 'https://relay.papilot.ai',
      hostedAppUrl: 'https://papilot.ai',
      linked: connectSignedIn,
      linkRevoked: false,
      cloudUserId: connectSignedIn ? 'user_ada' : null,
      linkedAt: null,
      tunnelUrl: null,
      tunnelHostname: null,
      activeSessions: 0,
      tunnel: { state: 'stopped', pid: null, protocol: null, readyConnections: 0, tunnelId: null, tunnelName: null, error: null, cloudflared: { available: false, supported: true, reason: null } },
      remote: false,
    },
  };
}

try {
  const context = await browser.newContext({ locale: 'en-US', colorScheme: 'light', viewport: { width: 1440, height: 900 } });
  await context.addInitScript(() => {
    localStorage.setItem('papilot:language', 'en');
  });

  await context.route('**/api/**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/state') return route.fulfill({ json: statePayload() });
    if (url.pathname === '/api/runtime/requirements') return route.fulfill({ json: requirementsPayload() });
    if (url.pathname === '/api/runtime/latex') return route.fulfill({ json: { distribution: 'TeX Live', version: '2026', path: '/Library/TeX/texbin' } });
    if (url.pathname === '/api/runtime/typst') return route.fulfill({ json: typstInstalled ? { version: '0.13.1', path: '/opt/homebrew/bin/typst' } : null });
    if (url.pathname === '/api/runtime/git/status') return route.fulfill({ json: { supported: true, installing: false, progress: null } });
    if (url.pathname === '/api/runtime/git/install') {
      gitInstalled = true;
      return route.fulfill({ json: { ok: true, source: 'managed', version: 'v2.56.1', requirements: requirementsPayload() } });
    }
    if (url.pathname === '/api/writer/auth') return route.fulfill({ json: writerAuthPayload() });
    if (url.pathname === '/api/writer/keys') {
      writerAuthenticated = true;
      return route.fulfill({ json: writerAuthPayload() });
    }
    if (url.pathname === '/api/agent-settings') {
      const body = route.request().postDataJSON();
      if (body?.agent) {
        if (body.enabled === false) hiddenAgents.add(body.agent);
        if (body.enabled === true) hiddenAgents.delete(body.agent);
      }
      return route.fulfill({ json: { ok: true } });
    }
    if (url.pathname === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
    if (url.pathname === '/api/projects/create-defaults') return route.fulfill({ json: { parent: '/home/author/documents' } });
    if (url.pathname === '/api/universe') return route.fulfill({ json: { templates: [{ id: 'neurips', version: '2026', name: 'NeurIPS 2026', category: 'conference', tags: [], engine: 'pdflatex' }] } });
    if (url.pathname === '/api/connect/session') return route.fulfill({ json: { available: true, signedIn: connectSignedIn, user: null } });
    if (url.pathname === '/api/connect/auth/status') return route.fulfill({ json: { signedIn: connectSignedIn, user: null } });
    if (url.pathname === '/api/connect/oauth/device/start') {
      return route.fulfill({
        json: {
          flowId: 'flow_onboarding_test',
          userCode: 'ABCD-EFGH',
          verificationUri: 'https://papilot.ai/device',
          verificationUriComplete: 'https://papilot.ai/device?user_code=ABCD-EFGH',
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
          intervalSeconds: 5,
        },
      });
    }
    if (url.pathname === '/api/connect/oauth/device/poll') return route.fulfill({ json: { status: 'pending', intervalSeconds: 5 } });
    if (url.pathname === '/api/connect/oauth/device/cancel') return route.fulfill({ json: { ok: true } });
    if (url.pathname === '/api/note-alternatives') return route.fulfill({ json: { noteAlternatives: false, noteAlternativeRange: 'few' } });
    if (url.pathname === '/api/indirect-changes') return route.fulfill({ json: { indirectChanges: false } });
    if (url.pathname === '/api/quick-model') return route.fulfill({ json: { choice: null } });
    if (url.pathname.startsWith('/api/updates')) return route.fulfill({ json: { currentVersion: '0.18.0', phase: 'idle', canUpdate: false } });
    return route.fulfill({ json: {} });
  });

  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin);

  // 1. Fresh launch lands directly on Step 1 (Environment) of the full-window 3-step wizard.
  await expect(page.locator('#task-sidebar')).toHaveCount(0);
  await expect(page.locator('.workspace-navigation')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Welcome to Papilot', exact: true })).toBeVisible();
  await expect(page.getByText('Check your tools, connect an AI agent, and personalize your workspace.')).toBeVisible();
  await expect(page.getByText('TeX Live 2026', { exact: true })).toBeVisible();
  await expect(page.getByText('/Library/TeX/texbin', { exact: true })).toBeVisible();
  await expect(page.getByText('Typst', { exact: true })).toBeVisible();
  await expect(page.getByText('v0.13.1', { exact: true })).toBeVisible();
  await expect(page.getByText('/opt/homebrew/bin/typst', { exact: true })).toBeVisible();
  await expect(page.locator('.onboarding-pill.is-warn', { hasText: 'Missing' })).toBeVisible();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.screenshot({ path: 'test-results/onboarding-step1-env-1440-light.png', animations: 'disabled' });

  // Inline Lightweight Git install resolves Missing pill to quiet factual metadata.
  await page.getByRole('button', { name: 'Install lightweight Git', exact: true }).click();
  await expect(page.locator('.onboarding-pill.is-warn', { hasText: 'Missing' })).toHaveCount(0);
  await expect(page.getByText(/Lightweight Git \/ v2\.56\.1/)).toBeVisible();

  // Advance to Step 2 (Agents).
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  const agentTitles = await page.locator('.onboarding-agent-entry .onboarding-row-title').allTextContents();
  assert.deepEqual(agentTitles, ['Papilot Writer', 'Codex', 'Antigravity', 'Claude']);
  await expect(page.getByRole('button', { name: 'Continue without an agent', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Next', exact: true })).toBeDisabled();

  // 2. Papilot Writer setup opens in a crisp WizardPopup modal, saves key, and auto-closes to enable "Next".
  await page.getByRole('button', { name: 'Set up: Papilot Writer', exact: true }).click();
  const writerDialog = page.getByRole('dialog', { name: 'Papilot Writer', exact: true });
  await expect(writerDialog).toBeVisible();
  const anthropicBtn = writerDialog.getByRole('button', { name: /Anthropic/ });
  await expect(anthropicBtn).toBeVisible();
  await anthropicBtn.click();
  await writerDialog.locator('#writer-api-key').fill('sk-ant-fixture-key');
  await writerDialog.getByRole('button', { name: 'Save', exact: true }).click();

  // Instant real-time update: setup modal auto-closes, Papilot Writer shows Ready, and "Next" enables!
  await expect(writerDialog).toHaveCount(0);
  await expect(page.locator('.onboarding-ready-mark')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Next', exact: true })).toBeEnabled();

  // Reloading stays on the wizard until finished; jump straight to Step 2 via step bar with Claude auto-detected Ready.
  claudeAuthenticated = true;
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Welcome to Papilot', exact: true })).toBeVisible();
  await page.getByRole('button', { name: /Agents, step 2/ }).click();
  await expect(page.locator('.onboarding-ready-mark')).toHaveCount(2);
  await expect(page.getByRole('button', { name: 'Next', exact: true })).toBeEnabled();

  // 3. Detected agents can be turned off and back on directly via switch.
  const claudeSwitch = page.getByRole('switch', { name: 'Claude', exact: true });
  await expect(claudeSwitch).toBeChecked();
  await claudeSwitch.click();
  await expect(claudeSwitch).not.toBeChecked();
  await expect(page.locator('.onboarding-agent-entry[data-agent="claude"] .onboarding-row')).toHaveClass(/is-off/);
  await expect(page.locator('.onboarding-ready-mark')).toHaveCount(1);
  await claudeSwitch.click();
  await expect(claudeSwitch).toBeChecked();
  await expect(page.locator('.onboarding-ready-mark')).toHaveCount(2);

  // 4. More agents collapsible toggles cleanly and opens a clean CLI setup modal without breaking the 2-col grid.
  const moreBtn = page.getByRole('button', { name: /More agents/ });
  await expect(moreBtn).toHaveAttribute('aria-expanded', 'false');
  await moreBtn.click();
  await expect(moreBtn).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('.onboarding-more-grid')).toBeVisible();
  await page.locator('.onboarding-more-grid .button').first().click();
  const cliDialog = page.getByRole('dialog');
  await expect(cliDialog).toBeVisible();
  await expect(cliDialog.locator('.onboarding-command')).toBeVisible();
  await cliDialog.getByRole('button', { name: 'Close', exact: true }).first().click();
  await expect(cliDialog).toHaveCount(0);
  await moreBtn.click();

  // Capture Step 2 (Agents) across light/dark and mobile.
  for (const colorScheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme });
    await expect(page.locator('html')).toHaveAttribute('data-theme', colorScheme);
    for (const width of [1440, 390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
      assert.equal(overflow, false, `no horizontal overflow on step 2 at ${width}px (${colorScheme})`);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.screenshot({ path: `test-results/onboarding-step2-agents-1440-${colorScheme}.png`, animations: 'disabled' });
  }
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('#task-sidebar')).toHaveCount(0);
  await expect(page.locator('.workspace-navigation')).toHaveCount(0);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.screenshot({ path: 'test-results/onboarding-step2-agents-390-light.png', animations: 'disabled' });
  await page.setViewportSize({ width: 1440, height: 900 });

  // 5. Advance to Step 3 (Preferences: Color mode, Theme swatches, Language, optional Papilot Connect).
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(page.getByText('Color mode', { exact: true })).toBeVisible();
  await expect(page.getByText('Papilot Connect', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Start', exact: true })).toBeEnabled();

  // Clicking Papilot Connect "Sign in" opens the Device OAuth modal on localhost (not a no-op).
  await page.locator('.onboarding-connect-block').getByRole('button', { name: 'Sign in', exact: true }).click();
  const connectDialog = page.getByRole('dialog', { name: 'Papilot Connect', exact: true });
  await expect(connectDialog).toBeVisible();
  await expect(connectDialog.getByText('ABCD-EFGH', { exact: true })).toBeVisible();
  await connectDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(connectDialog).toHaveCount(0);
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    assert.equal(overflow, false, `no horizontal overflow on step 3 at ${width}px`);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.screenshot({ path: 'test-results/onboarding-step3-prefs-1440-light.png', animations: 'disabled' });

  // 6. Clicking "Start" persists seen and lands directly on WelcomeHome with sidebar restored.
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(page.locator('#task-sidebar')).toBeVisible();
  await expect(page.locator('.home-welcome')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Add your first document', exact: true })).toBeVisible();

  // Reloading now skips the wizard and lands on WelcomeHome.
  await page.reload();
  await expect(page.locator('.home-welcome')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Add your first document', exact: true })).toBeVisible();

  // 7. Reopening from Settings -> General opens full-window setup guide with Back button.
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Open setup guide', exact: true }).click();
  await expect(page.locator('#task-sidebar')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Welcome to Papilot', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page.locator('#task-sidebar')).toBeVisible();
  await expect(page.locator('.home-welcome')).toBeVisible();

  assert.deepEqual(errors, [], `page errors: ${errors.join('; ')}`);
  console.log('Onboarding wizard checks passed.');
} finally {
  await browser.close();
  await server.close();
}
