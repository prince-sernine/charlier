import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import * as esbuild from 'esbuild';

const nodeRequire = createRequire(import.meta.url);
const createdStatusItems = [];
const vscode = {
  StatusBarAlignment: { Right: 2 },
  QuickPickItemKind: { Separator: -1, Default: 0 },
  ThemeIcon: class { constructor(id, color) { this.id = id; this.color = color; } },
  ThemeColor: class { constructor(id) { this.id = id; } },
  MarkdownString: class {
    value = '';
    appendMarkdown(v) { this.value += v; }
  },
  Uri: { parse: (u) => u },
  env: { appName: 'Antigravity', openExternal: async () => true },
  extensions: { getExtension: () => undefined },
  commands: { executeCommand: async () => undefined },
  window: {
    createStatusBarItem: (_align, priority) => {
      const item = {
        priority,
        text: '',
        color: undefined,
        backgroundColor: undefined,
        accessibilityInformation: undefined,
        tooltip: undefined,
        showCalls: 0,
        hideCalls: 0,
        show() { this.showCalls++; },
        hide() { this.hideCalls++; },
        dispose() {}
      };
      createdStatusItems.push(item);
      return item;
    },
    showInformationMessage: async () => undefined,
    showErrorMessage: async () => undefined
  },
  workspace: { getConfiguration: () => ({ get: (_key, fallback) => fallback }) }
};
const built = await esbuild.build({
  entryPoints: ['src/ui.ts'], bundle: true, platform: 'node', format: 'cjs',
  external: ['vscode'], write: false, logLevel: 'silent'
});
const module = { exports: {} };
new Function('require', 'module', 'exports', '__dirname', built.outputFiles[0].text)(
  name => name === 'vscode' ? vscode : nodeRequire(name), module, module.exports, path.resolve('dist')
);
const { UIController } = module.exports;
const live = { email: 'active@example.test', hasOAuthCreds: true, isExpired: false };
const profile = { id: 'active', name: 'Active', email: live.email, cachedQuota: { plan: 'PRO', gemini: '42%', updatedAt: Date.now() } };

test('active Antigravity refresh uses daemon and inactive refresh stays account-local', async () => {
  const calls = [];
  const vault = {
    getState: () => ({ selectedProvider: 'antigravity' }),
    getProfile: id => ({ id, email: id === 'active' ? live.email : 'other@example.test' }),
    getLiveSessionInfoAsync: async () => live
  };
  const quota = {
    getQuotaSummary: async force => calls.push(['daemon', force]),
    refreshInactiveProfile: async (p, _vault, force) => calls.push(['inactive', p.id, force])
  };
  const controller = new UIController(vault, quota, {}, {});
  controller.update = async () => {};
  const actions = controller.getSidebarCallbacks();
  await actions.onRefreshSingle('antigravity', 'active');
  await actions.onRefreshSingle('antigravity', 'other');
  assert.deepEqual(calls, [['daemon', true], ['inactive', 'other', true]]);
  vault.getLiveSessionInfoAsync = async () => ({ email: null, hasOAuthCreds: true });
  vault.getState = () => ({ selectedProvider: 'antigravity', activeProfileId: 'active' });
  await actions.onRefreshSingle('antigravity', 'active');
  assert.deepEqual(calls.at(-1), ['daemon', true]);
});

test('unified Antigravity status bar pill colors by tier-aware average and surfaces RE-AUTH or depletion cleanly', () => {
  const controller = new UIController({ getState: () => ({ selectedProvider: 'antigravity' }) }, {
    buildAccountsHoverTooltip: () => 'hover'
  }, {}, {});
  const summary = { planTier: 'FREE', email: 'active@example.test', groups: [{ displayName: 'Claude', buckets: [{ remainingFraction: 1 }] }] };
  controller.updateAntigravityStatusBar([profile], profile, live, true, summary, false, true);
  assert.equal(controller.statusBarItem.text, '$(charlier-antigravity-star) Active');
  assert.equal(controller.statusBarItem.color.id, 'charlier.antigravityAccent');
  assert.equal(controller.statusBarItem.backgroundColor, undefined);
  assert.doesNotMatch(controller.statusBarItem.text, /100%/);

  summary.groups = [{ displayName: 'Gemini', buckets: [{ remainingFraction: 0 }] }];
  controller.updateAntigravityStatusBar([profile], profile, live, true, summary, false, true);
  assert.equal(controller.statusBarItem.text, '$(charlier-antigravity-star) Active · G 0%');
  assert.equal(controller.statusBarItem.backgroundColor.id, 'statusBarItem.errorBackground');
  assert.equal(controller.statusBarItem.color, undefined);
  assert.match(controller.statusBarItem.accessibilityInformation.label, /depleted/);

  const proProf = { ...profile, cachedQuota: { plan: 'PRO', gemini: '60%', claudeGpt: '30%', argon: '100%', updatedAt: Date.now() } };
  controller.updateAntigravityStatusBar([proProf], proProf, live, true, null, false, true);
  assert.equal(controller.statusBarItem.text, '$(charlier-antigravity-star) Active · G 60% · C 30%');
  assert.equal(controller.statusBarItem.color.id, 'charlier.quotaWarn');

  const critProf = { ...profile, cachedQuota: { plan: 'PRO', gemini: '12%', claudeGpt: '10%', argon: '8%', updatedAt: Date.now() } };
  controller.updateAntigravityStatusBar([critProf], critProf, live, true, null, false, true);
  assert.equal(controller.statusBarItem.color.id, 'charlier.quotaCritical');
});

test('mismatched Antigravity quota cannot reach the hero or profile cache', async () => {
  let cached = false;
  let rendered;
  const vault = {
    getState: () => ({ selectedProvider: 'antigravity', activeProfileId: profile.id }),
    listProfiles: () => [profile], getLiveSessionInfoAsync: async () => ({ ...live }),
    updateProfileCachedQuota: () => { cached = true; }
  };
  const quota = {
    getQuotaSummary: async () => ({ email: 'different@example.test', planTier: 'PRO', groups: [{ displayName: 'Gemini', buckets: [{ remainingFraction: 1 }] }] }),
    parseMetrics: () => { throw new Error('must not parse another account quota'); },
    buildAccountsHoverTooltip: () => 'hover'
  };
  const codexVault = {
    listProfiles: () => [], getLiveSessionInfo: () => ({ email: null, hasOAuthCreds: false }), findMatchingProfile: () => null
  };
  const controller = new UIController(vault, quota, codexVault, {});
  controller.attachSidebar({ render: state => { rendered = state; } });
  await controller.update();
  assert.equal(cached, false);
  assert.equal(rendered.antigravity.liveMetrics, null);
  assert.doesNotMatch(controller.statusBarItem.text, /100%/);
});

test('failed stale Antigravity refresh does not create a render loop', async () => {
  let attempts = 0;
  const stale = { ...profile, id: 'other', email: 'other@example.test', cachedQuota: undefined };
  const vault = {
    getState: () => ({ selectedProvider: 'antigravity', activeProfileId: profile.id }),
    listProfiles: () => [profile, stale], getLiveSessionInfoAsync: async () => ({ ...live })
  };
  const quota = {
    getQuotaSummary: async () => null,
    refreshAllInactiveProfiles: async () => { attempts++; },
    buildAccountsHoverTooltip: () => 'hover'
  };
  const codexVault = {
    listProfiles: () => [], getLiveSessionInfo: () => ({ email: null, hasOAuthCreds: false }), findMatchingProfile: () => null
  };
  const controller = new UIController(vault, quota, codexVault, {});
  await controller.update();
  await new Promise(resolve => setImmediate(resolve));
  await controller.update();
  assert.equal(attempts, 1);
});

test('provider flip repaints the cached frame instantly without waiting on the daemon', async () => {
  const renders = [];
  const vault = {
    getState: () => ({ selectedProvider: 'antigravity', activeProfileId: profile.id }),
    listProfiles: () => [profile], getLiveSessionInfoAsync: async () => ({ ...live }),
    updateProfileCachedQuota: () => {}, setSelectedProvider: () => {}, saveState: () => {}
  };
  const quota = {
    getQuotaSummary: async () => null, getCachedSummary: () => null,
    buildAccountsHoverTooltip: () => 'hover', refreshAllInactiveProfiles: async () => {}
  };
  const codexVault = {
    listProfiles: () => [], getLiveSessionInfo: () => ({ email: null, hasOAuthCreds: false }), findMatchingProfile: () => null
  };
  const codexQuota = { buildCodexHoverTooltip: () => 'codex-hover' };
  const controller = new UIController(vault, quota, codexVault, codexQuota);
  controller.attachSidebar({ render: state => renders.push(state.selectedProvider) });
  await controller.update();
  quota.getQuotaSummary = () => new Promise(() => {});
  const started = Date.now();
  await controller.switchProvider('codex');
  assert.ok(Date.now() - started < 100);
  assert.equal(renders.at(-1), 'codex');
});

test('scheduleUpdate coalesces bursts into one render', async () => {
  let renders = 0;
  const vault = {
    getState: () => ({ selectedProvider: 'antigravity', activeProfileId: profile.id }),
    listProfiles: () => [profile], getLiveSessionInfoAsync: async () => ({ ...live }),
    updateProfileCachedQuota: () => {}
  };
  const quota = { getQuotaSummary: async () => null, getCachedSummary: () => null, buildAccountsHoverTooltip: () => 'hover', refreshAllInactiveProfiles: async () => {} };
  const codexVault = { listProfiles: () => [], getLiveSessionInfo: () => ({ email: null, hasOAuthCreds: false }), findMatchingProfile: () => null };
  const controller = new UIController(vault, quota, codexVault, {});
  controller.attachSidebar({ render: () => { renders++; } });
  for (let i = 0; i < 6; i++) controller.scheduleUpdate(30);
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(renders, 1);
});

test('a full update scheduled together with a fast one is never downgraded', async () => {
  const modes = [];
  const controller = new UIController({ getState: () => ({ selectedProvider: 'antigravity' }) }, {}, {}, {});
  controller.update = async fast => { modes.push(fast); };
  controller.scheduleUpdate(20, false);
  controller.scheduleUpdate(20, true);
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.deepEqual(modes, [false]);
  controller.scheduleUpdate(20, true);
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.deepEqual(modes, [false, true]);
});

test('CLI Only staging keeps the IDE profile pinned in the hero', async () => {
  const ide = { ...profile, id: 'ide', email: 'ide@example.test', name: 'Ide' };
  const staged = { ...profile, id: 'staged', email: 'staged@example.test', name: 'Staged' };
  let rendered;
  const vault = {
    getState: () => ({ selectedProvider: 'antigravity', activeProfileId: 'ide' }),
    listProfiles: () => [ide, staged],
    getLiveSessionInfoAsync: async () => ({ email: 'staged@example.test', hasOAuthCreds: true, isExpired: false }),
    updateProfileCachedQuota: () => {}, saveState: () => { throw new Error('pin must not be overwritten'); }
  };
  const quota = { getQuotaSummary: async () => null, getCachedSummary: () => null, buildAccountsHoverTooltip: () => 'hover', refreshAllInactiveProfiles: async () => {} };
  const codexVault = { listProfiles: () => [], getLiveSessionInfo: () => ({ email: null, hasOAuthCreds: false }), findMatchingProfile: () => null };
  const controller = new UIController(vault, quota, codexVault, {});
  controller.cliAntigravityProfileId = 'staged';
  controller.attachSidebar({ render: state => { rendered = state; } });
  await controller.update(true);
  assert.equal(rendered.antigravity.activeProfileId, 'ide');
  assert.equal(rendered.antigravity.cliProfileId, 'staged');
});

test('unified status bar pill colors Codex meters by threshold, highlights RE-AUTH, and skips duplicate writes', () => {
  const controller = new UIController(
    { getState: () => ({ selectedProvider: 'codex' }) },
    { buildAccountsHoverTooltip: () => 'agy-hover' },
    {},
    { buildCodexHoverTooltip: () => 'codex-hover' }
  );
  const baseProf = {
    id: 'c1',
    name: 'Codex Main',
    email: 'codex@example.test',
    authStatus: 'ok'
  };
  const metric = (p5h, p7d) => ({
    plan: 'PLUS',
    gemini: '--',
    claudeGpt: '--',
    argon: '--',
    codex5h: p5h,
    codex7d: p7d,
    updatedAt: Date.now()
  });

  controller.updateCodexStatusBar([baseProf], baseProf, live, true, false, metric('80%', '90%'), true);
  assert.equal(controller.statusBarItem.text, '$(charlier-codex-prompt) Codex Main · 5h 80% · 7d 90%');
  assert.equal(controller.statusBarItem.color.id, 'charlier.codexAccent');
  assert.equal(controller.statusBarItem.backgroundColor, undefined);

  let textWrites = 0;
  let currentText = controller.statusBarItem.text;
  Object.defineProperty(controller.statusBarItem, 'text', {
    get: () => currentText,
    set: (v) => { textWrites++; currentText = v; },
    configurable: true
  });
  controller.updateCodexStatusBar([baseProf], baseProf, live, true, false, metric('80%', '90%'), true);
  assert.equal(textWrites, 0);

  controller.updateCodexStatusBar([baseProf], baseProf, live, true, false, metric('35%', '90%'), true);
  assert.equal(controller.statusBarItem.color.id, 'charlier.quotaWarn');
  controller.updateCodexStatusBar([baseProf], baseProf, live, true, false, metric('12%', '90%'), true);
  assert.equal(controller.statusBarItem.color.id, 'charlier.quotaCritical');
  controller.updateCodexStatusBar([baseProf], baseProf, live, true, false, metric('0%', '90%'), true);
  assert.equal(controller.statusBarItem.backgroundColor.id, 'statusBarItem.errorBackground');
  assert.equal(controller.statusBarItem.color, undefined);

  const revokedProf = { ...baseProf, authStatus: 'revoked', authErrorCode: 'token_revoked' };
  controller.updateCodexStatusBar([revokedProf], revokedProf, live, true, false, null, false);
  assert.equal(controller.statusBarItem.text, '$(charlier-codex-prompt) Codex Main · $(warning) RE-AUTH (stale)');
  assert.equal(controller.statusBarItem.backgroundColor.id, 'statusBarItem.errorBackground');
  assert.equal(controller.statusBarItem.color, undefined);
});

test('handleFocusSignal respects manual pins, autoSwitchProvider setting, and installed extensions', async () => {
  const prevGetExtension = vscode.extensions.getExtension;
  const prevGetConfig = vscode.workspace.getConfiguration;
  let autoMode = 'auto';
  let codexInstalled = true;
  vscode.workspace.getConfiguration = () => ({
    get: (key, fallback) => (key === 'autoSwitchProvider' ? autoMode : fallback)
  });
  vscode.extensions.getExtension = (id) =>
    codexInstalled && id === 'openai.chatgpt' ? { id } : undefined;
  try {
    const controller = new UIController(
      { getState: () => ({ selectedProvider: 'antigravity', activeProfileId: profile.id }), listProfiles: () => [profile], getLiveSessionInfoAsync: async () => ({ ...live }), updateProfileCachedQuota: () => {}, setSelectedProvider: () => {}, saveState: () => {} },
      { getQuotaSummary: async () => null, getCachedSummary: () => null, buildAccountsHoverTooltip: () => 'hover', refreshAllInactiveProfiles: async () => {} },
      { listProfiles: () => [], getLiveSessionInfo: () => ({ email: null, hasOAuthCreds: false }), findMatchingProfile: () => null },
      { buildCodexHoverTooltip: () => 'codex-hover' }
    );
    await controller.update(true);

    controller.handleFocusSignal('codex', 'editor');
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(controller.getSelectedProvider(), 'codex');

    await controller.switchProvider('antigravity', { manual: true });
    controller.handleFocusSignal('codex', 'editor');
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(controller.getSelectedProvider(), 'antigravity');

    controller.manualProviderPinUntil = 0;
    autoMode = 'off';
    controller.handleFocusSignal('codex', 'editor');
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(controller.getSelectedProvider(), 'antigravity');

    autoMode = 'auto';
    codexInstalled = false;
    controller.handleFocusSignal('codex', 'editor');
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(controller.getSelectedProvider(), 'antigravity');

    controller.handleFocusSignal('codex', 'terminal');
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(controller.getSelectedProvider(), 'codex');
    controller.dispose();
  } finally {
    vscode.extensions.getExtension = prevGetExtension;
    vscode.workspace.getConfiguration = prevGetConfig;
  }
});

test('pre-switch RE-AUTH guard prompts on normal switch and confirms CLI Only on revoked profile', async () => {
  const prevWarn = vscode.window.showWarningMessage;
  const prevMsg = vscode.window.setStatusBarMessage;
  const prevInfo = vscode.window.showInformationMessage;
  const prevErr = vscode.window.showErrorMessage;
  const prevCreateTerm = vscode.window.createTerminal;
  const prevTerminals = vscode.window.terminals;
  const prevCommands = vscode.commands;
  let errorSeen = null;
  const createdTerms = [];
  vscode.window.terminals = createdTerms;
  vscode.window.createTerminal = (opts) => {
    const t = { name: opts?.name || String(opts), show() {}, sendText() {} };
    createdTerms.push(t);
    return t;
  };
  vscode.window.setStatusBarMessage = () => ({ dispose() {} });
  vscode.window.showInformationMessage = async () => undefined;
  vscode.window.showErrorMessage = async (msg) => { errorSeen = msg; };
  vscode.commands = { executeCommand: async () => undefined };
  let warnCalls = 0;
  let warnAnswer = 'Switch & Start Re-Login';
  vscode.window.showWarningMessage = async () => { warnCalls++; return warnAnswer; };

  try {
    let switchCount = 0;
    let prepareCalls = 0;
    const hotSwapModes = [];
    const revokedProfile = {
      id: 'bad',
      name: 'Revoked',
      email: 'bad@example.test',
      authStatus: 'revoked',
      authErrorCode: 'token_revoked'
    };
    const codexVault = {
      listProfiles: () => [revokedProfile],
      getLiveSessionInfo: () => ({ email: null, hasOAuthCreds: false }),
      findMatchingProfile: () => null,
      autoSaveUnsavedActiveSession: () => null,
      prepareNewLoginAsync: async () => { prepareCalls++; },
      switchProfile: async () => { switchCount++; return revokedProfile; }
    };
    const controller = new UIController(
      {
        getState: () => ({ selectedProvider: 'codex' }),
        listProfiles: () => [],
        getLiveSessionInfoAsync: async () => ({ email: null, hasOAuthCreds: false }),
        setActiveCodexProfileId: () => {},
        saveState: () => {}
      },
      { buildAccountsHoverTooltip: () => 'hover' },
      codexVault,
      {
        buildCodexHoverTooltip: () => 'codex-hover',
        primeActiveAccountKey: () => {},
        invalidateCache: () => {},
        markLoggingOut: () => {},
        getCachedMetric: () => null,
        refreshProfileQuota: async () => null,
        hotSwapCodexAppServer: async (mode) => { hotSwapModes.push(mode); return 'swapped'; }
      }
    );
    controller.update = async () => {};

    await controller.handleSwitch('bad', 'codex', false);
    assert.equal(errorSeen, null);
    assert.equal(warnCalls, 1);
    assert.equal(prepareCalls, 1);
    assert.deepEqual(hotSwapModes, [null]);
    assert.equal(switchCount, 0);
    assert.equal(controller.pendingReauthTarget?.profileId, 'bad');

    // Dismissing the CLI Only RE-AUTH confirmation cancels without spawning a terminal
    warnAnswer = undefined;
    await controller.handleSwitch('bad', 'codex', true);
    assert.equal(errorSeen, null);
    assert.equal(warnCalls, 2);
    assert.equal(createdTerms.length, 0);
    assert.equal(switchCount, 0);

    // Confirming 'Launch CLI Anyway' spawns isolated terminal without touching global IDE profile
    warnAnswer = 'Launch CLI Anyway';
    await controller.handleSwitch('bad', 'codex', true);
    assert.equal(errorSeen, null);
    assert.equal(warnCalls, 3);
    assert.equal(createdTerms.length, 1);
    assert.equal(switchCount, 0);

    // Release CLI claim so normal IDE switch reaches the RE-AUTH modal
    controller.handleTerminalClosed(createdTerms[0]);

    warnAnswer = 'Switch Only (Manual Login)';
    await controller.handleSwitch('bad', 'codex', false);
    assert.equal(errorSeen, null);
    assert.equal(warnCalls, 4);
    assert.equal(switchCount, 1);
    assert.equal(controller.pendingReauthTarget?.profileId, 'bad');
    controller.dispose();
  } finally {
    vscode.window.showWarningMessage = prevWarn;
    vscode.window.setStatusBarMessage = prevMsg;
    vscode.window.showInformationMessage = prevInfo;
    vscode.window.showErrorMessage = prevErr;
    vscode.window.createTerminal = prevCreateTerm;
    vscode.window.terminals = prevTerminals;
    vscode.commands = prevCommands;
  }
});

test('Codex updates do not wait on a hung Antigravity daemon', async () => {
  const controller = new UIController(
    { getState: () => ({ selectedProvider: 'codex' }), listProfiles: () => [], getLiveSessionInfoAsync: async () => ({ email: null, hasOAuthCreds: false }) },
    {
      getQuotaSummary: () => new Promise(() => {}),
      buildAccountsHoverTooltip: () => 'agy-hover'
    },
    { listProfiles: () => [], getLiveSessionInfo: () => ({ email: null, hasOAuthCreds: false }), findMatchingProfile: () => null },
    { buildCodexHoverTooltip: () => 'codex-hover' }
  );
  const started = Date.now();
  await controller.update(false);
  assert.ok(Date.now() - started < 100);
  controller.dispose();
});

test('RE-AUTH recovery clears authStatus on live daemon success and forces live Codex probe even with fresh timestamp', async () => {
  const healthUpdates = [];
  let syncedId = null;
  let forceFlagSeen = null;
  const revokedAgy = { ...profile, id: 'agy-1', email: 'active@example.test', authStatus: 'revoked', authErrorCode: 'invalid_grant' };
  const revokedCodex = {
    id: 'codex-1',
    name: 'Codex Revoked',
    email: 'codex@example.test',
    authStatus: 'revoked',
    authErrorCode: 'token_revoked',
    cachedQuota: { plan: 'PRO', gemini: '--', claudeGpt: '--', argon: '--', codex5h: '90%', codex7d: '80%', updatedAt: Date.now() }
  };
  const agySummary = {
    email: 'active@example.test',
    tier: 'Pro Plan',
    planTier: 'PRO',
    hasArgonGroup: false,
    fetchedAt: Date.now(),
    groups: [{ displayName: 'Gemini', buckets: [{ bucketId: 'g', displayName: 'Gemini', window: '5h', remainingFraction: 0.9 }] }]
  };
  const controller = new UIController(
    {
      getState: () => ({ selectedProvider: 'antigravity', activeProfileId: 'agy-1' }),
      listProfiles: () => [revokedAgy],
      getLiveSessionInfoAsync: async () => ({ ...live }),
      updateProfileCachedQuota: () => {},
      updateProfileAuthHealth: (id, h) => healthUpdates.push([id, h.authStatus]),
      syncActiveCredentialsToProfileAsync: async (id) => { syncedId = id; return true; },
      setActiveCodexProfileId: () => {},
      saveState: () => {}
    },
    {
      getQuotaSummary: async () => agySummary,
      parseMetrics: () => ({ plan: 'PRO', gemini: '90%', claudeGpt: '100%', argon: '100%', updatedAt: Date.now() }),
      buildAccountsHoverTooltip: () => 'agy-hover',
      refreshAllInactiveProfiles: async () => {}
    },
    {
      listProfiles: () => [revokedCodex],
      getLiveSessionInfo: () => ({ email: 'codex@example.test', accountId: 'acc-1', hasOAuthCreds: true }),
      findMatchingProfile: () => revokedCodex
    },
    {
      getActiveQuotaSummary: async (_vault, force) => {
        forceFlagSeen = force;
        return { metric: { plan: 'PRO', gemini: '--', claudeGpt: '--', argon: '--', codex5h: '95%', codex7d: '90%', updatedAt: Date.now() } };
      },
      buildCodexHoverTooltip: () => 'codex-hover'
    }
  );
  controller.notifiedReauthKeys.add('antigravity:agy-1');
  await controller.update(false);
  await new Promise((r) => setTimeout(r, 30));

  assert.deepEqual(healthUpdates, [['agy-1', 'ok']]);
  assert.equal(syncedId, 'agy-1');
  assert.equal(controller.notifiedReauthKeys.has('antigravity:agy-1'), false);
  assert.equal(forceFlagSeen, true);
  controller.dispose();
});

test('auto-saves unsaved active session with liveMetric before IDE Switch while CLI Only leaves IDE session untouched', async () => {
  const prevMsg = vscode.window.setStatusBarMessage;
  const prevInfo = vscode.window.showInformationMessage;
  const prevErr = vscode.window.showErrorMessage;
  const prevCreateTerm = vscode.window.createTerminal;
  const prevTerminals = vscode.window.terminals;
  let errorSeen = null;
  vscode.window.terminals = [];
  vscode.window.setStatusBarMessage = () => ({ dispose() {} });
  vscode.window.showInformationMessage = async () => undefined;
  vscode.window.showErrorMessage = async (msg) => { errorSeen = msg; };
  vscode.window.createTerminal = (opts) => {
    const t = { name: opts?.name || String(opts), show() {}, sendText() {} };
    vscode.window.terminals.push(t);
    return t;
  };

  try {
    const events = [];
    const targetCodex = { id: 'c-target', name: 'Target Codex', email: 't@codex.test', cachedQuota: null };
    const codexLiveMetric = { plan: 'PRO', gemini: '--', claudeGpt: '--', argon: '--', codex5h: '77%', codex7d: '64%', updatedAt: Date.now() };
    const targetAgy = { id: 'a-target', name: 'Target Agy', email: 't@agy.test', cachedQuota: null };
    const agyLiveMetric = { plan: 'PRO', gemini: '88%', claudeGpt: '91%', argon: '75%', updatedAt: Date.now() };

    const controller = new UIController(
      {
        getState: () => ({ selectedProvider: 'codex', activeProfileId: null }),
        listProfiles: () => [targetAgy],
        getProfile: (id) => (id === 'a-target' ? targetAgy : null),
        getLiveSessionInfoAsync: async () => ({ email: 'unsaved-agy@example.test', hasOAuthCreds: true, isExpired: false }),
        autoSaveUnsavedActiveSessionAsync: async (metric) => {
          events.push(['agy:autosave', metric?.gemini]);
          return { id: 'unsaved-agy', name: 'Unsaved Agy', email: 'unsaved-agy@example.test' };
        },
        updateProfileCachedQuota: () => {},
        switchProfile: async (id) => {
          events.push(['agy:switch', id]);
          return targetAgy;
        },
        setActiveCodexProfileId: () => {},
        saveState: () => {}
      },
      {
        getCachedSummary: () => ({
          email: 'unsaved-agy@example.test',
          planTier: 'PRO',
          groups: [{ displayName: 'Gemini', buckets: [{ window: '5h', remainingFraction: 0.88 }] }]
        }),
        parseMetrics: () => agyLiveMetric,
        refreshInactiveProfile: async () => null,
        respawnActiveDaemon: async () => 'respawned',
        invalidate: () => {},
        buildAccountsHoverTooltip: () => 'agy-hover'
      },
      {
        listProfiles: () => [targetCodex],
        getLiveSessionInfo: () => ({ email: 'unsaved-codex@example.test', accountId: 'acc-u', hasOAuthCreds: true }),
        findMatchingProfile: () => null,
        autoSaveUnsavedActiveSession: (metric) => {
          events.push(['codex:autosave', metric?.codex5h]);
          return { id: 'unsaved-codex', name: 'Unsaved Codex', email: 'unsaved-codex@example.test' };
        },
        switchProfile: async (id) => {
          events.push(['codex:switch', id]);
          return targetCodex;
        }
      },
      {
        getCachedMetric: () => codexLiveMetric,
        primeActiveAccountKey: () => {},
        invalidateCache: () => {},
        refreshProfileQuota: async () => null,
        hotSwapCodexAppServer: async () => 'swapped',
        buildCodexHoverTooltip: () => 'codex-hover'
      }
    );
    controller.update = async () => {};

    await controller.handleSwitch('c-target', 'codex', false);
    assert.equal(errorSeen, null);
    assert.deepEqual(events.slice(0, 2), [['codex:autosave', '77%'], ['codex:switch', 'c-target']]);

    // CLI Only on Antigravity runs isolated and does not trigger global autosave or disk switch
    await controller.handleSwitch('a-target', 'antigravity', true);
    assert.equal(errorSeen, null);
    assert.equal(events.length, 2);

    // Normal IDE Switch on Antigravity auto-saves active unsaved session with liveMetric
    await controller.handleSwitch('a-target', 'antigravity', false);
    assert.equal(errorSeen, null);
    assert.deepEqual(events.slice(2, 4), [['agy:autosave', '88%'], ['agy:switch', 'a-target']]);
    controller.dispose();
  } finally {
    vscode.window.setStatusBarMessage = prevMsg;
    vscode.window.showInformationMessage = prevInfo;
    vscode.window.showErrorMessage = prevErr;
    vscode.window.createTerminal = prevCreateTerm;
    vscode.window.terminals = prevTerminals;
  }
});

test('checkForNewUnsavedAccount probes Antigravity and Codex independently, persists Later until delete, and emits dedicated re-auth sync toast', async () => {
  const prevInfo = vscode.window.showInformationMessage;
  const prevWarn = vscode.window.showWarningMessage;
  const shown = [];
  let infoAction = 'Later';
  vscode.window.showInformationMessage = async (msg, ...btns) => {
    shown.push(msg);
    return btns.length > 0 ? infoAction : undefined;
  };
  vscode.window.showWarningMessage = async () => 'Delete Profile';

  try {
    let savedState = { selectedProvider: 'codex', promptedUnsavedEmails: [], promptedUnsavedCodexIdentities: [] };
    let codexProfiles = [];
    let agyProfiles = [];
    let codexAuthRevoked = false;
    let codexLive = { email: 'new-codex@example.test', accountId: 'acc-new', hasOAuthCreds: true };
    let agyLive = { email: 'new-agy@example.test', hasOAuthCreds: true, isExpired: false };

    const controller = new UIController(
      {
        getState: () => savedState,
        saveState: (patch) => { savedState = { ...savedState, ...patch }; },
        setActiveCodexProfileId: () => {},
        listProfiles: () => agyProfiles,
        getProfile: (id) => agyProfiles.find((p) => p.id === id) || null,
        deleteProfile: (id) => { agyProfiles = agyProfiles.filter((p) => p.id !== id); },
        invalidateLiveSessionCache: () => {},
        getLiveSessionInfoAsync: async () => agyLive
      },
      {
        getQuotaSummary: async () => null,
        invalidate: () => {},
        buildAccountsHoverTooltip: () => 'agy-hover'
      },
      {
        listProfiles: () => codexProfiles,
        getLiveSessionInfo: () => codexLive,
        invalidateLiveSessionCache: () => {},
        findMatchingProfile: (info) => codexProfiles.find((p) => p.accountId === info.accountId || p.email === info.email) || null,
        readDecodedActiveAuth: () => ({ ...codexLive, rawAuthJson: { tokens: { access_token: 'fresh' } } }),
        syncActiveCredentialsToProfile: (id) => {
          if (!codexAuthRevoked) return false;
          codexAuthRevoked = false;
          const p = codexProfiles.find((x) => x.id === id);
          if (p) p.authStatus = 'ok';
          return true;
        },
        deleteProfile: (id) => { codexProfiles = codexProfiles.filter((p) => p.id !== id); }
      },
      {
        refreshProfileQuota: async () => null,
        invalidateCache: () => {},
        buildCodexHoverTooltip: () => 'codex-hover'
      }
    );
    controller.update = async () => {};

    await controller.checkForNewUnsavedAccount();
    assert.equal(shown.some((m) => m.includes('New Antigravity account online (new-agy@example.test)')), true);
    assert.equal(shown.some((m) => m.includes('New OpenAI Codex account online (new-codex@example.test)')), true);

    // Selecting 'Later' suppresses repeat prompts for the same identity
    shown.length = 0;
    await controller.checkForNewUnsavedAccount();
    assert.equal(shown.length, 0);

    // Active profile cannot be deleted directly until switched inactive; once inactive, delete removes it and clears dismissal
    codexProfiles = [{ id: 'del-1', name: 'Del Codex', email: 'new-codex@example.test', accountId: 'acc-new' }];
    await controller.handleDelete('del-1', 'codex');
    assert.equal(codexProfiles.length, 1, 'active live Codex profile must be protected until inactive');
    codexLive = { email: 'other-codex@example.test', accountId: 'acc-other', hasOAuthCreds: true };
    await controller.handleDelete('del-1', 'codex');
    assert.equal(codexProfiles.length, 0, 'inactive standby Codex profile should delete once switched away');
    assert.equal(savedState.promptedUnsavedCodexIdentities.some((k) => k.endsWith('::new-codex@example.test')), false);

    // Re-authenticating a broken profile shows the dedicated recovery toast instead of new-account detection
    shown.length = 0;
    codexAuthRevoked = true;
    codexProfiles = [{ id: 'rec-1', name: 'Recover Me', email: 'rec@example.test', accountId: 'acc-rec', authStatus: 'revoked' }];
    codexLive = { email: 'rec@example.test', accountId: 'acc-rec', hasOAuthCreds: true };
    controller.handleLoginCompleted('codex');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(shown.some((m) => m.includes('Re-authenticated & synced Codex profile "Recover Me" (rec@example.test). Live quota restored.')), true);
    assert.equal(shown.some((m) => m.includes('New OpenAI Codex account online')), false);
    controller.dispose();
  } finally {
    vscode.window.showInformationMessage = prevInfo;
    vscode.window.showWarningMessage = prevWarn;
  }
});

test('CLI Only isolates per-profile env, preserves IDE session and Codex dials, and handles exit/re-run claims', async () => {
  const fs = nodeRequire('fs');
  const os = nodeRequire('os');
  const prevCreateTerm = vscode.window.createTerminal;
  const prevTerminals = vscode.window.terminals;
  const prevWarn = vscode.window.showWarningMessage;
  const prevMsg = vscode.window.setStatusBarMessage;
  const prevInfo = vscode.window.showInformationMessage;
  const prevErr = vscode.window.showErrorMessage;
  const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === 'path') || 'PATH';
  const prevPath = process.env[pathKey];
  const fakeBinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'charlier-cli-bin-'));
  for (const name of process.platform === 'win32' ? ['codex.exe', 'agy.exe'] : ['codex', 'agy']) {
    const binPath = path.join(fakeBinDir, name);
    fs.writeFileSync(binPath, 'echo ok\n', { mode: 0o755 });
  }
  process.env[pathKey] = `${fakeBinDir}${path.delimiter}${prevPath || ''}`;

  const createdTerminals = [];
  const commandsSent = [];
  let showCalls = 0;
  let warnAnswer = 'Focus Claimed Terminal';
  let errorSeen = null;
  vscode.window.terminals = createdTerminals;
  vscode.window.createTerminal = (opts) => {
    const termName = opts?.name || String(opts);
    const term = {
      name: termName,
      options: opts,
      show: () => { showCalls++; },
      sendText: (txt) => { commandsSent.push([termName, txt]); }
    };
    createdTerminals.push(term);
    return term;
  };
  vscode.window.showWarningMessage = async () => warnAnswer;
  vscode.window.setStatusBarMessage = () => ({ dispose() {} });
  vscode.window.showInformationMessage = async () => undefined;
  vscode.window.showErrorMessage = async (msg) => { errorSeen = msg; };

  try {
    const c1 = { id: 'c1', name: 'Codex IDE', email: 'c1@example.test', cachedQuota: { updatedAt: Date.now() } };
    const c2 = { id: 'c2', name: 'Codex CLI', email: 'c2@example.test', cachedQuota: { updatedAt: Date.now() } };
    const a1 = { id: 'a1', name: 'Agy IDE', email: 'a1@example.test', cachedQuota: { updatedAt: Date.now() } };
    const a2 = { id: 'a2', name: 'Agy CLI', email: 'a2@example.test', cachedQuota: { updatedAt: Date.now() } };
    const switchedCodex = [];
    const switchedAgy = [];
    let codexInvalidates = 0;
    let agyInvalidates = 0;
    let activeLiveCodex = { email: 'c1@example.test', hasOAuthCreds: true };

    const controller = new UIController(
      {
        getState: () => ({ selectedProvider: 'codex', activeProfileId: 'a1', activeCodexProfileId: 'c1' }),
        setActiveCodexProfileId: () => {},
        saveState: () => {},
        listProfiles: () => [a1, a2],
        getProfile: (id) => [a1, a2].find((p) => p.id === id) || null,
        getLiveSessionInfoAsync: async () => ({ email: 'a1@example.test', hasOAuthCreds: true, isExpired: false }),
        autoSaveUnsavedActiveSessionAsync: async () => null,
        switchProfile: async (id) => { switchedAgy.push(id); return [a1, a2].find((p) => p.id === id); }
      },
      {
        getCachedSummary: () => null,
        refreshInactiveProfile: async () => null,
        invalidate: () => { agyInvalidates++; },
        buildAccountsHoverTooltip: () => 'agy-hover'
      },
      {
        listProfiles: () => [c1, c2],
        getLiveSessionInfo: () => activeLiveCodex,
        findMatchingProfile: (info) => [c1, c2].find((p) => p.email === info.email) || null,
        autoSaveUnsavedActiveSession: () => null,
        switchProfile: async (id) => {
          switchedCodex.push(id);
          activeLiveCodex = { email: `${id}@example.test`, hasOAuthCreds: true };
          return [c1, c2].find((p) => p.id === id);
        }
      },
      {
        getCachedMetric: () => ({ plan: 'PLUS', codex5h: '55%', codex7d: '91%', updatedAt: Date.now() }),
        primeActiveAccountKey: () => {},
        invalidateCache: () => { codexInvalidates++; },
        refreshProfileQuota: async () => null,
        hotSwapCodexAppServer: async () => 'swapped',
        buildCodexHoverTooltip: () => 'codex-hover'
      }
    );
    controller.update = async () => {};

    await controller.handleSwitch('c2', 'codex', true);
    assert.equal(errorSeen, null);
    assert.equal(createdTerminals.length, 1);
    assert.deepEqual(commandsSent[0], ['Charlier · Codex (Codex CLI)', 'codex --no-daemon']);
    assert.equal(controller.getClaimedProfileIds('codex').has('c2'), true);
    assert.deepEqual(switchedCodex, []);
    assert.equal(codexInvalidates, 0);
    assert.match(createdTerminals[0].options.env.CODEX_HOME, /cli-homes[\\/]+codex[\\/]+c2$/);

    // Repeat CLI Only focuses existing terminal instead of spawning a duplicate
    const prevShow = showCalls;
    await controller.handleSwitch('c2', 'codex', true);
    assert.equal(createdTerminals.length, 1);
    assert.equal(showCalls, prevShow + 1);

    // Normal IDE Switch on claimed profile warns and respects Focus Claimed Terminal
    await controller.handleSwitch('c2', 'codex', false);
    assert.deepEqual(switchedCodex, []);
    assert.equal(showCalls, prevShow + 2);

    // Command completion releases claim, and re-running `codex` in the same terminal re-claims it
    controller.handleTerminalCommandEnded(createdTerminals[0], 'codex --no-daemon');
    assert.equal(controller.getClaimedProfileIds('codex').has('c2'), false);
    controller.handleTerminalCommandStarted(createdTerminals[0], 'codex');
    assert.equal(controller.getClaimedProfileIds('codex').has('c2'), true);
    controller.handleTerminalCommandEnded(createdTerminals[0], 'codex');
    assert.equal(controller.getClaimedProfileIds('codex').has('c2'), false);

    // Antigravity spawns isolated `agy` terminal without touching IDE session/cache and releases on close
    await controller.handleSwitch('a2', 'antigravity', true);
    assert.equal(errorSeen, null);
    assert.equal(createdTerminals.length, 2);
    assert.deepEqual(commandsSent[1], ['Charlier · Antigravity (Agy CLI)', 'agy']);
    assert.equal(controller.getClaimedProfileIds('antigravity').has('a2'), true);
    assert.deepEqual(switchedAgy, []);
    assert.equal(agyInvalidates, 0);
    assert.match(createdTerminals[1].options.env.HOME, /cli-homes[\\/]+antigravity[\\/]+a2$/);
    if (process.platform === 'win32') {
      assert.equal(createdTerminals[1].options.env.USERPROFILE, createdTerminals[1].options.env.HOME);
      assert.equal(createdTerminals[1].options.env.WSL_DISTRO_NAME, 'Charlier');
    } else if (process.platform === 'darwin') {
      assert.equal(createdTerminals[1].options.env.WSL_DISTRO_NAME, 'Charlier');
    } else {
      assert.equal(createdTerminals[1].options.env.DBUS_SESSION_BUS_ADDRESS, null);
    }
    controller.handleTerminalClosed(createdTerminals[1]);
    assert.equal(controller.getClaimedProfileIds('antigravity').has('a2'), false);
    controller.dispose();
  } finally {
    if (prevPath === undefined) {
      delete process.env[pathKey];
    } else {
      process.env[pathKey] = prevPath;
    }
    fs.rmSync(fakeBinDir, { recursive: true, force: true });
    vscode.window.createTerminal = prevCreateTerm;
    vscode.window.terminals = prevTerminals;
    vscode.window.showWarningMessage = prevWarn;
    vscode.window.setStatusBarMessage = prevMsg;
    vscode.window.showInformationMessage = prevInfo;
    vscode.window.showErrorMessage = prevErr;
  }
});

test('CredentialWatcher fires a trailing callback after muteFor expires when an event arrives while muted', async () => {
  const fs = nodeRequire('fs');
  const os = nodeRequire('os');

  async function loadModule(entry) {
    const res = await esbuild.build({
      entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs',
      external: ['vscode'], write: false, logLevel: 'silent'
    });
    const mod = { exports: {} };
    new Function('require', 'module', 'exports', '__dirname', res.outputFiles[0].text)(
      (n) => (n === 'vscode' ? vscode : nodeRequire(n)), mod, mod.exports, path.resolve('dist')
    );
    return mod.exports;
  }

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'charlier-watcher-mute-'));
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;

  try {
    const watcherMod = await loadModule('src/watcher.ts');
    let callbackCount = 0;
    const watcher = new watcherMod.CredentialWatcher(() => {
      callbackCount++;
    });

    watcher.muteFor(60);
    // Simulate a file change event arriving during the 60ms mute window
    watcher.triggerDebounced();
    assert.equal(callbackCount, 0);

    // Wait for unmute timer + 300ms debounce to fire the trailing event automatically
    await new Promise((resolve) => setTimeout(resolve, 450));
    assert.equal(callbackCount, 1);
    watcher.dispose();
  } finally {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('end-to-end Antigravity lifecycle: 1st-click Add Account clears Hero dial, daemon-only unverified login saves without duplicates, CLI Only is locked until verified, and verification auto-heals', async () => {
  const fs = nodeRequire('fs');
  const os = nodeRequire('os');

  async function loadModule(entry) {
    const res = await esbuild.build({
      entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs',
      external: ['vscode'], write: false, logLevel: 'silent'
    });
    const mod = { exports: {} };
    new Function('require', 'module', 'exports', '__dirname', res.outputFiles[0].text)(
      (n) => (n === 'vscode' ? vscode : nodeRequire(n)), mod, mod.exports, path.resolve('dist')
    );
    return mod.exports;
  }

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'charlier-e2e-lifecycle-'));
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const prevCodexHome = process.env.CODEX_HOME;
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;
  delete process.env.CODEX_HOME;

  const prevWarn = vscode.window.showWarningMessage;
  const prevInfo = vscode.window.showInformationMessage;
  const prevErr = vscode.window.showErrorMessage;
  const prevMsg = vscode.window.setStatusBarMessage;
  const prevInput = vscode.window.showInputBox;
  const prevCreateTerm = vscode.window.createTerminal;
  const prevTerminals = vscode.window.terminals;
  const prevCommands = vscode.commands;

  const infoMessages = [];
  const warnMessages = [];
  const errorMessages = [];
  const createdTerminals = [];
  let nextWarnChoice = undefined;
  let nextInputValue = 'Gate Account';

  vscode.window.terminals = createdTerminals;
  vscode.window.createTerminal = (opts) => {
    const t = { name: opts?.name || String(opts), show() {}, sendText() {} };
    createdTerminals.push(t);
    return t;
  };
  vscode.window.setStatusBarMessage = () => ({ dispose() {} });
  vscode.window.showInformationMessage = async (msg) => {
    infoMessages.push(msg);
    return undefined;
  };
  vscode.window.showWarningMessage = async (msg) => {
    warnMessages.push(msg);
    return nextWarnChoice;
  };
  vscode.window.showErrorMessage = async (msg) => {
    errorMessages.push(msg);
  };
  vscode.window.showInputBox = async () => nextInputValue;
  vscode.commands = { executeCommand: async () => undefined };

  try {
    const vaultMod = await loadModule('src/vault.ts');
    const quotaMod = await loadModule('src/quota.ts');
    const codexMod = await loadModule('src/codex.ts');
    const mockKeyring = {
      read: () => null,
      readAsync: async () => null,
      write: () => false,
      writeAsync: async () => false,
      delete: () => true,
      deleteAsync: async () => true
    };

    const geminiDir = path.join(tmpHome, '.gemini');
    fs.mkdirSync(geminiDir, { recursive: true });
    fs.writeFileSync(
      path.join(geminiDir, 'google_accounts.json'),
      JSON.stringify({ active: 'sernine@example.test', old: [] })
    );
    fs.writeFileSync(
      path.join(geminiDir, 'oauth_creds.json'),
      JSON.stringify({ refresh_token: 'rt-sernine-main', access_token: 'at-sernine' })
    );

    const vault = new vaultMod.Vault(mockKeyring);
    const codexVault = new codexMod.CodexVault();
    const quotaService = new quotaMod.QuotaService();
    const codexQuotaService = new codexMod.CodexQuotaService();

    // Seed initial active profile "Sernine"
    const initialProfile = await vault.saveCurrentAsProfileAsync('Sernine', {
      plan: 'PRO',
      gemini: '82%',
      claudeGpt: '64%',
      argon: '75%',
      updatedAt: Date.now()
    });
    assert.equal(initialProfile.email, 'sernine@example.test');

    // Simulate daemon still returning "sernine@example.test" during sign-out race
    let simulatedDaemonResponse = {
      email: 'sernine@example.test',
      planTier: 'PRO',
      groups: [
        {
          displayName: 'Gemini',
          buckets: [{ modelId: 'gemini-3-pro', remainingFraction: 0.82, resetTime: '4h' }]
        }
      ],
      fetchedAt: Date.now(),
      source: 'daemon',
      authStatus: 'ok'
    };
    quotaService.fetchFromDaemon = async () => simulatedDaemonResponse;
    quotaService.probeAllAuthHealth = async () => new Map();
    quotaService.refreshAllInactiveProfiles = async () => {};
    quotaService.respawnActiveDaemon = async () => 'respawned';
    codexQuotaService.probeAllAuthHealth = async () => new Map();

    const controller = new UIController(vault, quotaService, codexVault, codexQuotaService);
    const renderedStates = [];
    controller.attachSidebar({
      render: (state) => {
        renderedStates.push(JSON.parse(JSON.stringify({
          selectedProvider: state.selectedProvider,
          antigravity: {
            activeProfileId: state.antigravity.activeProfileId,
            sessionKind: state.antigravity.sessionKind,
            liveSession: state.antigravity.liveSession
          }
        })));
      }
    });

    await controller.update(true);
    assert.equal(renderedStates.at(-1).antigravity.sessionKind, 'saved');
    assert.equal(renderedStates.at(-1).antigravity.activeProfileId, initialProfile.id);

    // 1. Click "+ Add Account" ONCE while daemon still returns old email -> Hero dial MUST clear immediately on Click 1!
    await controller.handleAddAccount('antigravity');
    assert.equal(errorMessages.length, 0);
    assert.equal(vault.getState().activeProfileId, null);
    assert.equal(renderedStates.at(-1).antigravity.activeProfileId, null);
    assert.equal(renderedStates.at(-1).antigravity.sessionKind, 'none');

    // 2. User completes browser sign-in for a new Google account that hits Google's QR/phone verification gate
    // Note: google_accounts.json is still absent; identity comes only from daemon!
    simulatedDaemonResponse = {
      email: 'verify.gate@example.test',
      planTier: 'FREE',
      groups: [],
      fetchedAt: Date.now(),
      source: 'daemon',
      authStatus: 'unverified',
      authErrorCode: 'VALIDATION_REQUIRED',
      authErrorMessage: 'Verify your account to continue.',
      validationUrl: 'https://accounts.google.com/signin/continue?Email=verify.gate%40example.test'
    };

    await controller.update();
    const unverifiedUnsavedDeck = renderedStates.at(-1).antigravity;
    assert.equal(unverifiedUnsavedDeck.sessionKind, 'unsaved');
    assert.equal(unverifiedUnsavedDeck.liveSession.email, 'verify.gate@example.test');
    assert.equal(unverifiedUnsavedDeck.liveSession.authStatus, 'unverified');
    assert.match(controller.statusBarItem.text, /\$\(shield\) VERIFY NEEDED/);

    // 3. Click "Save to Vault" -> saves real email (not "Unknown"), transitions sessionKind to 'saved' so banner disappears!
    nextInputValue = 'Gate One';
    await controller.handleSaveCurrent('antigravity');
    assert.equal(errorMessages.length, 0);
    assert.equal(vault.listProfiles().length, 2);
    const savedGate = vault.listProfiles().find((p) => p.email === 'verify.gate@example.test');
    assert.ok(savedGate);
    assert.equal(savedGate.name, 'Gate One');
    assert.equal(savedGate.authStatus, 'unverified');
    assert.equal(renderedStates.at(-1).antigravity.sessionKind, 'saved');
    assert.equal(renderedStates.at(-1).antigravity.activeProfileId, savedGate.id);

    // 4. Calling Save to Vault again with a different name updates in-place with ZERO duplicates!
    nextInputValue = 'Gate Renamed';
    await controller.handleSaveCurrent('antigravity');
    assert.equal(vault.listProfiles().length, 2);
    const renamedGate = vault.listProfiles().find((p) => p.id === savedGate.id);
    assert.equal(renamedGate.name, 'Gate Renamed');
    assert.equal(renderedStates.at(-1).antigravity.sessionKind, 'saved');

    // Give the unverified profile a refresh token on disk so we can test switching back and forth
    fs.writeFileSync(
      path.join(geminiDir, 'charlier', 'profiles', savedGate.id, 'oauth_creds.json'),
      JSON.stringify({ refresh_token: 'rt-gate-user', access_token: 'at-gate-user' })
    );

    // Switch back to Sernine so Gate Renamed is an inactive standby profile with authStatus === 'unverified'
    simulatedDaemonResponse = {
      email: 'sernine@example.test',
      planTier: 'PRO',
      groups: [
        {
          displayName: 'Gemini',
          buckets: [{ modelId: 'gemini-3-pro', remainingFraction: 0.82, resetTime: '4h' }]
        }
      ],
      fetchedAt: Date.now(),
      source: 'daemon',
      authStatus: 'ok'
    };
    await controller.handleSwitch(initialProfile.id, 'antigravity', false);
    assert.equal(vault.getState().activeProfileId, initialProfile.id);

    // 5. Attempting "CLI Only" on inactive unverified profile is HARD-BLOCKED (never spawns CLI terminal)
    nextWarnChoice = undefined;
    warnMessages.length = 0;
    await controller.handleSwitch(savedGate.id, 'antigravity', true);
    assert.equal(warnMessages.length, 1);
    assert.match(warnMessages[0], /requires Google verification before Antigravity can use it/);
    assert.equal(createdTerminals.length, 0);
    assert.equal(vault.getState().activeProfileId, initialProfile.id);

    // 6. Choosing "Switch IDE to Verify" switches the IDE to the unverified profile cleanly without logout modal
    nextWarnChoice = 'Switch IDE to Verify';
    simulatedDaemonResponse = {
      email: 'verify.gate@example.test',
      planTier: 'FREE',
      groups: [],
      fetchedAt: Date.now(),
      source: 'daemon',
      authStatus: 'unverified',
      authErrorCode: 'VALIDATION_REQUIRED',
      authErrorMessage: 'Verify your account to continue.',
      validationUrl: 'https://accounts.google.com/signin/continue?Email=verify.gate%40example.test'
    };
    await controller.handleSwitch(savedGate.id, 'antigravity', true);
    assert.equal(createdTerminals.length, 0);
    assert.equal(vault.getState().activeProfileId, savedGate.id);

    // 7. User completes QR/phone verification -> daemon returns live quota groups -> auto-heals 'unverified' to 'ok'
    infoMessages.length = 0;
    simulatedDaemonResponse = {
      email: 'verify.gate@example.test',
      planTier: 'FREE',
      groups: [
        {
          displayName: 'Gemini',
          buckets: [{ modelId: 'gemini-3-flash', remainingFraction: 1, resetTime: '5h' }]
        }
      ],
      fetchedAt: Date.now(),
      source: 'daemon',
      authStatus: 'ok'
    };
    quotaService.invalidate();
    await controller.update();
    const healedProfile = vault.listProfiles().find((p) => p.id === savedGate.id);
    assert.equal(healedProfile.authStatus, 'ok');
    assert.equal(healedProfile.validationUrl, undefined);
    assert.equal(
      infoMessages.some((m) => m.includes('Verified & synced Antigravity profile "Gate Renamed"')),
      true
    );
    controller.dispose();
  } finally {
    vscode.window.createTerminal = prevCreateTerm;
    vscode.window.terminals = prevTerminals;
    vscode.window.showWarningMessage = prevWarn;
    vscode.window.showInformationMessage = prevInfo;
    vscode.window.showErrorMessage = prevErr;
    vscode.window.setStatusBarMessage = prevMsg;
    vscode.window.showInputBox = prevInput;
    vscode.commands = prevCommands;
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = prevCodexHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('new Codex account flow: fires detection toaster reliably and keeps Hero dial steady without full-empty-full oscillation', async () => {
  const fs = nodeRequire('fs');
  const os = nodeRequire('os');

  async function loadModule(entry) {
    const res = await esbuild.build({
      entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs',
      external: ['vscode'], write: false, logLevel: 'silent'
    });
    const mod = { exports: {} };
    new Function('require', 'module', 'exports', '__dirname', res.outputFiles[0].text)(
      (n) => (n === 'vscode' ? vscode : nodeRequire(n)), mod, mod.exports, path.resolve('dist')
    );
    return mod.exports;
  }

  const { UIController } = await loadModule('src/ui.ts');
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'charlier-codex-new-acct-'));
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const prevCodexHome = process.env.CODEX_HOME;
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;
  const codexHome = path.join(tmpHome, '.codex');
  process.env.CODEX_HOME = codexHome;

  const prevCreateTerm = vscode.window.createTerminal;
  const prevTerminals = vscode.window.terminals;
  const prevWarn = vscode.window.showWarningMessage;
  const prevInfo = vscode.window.showInformationMessage;
  const prevErr = vscode.window.showErrorMessage;
  const prevMsg = vscode.window.setStatusBarMessage;
  const prevInput = vscode.window.showInputBox;
  const prevCommands = vscode.commands;

  const infoMessages = [];
  const errorMessages = [];
  let nextInfoChoice = undefined;
  let nextInputValue = undefined;

  vscode.window.terminals = [];
  vscode.window.setStatusBarMessage = () => ({ dispose: () => {} });
  vscode.window.showInformationMessage = async (msg) => {
    infoMessages.push(msg);
    return nextInfoChoice;
  };
  vscode.window.showWarningMessage = async () => undefined;
  vscode.window.showErrorMessage = async (msg) => {
    errorMessages.push(msg);
  };
  vscode.window.showInputBox = async () => nextInputValue;
  vscode.commands = { executeCommand: async () => undefined };

  const makeJwt = (payload) => {
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${header}.${body}.sig`;
  };

  try {
    const vaultMod = await loadModule('src/vault.ts');
    const quotaMod = await loadModule('src/quota.ts');
    const codexMod = await loadModule('src/codex.ts');
    const mockKeyring = {
      read: () => null,
      readAsync: async () => null,
      write: () => false,
      writeAsync: async () => false,
      delete: () => true,
      deleteAsync: () => true
    };

    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(
      path.join(codexHome, 'auth.json'),
      JSON.stringify({
        auth_mode: 'chatgpt',
        tokens: {
          account_id: 'acct-main-001',
          access_token: makeJwt({
            email: 'main.codex@example.test',
            'https://api.openai.com/auth': {
              chatgpt_account_id: 'acct-main-001',
              chatgpt_plan_type: 'plus'
            }
          }),
          id_token: makeJwt({
            email: 'main.codex@example.test',
            'https://api.openai.com/auth': {
              chatgpt_account_id: 'acct-main-001',
              chatgpt_plan_type: 'plus'
            }
          }),
          refresh_token: 'rt-main-001'
        }
      })
    );

    const vault = new vaultMod.Vault(mockKeyring);
    const codexVault = new codexMod.CodexVault();
    const quotaService = new quotaMod.QuotaService();
    const codexQuotaService = new codexMod.CodexQuotaService();

    // Save main Codex profile
    const mainCodex = codexVault.saveCurrentAsProfile('Sernine Main', {
      plan: 'PLUS',
      codex5h: '55%',
      codex7d: '91%',
      updatedAt: Date.now()
    });
    assert.equal(mainCodex.email, 'main.codex@example.test');

    // Pollute state.json promptedUnsavedCodexIdentities with both the saved profile AND a future new profile
    // to verify stale entries are pruned/cleared on fresh login transition!
    vault.saveState({
      promptedUnsavedEmails: [],
      promptedUnsavedCodexIdentities: [
        'acct-main-001::main.codex@example.test',
        'acct-new-002::fresh.codex@example.test'
      ]
    });

    quotaService.fetchFromDaemon = async () => null;
    quotaService.probeAllAuthHealth = async () => new Map();
    quotaService.refreshAllInactiveProfiles = async () => {};
    codexQuotaService.probeAllAuthHealth = async () => new Map();

    // Simulate slight async delay (e.g. 25ms) when fetching live wham/usage for the new unsaved Codex account
    codexQuotaService.fetchWhamUsage = async (_accessToken, accountId) => {
      await new Promise((r) => setTimeout(r, 25));
      const isNew = accountId === 'acct-new-002';
      return {
        plan_type: isNew ? 'free' : 'plus',
        rate_limit: {
          primary_window: {
            used_percent: isNew ? 0 : 45,
            reset_after_seconds: 18000
          },
          ...(isNew
            ? {}
            : {
                secondary_window: {
                  used_percent: 9,
                  reset_after_seconds: 345600
                }
              })
        }
      };
    };

    const controller = new UIController(vault, quotaService, codexVault, codexQuotaService);
    const codexFrames = [];
    controller.attachSidebar({
      render: (state) => {
        codexFrames.push(
          JSON.parse(
            JSON.stringify({
              sessionKind: state.codex.sessionKind,
              activeProfileId: state.codex.activeProfileId,
              email: state.codex.liveSession?.email || null,
              codex5h: state.codex.liveMetrics?.codex5h || null,
              codex7d: state.codex.liveMetrics?.codex7d || null,
              plan: state.codex.liveMetrics?.plan || null
            })
          )
        );
      }
    });

    await controller.update(false);
    assert.equal(codexFrames.at(-1).sessionKind, 'saved');
    assert.equal(codexFrames.at(-1).activeProfileId, mainCodex.id);

    // 1. Click "+ Add Codex Account" -> non-blocking heads-up toaster, sessionKind becomes 'none'
    infoMessages.length = 0;
    await controller.handleAddAccount('codex');
    assert.equal(errorMessages.length, 0);
    assert.equal(codexFrames.at(-1).sessionKind, 'none');

    // 2. Simulate user completing login to a brand-new Codex account (`fresh.codex@example.test`)
    fs.writeFileSync(
      path.join(codexHome, 'auth.json'),
      JSON.stringify({
        auth_mode: 'chatgpt',
        tokens: {
          account_id: 'acct-new-002',
          access_token: makeJwt({
            email: 'fresh.codex@example.test',
            'https://api.openai.com/auth': {
              chatgpt_account_id: 'acct-new-002',
              chatgpt_plan_type: 'free'
            }
          }),
          id_token: makeJwt({
            email: 'fresh.codex@example.test',
            'https://api.openai.com/auth': {
              chatgpt_account_id: 'acct-new-002',
              chatgpt_plan_type: 'free'
            }
          }),
          refresh_token: 'rt-new-002'
        }
      })
    );

    codexFrames.length = 0;
    infoMessages.length = 0;

    // Trigger sequence of invalidations and fast/full updates that happen on login + focus waves
    codexQuotaService.invalidateCache();
    await controller.update(true);
    codexQuotaService.invalidateCache();
    await controller.update(false);
    codexQuotaService.invalidateCache();
    await controller.update(true);
    await controller.update(false);

    // Wait a tick for the fire-and-forget toaster promise to push into infoMessages
    await new Promise((r) => setTimeout(r, 40));

    // Verify new Codex account toaster fired!
    assert.equal(
      infoMessages.some((m) =>
        m.includes('New OpenAI Codex account online (fresh.codex@example.test). Save it as a profile in your vault?')
      ),
      true,
      `Expected new Codex account toaster in: ${JSON.stringify(infoMessages)}`
    );

    // Verify ZERO oscillation: every rendered frame for the new unsaved Codex session has codex5h === '100%'!
    assert.ok(codexFrames.length >= 2);
    for (const frame of codexFrames) {
      assert.equal(frame.sessionKind, 'unsaved');
      assert.equal(frame.email, 'fresh.codex@example.test');
      assert.equal(
        frame.codex5h,
        '100%',
        `Expected steady 100% Hero dial without oscillation across frames: ${JSON.stringify(codexFrames)}`
      );
    }

    // 3. Save the new Codex profile -> transitions cleanly to 'saved' and does NOT pollute promptedUnsavedCodexIdentities
    nextInputValue = 'Fresh Free';
    await controller.handleSaveCurrent('codex');
    assert.equal(codexFrames.at(-1).sessionKind, 'saved');
    assert.equal(
      (vault.getState().promptedUnsavedCodexIdentities || []).includes(
        'acct-new-002::fresh.codex@example.test'
      ),
      false
    );

    controller.dispose();
  } finally {
    vscode.window.createTerminal = prevCreateTerm;
    vscode.window.terminals = prevTerminals;
    vscode.window.showWarningMessage = prevWarn;
    vscode.window.showInformationMessage = prevInfo;
    vscode.window.showErrorMessage = prevErr;
    vscode.window.setStatusBarMessage = prevMsg;
    vscode.window.showInputBox = prevInput;
    vscode.commands = prevCommands;
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = prevCodexHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('CredentialWatcher gates state.vscdb idle chatter and UIController reflects CLI claims + theme refreshes without churn', async () => {
  const fs = nodeRequire('fs');
  const os = nodeRequire('os');

  async function loadModule(entry) {
    const res = await esbuild.build({
      entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs',
      external: ['vscode'], write: false, logLevel: 'silent'
    });
    const mod = { exports: {} };
    new Function('require', 'module', 'exports', '__dirname', res.outputFiles[0].text)(
      (n) => (n === 'vscode' ? vscode : nodeRequire(n)), mod, mod.exports, path.resolve('dist')
    );
    return mod.exports;
  }

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'charlier-watcher-vscdb-'));
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const prevAppData = process.env.APPDATA;
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;
  process.env.APPDATA = path.join(tmpHome, 'AppData', 'Roaming');

  const globalStorageDir = path.join(process.env.APPDATA, 'Antigravity', 'User', 'globalStorage');
  fs.mkdirSync(globalStorageDir, { recursive: true });
  fs.writeFileSync(path.join(globalStorageDir, 'state.vscdb-wal'), '0');

  let w = null;
  try {
    const watcherMod = await loadModule('src/watcher.ts');
    let awaitingLogin = false;
    let callbacks = 0;
    w = new watcherMod.CredentialWatcher(() => { callbacks++; }, {
      shouldWatchIdeStorage: () => awaitingLogin
    });

    // Idle state.vscdb-wal writes MUST be ignored (stops idle hover/cockpit flicker!)
    fs.writeFileSync(path.join(globalStorageDir, 'state.vscdb-wal'), '1');
    await new Promise((r) => setTimeout(r, 260));
    assert.equal(callbacks, 0);

    // When awaiting login, state.vscdb-wal fires callback normally
    awaitingLogin = true;
    fs.writeFileSync(path.join(globalStorageDir, 'state.vscdb-wal'), '2');
    await new Promise((r) => setTimeout(r, 320));
    assert.equal(callbacks, 1);
    w.dispose();
    w = null;

    // UIController status bar includes $(terminal) badge for claimed profiles and refreshForThemeChange repaints
    const { UIController } = await loadModule('src/ui.ts');
    const freshTs = Date.now();
    const p1 = { id: 'p1', name: 'Main', email: 'm@t.dev', provider: 'codex', updatedAt: freshTs, cachedQuota: { plan: 'PRO', codex5h: '80%', codex7d: '90%', updatedAt: freshTs } };
    const p2 = { id: 'p2', name: 'Cli2', email: 'c@t.dev', provider: 'codex', updatedAt: freshTs, cachedQuota: { plan: 'PLUS', codex5h: '75%', codex7d: '85%', updatedAt: freshTs } };
    let themePass = 0;
    const controller = new UIController(
      {
        listProfiles: () => [],
        getState: () => ({ activeProfileId: null, activeCodexProfileId: 'p1', selectedProvider: 'codex', lastUpdated: 1 }),
        saveState: () => {},
        setSelectedProvider: () => {},
        setActiveCodexProfileId: () => {},
        getLiveSessionInfoAsync: async () => ({ email: null, hasOAuthCreds: false, tokenExpiryDate: null, isExpired: false })
      },
      {
        getCachedSummary: () => null,
        getQuotaSummary: async () => null,
        refreshAllInactiveProfiles: async () => 0,
        formatResetCompact: () => '',
        buildAccountsHoverTooltip: () => ({ value: 'agy-hover' })
      },
      {
        listProfiles: () => [p1, p2],
        findMatchingProfile: (live) => (live?.email === 'm@t.dev' ? p1 : null),
        getLiveSessionInfo: () => ({ email: 'm@t.dev', accountId: 'acc1', hasOAuthCreds: true, tokenExpiryDate: null, isExpired: false })
      },
      {
        getCachedSummary: () => null,
        getCachedMetric: () => null,
        refreshAllProfiles: async () => 0,
        buildCodexHoverTooltip: () => ({ value: `hover-theme-${++themePass}` })
      }
    );
    const fakeTerm = { name: 'Charlier · Codex (Cli2)' };
    controller.claimedTerminals.set('codex:p2', { terminal: fakeTerm, provider: 'codex', profileId: 'p2', profileName: 'Cli2' });
    const prevTerms = vscode.window.terminals;
    vscode.window.terminals = [fakeTerm];
    try {
      await controller.update(true);
      assert.match(controller.statusBarItem.text, /· \$\(terminal\)$/);
      assert.equal(controller.statusBarItem.tooltip.value, 'hover-theme-1');
      controller.refreshForThemeChange();
      assert.equal(controller.statusBarItem.tooltip.value, 'hover-theme-2');
    } finally {
      vscode.window.terminals = prevTerms;
      controller.dispose();
    }
  } finally {
    w?.dispose();
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile;
    if (prevAppData === undefined) delete process.env.APPDATA; else process.env.APPDATA = prevAppData;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('host-scoped startup primacy, non-sticky auto-switch, stream focus signals, tokenless unverified profile visibility, 0ms QuickPick, and v2 icon font contract', async () => {
  const fs = nodeRequire('fs');
  const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
  assert.equal(pkg.contributes.icons['charlier-codex-prompt'].default.fontPath, './media/charlier-status-v2.woff');
  assert.equal(fs.existsSync('media/charlier-status-v2.woff'), true);
  assert.equal(fs.existsSync('media/charlier-status.woff'), false);

  const prevAppName = vscode.env.appName;
  const prevCreateQuickPick = vscode.window.createQuickPick;
  const prevGetExtension = vscode.extensions.getExtension;
  const loadModule = async (entry) => {
    const res = await esbuild.build({
      entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs',
      external: ['vscode'], write: false, logLevel: 'silent'
    });
    const mod = { exports: {} };
    new Function('require', 'module', 'exports', '__dirname', res.outputFiles[0].text)(
      (n) => (n === 'vscode' ? vscode : nodeRequire(n)), mod, mod.exports, path.resolve('dist')
    );
    return mod.exports;
  };
  const { UIController } = await loadModule('src/ui.ts');
  const { resolveEffectiveAuthStatus } = await loadModule('src/quota-values.ts');

  assert.equal(resolveEffectiveAuthStatus('ok', 'unverified'), 'unverified');
  assert.equal(resolveEffectiveAuthStatus('unverified', 'revoked'), 'revoked');

  const unverifiedTokenless = {
    id: 'agy-unver-1',
    name: 'Verify Me',
    email: 'verify@example.test',
    authStatus: 'unverified',
    validationUrl: 'https://accounts.google.com/signin/continue?Email=verify%40example.test',
    updatedAt: Date.now()
  };

  try {
    // 1. Antigravity IDE stays primary 'antigravity' at startup even if selectedProviderByHost.vscode === 'codex'
    vscode.env.appName = 'Antigravity';
    const hostCalls = [];
    const legacyCalls = [];
    const agyController = new UIController(
      {
        getState: () => ({
          selectedProvider: 'codex',
          selectedProviderByHost: { vscode: 'codex' },
          activeProfileId: unverifiedTokenless.id
        }),
        listProfiles: () => [unverifiedTokenless],
        getLiveSessionInfoAsync: async () => ({ email: null, hasOAuthCreds: false, tokenExpiryDate: null, isExpired: false }),
        updateProfileCachedQuota: () => {},
        setSelectedProvider: (p) => legacyCalls.push(p),
        setSelectedProviderForHost: (h, p) => hostCalls.push([h, p]),
        saveState: () => {}
      },
      {
        getQuotaSummary: async () => null,
        getCachedSummary: () => null,
        buildAccountsHoverTooltip: () => 'hover',
        refreshAllInactiveProfiles: async () => {}
      },
      {
        listProfiles: () => [],
        getLiveSessionInfo: () => ({ email: null, hasOAuthCreds: false }),
        findMatchingProfile: () => null
      },
      { buildCodexHoverTooltip: () => 'codex-hover' }
    );
    assert.equal(agyController.getSelectedProvider(), 'antigravity');

    // Tokenless unverified activeProfile stays visible in Status Bar instead of 'Switch'
    await agyController.update(true);
    assert.match(agyController.statusBarItem.text, /Verify Me/);
    assert.match(agyController.statusBarItem.text, /VERIFY NEEDED/);

    // Non-manual auto-switch does NOT overwrite persisted provider preferences
    await agyController.switchProvider('codex', { manual: false });
    assert.equal(agyController.getSelectedProvider(), 'codex');
    assert.deepEqual(hostCalls, []);
    assert.deepEqual(legacyCalls, []);

    // 'stream' focus signal switches even when extensions aren't loaded in IDE
    await agyController.switchProvider('antigravity', { manual: false });
    vscode.extensions.getExtension = () => undefined;
    agyController.manualProviderPinUntil = 0;
    agyController.handleFocusSignal('codex', 'stream');
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(agyController.getSelectedProvider(), 'codex');

    // QuickPick opens synchronously (0ms) before async quota resolution
    let shownImmediately = false;
    let releaseQuota;
    vscode.window.createQuickPick = () => ({
      items: [],
      title: '',
      placeholder: '',
      matchOnDescription: false,
      matchOnDetail: false,
      onDidTriggerItemButton: () => ({ dispose() {} }),
      onDidAccept: () => ({ dispose() {} }),
      onDidHide: () => ({ dispose() {} }),
      show: () => { shownImmediately = true; },
      hide: () => {},
      dispose: () => {}
    });
    agyController.selectedProvider = 'antigravity';
    agyController.quotaService.getQuotaSummary = () => new Promise((r) => { releaseQuota = r; });
    const qpPromise = agyController.showQuickPickMenu();
    assert.equal(shownImmediately, true, 'Antigravity QuickPick must open synchronously at 0ms');
    releaseQuota?.(null);
    await qpPromise;
    await new Promise((r) => setTimeout(r, 20));
    agyController.dispose();

    // 2. VS Code host honors selectedProviderByHost.vscode === 'codex' and persists manual flips for vscode
    vscode.env.appName = 'Visual Studio Code';
    const vsController = new UIController(
      {
        getState: () => ({ selectedProvider: 'antigravity', selectedProviderByHost: { vscode: 'codex' } }),
        listProfiles: () => [],
        getLiveSessionInfoAsync: async () => ({ email: null, hasOAuthCreds: false, tokenExpiryDate: null, isExpired: false }),
        updateProfileCachedQuota: () => {},
        setSelectedProvider: (p) => legacyCalls.push(p),
        setSelectedProviderForHost: (h, p) => hostCalls.push([h, p]),
        saveState: () => {}
      },
      { getQuotaSummary: async () => null, getCachedSummary: () => null, buildAccountsHoverTooltip: () => 'hover', refreshAllInactiveProfiles: async () => {} },
      { listProfiles: () => [], getLiveSessionInfo: () => ({ email: null, hasOAuthCreds: false }), findMatchingProfile: () => null },
      { buildCodexHoverTooltip: () => 'codex-hover' }
    );
    assert.equal(vsController.getSelectedProvider(), 'codex');
    await vsController.switchProvider('antigravity', { manual: true });
    assert.deepEqual(hostCalls, [['vscode', 'antigravity']]);
    vsController.dispose();

    // Output channel URIs resolve via path while workspace file URIs never trigger provider flips
    const extMod = await loadModule('src/extension.ts');
    assert.equal(extMod.detectProviderFromUri({ scheme: 'output', authority: '', path: 'extension-output-openai.chatgpt-#1-Codex' }), 'codex');
    assert.equal(extMod.detectProviderFromUri({ scheme: 'output', authority: '', path: 'extension-output-google.google-antigravity-#1-Antigravity' }), 'antigravity');
    assert.equal(extMod.detectProviderFromUri({ scheme: 'output', authority: '', path: 'extension-output-Sernine.charlier-#1-Charlier' }), null);
    assert.equal(extMod.detectProviderFromUri({ scheme: 'file', authority: '', path: '/workspace/openai.chatgpt/codex.ts' }), null);
  } finally {
    vscode.env.appName = prevAppName;
    vscode.window.createQuickPick = prevCreateQuickPick;
    vscode.extensions.getExtension = prevGetExtension;
  }
});

test('delete requires making active IDE and CLI CLAIMED profiles inactive first, omits active/claimed QuickPick trash buttons, and guides sole-active users', async () => {
  const fs = nodeRequire('fs');
  const os = nodeRequire('os');
  const prevCreateTerm = vscode.window.createTerminal;
  const prevTerminals = vscode.window.terminals;
  const prevWarn = vscode.window.showWarningMessage;
  const prevInfo = vscode.window.showInformationMessage;
  const prevQuickPick = vscode.window.showQuickPick;
  const prevCreateQp = vscode.window.createQuickPick;
  const prevMsg = vscode.window.setStatusBarMessage;
  const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === 'path') || 'PATH';
  const prevPath = process.env[pathKey];
  const fakeBinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'charlier-del-bin-'));
  for (const name of process.platform === 'win32' ? ['codex.exe', 'agy.exe'] : ['codex', 'agy']) {
    fs.writeFileSync(path.join(fakeBinDir, name), 'echo ok\n', { mode: 0o755 });
  }
  process.env[pathKey] = `${fakeBinDir}${path.delimiter}${prevPath || ''}`;

  const warnings = [];
  const quickPickListCalls = [];
  const createdQuickPicks = [];
  const createdTerminals = [];
  let termShowCalls = 0;
  let nextWarnChoice;
  vscode.window.terminals = createdTerminals;
  vscode.window.createTerminal = (opts) => {
    const t = { name: opts?.name || String(opts), show: () => { termShowCalls++; }, sendText() {} };
    createdTerminals.push(t);
    return t;
  };
  vscode.window.showWarningMessage = async (msg, opts, ...btns) => {
    warnings.push({ msg, opts, btns });
    return typeof nextWarnChoice === 'function' ? nextWarnChoice(msg, btns) : nextWarnChoice;
  };
  vscode.window.showInformationMessage = async () => undefined;
  vscode.window.showQuickPick = async (items) => {
    quickPickListCalls.push(items);
    return undefined;
  };
  vscode.window.createQuickPick = () => {
    const qp = {
      items: [],
      title: '',
      placeholder: '',
      onDidTriggerItemButton: () => ({ dispose() {} }),
      onDidAccept: () => ({ dispose() {} }),
      onDidHide: () => ({ dispose() {} }),
      show() { createdQuickPicks.push(this); },
      hide() {},
      dispose() {}
    };
    return qp;
  };
  vscode.window.setStatusBarMessage = () => ({ dispose() {} });

  try {
    let agyProfiles = [
      { id: 'a1', name: 'Active IDE', email: 'a1@example.test', cachedQuota: { updatedAt: Date.now() } },
      { id: 'a2', name: 'CLI Claimed', email: 'a2@example.test', cachedQuota: { updatedAt: Date.now() } },
      { id: 'a3', name: 'Inactive Standby', email: 'a3@example.test', cachedQuota: { updatedAt: Date.now() } }
    ];
    let codexProfiles = [
      { id: 'c1', name: 'Codex Active', email: 'c1@example.test', accountId: 'acc-1', cachedQuota: { updatedAt: Date.now() } },
      { id: 'c2', name: 'Codex Idle', email: 'c2@example.test', accountId: 'acc-2', cachedQuota: { updatedAt: Date.now() } }
    ];
    let state = { selectedProvider: 'antigravity', activeProfileId: 'a1', activeCodexProfileId: 'c1' };

    const controller = new UIController(
      {
        getState: () => state,
        setSelectedProvider: (p) => { state.selectedProvider = p; },
        setSelectedProviderForHost: () => {},
        setActiveCodexProfileId: (id) => { state.activeCodexProfileId = id; },
        saveState: (p) => { Object.assign(state, p); },
        listProfiles: () => agyProfiles,
        getProfile: (id) => agyProfiles.find((p) => p.id === id) || null,
        getLiveSessionInfoAsync: async () => ({ email: 'a1@example.test', hasOAuthCreds: true, isExpired: false }),
        autoSaveUnsavedActiveSessionAsync: async () => null,
        deleteProfile: (id) => { agyProfiles = agyProfiles.filter((p) => p.id !== id); }
      },
      {
        getCachedSummary: () => null,
        getQuotaSummary: async () => null,
        refreshAllInactiveProfiles: async () => {},
        refreshInactiveProfile: async () => null,
        invalidate: () => {},
        buildAccountsHoverTooltip: () => ''
      },
      {
        listProfiles: () => codexProfiles,
        getLiveSessionInfo: () => ({ email: 'c1@example.test', accountId: 'acc-1', hasOAuthCreds: true }),
        findMatchingProfile: (info) => codexProfiles.find((p) => p.email === info.email) || null,
        autoSaveUnsavedActiveSession: () => null,
        deleteProfile: (id) => { codexProfiles = codexProfiles.filter((p) => p.id !== id); }
      },
      {
        getCachedSummary: () => null,
        getCachedMetric: () => null,
        getActiveQuotaSummary: async () => null,
        invalidateCache: () => {},
        refreshProfileQuota: async () => null,
        buildCodexHoverTooltip: () => ''
      }
    );
    controller.update = async () => {};

    // Claim a2 as CLI terminal (leaving a1 active in IDE)
    await controller.handleSwitch('a2', 'antigravity', true);
    assert.equal(controller.getClaimedProfileIds('antigravity').has('a2'), true);

    // QuickPick omits trash icon on active (a1) and CLI CLAIMED (a2) rows, keeping it only on inactive standby (a3)
    await controller.showQuickPickMenu();
    const qpItems = createdQuickPicks.at(-1).items;
    const itemA1 = qpItems.find((i) => i.profileId === 'a1');
    const itemA2 = qpItems.find((i) => i.profileId === 'a2');
    const itemA3 = qpItems.find((i) => i.profileId === 'a3');
    assert.equal(itemA1.buttons.some((b) => (b.tooltip || '').startsWith('Delete')), false);
    assert.equal(itemA2.buttons.some((b) => (b.tooltip || '').startsWith('Delete')), false);
    assert.equal(itemA3.buttons.some((b) => (b.tooltip || '').startsWith('Delete')), true);

    // Same for Codex QuickPick active row
    await controller.switchProvider('codex');
    await controller.showQuickPickMenu();
    const cItems = createdQuickPicks.at(-1).items;
    assert.equal(cItems.find((i) => i.profileId === 'c1').buttons.some((b) => (b.tooltip || '').startsWith('Delete')), false);
    assert.equal(cItems.find((i) => i.profileId === 'c2').buttons.some((b) => (b.tooltip || '').startsWith('Delete')), true);

    // Direct handleDelete on active IDE a1 is blocked
    warnings.length = 0;
    await controller.handleDelete('a1', 'antigravity');
    assert.equal(agyProfiles.some((p) => p.id === 'a1'), true);
    assert.match(warnings.at(-1).msg, /active in the IDE/i);

    // Direct handleDelete on CLI CLAIMED a2 is blocked with Focus Claimed Terminal
    nextWarnChoice = 'Focus Claimed Terminal';
    const prevShowCalls = termShowCalls;
    await controller.handleDelete('a2', 'antigravity');
    assert.equal(agyProfiles.some((p) => p.id === 'a2'), true);
    assert.equal(termShowCalls, prevShowCalls + 1);
    assert.ok(warnings.at(-1).btns.includes('Focus Claimed Terminal'));

    // Command Palette handleDelete() lists ONLY inactive standby profile a3
    quickPickListCalls.length = 0;
    await controller.handleDelete(undefined, 'antigravity');
    assert.deepEqual(quickPickListCalls[0].map((i) => i.profileId), ['a3']);

    // Close claimed terminal and confirm deleting a2 + a3 works once inactive
    nextWarnChoice = 'Delete Profile';
    controller.handleTerminalClosed(createdTerminals[0]);
    await controller.handleDelete('a2', 'antigravity');
    await controller.handleDelete('a3', 'antigravity');
    assert.deepEqual(agyProfiles.map((p) => p.id), ['a1']);

    // Sole remaining active profile guides user cleanly with + Add Account (Sign Out)
    warnings.length = 0;
    nextWarnChoice = undefined;
    await controller.handleDelete(undefined, 'antigravity');
    assert.equal(agyProfiles.length, 1);
    assert.ok(warnings.at(-1).btns.includes('+ Add Account (Sign Out)'));

    controller.dispose();
  } finally {
    if (prevPath === undefined) {
      delete process.env[pathKey];
    } else {
      process.env[pathKey] = prevPath;
    }
    fs.rmSync(fakeBinDir, { recursive: true, force: true });
    vscode.window.createTerminal = prevCreateTerm;
    vscode.window.terminals = prevTerminals;
    vscode.window.showWarningMessage = prevWarn;
    vscode.window.showInformationMessage = prevInfo;
    vscode.window.showQuickPick = prevQuickPick;
    vscode.window.createQuickPick = prevCreateQp;
    vscode.window.setStatusBarMessage = prevMsg;
  }
});

test('switchProvider paints instantaneously while triggering background telemetry refresh when target deck has no live update yet', async () => {
  const renders = [];
  let codexLiveCalls = 0;
  let agyLiveCalls = 0;
  const agyProf = {
    ...profile,
    id: 'a-live',
    cachedQuota: { plan: 'PRO', gemini: '92%', claudeGpt: '88%', argon: '80%', updatedAt: Date.now() }
  };
  const codexProf = {
    id: 'c-live',
    provider: 'codex',
    name: 'Codex Main',
    email: 'codex@example.test',
    accountId: 'acc-live',
    updatedAt: Date.now()
  };

  const vault = {
    getState: () => ({ selectedProvider: 'antigravity', activeProfileId: 'a-live', activeCodexProfileId: 'c-live' }),
    listProfiles: () => [agyProf],
    getLiveSessionInfoAsync: async () => ({ ...live }),
    updateProfileCachedQuota: () => {},
    setSelectedProviderForHost: () => {},
    setSelectedProvider: () => {},
    saveState: () => {}
  };
  const quota = {
    getQuotaSummary: async () => {
      agyLiveCalls++;
      return { email: live.email, groups: [{ modelLabel: 'Gemini', remainingFraction: 0.92 }], fetchedAt: Date.now() };
    },
    getCachedSummary: () => ({ email: live.email, groups: [{ modelLabel: 'Gemini', remainingFraction: 0.92 }], fetchedAt: Date.now() }),
    parseMetrics: () => agyProf.cachedQuota,
    buildAccountsHoverTooltip: () => 'agy-hover',
    refreshAllInactiveProfiles: async () => {}
  };
  const codexVault = {
    listProfiles: () => [codexProf],
    getLiveSessionInfo: () => ({ email: 'codex@example.test', accountId: 'acc-live', hasOAuthCreds: true, isExpired: false }),
    findMatchingProfile: () => codexProf,
    updateProfileCachedQuota: () => {}
  };
  const codexQuota = {
    getActiveQuotaSummary: async () => {
      codexLiveCalls++;
      return {
        summary: { email: 'codex@example.test', accountId: 'acc-live', fetchedAt: Date.now(), groups: [] },
        metric: { plan: 'PLUS', codex5h: '95%', codex7d: '84%', updatedAt: Date.now() }
      };
    },
    getCachedMetric: () => null,
    refreshAllProfiles: async () => [],
    refreshProfileQuota: async () => null,
    probeAllAuthHealth: async () => false,
    buildCodexHoverTooltip: () => 'codex-hover'
  };

  const controller = new UIController(vault, quota, codexVault, codexQuota);
  controller.attachSidebar({ render: (s) => renders.push(s.selectedProvider) });
  try {
    await controller.update(false);
    assert.equal(agyLiveCalls, 1);

    // Flipping from Antigravity to Codex immediately (<300s!) must still schedule a live Codex refresh
    const t0 = Date.now();
    await controller.switchProvider('codex');
    assert.ok(Date.now() - t0 < 50, 'switchProvider must paint synchronously without blocking');
    assert.equal(renders.at(-1), 'codex');

    await new Promise((r) => setTimeout(r, 180));
    assert.ok(codexLiveCalls >= 1, 'Codex deck flip must trigger live telemetry fetch instead of 5-min stale freeze');
  } finally {
    controller.dispose();
  }
});

test('UIController.handleSwitch routes Antigravity budget-exhausted safely to Extension Host restart without crashing backend', async () => {
  const prevExec = vscode.commands.executeCommand;
  const prevInfo = vscode.window.showInformationMessage;
  const prevErr = vscode.window.showErrorMessage;
  const prevMsg = vscode.window.setStatusBarMessage;
  const prevGetExt = vscode.extensions.getExtension;
  const prevAppName = vscode.env.appName;
  const executedCommands = [];
  const infoPrompts = [];
  const errorMessages = [];

  vscode.env.appName = 'Visual Studio Code';
  vscode.commands.executeCommand = async (id, ...args) => {
    executedCommands.push([id, ...args]);
    return undefined;
  };
  vscode.window.setStatusBarMessage = () => ({ dispose() {} });
  vscode.window.showErrorMessage = async (msg) => {
    errorMessages.push(msg);
    return undefined;
  };
  vscode.window.showInformationMessage = async (msg, ...btns) => {
    infoPrompts.push({ msg, btns });
    return 'Reload Extension Host';
  };
  vscode.extensions.getExtension = (id) =>
    id === 'openai.chatgpt' ? { id, isActive: true } : undefined;

  try {
    let profiles = [
      { id: 'a1', name: 'Main', email: 'a1@example.test', updatedAt: Date.now() },
      { id: 'a2', name: 'Backup', email: 'a2@example.test', updatedAt: Date.now() }
    ];
    let state = { selectedProvider: 'antigravity', activeProfileId: 'a1' };
    const controller = new UIController(
      {
        getState: () => state,
        saveState: (patch) => { state = { ...state, ...patch }; },
        listProfiles: () => profiles,
        getLiveSessionInfoAsync: async () => ({ email: 'a1@example.test', hasOAuthCreds: true, isExpired: false }),
        switchProfile: async (id) => {
          state = { ...state, activeProfileId: id };
          return profiles.find((p) => p.id === id);
        },
        autoSaveUnsavedActiveSessionAsync: async () => null,
        updateProfileCachedQuota: () => {},
        updateProfileAuthHealth: () => {},
        syncActiveCredentialsToProfileAsync: async () => false
      },
      {
        getQuotaSummary: async () => null,
        getCachedSummary: () => null,
        invalidate: () => {},
        respawnActiveDaemon: async () => 'budget-exhausted',
        refreshInactiveProfile: async () => null,
        buildAccountsHoverTooltip: () => 'hover',
        refreshAllInactiveProfiles: async () => {}
      },
      {
        listProfiles: () => [],
        getLiveSessionInfo: () => ({ email: null, hasOAuthCreds: false }),
        findMatchingProfile: () => null
      },
      {
        refreshAllProfiles: async () => [],
        buildCodexHoverTooltip: () => 'codex-hover'
      }
    );

    await controller.handleSwitch('a2', 'antigravity', false);
    assert.deepEqual(errorMessages, []);
    assert.ok(
      infoPrompts.some((p) => /restart limit|process_exit_nonzero/i.test(p.msg)),
      'co-running Codex prompts cleanly when surgical budget is exhausted'
    );
    assert.ok(
      executedCommands.some(([id]) => id === 'workbench.action.restartExtensionHost'),
      'Reload Extension Host executes clean VS Code host restart'
    );

    // Without Codex running and autoRestartExtensionHost enabled, auto-restarts Extension Host with zero prompt
    infoPrompts.length = 0;
    executedCommands.length = 0;
    vscode.extensions.getExtension = () => undefined;
    await controller.handleSwitch('a1', 'antigravity', false);
    assert.deepEqual(errorMessages, []);
    assert.equal(infoPrompts.length, 0);
    assert.ok(
      executedCommands.some(([id]) => id === 'workbench.action.restartExtensionHost')
    );

    controller.dispose();
  } finally {
    vscode.commands.executeCommand = prevExec;
    vscode.window.showInformationMessage = prevInfo;
    vscode.window.showErrorMessage = prevErr;
    vscode.window.setStatusBarMessage = prevMsg;
    vscode.extensions.getExtension = prevGetExt;
    vscode.env.appName = prevAppName;
  }
});

test('UIController hybrid auto-refresh: updates active Hero & CLI CLAIMED on focus/visibility/ticks, pauses unfocused, supports Wayland activity fallback, and guards providerAtStart', async () => {
  let agyHeroPulls = 0;
  let agyClaimedPulls = 0;
  let agyStandbyPulls = 0;
  let codexHeroPulls = 0;
  let codexClaimedPulls = 0;
  let codexStandbyPulls = 0;

  let agyFetchedAt = 0;
  let codexLastFetch = 0;
  const renders = [];

  const agyProfiles = [
    { id: 'a1', name: 'Hero', email: 'a1@example.test', updatedAt: Date.now(), cachedQuota: { plan: 'PRO', gemini: '80%', claudeGpt: '80%', argon: '80%', updatedAt: Date.now() } },
    { id: 'a2', name: 'CliAgy', email: 'a2@example.test', updatedAt: Date.now(), cachedQuota: { plan: 'PRO', gemini: '60%', claudeGpt: '60%', argon: '60%', updatedAt: Date.now() } }
  ];
  const codexProfiles = [
    { id: 'c1', name: 'CodexHero', email: 'c1@example.test', accountId: 'acc-1', updatedAt: Date.now(), cachedQuota: { plan: 'PRO', codex5h: '90%', codex7d: '85%', updatedAt: Date.now() } },
    { id: 'c2', name: 'CliCodex', email: 'c2@example.test', accountId: 'acc-2', updatedAt: Date.now(), cachedQuota: { plan: 'PLUS', codex5h: '50%', codex7d: '50%', updatedAt: Date.now() } }
  ];

  const controller = new UIController(
    {
      getState: () => ({ selectedProvider: 'antigravity', activeProfileId: 'a1', activeCodexProfileId: 'c1' }),
      saveState: () => {},
      setSelectedProvider: () => {},
      setSelectedProviderForHost: () => {},
      setActiveCodexProfileId: () => {},
      listProfiles: () => agyProfiles,
      getLiveSessionInfoAsync: async () => ({ email: 'a1@example.test', hasOAuthCreds: true, isExpired: false }),
      updateProfileCachedQuota: () => {},
      updateProfileAuthHealth: () => {}
    },
    {
      getCachedSummary: () => (agyFetchedAt ? { email: 'a1@example.test', planTier: 'PRO', groups: [], fetchedAt: agyFetchedAt } : null),
      getQuotaSummary: async () => {
        agyHeroPulls++;
        agyFetchedAt = Date.now();
        return {
          email: 'a1@example.test',
          planTier: 'PRO',
          groups: [{ displayName: 'Gemini', buckets: [{ remainingFraction: 0.7 }] }],
          fetchedAt: agyFetchedAt
        };
      },
      parseMetrics: () => ({ plan: 'PRO', gemini: '70%', claudeGpt: '70%', argon: '70%', updatedAt: Date.now() }),
      refreshProfileIds: async (_profs, ids) => {
        agyClaimedPulls += ids.size;
        return ids.size;
      },
      refreshAllInactiveProfiles: async () => { agyStandbyPulls++; },
      buildAccountsHoverTooltip: () => 'agy-hover'
    },
    {
      listProfiles: () => codexProfiles,
      getLiveSessionInfo: () => ({ email: 'c1@example.test', accountId: 'acc-1', hasOAuthCreds: true, authMode: 'chatgpt' }),
      findMatchingProfile: () => codexProfiles[0]
    },
    {
      getCachedSummary: () => null,
      getCachedMetric: () => codexProfiles[0].cachedQuota,
      getLastFetchTime: () => codexLastFetch,
      getActiveQuotaSummary: async () => {
        codexHeroPulls++;
        codexLastFetch = Date.now();
        return { summary: { email: 'c1@example.test', accountId: 'acc-1' }, metric: codexProfiles[0].cachedQuota };
      },
      refreshProfileIds: async (ids) => {
        codexClaimedPulls += ids.size;
        return ids.size;
      },
      refreshAllProfiles: async () => { codexStandbyPulls++; return 1; },
      buildCodexHoverTooltip: () => 'codex-hover'
    }
  );
  controller.attachSidebar({
    render: (st) => renders.push(st.selectedProvider)
  });

  try {
    await controller.update(false);
    const baselineAgy = agyHeroPulls;

    // Claim one standby profile on each provider
    const fakeTermA = { name: 'Charlier · Antigravity' };
    const fakeTermC = { name: 'Charlier · Codex' };
    controller.claimedTerminals.set('antigravity:a2', { terminal: fakeTermA, provider: 'antigravity', profileId: 'a2', profileName: 'CliAgy' });
    controller.claimedTerminals.set('codex:c2', { terminal: fakeTermC, provider: 'codex', profileId: 'c2', profileName: 'CliCodex' });

    // Unfocused window pauses ambient auto-refresh tick
    controller.handleWindowFocusChanged(false);
    agyFetchedAt = Date.now() - 120_000;
    await controller.runAutoRefreshTick();
    assert.equal(agyHeroPulls, baselineAgy, 'unfocused ambient tick must pause cleanly');

    // Wayland/macOS interaction fallback: user activity after blur resumes ambient tick
    controller.lastBlurAt = Date.now() - 500;
    controller.noteUserActivity();
    await controller.runAutoRefreshTick();
    assert.equal(agyHeroPulls, baselineAgy + 1, 'active Hero must refresh on focused/active tick');
    assert.equal(agyClaimedPulls, 1, 'CLI CLAIMED Antigravity profile must refresh on active tick');
    assert.equal(codexClaimedPulls, 1, 'CLI CLAIMED Codex profile must refresh on active tick');
    assert.equal(agyStandbyPulls, 0, 'unclaimed standbys must wait for 5m standby tier');

    // Cockpit reopen catch-up refreshes stale active Hero immediately
    agyFetchedAt = Date.now() - 30_000;
    controller.handleCockpitVisibilityChanged(true);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(agyHeroPulls, baselineAgy + 2, 'reopening Cockpit must refresh stale Hero');

    // Focus regain catch-up refreshes stale active Codex Hero when on Codex deck
    await controller.switchProvider('codex');
    codexLastFetch = Date.now() - 30_000;
    const baselineCodex = codexHeroPulls;
    controller.handleWindowFocusChanged(true);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(codexHeroPulls, baselineCodex + 1, 'window focus regain must catch up stale active Codex Hero');

    // Force standby tick refreshes unclaimed standby vaults cleanly
    await controller.runAutoRefreshTick({ forceStandby: true });
    assert.equal(agyStandbyPulls, 1);
    assert.equal(codexStandbyPulls, 1);

    // rateLimits/updated push triggers fast repaint with zero extra wham/usage calls
    const beforePush = codexHeroPulls;
    const beforeRenders = renders.length;
    controller.handleProviderActivity('codex', 'rateLimits/updated');
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(codexHeroPulls, beforePush);
    assert.ok(renders.length > beforeRenders);
  } finally {
    controller.dispose();
  }
});

test('UIController.handleSwitch prefers zero-kill hydrateActiveDaemonInPlace on Antigravity and runs hotSwapCodexAppServer before refreshProfileQuota on Codex', async () => {
  const order = [];
  let respawnCalls = 0;
  let hydrateResult = 'hydrated';

  const agyProfiles = [
    { id: 'a1', name: 'Hero', email: 'a1@charlier.dev', authStatus: 'ok', updatedAt: Date.now(), cachedQuota: { plan: 'PRO', gemini: '80%', claudeGpt: '80%', argon: '--', updatedAt: Date.now() } },
    { id: 'a2', name: 'Target', email: 'a2@charlier.dev', authStatus: 'ok', updatedAt: Date.now() - 100, cachedQuota: { plan: 'PRO', gemini: '95%', claudeGpt: '90%', argon: '--', updatedAt: Date.now() } },
    { id: 'a3', name: 'FreeTier', email: 'a3@charlier.dev', authStatus: 'ok', updatedAt: Date.now() - 200, cachedQuota: { plan: 'FREE', gemini: '100%', claudeGpt: '--', argon: '--', updatedAt: Date.now() } }
  ];
  const codexProfiles = [
    { id: 'c1', name: 'Codex1', email: 'c1@charlier.dev', authMode: 'chatgpt', authStatus: 'ok', updatedAt: Date.now(), cachedQuota: { plan: 'PLUS', codex5h: '80%', codex7d: '80%', argon: '--', updatedAt: Date.now() } },
    { id: 'c2', name: 'Codex2', email: 'c2@charlier.dev', authMode: 'chatgpt', authStatus: 'ok', updatedAt: Date.now() - 100, cachedQuota: { plan: 'PLUS', codex5h: '90%', codex7d: '90%', argon: '--', updatedAt: Date.now() } },
    { id: 'c3', name: 'CodexFree', email: 'c3@charlier.dev', authMode: 'chatgpt', authStatus: 'ok', updatedAt: Date.now() - 200, cachedQuota: { plan: 'FREE', codex5h: '100%', codex7d: '--', argon: '--', updatedAt: Date.now() } }
  ];
  const hydrateOptsLog = [];
  const codexSwapOptsLog = [];
  let activeAgyId = 'a1';
  let activeCodexId = 'c1';

  const controller = new UIController(
    {
      getState: () => ({ selectedProvider: 'antigravity', activeProfileId: activeAgyId, activeCodexProfileId: 'c1' }),
      listProfiles: () => agyProfiles,
      getLiveSessionInfoAsync: async () => ({ email: 'a1@charlier.dev', hasOAuthCreds: true }),
      autoSaveUnsavedActiveSessionAsync: async () => null,
      switchProfile: async (id) => {
        activeAgyId = id;
        return agyProfiles.find((p) => p.id === id);
      },
      updateProfileCachedQuota: () => {},
      setActiveCodexProfileId: () => {}
    },
    {
      getCachedSummary: () => null,
      invalidate: () => {},
      hydrateActiveDaemonInPlace: async (_email, cb, opts) => {
        order.push('agy:hydrate');
        hydrateOptsLog.push(opts);
        if (hydrateResult === 'hydrated') cb?.();
        return hydrateResult;
      },
      respawnActiveDaemon: async () => {
        respawnCalls++;
        order.push('agy:respawn');
        return 'respawned';
      },
      refreshInactiveProfile: async () => null,
      getQuotaSummary: async () => null,
      parseMetrics: () => ({ plan: 'PRO', gemini: '95%', claudeGpt: '90%', argon: '--', updatedAt: Date.now() }),
      buildAccountsHoverTooltip: () => 'hover'
    },
    {
      listProfiles: () => codexProfiles,
      getLiveSessionInfo: () => {
        const cur = codexProfiles.find((p) => p.id === activeCodexId) || codexProfiles[0];
        return { email: cur.email, hasOAuthCreds: true, planTier: cur.cachedQuota?.plan };
      },
      findMatchingProfile: () => codexProfiles.find((p) => p.id === activeCodexId) || codexProfiles[0],
      autoSaveUnsavedActiveSession: () => null,
      updateProfileCachedQuota: () => {},
      switchProfile: async (id) => {
        activeCodexId = id;
        return codexProfiles.find((p) => p.id === id);
      }
    },
    {
      getCachedMetric: () => (codexProfiles.find((p) => p.id === activeCodexId) || codexProfiles[0]).cachedQuota,
      primeActiveAccountKey: () => {},
      invalidateCache: () => {},
      hotSwapCodexAppServer: async (_mode, opts) => {
        order.push('codex:hotswap');
        codexSwapOptsLog.push(opts);
        return 'swapped';
      },
      refreshProfileQuota: async (id) => {
        order.push(`codex:refresh:${id}`);
        return null;
      },
      buildCodexHoverTooltip: () => 'codex-hover'
    }
  );
  controller.update = async () => {};
  const liveCutPings = [];
  controller.attachSidebar({
    render() {},
    notifyLiveCut(provider, label, detail, durationMs) {
      liveCutPings.push({ provider, label, detail, durationMs });
    }
  });
  const prevWithProgress = vscode.window.withProgress;
  const progressCalls = [];
  vscode.window.withProgress = (opts, task) => {
    const entry = { opts, resolved: false };
    progressCalls.push(entry);
    return Promise.resolve(task({ report() {} }, {})).then(() => {
      entry.resolved = true;
    });
  };

  try {
    await controller.handleSwitch('a2', 'antigravity', false);
    assert.equal(respawnCalls, 0, 'successful in-place HasAuthToken hydration must NOT kill/respawn agy');
    assert.equal(hydrateOptsLog[0]?.reconnect, false, 'PRO -> PRO Smart Ghost Cut must skip antigravity.reconnect');
    assert.equal(typeof hydrateOptsLog[0]?.onMismatch, 'function', 'must wire background onMismatch fallback');
    assert.equal(liveCutPings.length, 1);
    assert.equal(liveCutPings[0].provider, 'antigravity');
    assert.equal(liveCutPings[0].label, 'LIVE CUT');
    assert.equal(progressCalls.length, 1);
    assert.match(progressCalls[0].opts.title, /Live cut Antigravity to "Target" \(zero-kill live swap\)/);
    assert.equal(progressCalls[0].opts.cancellable, false);

    // Cross-tier PRO -> FREE jump must request antigravity.reconnect to refresh model list
    await controller.handleSwitch('a3', 'antigravity', false);
    assert.equal(respawnCalls, 0);
    assert.equal(hydrateOptsLog[1]?.reconnect, true, 'PRO -> FREE jump in smart mode must request antigravity.reconnect');
    // Stale onMismatch from previous switch ('a2') must be ignored now that 'a3' is active!
    hydrateOptsLog[0].onMismatch();
    await Promise.resolve();
    assert.equal(respawnCalls, 0, 'stale onMismatch from superseded profile must NOT trigger respawn');
    assert.equal(progressCalls[0].resolved, true, 'subsequent switch must immediately dismiss prior Live Cut toast');
    assert.match(progressCalls[1].opts.title, /Live cut Antigravity to "FreeTier" \(tier & models synced\)/);

    // Active profile background onMismatch must cleanly trigger surgical respawnActiveDaemon + RECONNECTED cue
    hydrateOptsLog[1].onMismatch();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(respawnCalls, 1, 'active-profile background onMismatch must fall back to surgical respawnActiveDaemon');
    assert.equal(liveCutPings[2].label, 'RECONNECTED');

    hydrateResult = 'needs-respawn';
    await controller.handleSwitch('a2', 'antigravity', false);
    assert.equal(respawnCalls, 2, 'needs-respawn must fall back cleanly to surgical respawnActiveDaemon');
    await Promise.resolve();
    assert.equal(progressCalls[2].resolved, true);
    assert.equal(liveCutPings[3].label, 'RECONNECTED');
    assert.match(progressCalls[3].opts.title, /Reconnected Antigravity to "Target"/);

    order.length = 0;
    await controller.handleSwitch('c2', 'codex', false);
    assert.equal(order[0], 'codex:hotswap', 'hotSwapCodexAppServer must finish BEFORE refreshProfileQuota to prevent RTR races');
    assert.ok(order.includes('codex:refresh:c2'));
    assert.equal(codexSwapOptsLog[0]?.continueActiveChats, true, 'PLUS -> PLUS switch in smart mode enables Phase-Smart regular-chat continuation for working/tool turns');
    assert.equal(codexSwapOptsLog[0]?.skipStreamingProseChats, true, 'PLUS -> PLUS switch in smart mode skips mid-sentence streaming prose to prevent duplicate replies');
    assert.equal(codexSwapOptsLog[0]?.remountUi, false, 'PLUS -> PLUS switch in smart mode must run zero-remount Codex Ghost Cut');
    await Promise.resolve();
    assert.equal(progressCalls[3].resolved, true, 'Codex switch must dismiss prior Antigravity toast cleanly');
    assert.equal(liveCutPings[4].provider, 'codex');
    assert.equal(liveCutPings[4].label, 'LIVE CUT');
    assert.match(progressCalls[4].opts.title, /Live cut Codex to "Codex2" \(ghost swap · chats & Goals live\)/);

    // Paid -> Free Codex downgrade in smart mode must pause regular mid-turn chats and remount tier caches cleanly
    await controller.handleSwitch('c3', 'codex', false);
    assert.equal(codexSwapOptsLog[1]?.continueActiveChats, false, 'PLUS -> FREE downgrade in smart mode must pause regular mid-turn chats');
    assert.equal(codexSwapOptsLog[1]?.remountUi, true, 'PLUS -> FREE downgrade in smart mode must remount Codex UI caches');
    await Promise.resolve();
    assert.equal(progressCalls[4].resolved, true);
    assert.match(progressCalls[5].opts.title, /Live cut Codex to "CodexFree" \(tier synced · Goals live, chats paused\)/);
  } finally {
    controller.dispose();
    await Promise.resolve();
    assert.equal(progressCalls[5]?.resolved, true, 'dispose() must resolve any active Live Cut progress notification');
    vscode.window.withProgress = prevWithProgress;
  }
});

test('showQuotaDetails & showCodexQuotaDetails open synchronously at 0ms from cache, live-update in place, honor refreshQuota providerOverride, and skip idle hover repaints', async () => {
  const createdQps = [];
  const prevCreateQuickPick = vscode.window.createQuickPick;
  const prevSetStatusBarMessage = vscode.window.setStatusBarMessage;
  vscode.window.setStatusBarMessage = () => ({ dispose() {} });
  vscode.window.createQuickPick = () => {
    const acceptCbs = [];
    const hideCbs = [];
    const qp = {
      title: '',
      placeholder: '',
      items: [],
      selectedItems: [],
      busy: false,
      shownAt: 0,
      hidden: false,
      disposed: false,
      show() {
        qp.shownAt = Date.now();
      },
      hide() {
        qp.hidden = true;
        for (const cb of hideCbs) cb();
      },
      dispose() {
        qp.disposed = true;
      },
      onDidAccept(cb) {
        acceptCbs.push(cb);
        return { dispose() {} };
      },
      onDidHide(cb) {
        hideCbs.push(cb);
        return { dispose() {} };
      },
      onDidTriggerItemButton() {
        return { dispose() {} };
      }
    };
    createdQps.push(qp);
    return qp;
  };

  let agyDaemonCalls = 0;
  let agyDaemonDone = false;
  let agyInactiveCalls = 0;
  let agyInactiveDone = false;
  let codexAllCalls = 0;
  let codexProfileCalls = 0;
  let codexProfileDone = false;
  let scheduleUpdateCalls = 0;

  const agyProfiles = [
    {
      id: 'a-active',
      name: 'ActivePro',
      email: 'active@charlier.dev',
      updatedAt: Date.now(),
      cachedQuota: {
        plan: 'PRO',
        gemini: '80%',
        gemini5h: '80%',
        gemini7d: '90%',
        claudeGpt: '70%',
        claude5h: '70%',
        claude7d: '85%',
        argon: '--',
        updatedAt: Date.now() - 120_000
      }
    },
    {
      id: 'a-standby',
      name: 'StandbyPro',
      email: 'standby@charlier.dev',
      updatedAt: Date.now() - 1000,
      cachedQuota: {
        plan: 'PRO',
        gemini: '65%',
        gemini5h: '65%',
        gemini7d: '80%',
        claudeGpt: '60%',
        claude5h: '60%',
        claude7d: '75%',
        argon: '--',
        updatedAt: Date.now() - 120_000
      }
    }
  ];
  const codexProfiles = [
    {
      id: 'c-standby',
      name: 'CodexStandby',
      email: 'codex@charlier.dev',
      authMode: 'chatgpt',
      updatedAt: Date.now(),
      cachedQuota: {
        plan: 'PLUS',
        gemini: '55%',
        claudeGpt: '88%',
        argon: '--',
        codex5h: '55%',
        codex7d: '88%',
        codexResetCredits: 2,
        updatedAt: Date.now() - 120_000
      }
    }
  ];

  const controller = new UIController(
    {
      getState: () => ({ selectedProvider: 'antigravity', activeProfileId: 'a-active', activeCodexProfileId: null }),
      listProfiles: () => agyProfiles,
      getLiveSessionInfo: () => ({ email: 'active@charlier.dev', hasOAuthCreds: true }),
      getLiveSessionInfoAsync: async () => ({ email: 'active@charlier.dev', hasOAuthCreds: true }),
      updateProfileCachedQuota: () => {}
    },
    {
      getCachedSummary: () => ({
        email: 'active@charlier.dev',
        planTier: 'PRO',
        fetchedAt: Date.now() - 60_000,
        groups: [
          { displayName: 'Gemini Models', buckets: [{ window: '5h', remainingFraction: 0.8 }] },
          { displayName: 'Claude and GPT models', buckets: [{ window: '5h', remainingFraction: 0.7 }] }
        ]
      }),
      getQuotaSummary: async () => {
        agyDaemonCalls++;
        agyDaemonDone = false;
        await new Promise((r) => setTimeout(r, 120));
        agyDaemonDone = true;
        return {
          email: 'active@charlier.dev',
          planTier: 'PRO',
          fetchedAt: Date.now(),
          groups: [
            { displayName: 'Gemini Models', buckets: [{ window: '5h', remainingFraction: 0.92 }] },
            { displayName: 'Claude and GPT models', buckets: [{ window: '5h', remainingFraction: 0.84 }] }
          ]
        };
      },
      refreshInactiveProfile: async () => {
        agyInactiveCalls++;
        agyInactiveDone = false;
        await new Promise((r) => setTimeout(r, 120));
        agyInactiveDone = true;
        return {
          plan: 'PRO',
          gemini: '99%',
          gemini5h: '99%',
          gemini7d: '99%',
          claudeGpt: '95%',
          claude5h: '95%',
          claude7d: '95%',
          argon: '--',
          updatedAt: Date.now()
        };
      },
      refreshAllInactiveProfiles: async () => {
        agyInactiveCalls++;
      },
      invalidate: () => {},
      formatTimeAgo: () => '1m ago',
      formatResetCompact: () => '2h',
      renderLinenMeter: () => '▓▓▓▓▓▓░░',
      parseMetrics: () => ({ plan: 'PRO', gemini: '92%', claudeGpt: '84%', argon: '--', updatedAt: Date.now() }),
      buildAccountsHoverTooltip: () => 'hover'
    },
    {
      listProfiles: () => codexProfiles,
      getLiveSessionInfo: () => ({ email: null, accountId: null, hasOAuthCreds: false }),
      findMatchingProfile: () => null
    },
    {
      getCachedMetric: () => null,
      invalidateCache: () => {},
      refreshProfileQuota: async () => {
        codexProfileCalls++;
        codexProfileDone = false;
        await new Promise((r) => setTimeout(r, 120));
        codexProfileDone = true;
        return {
          plan: 'PLUS',
          gemini: '77%',
          claudeGpt: '91%',
          argon: '--',
          codex5h: '77%',
          codex7d: '91%',
          codexResetCredits: 3,
          updatedAt: Date.now()
        };
      },
      refreshAllProfiles: async () => {
        codexAllCalls++;
        return 1;
      },
      buildCodexHoverTooltip: () => 'codex-hover'
    }
  );
  controller.update = async () => {};
  const origSchedule = controller.scheduleUpdate.bind(controller);
  controller.scheduleUpdate = (...args) => {
    scheduleUpdateCalls++;
    return origSchedule(...args);
  };

  try {
    // 1. Active Antigravity details opens at 0ms before 120ms daemon refresh finishes, then live-updates
    await controller.showQuotaDetails('a-active', 'antigravity');
    const agyActiveQp = createdQps[createdQps.length - 1];
    assert.ok(agyActiveQp.shownAt > 0, 'Active Antigravity Quota Details must call qp.show()');
    assert.equal(agyDaemonDone, false, 'Active Antigravity Quota Details must open synchronously before daemon RPC resolves');
    assert.ok(agyActiveQp.items.some((i) => i.label.includes('80%')), 'Cached 80% Gemini must display immediately');
    assert.equal(agyActiveQp.busy, true, 'Stale active details should refresh quietly in background');
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(agyDaemonDone, true);
    assert.equal(agyActiveQp.busy, false);
    assert.ok(agyActiveQp.items.some((i) => i.label.includes('92%')), 'Background daemon refresh must update QuickPick items in place');
    agyActiveQp.hide();

    // 2. Inactive Antigravity details opens at 0ms before 120ms Cloud Code HTTPS finishes
    await controller.showQuotaDetails('a-standby', 'antigravity');
    const agyStandbyQp = createdQps[createdQps.length - 1];
    assert.ok(agyStandbyQp.shownAt > 0, 'Inactive Antigravity Quota Details must call qp.show()');
    assert.equal(agyInactiveDone, false, 'Inactive Antigravity Quota Details must open synchronously before Cloud Code HTTPS resolves');
    assert.ok(agyStandbyQp.items.some((i) => i.label.includes('65%')), 'Cached 65% standby snapshot must display immediately');
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(agyInactiveDone, true);
    assert.ok(agyStandbyQp.items.some((i) => i.label.includes('99%')), 'Refreshed 99% standby usage must patch QuickPick in place');
    agyStandbyQp.hide();

    // 3. Codex saved details opens at 0ms before 120ms wham/usage finishes
    await controller.showQuotaDetails('c-standby', 'codex');
    const codexQp = createdQps[createdQps.length - 1];
    assert.ok(codexQp.shownAt > 0, 'Codex Quota Details must call qp.show()');
    assert.equal(codexProfileDone, false, 'Codex Quota Details must open synchronously before wham/usage resolves');
    assert.ok(codexQp.items.some((i) => i.label.includes('55%')), 'Cached 55% Codex 5h pool must display immediately');
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(codexProfileDone, true);
    assert.ok(codexQp.items.some((i) => i.label.includes('77%')), 'Fresh 77% Codex usage must patch QuickPick in place');
    assert.equal(codexProfileCalls, 1);
    codexQp.hide();

    // 4. refreshQuota honors providerOverride without refreshing the other provider
    const prevCodexAll = codexAllCalls;
    const prevAgyDaemon = agyDaemonCalls;
    await controller.refreshQuota('antigravity');
    assert.equal(agyDaemonCalls, prevAgyDaemon + 1);
    assert.equal(codexAllCalls, prevCodexAll, 'refreshQuota("antigravity") must NOT refresh Codex vault');
    await controller.refreshQuota('codex');
    assert.equal(codexAllCalls, prevCodexAll + 1);
    assert.equal(agyDaemonCalls, prevAgyDaemon + 1, 'refreshQuota("codex") must NOT hit Antigravity daemon');

    // 5. Idle runAutoRefreshTick with zero due tasks must NOT trigger hover-flickering scheduleUpdate
    controller.sidebarVisible = true;
    controller.windowFocused = true;
    controller.lastStandbyAutoRefreshAt = Date.now();
    controller.quotaService.getCachedSummary = () => ({ fetchedAt: Date.now(), groups: [] });
    const beforeIdleSchedule = scheduleUpdateCalls;
    await controller.runAutoRefreshTick();
    assert.equal(scheduleUpdateCalls, beforeIdleSchedule, 'idle tick with no refreshed tasks must not schedule hover-churning repaint');
  } finally {
    vscode.window.createQuickPick = prevCreateQuickPick;
    vscode.window.setStatusBarMessage = prevSetStatusBarMessage;
    controller.dispose();
  }
});

test('UIController.handleSwitch auto-escapes Antigravity VERIFY NEEDED, RE-AUTH, and signed-out login screens (even in ghost mode) without affecting healthy Ghost Cuts', async () => {
  const agyProfiles = [
    { id: 'healthy-a', name: 'Sernine', email: 'sernine@charlier.dev', authStatus: 'ok', cachedQuota: { plan: 'PRO' } },
    { id: 'healthy-b', name: 'Hortense', email: 'hortense@charlier.dev', authStatus: 'ok', cachedQuota: { plan: 'PRO' } },
    { id: 'verify-p', name: 'Renine', email: 'renine@charlier.dev', authStatus: 'unverified', cachedQuota: { plan: 'PRO' } },
    { id: 'revoked-p', name: 'Victoire', email: 'victoire@charlier.dev', authStatus: 'revoked', authErrorCode: 'invalid_grant', cachedQuota: { plan: 'PRO' } }
  ];
  let activeAgyId = 'healthy-a';
  let liveInfo = { email: 'sernine@charlier.dev', hasOAuthCreds: true };
  let switchMode = 'smart';
  const hydrateOptsLog = [];
  const progressTitles = [];

  const prevGetConfig = vscode.workspace.getConfiguration;
  const prevWithProgress = vscode.window.withProgress;
  const prevShowWarning = vscode.window.showWarningMessage;
  const prevSetStatusBar = vscode.window.setStatusBarMessage;
  vscode.window.setStatusBarMessage = () => {};
  vscode.workspace.getConfiguration = (section) => {
    const base = prevGetConfig(section);
    return {
      ...base,
      get(key, def) {
        if (key === 'antigravitySwitchMode') return switchMode;
        if (key === 'antigravitySurgicalReload') return true;
        return base.get ? base.get(key, def) : def;
      }
    };
  };
  vscode.window.withProgress = (opts, task) => {
    progressTitles.push(opts.title);
    return Promise.resolve(task({ report() {} }, {}));
  };
  vscode.window.showWarningMessage = async () => 'Switch Only (Manual Login)';

  const controller = new UIController(
    {
      getState: () => ({ selectedProvider: 'antigravity', activeProfileId: activeAgyId, activeCodexProfileId: null }),
      listProfiles: () => agyProfiles,
      getLiveSessionInfo: () => liveInfo,
      getLiveSessionInfoAsync: async () => liveInfo,
      getProfileRefreshToken: () => 'rt-present',
      autoSaveUnsavedActiveSessionAsync: async () => null,
      prepareNewLoginAsync: async () => {
        activeAgyId = null;
        liveInfo = { email: null, hasOAuthCreds: false };
        return { backedUpProfile: agyProfiles[0], wasExisting: true };
      },
      switchProfile: async (id) => {
        activeAgyId = id;
        const p = agyProfiles.find((x) => x.id === id);
        liveInfo = { email: p.email, hasOAuthCreds: true, authStatus: p.authStatus };
        return p;
      },
      saveState: (next) => {
        if (next && 'activeProfileId' in next) activeAgyId = next.activeProfileId;
      },
      updateProfileCachedQuota: () => {},
      invalidateLiveSessionCache: () => {}
    },
    {
      getCachedSummary: () => null,
      invalidate: () => {},
      markLoggingOut: () => {},
      hydrateActiveDaemonInPlace: async (_email, _cb, opts) => {
        hydrateOptsLog.push(opts);
        return 'hydrated';
      },
      respawnActiveDaemon: async () => 'respawned',
      refreshInactiveProfile: async () => null,
      getQuotaSummary: async () => null,
      parseMetrics: () => ({ plan: 'PRO', gemini: '95%', claudeGpt: '90%', argon: '--', updatedAt: Date.now() }),
      buildAccountsHoverTooltip: () => 'hover'
    },
    { listProfiles: () => [], getLiveSessionInfo: () => ({ isAuthenticated: false }), findMatchingProfile: () => null },
    { getCachedMetric: () => null, buildCodexHoverTooltip: () => 'codex-hover' }
  );
  controller.update = async () => {};

  try {
    // 1. Switch into VERIFY NEEDED -> reconnects, sets auth-gate flag, starts awaitingLoginWatch
    await controller.handleSwitch('verify-p', 'antigravity', false);
    assert.equal(hydrateOptsLog[0]?.reconnect, true, 'entering VERIFY NEEDED must fire antigravity.reconnect');
    assert.equal(controller.antigravityPanelOnAuthGate, true);
    assert.equal(controller.isAwaitingNewLogin(), true);

    // 2. Skip verification and switch to healthy PRO even in explicit "ghost" mode -> auto-escapes login screen & stops stale login watch
    switchMode = 'ghost';
    await controller.handleSwitch('healthy-b', 'antigravity', false);
    assert.equal(hydrateOptsLog[1]?.reconnect, true, 'leaving VERIFY NEEDED must fire antigravity.reconnect even in ghost mode');
    assert.equal(controller.antigravityPanelOnAuthGate, false, 'escaping onto a healthy profile must clear auth-gate flag');
    assert.equal(controller.isAwaitingNewLogin(), false, 'switching cleanly onto a healthy profile must stop stale awaitingLoginWatch');
    assert.match(progressTitles[progressTitles.length - 1], /\(session reconnected\)/);

    // 3. Subsequent healthy PRO -> PRO switch immediately returns to pure zero-reload Ghost Cut
    switchMode = 'smart';
    await controller.handleSwitch('healthy-a', 'antigravity', false);
    assert.equal(hydrateOptsLog[2]?.reconnect, false, 'next healthy PRO -> PRO swap must return to pure zero-reload Ghost Cut');
    assert.match(progressTitles[progressTitles.length - 1], /\(zero-kill live swap\)/);

    // 4. Click + Add Account (signOut -> login screen), then bail out back to healthy-b -> auto-escapes login screen
    await controller.handleAddAccount('antigravity');
    assert.equal(controller.antigravityPanelOnAuthGate, true);
    assert.equal(controller.isAwaitingNewLogin(), true);
    await controller.handleSwitch('healthy-b', 'antigravity', false);
    assert.equal(hydrateOptsLog[3]?.reconnect, true, 'bailing out of + Add Account back to a saved healthy profile must reconnect');
    assert.equal(controller.antigravityPanelOnAuthGate, false);
    assert.equal(controller.isAwaitingNewLogin(), false);
    assert.match(progressTitles[progressTitles.length - 1], /\(session reconnected\)/);

    // 5. Enter RE-AUTH via Switch Only -> reconnects & sets auth-gate flag; leaving RE-AUTH back to healthy-a -> reconnects & clears pendingReauthTarget
    await controller.handleSwitch('revoked-p', 'antigravity', false);
    assert.equal(hydrateOptsLog[4]?.reconnect, true, 'entering RE-AUTH via Switch Only must reconnect to show login gate');
    assert.equal(controller.antigravityPanelOnAuthGate, true);
    assert.equal(controller.pendingReauthTarget?.profileId, 'revoked-p');
    await controller.handleSwitch('healthy-a', 'antigravity', false);
    assert.equal(hydrateOptsLog[5]?.reconnect, true, 'leaving RE-AUTH back to healthy profile must reconnect');
    assert.equal(controller.antigravityPanelOnAuthGate, false);
    assert.equal(controller.pendingReauthTarget, null, 'leaving RE-AUTH onto another healthy profile must clear stale pendingReauthTarget');

    // 6. Fresh signed-out startup state (auth-gate flag false, no active profile, liveInfo unauthenticated) -> still auto-escapes!
    activeAgyId = null;
    liveInfo = { email: null, hasOAuthCreds: false };
    controller.antigravityPanelOnAuthGate = false;
    await controller.handleSwitch('healthy-b', 'antigravity', false);
    assert.equal(hydrateOptsLog[6]?.reconnect, true, 'switching from an initially signed-out state must reconnect out of login screen');
    assert.match(progressTitles[progressTitles.length - 1], /\(session reconnected\)/);
  } finally {
    vscode.workspace.getConfiguration = prevGetConfig;
    vscode.window.withProgress = prevWithProgress;
    vscode.window.showWarningMessage = prevShowWarning;
    vscode.window.setStatusBarMessage = prevSetStatusBar;
    controller.dispose();
  }
});

test('UIController.handleSwitch runs zero-remount Codex Ghost Cut on same-capability swaps and auto-remounts on Paid <-> Free, ChatGPT <-> API Key, RE-AUTH, and signed-out login screens (even in ghost mode)', async () => {
  const codexProfiles = [
    { id: 'c-plus', name: 'Sernine', email: 'sernine@charlier.dev', accountId: 'acc-1', authMode: 'chatgpt', authStatus: 'ok', cachedQuota: { plan: 'PLUS' } },
    { id: 'c-pro', name: 'Hortense', email: 'hortense@charlier.dev', accountId: 'acc-2', authMode: 'chatgpt', authStatus: 'ok', cachedQuota: { plan: 'PRO' } },
    { id: 'c-free', name: 'Jean', email: 'jean@charlier.dev', accountId: 'acc-3', authMode: 'chatgpt', authStatus: 'ok', cachedQuota: { plan: 'FREE' } },
    { id: 'c-api', name: 'Daspry Ops', email: 'API Key', accountId: 'api-1', authMode: 'apikey', authStatus: 'ok', cachedQuota: { plan: 'API_KEY' } },
    { id: 'c-revoked', name: 'Victoire', email: 'victoire@charlier.dev', accountId: 'acc-4', authMode: 'chatgpt', authStatus: 'revoked', authErrorCode: 'token_revoked', cachedQuota: { plan: 'PLUS' } }
  ];
  let activeCodexId = 'c-plus';
  let liveInfo = { email: 'sernine@charlier.dev', accountId: 'acc-1', authMode: 'chatgpt', planTier: 'PLUS', hasOAuthCreds: true };
  let codexSwitchMode = 'smart';
  const swapCalls = [];
  const progressTitles = [];

  const prevGetConfig = vscode.workspace.getConfiguration;
  const prevWithProgress = vscode.window.withProgress;
  const prevShowWarning = vscode.window.showWarningMessage;
  const prevShowInfo = vscode.window.showInformationMessage;
  const prevSetStatusBar = vscode.window.setStatusBarMessage;
  vscode.window.setStatusBarMessage = () => {};
  vscode.window.showInformationMessage = async () => undefined;
  vscode.window.showWarningMessage = async () => 'Switch Only (Manual Login)';
  vscode.workspace.getConfiguration = (section) => {
    const base = prevGetConfig(section);
    return {
      ...base,
      get(key, def) {
        if (key === 'codexSwitchMode') return codexSwitchMode;
        if (key === 'codexSurgicalReload') return true;
        if (key === 'codexMidTurnBehavior') return 'smart';
        return base.get ? base.get(key, def) : def;
      }
    };
  };
  vscode.window.withProgress = (opts, task) => {
    progressTitles.push(opts.title);
    return Promise.resolve(task({ report() {} }, {}));
  };

  const controller = new UIController(
    {
      getState: () => ({ selectedProvider: 'codex', activeProfileId: null, activeCodexProfileId: activeCodexId }),
      listProfiles: () => [],
      getLiveSessionInfo: () => ({ email: null, hasOAuthCreds: false }),
      getLiveSessionInfoAsync: async () => ({ email: null, hasOAuthCreds: false }),
      setActiveCodexProfileId: (id) => {
        activeCodexId = id;
      }
    },
    {
      getCachedSummary: () => null,
      buildAccountsHoverTooltip: () => 'hover'
    },
    {
      listProfiles: () => codexProfiles,
      getLiveSessionInfo: () => liveInfo,
      findMatchingProfile: (info) =>
        info?.accountId
          ? codexProfiles.find((p) => p.accountId === info.accountId) || null
          : info?.email
            ? codexProfiles.find((p) => p.email === info.email) || null
            : null,
      autoSaveUnsavedActiveSession: () => null,
      updateProfileCachedQuota: () => {},
      prepareNewLoginAsync: async () => {
        activeCodexId = null;
        liveInfo = { email: null, accountId: null, authMode: undefined, hasOAuthCreds: false };
        return { backedUpProfile: codexProfiles[0], wasExisting: true };
      },
      switchProfile: async (id) => {
        activeCodexId = id;
        const p = codexProfiles.find((x) => x.id === id);
        liveInfo = {
          email: p.email,
          accountId: p.accountId,
          authMode: p.authMode,
          planTier: p.cachedQuota?.plan,
          hasOAuthCreds: p.authMode === 'chatgpt',
          authStatus: p.authStatus
        };
        return p;
      }
    },
    {
      getCachedMetric: () => {
        const cur = codexProfiles.find((p) => p.id === activeCodexId);
        return cur ? cur.cachedQuota : null;
      },
      primeActiveAccountKey: () => {},
      invalidateCache: () => {},
      markLoggingOut: () => {},
      hotSwapCodexAppServer: async (authMode, opts) => {
        swapCalls.push({ authMode, opts });
        return 'swapped';
      },
      refreshProfileQuota: async () => null,
      buildCodexHoverTooltip: () => 'codex-hover'
    }
  );
  controller.update = async () => {};

  try {
    // 1. Healthy PLUS -> PRO in smart mode -> zero-remount Codex Ghost Cut (stays in open chat!)
    await controller.handleSwitch('c-pro', 'codex', false);
    assert.equal(swapCalls[0].authMode, 'chatgpt');
    assert.equal(swapCalls[0].opts?.remountUi, false, 'PLUS -> PRO must stay zero-remount inside the open chat');
    assert.equal(swapCalls[0].opts?.continueActiveChats, true);
    assert.equal(swapCalls[0].opts?.skipStreamingProseChats, true);
    assert.match(progressTitles[progressTitles.length - 1], /\(ghost swap · chats & Goals live\)/);

    // 2. Click + Add Account (revokeless /login mount), then bail out to healthy c-plus even in ghost mode -> remounts out of /login & stops login watch
    await controller.handleAddAccount('codex');
    assert.equal(swapCalls[1].authMode, null, '+ Add Account must pulse authMode: null to mount /login');
    assert.equal(controller.codexPanelOnAuthGate, true);
    assert.equal(controller.isAwaitingNewLogin(), true);

    codexSwitchMode = 'ghost';
    await controller.handleSwitch('c-plus', 'codex', false);
    assert.equal(swapCalls[2].opts?.remountUi, true, 'bailing out of Codex + Add Account must remount out of /login even in ghost mode');
    assert.equal(controller.codexPanelOnAuthGate, false);
    assert.equal(controller.isAwaitingNewLogin(), false);
    assert.match(progressTitles[progressTitles.length - 1], /\(session reconnected\)/);

    // 3. Subsequent healthy swap in ghost mode -> even PLUS -> FREE stays zero-remount!
    await controller.handleSwitch('c-free', 'codex', false);
    assert.equal(swapCalls[3].opts?.remountUi, false, 'explicit ghost mode must keep PLUS -> FREE zero-remount');

    // 4. Auth-mode flip (chatgpt -> apikey) even in ghost mode -> must remount cleanly
    await controller.handleSwitch('c-api', 'codex', false);
    assert.equal(swapCalls[4].authMode, 'apikey');
    assert.equal(swapCalls[4].opts?.remountUi, true, 'chatgpt -> apikey flip must always remount even in ghost mode');

    // 5. Enter RE-AUTH via Switch Only -> remounts & sets codexPanelOnAuthGate; leave RE-AUTH -> remounts & clears pendingReauthTarget
    codexSwitchMode = 'smart';
    await controller.handleSwitch('c-revoked', 'codex', false);
    assert.equal(swapCalls[5].opts?.remountUi, true, 'entering RE-AUTH must remount');
    assert.equal(controller.codexPanelOnAuthGate, true);
    assert.equal(controller.pendingReauthTarget?.profileId, 'c-revoked');

    await controller.handleSwitch('c-pro', 'codex', false);
    assert.equal(swapCalls[6].opts?.remountUi, true, 'leaving RE-AUTH back to healthy profile must remount cleanly');
    assert.equal(controller.codexPanelOnAuthGate, false);
    assert.equal(controller.pendingReauthTarget, null, 'leaving RE-AUTH onto another healthy profile must clear stale pendingReauthTarget');
    assert.match(progressTitles[progressTitles.length - 1], /\(session reconnected\)/);

    // 6. Fresh signed-out startup state (flag false, no active profile, unauthenticated liveInfo) -> still auto-remounts out of /login!
    activeCodexId = null;
    liveInfo = { email: null, accountId: null, authMode: undefined, hasOAuthCreds: false };
    controller.codexPanelOnAuthGate = false;
    await controller.handleSwitch('c-plus', 'codex', false);
    assert.equal(swapCalls[7].opts?.remountUi, true, 'switching from initially signed-out Codex state must remount out of /login');
    assert.match(progressTitles[progressTitles.length - 1], /\(session reconnected\)/);
  } finally {
    vscode.workspace.getConfiguration = prevGetConfig;
    vscode.window.withProgress = prevWithProgress;
    vscode.window.showWarningMessage = prevShowWarning;
    vscode.window.showInformationMessage = prevShowInfo;
    vscode.window.setStatusBarMessage = prevSetStatusBar;
    controller.dispose();
  }
});

test('UIController Autopilot Relay: live depletion trigger, pre-flight skip, zero-modal Antigravity CLI cut, Codex RTR skip, manual slide-up, cooldown, delete prune, test command, and untouched Status Bar', async () => {
  const fs = nodeRequire('fs');
  const os = nodeRequire('os');
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'charlier-autopilot-ui-'));
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;

  const builtUi = await esbuild.build({
    entryPoints: ['src/ui.ts'],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['vscode'],
    write: false,
    logLevel: 'silent'
  });
  const uiMod = { exports: {} };
  const osProxy = { ...os, homedir: () => tmpHome };
  new Function('require', 'module', 'exports', '__dirname', builtUi.outputFiles[0].text)(
    (n) => (n === 'vscode' ? vscode : n === 'os' ? osProxy : nodeRequire(n)),
    uiMod,
    uiMod.exports,
    path.resolve('dist')
  );

  const prevGetConfig = vscode.workspace.getConfiguration;
  const prevWithProgress = vscode.window.withProgress;
  const prevShowWarning = vscode.window.showWarningMessage;
  const prevShowInfo = vscode.window.showInformationMessage;
  const prevSetStatusBar = vscode.window.setStatusBarMessage;
  const prevTerms = vscode.window.terminals;

  const progressTitles = [];
  const warningCalls = [];
  const infoCalls = [];
  const liveCutPushes = [];

  vscode.workspace.getConfiguration = () => ({
    get: (k, d) => {
      if (k === 'autoFailoverThreshold') return 5;
      if (k === 'antigravitySurgicalReload' || k === 'codexSurgicalReload') return true;
      if (k === 'antigravitySwitchMode' || k === 'codexSwitchMode' || k === 'codexMidTurnBehavior') return 'smart';
      return d;
    }
  });
  vscode.window.withProgress = (_opts, task) => {
    progressTitles.push(_opts.title);
    return Promise.resolve(task?.());
  };
  vscode.window.showWarningMessage = async (msg, opts, ...actions) => {
    warningCalls.push({ msg, modal: Boolean(opts?.modal) });
    if (actions.includes('Delete Profile')) return 'Delete Profile';
    return undefined;
  };
  vscode.window.showInformationMessage = async (msg) => {
    infoCalls.push(msg);
    return undefined;
  };
  vscode.window.setStatusBarMessage = () => {};

  const now = Date.now();
  const agyProfiles = [
    { id: 'a1', name: 'Sernine', email: 'a1@charlier.dev', planOverride: 'PRO', updatedAt: now, cachedQuota: { plan: 'PRO', gemini: '85%', claudeGpt: '0%', argon: '--', updatedAt: now } },
    { id: 'a2', name: 'Hortense', email: 'a2@charlier.dev', planOverride: 'PRO', updatedAt: now, cachedQuota: { plan: 'PRO', gemini: '80%', claudeGpt: '70%', argon: '--', updatedAt: now } },
    { id: 'a3', name: 'Renine', email: 'a3@charlier.dev', planOverride: 'ULTRA', updatedAt: now, cachedQuota: { plan: 'ULTRA', gemini: '95%', claudeGpt: '90%', argon: '--', updatedAt: now } },
    { id: 'a-free', name: 'Free Guy', email: 'af@charlier.dev', planOverride: 'FREE', updatedAt: now, cachedQuota: { plan: 'FREE', gemini: '100%', claudeGpt: '--', argon: '--', updatedAt: now } }
  ];
  const codexProfiles = [
    { id: 'c1', name: 'Daspry 1', email: 'c1@daspry.dev', authMode: 'chatgpt', planOverride: 'PLUS', updatedAt: now, cachedQuota: { plan: 'PLUS', codex5h: '20%', codex7d: '80%', updatedAt: now } },
    { id: 'c2', name: 'Victoire CLI', email: 'c2@daspry.dev', authMode: 'chatgpt', planOverride: 'PRO', updatedAt: now, cachedQuota: { plan: 'PRO', codex5h: '90%', codex7d: '90%', updatedAt: now } },
    { id: 'c3', name: 'Stale Empty', email: 'c3@daspry.dev', authMode: 'chatgpt', planOverride: 'PLUS', updatedAt: now - 300_000, cachedQuota: { plan: 'PLUS', codex5h: '50%', codex7d: '50%', updatedAt: now - 300_000 } },
    { id: 'c4', name: 'Fresh Backup', email: 'c4@daspry.dev', authMode: 'chatgpt', planOverride: 'PRO', updatedAt: now, cachedQuota: { plan: 'PRO', codex5h: '92%', codex7d: '88%', updatedAt: now } }
  ];

  let activeAgyId = 'a1';
  let activeCodexId = 'c1';
  let failoverRail = {};
  let codexLiveMetric = { plan: 'PLUS', codex5h: '20%', codex7d: '80%', updatedAt: now };
  let agyLiveSummary = {
    email: 'a1@charlier.dev', planTier: 'PRO', tier: 'Pro Plan', fetchedAt: now,
    groups: [
      { displayName: 'Gemini Models', buckets: [{ window: '5h', remainingFraction: 0.85 }] },
      { displayName: 'Claude and GPT models', buckets: [{ window: '5h', remainingFraction: 0 }] }
    ]
  };
  let agyPreFlightProbedIds = [];
  let codexPreFlightProbedIds = [];
  let a2DrainedDuringCli = false;

  const fakeAgyTerm = { name: 'Charlier · Antigravity (Hortense)' };
  const fakeCodexTerm = { name: 'Charlier · Codex (Victoire CLI)' };
  vscode.window.terminals = [fakeAgyTerm, fakeCodexTerm];

  const controller = new uiMod.exports.UIController(
    {
      listProfiles: () => agyProfiles,
      getState: () => ({
        activeProfileId: activeAgyId,
        activeCodexProfileId: activeCodexId,
        selectedProvider: 'codex',
        failoverRail,
        lastUpdated: now
      }),
      saveState: (patch) => {
        if (patch.activeProfileId !== undefined) activeAgyId = patch.activeProfileId;
        if (patch.activeCodexProfileId !== undefined) activeCodexId = patch.activeCodexProfileId;
        if (patch.failoverRail) failoverRail = { ...failoverRail, ...patch.failoverRail };
      },
      getFailoverRail: (p) => failoverRail[p] ? { enabled: Boolean(failoverRail[p].enabled), queue: [...failoverRail[p].queue] } : { enabled: false, queue: [] },
      setFailoverRail: (p, r) => { failoverRail[p] = { enabled: Boolean(r.enabled), queue: [...r.queue] }; return failoverRail[p]; },
      pruneProfileFromFailoverRail: (p, id) => {
        const cur = failoverRail[p];
        if (!cur || !cur.queue.includes(id)) return false;
        failoverRail[p] = { enabled: cur.enabled, queue: cur.queue.filter((q) => q !== id) };
        return true;
      },
      setActiveCodexProfileId: (id) => { activeCodexId = id; },
      setSelectedProvider: () => {},
      setSelectedProviderForHost: () => {},
      getLiveSessionInfo: () => {
        const cur = agyProfiles.find((p) => p.id === activeAgyId);
        return { email: cur?.email || null, hasOAuthCreds: Boolean(cur), tokenExpiryDate: null, isExpired: false };
      },
      getLiveSessionInfoAsync: async () => {
        const cur = agyProfiles.find((p) => p.id === activeAgyId);
        return { email: cur?.email || null, hasOAuthCreds: Boolean(cur), tokenExpiryDate: null, isExpired: false };
      },
      autoSaveUnsavedActiveSessionAsync: async () => null,
      updateProfileCachedQuota: () => {},
      getProfileRefreshToken: () => 'rt',
      switchProfile: async (id) => {
        activeAgyId = id;
        return agyProfiles.find((p) => p.id === id);
      },
      deleteProfile: (id) => {
        const idx = agyProfiles.findIndex((p) => p.id === id);
        if (idx >= 0) agyProfiles.splice(idx, 1);
      }
    },
    {
      getCachedSummary: () => agyLiveSummary,
      getQuotaSummary: async () => agyLiveSummary,
      parseMetrics: (s) => {
        const g = s.groups.find((x) => x.displayName.includes('Gemini'))?.buckets?.[0]?.remainingFraction;
        const c = s.groups.find((x) => x.displayName.includes('Claude'))?.buckets?.[0]?.remainingFraction;
        return { plan: s.planTier, gemini: `${Math.round((g ?? 0) * 100)}%`, claudeGpt: `${Math.round((c ?? 0) * 100)}%`, argon: '--', updatedAt: Date.now() };
      },
      invalidate: () => {},
      hydrateActiveDaemonInPlace: async () => 'hydrated',
      refreshInactiveProfile: async (prof) => {
        agyPreFlightProbedIds.push(prof.id);
        if (prof.id === 'a2' && a2DrainedDuringCli) {
          prof.cachedQuota = { plan: 'PRO', gemini: '0%', claudeGpt: '0%', argon: '--', updatedAt: Date.now() };
        }
        return prof.cachedQuota;
      },
      refreshAllInactiveProfiles: async () => {},
      formatResetCompact: () => '',
      buildAccountsHoverTooltip: () => ({ value: 'agy-hover' })
    },
    {
      listProfiles: () => codexProfiles,
      getLiveSessionInfo: () => {
        const cur = codexProfiles.find((p) => p.id === activeCodexId);
        return { email: cur?.email || null, accountId: cur?.id || null, authMode: 'chatgpt', planTier: cur?.planOverride, hasOAuthCreds: Boolean(cur), tokenExpiryDate: null, isExpired: false };
      },
      findMatchingProfile: (live) => codexProfiles.find((p) => p.email === live?.email) || null,
      autoSaveUnsavedActiveSession: () => null,
      updateProfileCachedQuota: () => {},
      switchProfile: async (id) => {
        activeCodexId = id;
        return codexProfiles.find((p) => p.id === id);
      },
      deleteProfile: (id) => {
        const idx = codexProfiles.findIndex((p) => p.id === id);
        if (idx >= 0) codexProfiles.splice(idx, 1);
      }
    },
    {
      getCachedSummary: () => null,
      getCachedMetric: () => codexLiveMetric,
      primeActiveAccountKey: () => {},
      invalidateCache: () => {},
      hotSwapCodexAppServer: async () => 'swapped',
      refreshProfileQuota: async (id) => {
        codexPreFlightProbedIds.push(id);
        if (id === 'c3') {
          const p = codexProfiles.find((x) => x.id === 'c3');
          if (p) p.cachedQuota = { plan: 'PLUS', codex5h: '2%', codex7d: '50%', updatedAt: Date.now() };
        }
        return null;
      },
      refreshAllProfiles: async () => 0,
      buildCodexHoverTooltip: () => ({ value: 'codex-hover' })
    }
  );
  controller.attachSidebar({
    render: () => {},
    notifyLiveCut: (provider, label, detail, durationMs) => {
      liveCutPushes.push({ provider, label, detail, durationMs });
    }
  });
  controller.claimedTerminals.set('antigravity:a2', { terminal: fakeAgyTerm, provider: 'antigravity', profileId: 'a2', profileName: 'Hortense' });
  controller.claimedTerminals.set('codex:c2', { terminal: fakeCodexTerm, provider: 'codex', profileId: 'c2', profileName: 'Victoire CLI' });

  try {
    // 1. Adding first successor auto-arms rail; ineligible profiles rejected cleanly
    await controller.handleToggleFailoverProfile('antigravity', 'a-free');
    assert.deepEqual(failoverRail.antigravity, undefined, 'Paid -> Free must be rejected from Antigravity rail');
    await controller.handleToggleFailoverProfile('codex', 'c2');
    assert.deepEqual(failoverRail.codex, undefined, 'CLI CLAIMED Codex profile must be rejected from joining rail');

    await controller.handleToggleFailoverProfile('antigravity', 'a2');
    assert.deepEqual(failoverRail.antigravity, { enabled: true, queue: ['a2'] }, 'first add auto-arms Antigravity rail (CLI CLAIMED allowed)');
    await controller.handleToggleFailoverProfile('antigravity', 'a3');
    await controller.handleMoveFailoverProfile('antigravity', 'a3', 'up');
    assert.deepEqual(failoverRail.antigravity.queue, ['a3', 'a2']);
    await controller.handleMoveFailoverProfile('antigravity', 'a3', 'down');
    assert.deepEqual(failoverRail.antigravity.queue, ['a2', 'a3']);

    // Status Bar remains 100% untouched by armed Relay Rail (no extra relay icon)
    await controller.update(true);
    assert.doesNotMatch(controller.statusBarItem.text, /Relay|AUTO|ARMED/i, 'Status Bar pill must remain untouched');

    // 2. Codex rail with pre-queued c2 (later claimed by CLI), stale c3 (drains to 2% on pre-flight), and healthy c4
    failoverRail.codex = { enabled: true, queue: ['c2', 'c3', 'c4'] };
    // Baseline reading at 20% -> no trigger
    const baseRes = await controller.evaluateAutoFailover('codex', { liveMetrics: codexLiveMetric });
    assert.equal(baseRes.triggered, false);

    // Live drop 20% -> 4% -> skips CLI CLAIMED c2, pre-flights stale c3 (2% -> skipped), cuts to c4 with AUTO-CUT!
    codexLiveMetric = { plan: 'PLUS', codex5h: '4%', codex7d: '80%', updatedAt: Date.now() };
    const cxCut = await controller.evaluateAutoFailover('codex', { liveMetrics: codexLiveMetric });
    assert.equal(cxCut.triggered, true);
    assert.equal(cxCut.switchedToId, 'c4');
    assert.equal(activeCodexId, 'c4');
    assert.ok(codexPreFlightProbedIds.includes('c3'), 'stale c3 must be pre-flight checked');
    assert.ok(!codexPreFlightProbedIds.includes('c2'), 'CLI CLAIMED c2 must be skipped immediately');
    assert.deepEqual(failoverRail.codex.queue, ['c2', 'c3'], 'c4 slid off rail without re-queuing outgoing c1');
    assert.equal(liveCutPushes[liveCutPushes.length - 1].label, 'AUTO-CUT');
    assert.equal(liveCutPushes[liveCutPushes.length - 1].durationMs, 2600);
    assert.match(progressTitles[progressTitles.length - 1], /Auto-cut Codex to "Fresh Backup" \(5h Window hit 4%/);
    assert.equal(warningCalls.filter((w) => w.modal).length, 0, 'Autopilot cut must never pop a blocking modal');

    // 3. 60s anti-cascade cooldown prevents immediate back-to-back auto-cut
    codexLiveMetric = { plan: 'PLUS', codex5h: '12%', codex7d: '80%', updatedAt: Date.now() };
    await controller.evaluateAutoFailover('codex', { liveMetrics: codexLiveMetric });
    codexLiveMetric = { plan: 'PLUS', codex5h: '2%', codex7d: '80%', updatedAt: Date.now() };
    const cooldownRes = await controller.evaluateAutoFailover('codex', { liveMetrics: codexLiveMetric });
    assert.equal(cooldownRes.triggered, false);
    assert.equal(cooldownRes.skippedReason, 'cooldown');

    // 4. Antigravity static Claude 0% while Gemini burns 85 -> 50 -> ZERO trigger; then Gemini drops 50 -> 3 -> pre-flights CLI CLAIMED a2 (drained to 0% -> falls forward to a3)
    await controller.evaluateAutoFailover('antigravity', { liveSummary: agyLiveSummary });
    agyLiveSummary = {
      ...agyLiveSummary,
      groups: [
        { displayName: 'Gemini Models', buckets: [{ window: '5h', remainingFraction: 0.5 }] },
        { displayName: 'Claude and GPT models', buckets: [{ window: '5h', remainingFraction: 0 }] }
      ]
    };
    const agyNoTrigger = await controller.evaluateAutoFailover('antigravity', { liveSummary: agyLiveSummary });
    assert.equal(agyNoTrigger.triggered, false, 'static Claude 0% must not trigger while Gemini is 50%');

    a2DrainedDuringCli = true;
    agyLiveSummary = {
      ...agyLiveSummary,
      groups: [
        { displayName: 'Gemini Models', buckets: [{ window: '5h', remainingFraction: 0.03 }] },
        { displayName: 'Claude and GPT models', buckets: [{ window: '5h', remainingFraction: 0 }] }
      ]
    };
    const agyCut = await controller.evaluateAutoFailover('antigravity', { liveSummary: agyLiveSummary });
    assert.equal(agyCut.triggered, true);
    assert.equal(agyCut.switchedToId, 'a3', 'drained CLI CLAIMED a2 must pre-flight fail forward to a3');
    assert.ok(agyPreFlightProbedIds.includes('a2'), 'CLI CLAIMED Antigravity standby must be pre-flight checked');
    assert.equal(activeAgyId, 'a3');
    assert.equal(warningCalls.filter((w) => w.modal).length, 0);

    // 5. Command Palette live test (`handleTestAutoFailover`) runs real pipeline on healthy session even during cooldown
    a2DrainedDuringCli = false;
    agyProfiles.find((p) => p.id === 'a2').cachedQuota = { plan: 'PRO', gemini: '80%', claudeGpt: '70%', argon: '--', updatedAt: Date.now() };
    failoverRail.antigravity = { enabled: true, queue: ['a2'] };
    await controller.handleTestAutoFailover('antigravity');
    assert.equal(activeAgyId, 'a2', 'Test Autopilot Relay Cut must cut onto healthy CLI CLAIMED a2 with zero modal');
    assert.equal(warningCalls.filter((w) => w.modal).length, 0, 'Antigravity auto-cut onto CLI CLAIMED profile must bypass modal');
    assert.match(progressTitles[progressTitles.length - 1], /Auto-cut Antigravity to "Hortense" \(relay test cut/);

    // 6. Manual switch onto queued #1 slides #2 -> #1 without re-queuing outgoing; handleDelete prunes rail
    failoverRail.antigravity = { enabled: true, queue: ['a3', 'a1'] };
    await controller.handleSwitch('a3', 'antigravity', false);
    assert.deepEqual(failoverRail.antigravity.queue, ['a1'], 'manual switch onto queued #1 slides #2 up and never re-queues outgoing');

    await controller.handleDelete('a1', 'antigravity');
    assert.deepEqual(failoverRail.antigravity.queue, [], 'handleDelete must prune deleted profile from failoverRail');
  } finally {
    vscode.workspace.getConfiguration = prevGetConfig;
    vscode.window.withProgress = prevWithProgress;
    vscode.window.showWarningMessage = prevShowWarning;
    vscode.window.showInformationMessage = prevShowInfo;
    vscode.window.setStatusBarMessage = prevSetStatusBar;
    vscode.window.terminals = prevTerms;
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile;
    controller.dispose();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('UIController Deferred Turn-Boundary Drain: defers mid-turn Codex auth writes, re-targets cleanly, cuts at turn_settled with Goal resume, recovers on 0% usageLimitExceeded, and handles Cut Now / Cancel + Autopilot Drain', async () => {
  const fs = nodeRequire('fs');
  const os = nodeRequire('os');
  const path = nodeRequire('path');
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'charlier-drain-'));
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;

  const prevGetConfig = vscode.workspace.getConfiguration;
  const prevWithProgress = vscode.window.withProgress;
  const prevShowInfo = vscode.window.showInformationMessage;
  const prevSetStatusBar = vscode.window.setStatusBarMessage;
  const prevTerms = vscode.window.terminals;

  let midTurnBehavior = 'smart';
  vscode.workspace.getConfiguration = () => ({
    get: (k, def) => {
      if (k === 'codexSurgicalReload') return true;
      if (k === 'codexSwitchMode') return 'smart';
      if (k === 'codexMidTurnBehavior') return midTurnBehavior;
      if (k === 'autoFailoverThreshold') return 5;
      if (k === 'showStatusBarQuota') return true;
      return def;
    }
  });
  const progressTitles = [];
  vscode.window.withProgress = (opts, task) => {
    progressTitles.push(opts.title);
    const p = Promise.resolve(task({ report() {} }));
    return p;
  };
  const infoToasts = [];
  vscode.window.showInformationMessage = (msg, ...btns) => {
    infoToasts.push({ msg, btns });
    return new Promise(() => {});
  };
  vscode.window.setStatusBarMessage = () => ({ dispose() {} });
  vscode.window.terminals = [];

  const now = Date.now();
  let activeCodexId = 'c1';
  const switchedProfileIds = [];
  const swapCalls = [];
  const codexProfiles = [
    { id: 'c1', name: 'Sernine', email: 'sernine@charlier.dev', accountId: 'acc-1', provider: 'codex', authMode: 'chatgpt', planOverride: 'PLUS', cachedQuota: { plan: 'PLUS', codex5h: '40%', codex7d: '80%', updatedAt: now }, updatedAt: now },
    { id: 'c2', name: 'Hortense', email: 'hortense@charlier.dev', accountId: 'acc-2', provider: 'codex', authMode: 'chatgpt', planOverride: 'PRO', cachedQuota: { plan: 'PRO', codex5h: '90%', codex7d: '90%', updatedAt: now }, updatedAt: now },
    { id: 'c3', name: 'Renine', email: 'renine@charlier.dev', accountId: 'acc-3', provider: 'codex', authMode: 'chatgpt', planOverride: 'PLUS', cachedQuota: { plan: 'PLUS', codex5h: '85%', codex7d: '85%', updatedAt: now }, updatedAt: now }
  ];
  const failoverRail = { antigravity: { enabled: false, queue: [] }, codex: { enabled: true, queue: ['c2', 'c3'] } };
  let activeTurnIds = ['thread-1'];
  let lifecycleListener = null;
  const sidebarFrames = [];

  const controller = new UIController(
    {
      getState: () => ({ selectedProvider: 'codex', activeCodexProfileId: activeCodexId, failoverRail }),
      saveState: () => {},
      listProfiles: () => [],
      getLiveSessionInfoAsync: async () => ({ email: null, hasOAuthCreds: false }),
      setActiveCodexProfileId: (id) => { activeCodexId = id; },
      getFailoverRail: (p) => failoverRail[p],
      setFailoverRail: (p, r) => { failoverRail[p] = { enabled: Boolean(r.enabled), queue: [...r.queue] }; },
      pruneProfileFromFailoverRail: (p, id) => { failoverRail[p].queue = failoverRail[p].queue.filter((x) => x !== id); }
    },
    {
      getCachedSummary: () => null,
      invalidate: () => {},
      formatResetCompact: () => '',
      buildAccountsHoverTooltip: () => 'agy'
    },
    {
      listProfiles: () => codexProfiles,
      getLiveSessionInfo: () => {
        const cur = codexProfiles.find((p) => p.id === activeCodexId);
        return { email: cur?.email || null, accountId: cur?.accountId || null, authMode: cur?.authMode || null, planTier: cur?.planOverride || null, hasOAuthCreds: Boolean(cur) };
      },
      findMatchingProfile: (live) => codexProfiles.find((p) => p.accountId === live.accountId) || null,
      readDecodedActiveAuth: () => {
        const cur = codexProfiles.find((p) => p.id === activeCodexId);
        return cur ? { accountId: cur.accountId, email: cur.email, authMode: cur.authMode, planTier: cur.planOverride } : null;
      },
      autoSaveUnsavedActiveSession: () => null,
      updateProfileCachedQuota: () => {},
      switchProfile: async (id) => {
        switchedProfileIds.push(id);
        activeCodexId = id;
        return codexProfiles.find((p) => p.id === id);
      }
    },
    {
      onTurnLifecycleEvent: (cb) => {
        lifecycleListener = cb;
        return () => { lifecycleListener = null; };
      },
      getActiveTurnThreadIds: () => activeTurnIds,
      getObservedGoalThreadIds: () => [],
      getCachedMetric: () => ({ plan: 'PLUS', codex5h: '40%', codex7d: '80%', updatedAt: Date.now() }),
      getActiveQuotaSummary: async () => ({ metric: { plan: 'PLUS', codex5h: '40%', codex7d: '80%', updatedAt: Date.now() }, summary: null }),
      invalidateCache: () => {},
      primeActiveAccountKey: () => {},
      hotSwapCodexAppServer: async (authMode, opts) => {
        swapCalls.push({ authMode, opts });
        return 'swapped';
      },
      refreshProfileQuota: async () => null,
      buildCodexHoverTooltip: () => 'codex-hover'
    }
  );
  controller.attachSidebar({
    render: (st) => sidebarFrames.push(st),
    notifyLiveCut: () => {},
    isVisible: () => true
  });
  await controller.update(true);

  try {
    // 1. Mid-turn switch from Cockpit defers auth mutation, updates Status Bar + Cockpit, shows no external toast
    await controller.handleSwitch('c2', 'codex', false, { origin: 'cockpit' });
    assert.equal(switchedProfileIds.length, 0, 'mid-turn switch must NOT write ~/.codex/auth.json while draining');
    assert.equal(activeCodexId, 'c1');
    assert.equal(controller.getPendingCodexDrain()?.targetProfileId, 'c2');
    assert.equal(infoToasts.length, 0, 'Cockpit-origin drain must not pop redundant external toast');
    assert.match(controller.statusBarItem.text, /\$\(sync~spin\) → Hortense/);
    assert.equal(sidebarFrames[sidebarFrames.length - 1].codex.pendingDrain?.targetProfileId, 'c2');

    // 2. Clicking another standby c3 re-targets the queue cleanly without spawning/killing anything
    await controller.handleSwitch('c3', 'codex', false, { origin: 'external' });
    assert.equal(switchedProfileIds.length, 0);
    assert.equal(controller.getPendingCodexDrain()?.targetProfileId, 'c3');
    assert.equal(infoToasts.length, 1, 'external-origin drain must pop toast with Cut Now / Cancel');
    assert.deepEqual(infoToasts[0].btns, ['Cut Now', 'Cancel']);

    // 3. Turn settles cleanly -> boundary cut runs with boundaryDrainedThreadIds
    activeTurnIds = [];
    lifecycleListener({ type: 'turn_settled', threadId: 'thread-1', remainingActiveCount: 0 });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(activeCodexId, 'c3', 'boundary turn_settled must execute deferred switch to c3');
    assert.equal(controller.getPendingCodexDrain(), null);
    assert.equal(swapCalls.length, 1);
    assert.equal(swapCalls[0].opts?.skipStreamingProseChats, true);
    assert.ok(swapCalls[0].opts?.resumeGoalThreadIds?.includes('thread-1'), 'drained thread must be probed for Goal continuation');
    assert.match(progressTitles[progressTitles.length - 1], /\(ghost swap · turn finished cleanly\)/);

    // 4. Hard 0% usageLimitExceeded mid-drain aborts wait immediately and enables 0% chat recovery
    activeTurnIds = ['thread-limit-1'];
    await controller.handleSwitch('c2', 'codex', false, { origin: 'cockpit' });
    assert.equal(controller.getPendingCodexDrain()?.targetProfileId, 'c2');
    activeTurnIds = [];
    lifecycleListener({ type: 'usage_limit', threadId: 'thread-limit-1', remainingActiveCount: 0 });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(activeCodexId, 'c2');
    assert.equal(swapCalls.length, 2);
    assert.equal(swapCalls[1].opts?.isUsageLimitRecovery, true);
    assert.equal(swapCalls[1].opts?.continueActiveChats, true, 'hard 0% usageLimitExceeded on compatible tier must auto-recover regular chat');
    assert.equal(swapCalls[1].opts?.skipStreamingProseChats, true, 'hard 0% recovery keeps per-thread prose guard active so sibling final_answer prose never duplicates while usageLimitChatThreadIds always resumes');
    assert.deepEqual(swapCalls[1].opts?.retryUsageLimitChatThreadIds, ['thread-limit-1']);
    assert.match(progressTitles[progressTitles.length - 1], /\(ghost swap · recovered from 0% limit\)/);

    // 5. Manual Cut Now (clicking already-queued target or Cut Now button) runs Phase-Smart Cut Now
    activeTurnIds = ['thread-cutnow'];
    await controller.handleSwitch('c1', 'codex', false, { origin: 'cockpit' });
    assert.equal(controller.getPendingCodexDrain()?.targetProfileId, 'c1');
    await controller.handleSwitch('c1', 'codex', false, { origin: 'cockpit' });
    assert.equal(activeCodexId, 'c1', 're-clicking already-queued target must execute Cut Now immediately');
    assert.equal(controller.getPendingCodexDrain(), null);
    assert.equal(swapCalls.length, 3);
    assert.equal(swapCalls[2].opts?.continueActiveChats, true, 'Phase-Smart Cut Now continues working/tool regular chats on compatible tiers');
    assert.equal(swapCalls[2].opts?.skipStreamingProseChats, true, 'Phase-Smart Cut Now pauses mid-sentence streaming prose chats honestly');
    assert.equal(swapCalls[2].opts?.isUsageLimitRecovery, false);

    // 6. Cancel clears drain cleanly without mutating auth
    activeTurnIds = ['thread-cancel'];
    await controller.handleSwitch('c2', 'codex', false, { origin: 'cockpit' });
    assert.equal(controller.getPendingCodexDrain()?.targetProfileId, 'c2');
    await controller.handleCancelCodexDrain();
    assert.equal(controller.getPendingCodexDrain(), null);
    assert.equal(activeCodexId, 'c1');

    // 7. Autopilot Relay mid-turn test cut queues drain instead of interrupting, then executes cleanly at turn_settled
    failoverRail.codex = { enabled: true, queue: ['c2', 'c3'] };
    activeTurnIds = ['thread-auto-goal'];
    const testRes = await controller.evaluateAutoFailover('codex', { forceTest: true });
    assert.equal(testRes.triggered, true);
    assert.equal(testRes.queuedForBoundary, true);
    assert.equal(activeCodexId, 'c1', 'mid-turn Autopilot cut must wait for turn_settled without early auth mutation');
    assert.equal(controller.getPendingCodexDrain()?.isAutoFailover, true);
    activeTurnIds = [];
    lifecycleListener({ type: 'turn_settled', threadId: 'thread-auto-goal', remainingActiveCount: 0 });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(activeCodexId, 'c2', 'Autopilot drain must execute cleanly at turn_settled');
    assert.deepEqual(failoverRail.codex.queue, ['c3'], 'Autopilot rail must slide #2 -> #1 after deferred cut');
    assert.equal(swapCalls[swapCalls.length - 1].opts?.skipRegularChatInterrupt, true, 'clean boundary drain must skip regular chat interrupt');
    assert.equal(swapCalls[swapCalls.length - 1].opts?.continueActiveChats, false, 'clean boundary drain must not auto-resume finished regular chats');
    assert.ok(swapCalls[swapCalls.length - 1].opts?.resumeGoalThreadIds?.includes('thread-auto-goal'), 'clean boundary drain must still probe drained Goal threads');

    // 8. Sudden 0% usageLimitExceeded cliff drop with armed Relay (no prior <=5% drain) cuts immediately,
    //    probes the thread for Goal vs regular chat, and auto-recovers on #1!
    controller.lastAutoFailoverAt.codex = 0;
    try { fs.rmSync(path.join(tmpHome, '.gemini', 'charlier', 'failover-codex.last.json'), { force: true }); } catch {}
    failoverRail.codex = { enabled: true, queue: ['c3'] };
    activeTurnIds = [];
    lifecycleListener({ type: 'usage_limit', threadId: 'thread-cliff-0pct', remainingActiveCount: 0 });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(activeCodexId, 'c3', 'sudden 0% cliff drop with armed Relay must cut immediately onto #1');
    const lastSwap = swapCalls[swapCalls.length - 1];
    assert.equal(lastSwap.opts?.isUsageLimitRecovery, true);
    assert.equal(lastSwap.opts?.continueActiveChats, true);
    assert.ok(lastSwap.opts?.resumeGoalThreadIds?.includes('thread-cliff-0pct'), 'cliff-drop 0% thread must be probed for Goal classification');
    assert.deepEqual(lastSwap.opts?.retryUsageLimitChatThreadIds, ['thread-cliff-0pct']);

    // 9. Boundary race & rail-cancel invariants:
    //    (a) turn_started within 15ms boundaryTimer cancels premature boundary cut
    activeCodexId = 'c1';
    activeTurnIds = ['thread-goal-m1'];
    await controller.handleSwitch('c2', 'codex', false, { origin: 'cockpit' });
    assert.equal(controller.getPendingCodexDrain()?.targetProfileId, 'c2');
    activeTurnIds = [];
    lifecycleListener({ type: 'turn_settled', threadId: 'thread-goal-m1', remainingActiveCount: 0 });
    activeTurnIds = ['thread-goal-m1'];
    lifecycleListener({ type: 'turn_started', threadId: 'thread-goal-m1', remainingActiveCount: 1 });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(activeCodexId, 'c1', 'turn_started inside 15ms boundaryTimer must cancel premature boundary switch');
    assert.equal(controller.getPendingCodexDrain()?.targetProfileId, 'c2');
    //    (b) external auth switch clears wedged pendingCodexDrain cleanly
    controller.handleExternalCodexAuthSwitched();
    assert.equal(controller.getPendingCodexDrain(), null, 'external Codex auth switch must clear wedged drain');

    //    (c) Pausing Autopilot rail cancels active Autopilot drain; forceTest immediate cut writes no 60s stamp
    controller.lastAutoFailoverAt.codex = 0;
    try { fs.rmSync(path.join(tmpHome, '.gemini', 'charlier', 'failover-codex.last.json'), { force: true }); } catch {}
    failoverRail.codex = { enabled: true, queue: ['c2', 'c3'] };
    activeTurnIds = ['thread-pause-test'];
    const seedRes = await controller.evaluateAutoFailover('codex', {
      liveMetrics: { plan: 'PLUS', gemini: '10%', claudeGpt: '50%', argon: '--', codex5h: '10%', codex7d: '50%', updatedAt: Date.now() }
    });
    assert.equal(seedRes.triggered, false);
    const armedDrainRes = await controller.evaluateAutoFailover('codex', {
      liveMetrics: { plan: 'PLUS', gemini: '4%', claudeGpt: '50%', argon: '--', codex5h: '4%', codex7d: '50%', updatedAt: Date.now() }
    });
    assert.equal(armedDrainRes.queuedForBoundary, true);
    assert.equal(controller.getPendingCodexDrain()?.isAutoFailover, true);
    // Sibling-window drain lease file must exist while draining and clear on pause
    const leasePath = path.join(tmpHome, '.gemini', 'charlier', 'failover-codex-drain.lease.json');
    assert.equal(fs.existsSync(leasePath), true, 'Autopilot Codex drain must write sibling drain lease');
    await controller.handleToggleFailoverEnabled('codex');
    assert.equal(controller.getPendingCodexDrain(), null, 'pausing Autopilot rail must cancel queued Autopilot drain');
    assert.equal(fs.existsSync(leasePath), false, 'cancelling drain must clear sibling drain lease');

    //    (d) Deferred Autopilot skips freshly depleted 0% #1 onto healthy #2
    codexProfiles[1].cachedQuota = { plan: 'PRO', gemini: '0%', claudeGpt: '80%', argon: '--', codex5h: '0%', codex7d: '80%', updatedAt: Date.now() };
    failoverRail.codex = { enabled: true, queue: ['c2', 'c3'] };
    activeTurnIds = ['thread-skip-zero'];
    controller.queueCodexDrain({
      targetProfileId: 'c2',
      targetProfileName: 'Hortense',
      isAutoFailover: true,
      autoFailoverReason: '5h Pool hit 4%',
      origin: 'autopilot'
    });
    activeTurnIds = [];
    lifecycleListener({ type: 'turn_settled', threadId: 'thread-skip-zero', remainingActiveCount: 0 });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(activeCodexId, 'c3', 'deferred Autopilot cut must skip freshly depleted 0% #1 onto healthy #2');

    //    (e) Immediate forceTest cut must NOT write 60s cooldown stamp
    activeCodexId = 'c1';
    codexProfiles[1].cachedQuota = { plan: 'PRO', gemini: '92%', claudeGpt: '80%', argon: '--', codex5h: '92%', codex7d: '80%', updatedAt: Date.now() };
    controller.lastAutoFailoverAt.codex = 0;
    try { fs.rmSync(path.join(tmpHome, '.gemini', 'charlier', 'failover-codex.last.json'), { force: true }); } catch {}
    failoverRail.codex = { enabled: true, queue: ['c2'] };
    activeTurnIds = [];
    const immTest = await controller.evaluateAutoFailover('codex', { forceTest: true });
    assert.equal(immTest.triggered, true);
    assert.equal(controller.lastAutoFailoverAt.codex, 0, 'immediate forceTest must not set lastAutoFailoverAt cooldown');
    assert.equal(
      fs.existsSync(path.join(tmpHome, '.gemini', 'charlier', 'failover-codex.last.json')),
      false,
      'immediate forceTest must not write 60s cross-window cooldown stamp'
    );

    //    (f) Sibling window holding a live Codex drain lease blocks idle Window B <=5% cut, while hard 0% still cuts
    activeCodexId = 'c1';
    failoverRail.codex = { enabled: true, queue: ['c2'] };
    fs.writeFileSync(
      leasePath,
      JSON.stringify({ windowId: 'foreign-win-99', pid: process.pid, fromProfileId: 'c1', toProfileId: 'c2', leasedAt: Date.now() })
    );
    await controller.evaluateAutoFailover('codex', {
      liveMetrics: { plan: 'PLUS', gemini: '10%', claudeGpt: '50%', argon: '--', codex5h: '10%', codex7d: '50%', updatedAt: Date.now() }
    });
    const blockedBySibling = await controller.evaluateAutoFailover('codex', {
      liveMetrics: { plan: 'PLUS', gemini: '4%', claudeGpt: '50%', argon: '--', codex5h: '4%', codex7d: '50%', updatedAt: Date.now() }
    });
    assert.equal(blockedBySibling.triggered, false);
    assert.equal(blockedBySibling.skippedReason, 'sibling-window-draining');
    const hardZeroBypass = await controller.evaluateAutoFailover('codex', {
      forceDepletedTrigger: { poolKey: 'codex5h', poolLabel: 'Codex limit', currPct: 0, prevPct: 1 },
      usageLimitThreadId: 't-hard-zero'
    });
    assert.equal(hardZeroBypass.triggered, true, 'hard 0% usageLimitExceeded must still cut even if sibling holds drain lease');
    try { fs.rmSync(leasePath, { force: true }); } catch {}
  } finally {
    vscode.workspace.getConfiguration = prevGetConfig;
    vscode.window.withProgress = prevWithProgress;
    vscode.window.showInformationMessage = prevShowInfo;
    vscode.window.setStatusBarMessage = prevSetStatusBar;
    vscode.window.terminals = prevTerms;
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile;
    controller.dispose();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('UIController Antigravity Deferred Turn-Boundary Drain: protects active chats, /grill-me, /plan, /goal, and MCPs; silent cut on idle; MCP-ready auto-resume on 0% or Cut Now; preserves queued drain on RE-AUTH cancel', async () => {
  const fs = nodeRequire('fs');
  const os = nodeRequire('os');
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'charlier-agy-drain-'));
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;

  const prevGetConfig = vscode.workspace.getConfiguration;
  const prevWithProgress = vscode.window.withProgress;
  const prevShowInfo = vscode.window.showInformationMessage;
  const prevShowWarn = vscode.window.showWarningMessage;
  const prevSetStatusBar = vscode.window.setStatusBarMessage;
  const prevTerms = vscode.window.terminals;

  let agyMidTurnBehavior = 'smart';
  vscode.workspace.getConfiguration = () => ({
    get(key, def) {
      if (key === 'antigravitySurgicalReload') return true;
      if (key === 'antigravitySwitchMode') return 'smart';
      if (key === 'antigravityMidTurnBehavior') return agyMidTurnBehavior;
      if (key === 'codexSurgicalReload') return true;
      if (key === 'autoFailoverThreshold') return 5;
      return def;
    }
  });
  const progressTitles = [];
  vscode.window.withProgress = (opts, task) => {
    progressTitles.push(opts.title);
    return Promise.resolve(task({ report() {} }, {}));
  };
  vscode.window.showInformationMessage = async () => undefined;
  let warnChoice = undefined;
  vscode.window.showWarningMessage = async () => warnChoice;
  const statusBarMessages = [];
  vscode.window.setStatusBarMessage = (msg) => {
    statusBarMessages.push(msg);
    return { dispose() {} };
  };
  vscode.window.terminals = [];

  let activeAgyId = 'a1';
  const agyProfiles = [
    {
      id: 'a1',
      name: 'Hortense',
      email: 'hortense@charlier.dev',
      createdAt: 1,
      updatedAt: 2,
      authStatus: 'ok',
      cachedQuota: { plan: 'PRO', gemini: '40%', claudeGpt: '40%', argon: '--', updatedAt: Date.now() }
    },
    {
      id: 'a2',
      name: 'Renine',
      email: 'renine@charlier.dev',
      createdAt: 1,
      updatedAt: 1,
      authStatus: 'ok',
      cachedQuota: { plan: 'ULTRA', gemini: '95%', claudeGpt: '95%', argon: '--', updatedAt: Date.now() }
    },
    {
      id: 'a3',
      name: 'FreeStandby',
      email: 'free@charlier.dev',
      createdAt: 1,
      updatedAt: 1,
      authStatus: 'ok',
      cachedQuota: { plan: 'FREE', gemini: '100%', claudeGpt: '--', argon: '--', updatedAt: Date.now() }
    }
  ];
  const codexProfiles = [
    { id: 'c1', name: 'Sernine', email: 'sernine@charlier.dev', accountId: 'acc-1', authMode: 'chatgpt', authStatus: 'ok', cachedQuota: { plan: 'PLUS', codex5h: '50%', codex7d: '50%', updatedAt: Date.now() } },
    { id: 'c2', name: 'JeanD', email: 'jeand@daspry.dev', accountId: 'acc-2', authMode: 'chatgpt', authStatus: 'ok', cachedQuota: { plan: 'PLUS', codex5h: '90%', codex7d: '90%', updatedAt: Date.now() } },
    { id: 'c3-reauth', name: 'Busted', email: 'busted@daspry.dev', accountId: 'acc-3', authMode: 'chatgpt', authStatus: 'revoked', cachedQuota: { plan: 'PLUS', codex5h: '90%', codex7d: '90%', updatedAt: Date.now() } }
  ];
  const failoverRail = {
    antigravity: { enabled: true, queue: ['a2'] },
    codex: { enabled: false, queue: [] }
  };

  const mockDaemon = { pid: 4444, httpPort: 14444, csrfToken: 'csrf-a' };
  let currentInspection = {
    daemonsQueried: 1,
    blockingCascades: [],
    resumeCandidates: [],
    errorTerminatedRoots: [],
    busyDaemonPids: new Set(),
    idleDaemonTaskCount: 0
  };
  const hydrateCalls = [];
  const mcpWaits = [];
  const resumeCalls = [];
  let switchCount = 0;

  const controller = new UIController(
    {
      getState: () => ({ activeProfileId: activeAgyId, activeCodexProfileId: 'c1', failoverRail }),
      saveState: (p) => { if (p.activeProfileId !== undefined) activeAgyId = p.activeProfileId; },
      listProfiles: () => agyProfiles,
      getFailoverRail: (p) => failoverRail[p],
      setFailoverRail: (p, r) => { failoverRail[p] = r; },
      getLiveSessionInfo: () => {
        const cur = agyProfiles.find((p) => p.id === activeAgyId);
        return { email: cur?.email || null, hasOAuthCreds: true, tokenExpiryDate: null, isExpired: false, authStatus: 'ok' };
      },
      getLiveSessionInfoAsync: async () => {
        const cur = agyProfiles.find((p) => p.id === activeAgyId);
        return { email: cur?.email || null, hasOAuthCreds: true, tokenExpiryDate: null, isExpired: false, authStatus: 'ok' };
      },
      autoSaveUnsavedActiveSessionAsync: async () => null,
      updateProfileCachedQuota: () => {},
      switchProfile: async (id) => {
        switchCount++;
        activeAgyId = id;
        return agyProfiles.find((p) => p.id === id);
      },
      setSelectedProvider: () => {}
    },
    {
      getCachedSummary: () => {
        const cur = agyProfiles.find((p) => p.id === activeAgyId);
        return { email: cur?.email, planTier: cur?.cachedQuota?.plan || 'PRO', groups: [{ displayName: 'Gemini Models', buckets: [{ window: '5h', remainingFraction: 0.4 }] }], fetchedAt: Date.now() };
      },
      parseMetrics: (s) => ({ plan: s.planTier, gemini: '40%', claudeGpt: '40%', argon: '--', updatedAt: Date.now() }),
      invalidate: () => {},
      getQuotaSummary: async () => null,
      refreshInactiveProfile: async () => null,
      inspectAllActiveAntigravityCascades: async () => currentInspection,
      hydrateActiveDaemonInPlace: async (email, onHydrated, opts) => {
        hydrateCalls.push({ email, opts });
        opts?.onVerifiedMatch?.();
        onHydrated?.();
        return 'hydrated';
      },
      waitForMcpServersReady: async (daemons) => {
        mcpWaits.push(daemons);
        return true;
      },
      resumeAntigravityCascade: async (cascadeId, reason, daemon) => {
        resumeCalls.push({ cascadeId, reason, daemon });
        return 'agent-message';
      },
      respawnActiveDaemon: async () => 'respawned',
      formatResetCompact: () => '',
      buildAccountsHoverTooltip: () => 'agy-hover'
    },
    {
      listProfiles: () => codexProfiles,
      getLiveSessionInfo: () => ({ email: 'sernine@charlier.dev', accountId: 'acc-1', authMode: 'chatgpt', hasOAuthCreds: true, tokenExpiryDate: null, isExpired: false, planTier: 'PLUS' }),
      findMatchingProfile: () => codexProfiles[0],
      readDecodedActiveAuth: () => ({ authMode: 'chatgpt', planTier: 'PLUS' }),
      autoSaveUnsavedActiveSession: () => null,
      updateProfileCachedQuota: () => {},
      switchProfile: async (id) => codexProfiles.find((p) => p.id === id)
    },
    {
      getActiveTurnThreadIds: () => ['t-active-cx'],
      onTurnLifecycleEvent: () => () => {},
      getCachedMetric: () => ({ plan: 'PLUS', codex5h: '50%', codex7d: '50%', updatedAt: Date.now() }),
      hotSwapCodexAppServer: async () => 'swapped',
      refreshProfileQuota: async () => null,
      invalidateCache: () => {},
      buildCodexHoverTooltip: () => 'cx-hover'
    }
  );
  controller.update = async () => {};
  const sidebarFrames = [];
  controller.attachSidebar({
    render(state) { sidebarFrames.push(state); },
    notifyLiveCut() {}
  });
  controller.lastFrame = {
    agy: {
      profiles: agyProfiles,
      activeProfile: agyProfiles[0],
      live: { email: agyProfiles[0].email, hasOAuthCreds: true, tokenExpiryDate: null, isExpired: false },
      authenticated: true,
      summary: null,
      metrics: agyProfiles[0].cachedQuota,
      isUnsaved: false,
      cliProfileId: null
    },
    codex: {
      profiles: codexProfiles,
      activeProfile: codexProfiles[0],
      live: { email: codexProfiles[0].email, accountId: 'acc-1', authMode: 'chatgpt', hasOAuthCreds: true, tokenExpiryDate: null, isExpired: false },
      authenticated: true,
      metrics: codexProfiles[0].cachedQuota,
      isUnsaved: false,
      cliProfileId: null
    }
  };

  try {
    // 1. Active running chat blocks manual Antigravity switch -> enters Deferred Drain without touching credentials
    currentInspection = {
      daemonsQueried: 1,
      blockingCascades: [
        { cascadeId: 'chat-root-1', daemon: mockDaemon, isWaitingOnUser: false, isRunning: true, isSubagent: false, hasDaemonTasks: false, terminatedWithError: false, lastModifiedMs: Date.now() }
      ],
      resumeCandidates: [
        { cascadeId: 'chat-root-1', daemon: mockDaemon, isWaitingOnUser: false, isRunning: true, isSubagent: false, hasDaemonTasks: false, terminatedWithError: false, lastModifiedMs: Date.now() }
      ],
      errorTerminatedRoots: [],
      busyDaemonPids: new Set([4444]),
      idleDaemonTaskCount: 0
    };
    await controller.handleSwitch('a2', 'antigravity', false, { origin: 'cockpit' });
    assert.equal(switchCount, 0, 'active Antigravity chat must defer credential writes instead of cutting mid-turn');
    assert.equal(controller.getPendingAntigravityDrain()?.targetProfileId, 'a2');
    assert.equal(sidebarFrames[sidebarFrames.length - 1]?.antigravity?.pendingDrain?.targetProfileId, 'a2');

    // 2. Clean turn settlement (NO_TOOL_CALL / zero errors) -> executes silent boundary cut with ZERO resume message
    currentInspection = {
      daemonsQueried: 1,
      blockingCascades: [],
      resumeCandidates: [],
      errorTerminatedRoots: [],
      busyDaemonPids: new Set(),
      idleDaemonTaskCount: 0
    };
    await controller.pollAntigravityDrainOnce();
    assert.equal(activeAgyId, 'a2', 'turn settlement must complete deferred Antigravity switch');
    assert.equal(controller.getPendingAntigravityDrain(), null);
    assert.equal(resumeCalls.length, 0, 'clean boundary turn completion must NOT send a resume message');

    // 3. Running /goal + /grill-me waiting prompt -> Cut Now swaps, waits for MCPs READY, resumes ONLY /goal (never /grill-me!)
    activeAgyId = 'a1';
    currentInspection = {
      daemonsQueried: 1,
      blockingCascades: [
        { cascadeId: 'goal-1', daemon: mockDaemon, isWaitingOnUser: false, isRunning: true, isSubagent: false, hasDaemonTasks: false, terminatedWithError: false, lastModifiedMs: Date.now() },
        { cascadeId: 'grill-1', daemon: mockDaemon, isWaitingOnUser: true, isRunning: true, isSubagent: false, hasDaemonTasks: false, terminatedWithError: false, lastModifiedMs: Date.now() }
      ],
      resumeCandidates: [
        { cascadeId: 'goal-1', daemon: mockDaemon, isWaitingOnUser: false, isRunning: true, isSubagent: false, hasDaemonTasks: false, terminatedWithError: false, lastModifiedMs: Date.now() }
      ],
      errorTerminatedRoots: [],
      busyDaemonPids: new Set([4444]),
      idleDaemonTaskCount: 0
    };
    await controller.handleSwitch('a2', 'antigravity', false, { origin: 'cockpit' });
    assert.equal(controller.getPendingAntigravityDrain()?.hasWaitingPrompt, true);
    await controller.handleCutNowAntigravity();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(activeAgyId, 'a2');
    assert.equal(mcpWaits.length, 1, 'Cut Now auto-resume must wait for GetMcpServerStates READY before waking cascade');
    assert.equal(resumeCalls.length, 1);
    assert.equal(resumeCalls[0].cascadeId, 'goal-1', 'must auto-resume running /goal and NEVER auto-answer /grill-me');

    // 4. Paid -> Free Cut Now pauses cleanly (no auto-resume)
    activeAgyId = 'a1';
    resumeCalls.length = 0;
    mcpWaits.length = 0;
    await controller.handleSwitch('a3', 'antigravity', false, { origin: 'cockpit' });
    await controller.handleCutNowAntigravity();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(activeAgyId, 'a3');
    assert.equal(resumeCalls.length, 0, 'PRO -> FREE Cut Now in smart mode must pause cleanly without auto-resuming');

    // 5. Idle chat holding daemon task (backgroundTaskCount > 0) does NOT hang drain and surfaces honest cue
    activeAgyId = 'a1';
    currentInspection = {
      daemonsQueried: 1,
      blockingCascades: [],
      resumeCandidates: [],
      errorTerminatedRoots: [],
      busyDaemonPids: new Set(),
      idleDaemonTaskCount: 1
    };
    await controller.handleSwitch('a2', 'antigravity', false, { origin: 'cockpit' });
    assert.equal(activeAgyId, 'a2', 'idle background daemon task must NOT hang Deferred Drain');
    assert.match(progressTitles[progressTitles.length - 1], /bg tasks reset by agy/);

    // 6. Autopilot Relay: <=5% during active /goal defers with Antigravity drain lease; 0% quota stop auto-resumes on Account B
    activeAgyId = 'a1';
    failoverRail.antigravity = { enabled: true, queue: ['a2'] };
    controller.lastAutoFailoverAt.antigravity = 0;
    try { fs.rmSync(path.join(tmpHome, '.gemini', 'charlier', 'failover-antigravity.last.json'), { force: true }); } catch {}
    currentInspection = {
      daemonsQueried: 1,
      blockingCascades: [
        { cascadeId: 'goal-auto', daemon: mockDaemon, isWaitingOnUser: false, isRunning: true, isSubagent: false, hasDaemonTasks: false, terminatedWithError: false, lastModifiedMs: Date.now() }
      ],
      resumeCandidates: [
        { cascadeId: 'goal-auto', daemon: mockDaemon, isWaitingOnUser: false, isRunning: true, isSubagent: false, hasDaemonTasks: false, terminatedWithError: false, lastModifiedMs: Date.now() }
      ],
      errorTerminatedRoots: [],
      busyDaemonPids: new Set([4444]),
      idleDaemonTaskCount: 0
    };
    await controller.evaluateAutoFailover('antigravity', {
      liveMetrics: { plan: 'PRO', gemini: '12%', claudeGpt: '80%', argon: '--', updatedAt: Date.now() }
    });
    const autoDrainRes = await controller.evaluateAutoFailover('antigravity', {
      liveMetrics: { plan: 'PRO', gemini: '4%', claudeGpt: '80%', argon: '--', updatedAt: Date.now() }
    });
    assert.equal(autoDrainRes.triggered, true);
    assert.equal(autoDrainRes.queuedForBoundary, true, 'Antigravity Autopilot at 4% must defer while /goal is running');
    assert.equal(
      fs.existsSync(path.join(tmpHome, '.gemini', 'charlier', 'failover-antigravity-drain.lease.json')),
      true,
      'Antigravity Autopilot drain must write cross-window drain lease'
    );

    // Now /goal hits 0% -> stops with EXECUTOR_TERMINATION_REASON_ERROR -> drains cleanly and auto-resumes on a2
    resumeCalls.length = 0;
    mcpWaits.length = 0;
    currentInspection = {
      daemonsQueried: 1,
      blockingCascades: [],
      resumeCandidates: [],
      errorTerminatedRoots: [
        { cascadeId: 'goal-auto', daemon: mockDaemon, isWaitingOnUser: false, isRunning: false, isSubagent: false, hasDaemonTasks: false, terminatedWithError: true, lastModifiedMs: Date.now() }
      ],
      busyDaemonPids: new Set(),
      idleDaemonTaskCount: 0
    };
    await controller.pollAntigravityDrainOnce();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(activeAgyId, 'a2');
    assert.equal(mcpWaits.length, 1);
    assert.equal(resumeCalls.length, 1);
    assert.equal(resumeCalls[0].cascadeId, 'goal-auto');
    assert.equal(resumeCalls[0].reason, 'usage_limit');

    // 7. Cancelling a Codex RE-AUTH modal must NOT erase an already-queued Codex drain
    await controller.handleSwitch('c2', 'codex', false, { origin: 'cockpit' });
    assert.equal(controller.getPendingCodexDrain()?.targetProfileId, 'c2');
    warnChoice = undefined; // user cancels RE-AUTH modal
    await controller.handleSwitch('c3-reauth', 'codex', false, { origin: 'cockpit' });
    assert.equal(
      controller.getPendingCodexDrain()?.targetProfileId,
      'c2',
      'cancelling a RE-AUTH switch modal must preserve any previously queued drain'
    );
    controller.clearPendingCodexDrain(false);
  } finally {
    vscode.workspace.getConfiguration = prevGetConfig;
    vscode.window.withProgress = prevWithProgress;
    vscode.window.showInformationMessage = prevShowInfo;
    vscode.window.showWarningMessage = prevShowWarn;
    vscode.window.setStatusBarMessage = prevSetStatusBar;
    vscode.window.terminals = prevTerms;
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile;
    controller.dispose();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('100% Auto Relay & UI Repaint hardening: multi-tab /grill-me 0% rescue, pendingAntigravityDrain 0% escalation, agy >=1.5.29 reconnect+chat restore, unfocused armed Relay, Codex 10%->0% cliff race, and B->C emergency relay', async () => {
  const fs = nodeRequire('fs');
  const os = nodeRequire('os');
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'charlier-relay-100pct-'));
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;

  const prevGetConfig = vscode.workspace.getConfiguration;
  const prevWithProgress = vscode.window.withProgress;
  const prevShowInfo = vscode.window.showInformationMessage;
  const prevShowWarn = vscode.window.showWarningMessage;
  const prevSetStatusBar = vscode.window.setStatusBarMessage;
  const prevTerms = vscode.window.terminals;

  vscode.workspace.getConfiguration = () => ({
    get(key, def) {
      if (key === 'antigravitySurgicalReload') return true;
      if (key === 'antigravitySwitchMode') return 'smart';
      if (key === 'antigravityMidTurnBehavior') return 'smart';
      if (key === 'codexSurgicalReload') return true;
      if (key === 'codexSwitchMode') return 'smart';
      if (key === 'codexMidTurnBehavior') return 'smart';
      if (key === 'autoFailoverThreshold') return 5;
      if (key === 'autoRefreshInterval') return 60;
      return def;
    }
  });
  vscode.window.withProgress = (_opts, task) => Promise.resolve(task({ report() {} }, {}));
  vscode.window.showInformationMessage = async () => undefined;
  vscode.window.showWarningMessage = async () => undefined;
  vscode.window.setStatusBarMessage = () => ({ dispose() {} });
  vscode.window.terminals = [];

  let activeAgyId = 'a1';
  let activeCodexId = 'c1';
  const agyProfiles = [
    { id: 'a1', name: 'Hortense', email: 'hortense@charlier.dev', authStatus: 'ok', cachedQuota: { plan: 'PRO', gemini: '12%', claudeGpt: '80%', argon: '--', updatedAt: Date.now() } },
    { id: 'a2', name: 'Renine', email: 'renine@charlier.dev', authStatus: 'ok', cachedQuota: { plan: 'ULTRA', gemini: '95%', claudeGpt: '95%', argon: '--', updatedAt: Date.now() } }
  ];
  const codexProfiles = [
    { id: 'c1', name: 'Sernine', email: 'sernine@charlier.dev', accountId: 'acc-1', authMode: 'chatgpt', authStatus: 'ok', cachedQuota: { plan: 'PLUS', codex5h: '12%', codex7d: '80%', updatedAt: Date.now() } },
    { id: 'c2', name: 'JeanD', email: 'jeand@daspry.dev', accountId: 'acc-2', authMode: 'chatgpt', authStatus: 'ok', cachedQuota: { plan: 'PLUS', codex5h: '90%', codex7d: '90%', updatedAt: 1 } }, // stale -> triggers slow probe!
    { id: 'c3', name: 'Victoire', email: 'victoire@charlier.dev', accountId: 'acc-3', authMode: 'chatgpt', authStatus: 'ok', cachedQuota: { plan: 'PLUS', codex5h: '95%', codex7d: '95%', updatedAt: Date.now() } }
  ];
  const failoverRail = {
    antigravity: { enabled: true, queue: ['a2'] },
    codex: { enabled: true, queue: ['c2', 'c3'] }
  };

  const mockDaemon = { pid: 7777, httpPort: 17777, csrfToken: 'csrf-7' };
  let currentInspection = {
    daemonsQueried: 1,
    blockingCascades: [],
    resumeCandidates: [],
    errorTerminatedRoots: [],
    busyDaemonPids: new Set(),
    idleDaemonTaskCount: 0
  };
  let lifecycleListener = null;
  const hydrateCalls = [];
  const mcpWaitArgs = [];
  const agyResumeCalls = [];
  const codexSwapCalls = [];
  let agyDetectedVer = { version: '1.5.29', forcesSessionEpochReload: true };
  let agyQuotaFetchCount = 0;

  const controller = new UIController(
    {
      getState: () => ({ activeProfileId: activeAgyId, activeCodexProfileId: activeCodexId, failoverRail }),
      saveState: (p) => {
        if (p.activeProfileId !== undefined) activeAgyId = p.activeProfileId;
        if (p.activeCodexProfileId !== undefined) activeCodexId = p.activeCodexProfileId;
      },
      listProfiles: () => agyProfiles,
      getFailoverRail: (p) => failoverRail[p],
      setFailoverRail: (p, r) => { failoverRail[p] = r; },
      getLiveSessionInfo: () => {
        const cur = agyProfiles.find((p) => p.id === activeAgyId);
        return { email: cur?.email || null, hasOAuthCreds: true, tokenExpiryDate: null, isExpired: false, authStatus: 'ok' };
      },
      getLiveSessionInfoAsync: async () => {
        const cur = agyProfiles.find((p) => p.id === activeAgyId);
        return { email: cur?.email || null, hasOAuthCreds: true, tokenExpiryDate: null, isExpired: false, authStatus: 'ok' };
      },
      autoSaveUnsavedActiveSessionAsync: async () => null,
      updateProfileCachedQuota: () => {},
      switchProfile: async (id) => {
        activeAgyId = id;
        return agyProfiles.find((p) => p.id === id);
      },
      setActiveCodexProfileId: (id) => { activeCodexId = id; },
      setSelectedProvider: () => {}
    },
    {
      getCachedSummary: () => ({ email: agyProfiles.find((p) => p.id === activeAgyId)?.email, planTier: 'PRO', groups: [], fetchedAt: 1 }),
      parseMetrics: () => ({ plan: 'PRO', gemini: '40%', claudeGpt: '40%', argon: '--', updatedAt: Date.now() }),
      invalidate: () => {},
      getQuotaSummary: async () => { agyQuotaFetchCount++; return null; },
      refreshInactiveProfile: async () => null,
      detectAgyVersionAsync: async () => agyDetectedVer,
      getMcpServerCountSnapshot: async () => 2,
      getMostRecentWorkspaceCascadeId: async () => 'chat-active-99',
      inspectAllActiveAntigravityCascades: async () => currentInspection,
      hydrateActiveDaemonInPlace: async (email, onHydrated, opts) => {
        hydrateCalls.push({ email, opts });
        opts?.onVerifiedMatch?.();
        onHydrated?.();
        return 'hydrated';
      },
      waitForMcpServersReady: async (daemons, maxWaitMs, expectedMinServers) => {
        mcpWaitArgs.push({ daemons, maxWaitMs, expectedMinServers });
        return true;
      },
      resumeAntigravityCascade: async (cascadeId, reason) => {
        agyResumeCalls.push({ cascadeId, reason });
        return 'agent-message';
      },
      respawnActiveDaemon: async () => 'respawned',
      formatResetCompact: () => '',
      buildAccountsHoverTooltip: () => 'agy-hover'
    },
    {
      listProfiles: () => codexProfiles,
      getLiveSessionInfo: () => {
        const cur = codexProfiles.find((p) => p.id === activeCodexId);
        return { email: cur?.email, accountId: cur?.accountId, authMode: 'chatgpt', hasOAuthCreds: true, tokenExpiryDate: null, isExpired: false, planTier: 'PLUS' };
      },
      findMatchingProfile: () => codexProfiles.find((p) => p.id === activeCodexId) || null,
      readDecodedActiveAuth: () => ({ authMode: 'chatgpt', planTier: 'PLUS' }),
      autoSaveUnsavedActiveSession: () => null,
      updateProfileCachedQuota: () => {},
      switchProfile: async (id) => {
        activeCodexId = id;
        return codexProfiles.find((p) => p.id === id);
      }
    },
    {
      getActiveTurnThreadIds: () => [],
      onTurnLifecycleEvent: (cb) => { lifecycleListener = cb; return () => {}; },
      getCachedMetric: () => ({ plan: 'PLUS', codex5h: '50%', codex7d: '50%', updatedAt: Date.now() }),
      primeActiveAccountKey: () => {},
      hotSwapCodexAppServer: async (authMode, opts) => {
        codexSwapCalls.push({ authMode, opts });
        return 'swapped';
      },
      refreshProfileQuota: async (id) => {
        // Simulate 45ms standby probe window during which `usage_limit` arrives!
        await new Promise((r) => setTimeout(r, 45));
        const p = codexProfiles.find((x) => x.id === id);
        if (p) p.cachedQuota = { plan: 'PLUS', codex5h: '90%', codex7d: '90%', updatedAt: Date.now() };
        return p?.cachedQuota || null;
      },
      invalidateCache: () => {},
      buildCodexHoverTooltip: () => 'cx-hover'
    }
  );
  controller.update = async () => {};

  try {
    // 1. Multi-tab /grill-me 0% rescue: Tab 1 hits 0% while Tab 2 holds unanswered /grill-me waitingSteps
    currentInspection = {
      daemonsQueried: 1,
      blockingCascades: [
        { cascadeId: 'goal-tab1', daemon: mockDaemon, isWaitingOnUser: false, isRunning: true, isSubagent: false, hasDaemonTasks: false, terminatedWithError: false, lastModifiedMs: Date.now() },
        { cascadeId: 'grill-tab2', daemon: mockDaemon, isWaitingOnUser: true, isRunning: true, isSubagent: false, hasDaemonTasks: false, terminatedWithError: false, lastModifiedMs: Date.now() }
      ],
      resumeCandidates: [
        { cascadeId: 'goal-tab1', daemon: mockDaemon, isWaitingOnUser: false, isRunning: true, isSubagent: false, hasDaemonTasks: false, terminatedWithError: false, lastModifiedMs: Date.now() }
      ],
      errorTerminatedRoots: [],
      busyDaemonPids: new Set([7777]),
      idleDaemonTaskCount: 0
    };
    await controller.evaluateAutoFailover('antigravity', {
      liveMetrics: { plan: 'PRO', gemini: '12%', claudeGpt: '80%', argon: '--', updatedAt: Date.now() }
    });
    const drainRes = await controller.evaluateAutoFailover('antigravity', {
      liveMetrics: { plan: 'PRO', gemini: '4%', claudeGpt: '80%', argon: '--', updatedAt: Date.now() }
    });
    assert.equal(drainRes.queuedForBoundary, true);

    // Tab 1 hits 0% error while Tab 2 is STILL sitting on /grill-me waiting prompt -> must rescue Tab 1 immediately!
    currentInspection = {
      daemonsQueried: 1,
      blockingCascades: [
        { cascadeId: 'grill-tab2', daemon: mockDaemon, isWaitingOnUser: true, isRunning: true, isSubagent: false, hasDaemonTasks: false, terminatedWithError: false, lastModifiedMs: Date.now() }
      ],
      resumeCandidates: [],
      errorTerminatedRoots: [
        { cascadeId: 'goal-tab1', daemon: mockDaemon, isWaitingOnUser: false, isRunning: false, isSubagent: false, hasDaemonTasks: false, terminatedWithError: true, lastModifiedMs: Date.now() }
      ],
      busyDaemonPids: new Set([7777]),
      idleDaemonTaskCount: 0
    };
    await controller.pollAntigravityDrainOnce();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(activeAgyId, 'a2', 'must rescue 0%-stopped Tab 1 immediately even while Tab 2 has an untouched /grill-me prompt');
    assert.equal(mcpWaitArgs[0]?.expectedMinServers, 2, 'must pass pre-switch MCP server snapshot count to waitForMcpServersReady');
    assert.deepEqual(agyResumeCalls.map((c) => c.cascadeId), ['goal-tab1'], 'must resume ONLY Tab 1 and never auto-answer Tab 2');

    // 2. agy >= 1.5.29 healthy same-tier idle switch fires immediate reconnect and trusts
    //    antigravity.reconnect's own workspaceState["lastConversationId"] (restoreCascadeId: null)
    //    so blank New Chat and non-project chats are never overwritten by older project chats.
    activeAgyId = 'a1';
    hydrateCalls.length = 0;
    currentInspection = {
      daemonsQueried: 1,
      blockingCascades: [],
      resumeCandidates: [],
      errorTerminatedRoots: [],
      busyDaemonPids: new Set(),
      idleDaemonTaskCount: 0
    };
    await controller.handleSwitch('a2', 'antigravity', false, { origin: 'cockpit' });
    assert.equal(hydrateCalls[0]?.opts?.reconnect, true, 'agy 1.5.29 smart mode must trigger immediate reconnect');
    assert.equal(hydrateCalls[0]?.opts?.restoreCascadeId, null, 'idle switch must pass restoreCascadeId: null so antigravity.reconnect keeps exact lastConversationId');

    // 3. Unfocused armed-Relay monitoring: skips when Relay OFF, polls local Antigravity daemon when Relay ARMED
    controller.windowFocused = false;
    controller.lastUserInteractionAt = Date.now() - 300_000;
    failoverRail.antigravity = { enabled: false, queue: ['a2'] };
    agyQuotaFetchCount = 0;
    await controller.runAutoRefreshTick();
    assert.equal(agyQuotaFetchCount, 0, 'unfocused tick must do zero work when Antigravity Relay is OFF');
    failoverRail.antigravity = { enabled: true, queue: ['a2'] };
    await controller.runAutoRefreshTick();
    assert.equal(agyQuotaFetchCount, 1, 'unfocused tick must monitor local Antigravity daemon when Relay is ARMED');

    // 4. Codex 10% -> 0% cliff race: usage_limit arriving during slow standby probe is accumulated & recovered!
    await controller.evaluateAutoFailover('codex', {
      liveMetrics: { plan: 'PLUS', codex5h: '12%', codex7d: '80%', updatedAt: Date.now() }
    });
    const cliffPromise = controller.evaluateAutoFailover('codex', {
      liveMetrics: { plan: 'PLUS', codex5h: '0%', codex7d: '80%', updatedAt: Date.now() }
    });
    await new Promise((r) => setTimeout(r, 15)); // inside the 45ms refreshProfileQuota probe
    lifecycleListener({ type: 'usage_limit', threadId: 'thread-cliff-1', remainingActiveCount: 0 });
    const cliffRes = await cliffPromise;
    assert.equal(cliffRes.triggered, true);
    assert.equal(activeCodexId, 'c2');
    assert.equal(codexSwapCalls[0]?.opts?.isUsageLimitRecovery, true, 'cliff race must preserve isUsageLimitRecovery=true');
    assert.deepEqual(
      codexSwapCalls[0]?.opts?.retryUsageLimitChatThreadIds,
      ['thread-cliff-1'],
      'accumulated usage_limit thread during in-flight standby probe must never be dropped'
    );

    // 5. Emergency B -> C hard-0% relay within 60s of A -> B succeeds (different activeProfileId from A's stamp!)
    failoverRail.codex = { enabled: true, queue: ['c3'] };
    const emergencyRes = await controller.evaluateAutoFailover('codex', {
      forceDepletedTrigger: { poolKey: 'codex5h', poolLabel: 'Codex limit', currPct: 0, prevPct: 1 },
      usageLimitThreadId: 'thread-b-zero'
    });
    assert.equal(emergencyRes.triggered, true, 'hard 0% on newly switched Account B must relay to Account C even within 60s of A->B');
    assert.equal(activeCodexId, 'c3');

    // 6. Strict N-window isolation: performSwitch never fans HasAuthToken out to sibling daemons
    activeAgyId = 'a1';
    hydrateCalls.length = 0;
    const siblingResumeDaemon = { pid: 8888, httpPort: 18888, csrfToken: 'csrf-sib-resume' };
    const siblingBusyOtherPid = 9999;
    await controller.handleSwitch('a2', 'antigravity', false, {
      forceImmediate: true,
      origin: 'cockpit',
      isUsageLimitRecovery: true,
      resumeAntigravityCascades: [{ cascadeId: 'sib-goal-1', daemon: siblingResumeDaemon }],
      skipSiblingDaemonPids: new Set([8888, siblingBusyOtherPid])
    });
    assert.notEqual(
      hydrateCalls[0]?.opts?.fanOutSiblings,
      true,
      'strict N-window isolation must never opt into sibling HasAuthToken fan-out'
    );

    // 7. Confirmed agy <= 1.5.25 skips Deferred Turn-Boundary Drain for true immediate ~15ms zero-reload mid-turn cut
    activeAgyId = 'a1';
    hydrateCalls.length = 0;
    agyDetectedVer = { version: '1.5.25', forcesSessionEpochReload: false };
    currentInspection = {
      daemonsQueried: 1,
      blockingCascades: [
        { cascadeId: 'legacy-running', daemon: mockDaemon, isWaitingOnUser: false, isRunning: true, isSubagent: false, hasDaemonTasks: false, terminatedWithError: false, lastModifiedMs: Date.now() }
      ],
      resumeCandidates: [
        { cascadeId: 'legacy-running', daemon: mockDaemon, isWaitingOnUser: false, isRunning: true, isSubagent: false, hasDaemonTasks: false, terminatedWithError: false, lastModifiedMs: Date.now() }
      ],
      errorTerminatedRoots: [],
      busyDaemonPids: new Set([7777]),
      idleDaemonTaskCount: 0
    };
    await controller.handleSwitch('a2', 'antigravity', false, { origin: 'cockpit' });
    assert.equal(activeAgyId, 'a2', 'confirmed agy <= 1.5.25 must cut immediately even mid-turn without queuing Deferred Drain');
    assert.equal(controller.getPendingAntigravityDrain(), null);
    assert.equal(hydrateCalls[0]?.opts?.reconnect, false, 'agy <= 1.5.25 healthy same-tier cut stays zero-reload');
  } finally {
    vscode.workspace.getConfiguration = prevGetConfig;
    vscode.window.withProgress = prevWithProgress;
    vscode.window.showInformationMessage = prevShowInfo;
    vscode.window.showWarningMessage = prevShowWarn;
    vscode.window.setStatusBarMessage = prevSetStatusBar;
    vscode.window.terminals = prevTerms;
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile;
    controller.dispose();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('click-1 active Antigravity health probe fallback, single-window Codex Status Bar, and deferred drain triggeredPoolKey guard', async () => {
  // 1. onRefreshSingle on active Antigravity calls probeActiveAccountHealth on click #1 when daemon returns empty groups
  const probeCalls = [];
  const profA = { id: 'p-act', name: 'Hero', email: 'hero@charlier.dev', cachedQuota: { plan: 'PRO', gemini: '50%', updatedAt: Date.now() } };
  const vault = {
    getState: () => ({ selectedProvider: 'antigravity', activeProfileId: 'p-act' }),
    getProfile: (id) => (id === 'p-act' ? profA : null),
    listProfiles: () => [profA],
    getLiveSessionInfoAsync: async () => ({ email: 'hero@charlier.dev', hasOAuthCreds: true, tokenExpiryDate: null, isExpired: false })
  };
  const quotaSvc = {
    getQuotaSummary: async () => ({ email: 'hero@charlier.dev', planTier: 'PRO', groups: [], fetchedAt: Date.now() }),
    probeActiveAccountHealth: async (_v, email, id) => {
      probeCalls.push({ email, id });
      return { authStatus: 'revoked', authErrorCode: 'invalid_grant' };
    },
    buildAccountsHoverTooltip: () => 'hover'
  };
  const codexSvc = {
    buildCodexHoverTooltip: () => 'hover'
  };
  const ctrl = new UIController(vault, quotaSvc, { listProfiles: () => [] }, codexSvc);
  ctrl.update = async () => {};
  const cbs = ctrl.getSidebarCallbacks();
  await cbs.onRefreshSingle('antigravity', 'p-act');
  assert.deepEqual(probeCalls, [{ email: 'hero@charlier.dev', id: 'p-act' }], 'empty active daemon refresh must trigger click-1 probeActiveAccountHealth fallback');

  // 2. Single-window weekly-only Codex account renders "7d 78%" on Status Bar (no fake 5h)
  const weeklyCodexProf = {
    id: 'cx-weekly',
    name: 'Weekly',
    email: 'weekly@charlier.dev',
    planOverride: 'FREE',
    cachedQuota: {
      plan: 'FREE',
      gemini: '--',
      claudeGpt: '--',
      argon: '--',
      codex5h: '--',
      codex7d: '78%',
      codex7dWindowMins: 10080,
      updatedAt: Date.now()
    }
  };
  ctrl.updateCodexStatusBar(
    [weeklyCodexProf],
    weeklyCodexProf,
    { email: 'weekly@charlier.dev', hasOAuthCreds: true, tokenExpiryDate: null, isExpired: false, planTier: 'FREE' },
    true,
    false,
    weeklyCodexProf.cachedQuota,
    true
  );
  assert.equal(ctrl.statusBarItem.text, '$(charlier-codex-prompt) Weekly · 7d 78%');

  // 3. Antigravity Status Bar partial 0% (G 0% · C 100%) uses critical foreground color without solid errorBackground
  const partialZeroProf = {
    id: 'p-pz',
    name: 'Sernine',
    email: 'sernine@charlier.dev',
    planOverride: 'PRO',
    cachedQuota: { plan: 'PRO', gemini: '0%', claudeGpt: '100%', argon: '--', updatedAt: Date.now() }
  };
  ctrl.updateAntigravityStatusBar(
    [partialZeroProf],
    partialZeroProf,
    { email: 'sernine@charlier.dev', hasOAuthCreds: true, tokenExpiryDate: null, isExpired: false },
    true,
    null,
    false,
    true,
    partialZeroProf.cachedQuota
  );
  assert.equal(ctrl.statusBarItem.text, '$(charlier-antigravity-star) Sernine · G 0% · C 100%');
  assert.equal(ctrl.statusBarItem.color?.id, 'charlier.quotaCritical');
  assert.equal(ctrl.statusBarItem.backgroundColor, undefined);

  // 4. pendingAntigravityDrain preserves triggeredPoolKey ('gemini') so executeDeferredAntigravityAutoFailover rejects a Gemini 0% / Claude 100% standby
  const fs = nodeRequire('fs');
  const os = nodeRequire('os');
  const path = nodeRequire('path');
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'charlier-drain-pool-'));
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;
  const prevShowWarn = vscode.window.showWarningMessage;
  const warns = [];
  vscode.window.showWarningMessage = async (msg) => { warns.push(msg); return undefined; };
  try {
    const activeP = { id: 'a1', name: 'Hero', email: 'a1@charlier.dev', planOverride: 'PRO', cachedQuota: { plan: 'PRO', gemini: '4%', claudeGpt: '100%', updatedAt: Date.now() } };
    const badStandby = { id: 'a2', name: 'ZeroGem', email: 'a2@charlier.dev', planOverride: 'PRO', cachedQuota: { plan: 'PRO', gemini: '0%', claudeGpt: '100%', updatedAt: Date.now() } };
    const goodStandby = { id: 'a3', name: 'HealthyGem', email: 'a3@charlier.dev', planOverride: 'PRO', cachedQuota: { plan: 'PRO', gemini: '80%', claudeGpt: '100%', updatedAt: Date.now() } };
    const switchedTo = [];
    const drainVault = {
      getState: () => ({ selectedProvider: 'antigravity', activeProfileId: 'a1', failoverRail: { antigravity: { enabled: true, queue: ['a2', 'a3'] } } }),
      listProfiles: () => [activeP, badStandby, goodStandby],
      getProfile: (id) => [activeP, badStandby, goodStandby].find((p) => p.id === id) || null,
      getFailoverRail: () => ({ enabled: true, queue: ['a2', 'a3'] })
    };
    const drainCtrl = new UIController(drainVault, quotaSvc, { listProfiles: () => [] }, codexSvc);
    drainCtrl.performSwitch = async (id) => { switchedTo.push(id); };
    await drainCtrl.executeDeferredAntigravityAutoFailover(
      {
        targetProfileId: 'a2',
        targetProfileName: 'ZeroGem',
        isAutoFailover: true,
        autoFailoverReason: 'Gemini hit 4%',
        triggeredPoolKey: 'gemini',
        origin: 'autopilot',
        queuedAt: Date.now(),
        activeCount: 1,
        hasWaitingPrompt: false,
        hasDaemonTasks: false,
        trackedRunningCascades: new Map(),
        pollTimer: null,
        pollInFlight: false
      },
      { triggerKind: 'boundary', resumeCascades: [], isUsageLimitRecovery: false, idleDaemonTaskCount: 0 }
    );
    assert.deepEqual(switchedTo, ['a3'], 'triggeredPoolKey=gemini must skip Gemini 0%/Claude 100% standby and pick HealthyGem');
    drainCtrl.dispose();
  } finally {
    vscode.window.showWarningMessage = prevShowWarn;
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile;
    ctrl.dispose();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('Wave 3 UI guards: onDaemonMismatch during active switch triggers respawn, Codex save forwards auth health, and usage_limit drain passes skipSiblingDaemonPids', async () => {
  // 1. onDaemonMismatch firing synchronously/fast while switchesInFlight STILL holds 'antigravity' must NOT be dropped
  let activeId = 'a1';
  let respawnCalls = 0;
  let capturedOnMismatch = null;
  const profiles = [
    { id: 'a1', name: 'One', email: 'one@charlier.dev', planOverride: 'PRO', cachedQuota: { plan: 'PRO', gemini: '50%', claudeGpt: '50%', updatedAt: Date.now() } },
    { id: 'a2', name: 'Two', email: 'two@charlier.dev', planOverride: 'PRO', cachedQuota: { plan: 'PRO', gemini: '90%', claudeGpt: '90%', updatedAt: Date.now() } }
  ];
  const vault = {
    getState: () => ({ selectedProvider: 'antigravity', activeProfileId: activeId }),
    listProfiles: () => profiles,
    getProfile: (id) => profiles.find((p) => p.id === id) || null,
    getLiveSessionInfoAsync: async () => ({ email: activeId === 'a1' ? 'one@charlier.dev' : 'two@charlier.dev', hasOAuthCreds: true, tokenExpiryDate: null, isExpired: false }),
    autoSaveUnsavedActiveSessionAsync: async () => null,
    switchProfile: async (id) => {
      activeId = id;
      return profiles.find((p) => p.id === id);
    },
    updateProfileCachedQuota: () => {},
    setActiveCodexProfileId: () => {}
  };
  const quotaSvc = {
    invalidate: () => {},
    getCachedSummary: () => null,
    getQuotaSummary: async () => null,
    getActiveAuthHealth: () => null,
    parseMetrics: () => ({ plan: 'PRO', gemini: '90%', claudeGpt: '90%', argon: '--', updatedAt: Date.now() }),
    refreshInactiveProfile: async () => null,
    detectAgyVersionAsync: async () => ({ version: '1.5.25', forcesSessionEpochReload: false }),
    getMostRecentWorkspaceCascadeId: async () => null,
    getMcpServerCountSnapshot: async () => 0,
    hydrateActiveDaemonInPlace: async (_email, _onSync, opts) => {
      capturedOnMismatch = opts?.onMismatch || null;
      // Fire mismatch WHILE performSwitch is still inside switchesInFlight!
      capturedOnMismatch?.();
      return 'hydrated';
    },
    respawnActiveDaemon: async () => {
      respawnCalls++;
      return 'respawned';
    },
    buildAccountsHoverTooltip: () => 'hover'
  };
  const ctrl = new UIController(vault, quotaSvc, { listProfiles: () => [] }, { buildCodexHoverTooltip: () => 'hover' });
  ctrl.update = async () => {};
  ctrl.switchesInFlight.add('antigravity');
  try {
    await ctrl.performSwitch('a2', 'antigravity', false, { forceImmediate: true });
  } finally {
    ctrl.switchesInFlight.delete('antigravity');
  }
  assert.equal(respawnCalls, 1, 'fast onDaemonMismatch during the active switch must trigger surgical respawnActiveDaemon');

  // 2. handleSaveCurrent forwards Codex activeAuthHealth into saveCurrentAsProfile
  const savedHints = [];
  const prevShowInput = vscode.window.showInputBox;
  vscode.window.showInputBox = async () => 'Broken Codex';
  try {
    const cxCtrl = new UIController(
      { getState: () => ({ selectedProvider: 'codex' }), listProfiles: () => [], setActiveCodexProfileId: () => {} },
      { buildAccountsHoverTooltip: () => 'hover' },
      {
        listProfiles: () => [],
        findMatchingProfile: () => null,
        getLiveSessionInfo: () => ({ email: 'broken@charlier.dev', hasOAuthCreds: true, tokenExpiryDate: null, isExpired: false }),
        saveCurrentAsProfile: (label, metric, hint) => {
          savedHints.push({ label, metric, hint });
          return { id: 'cx-b', name: label, email: 'broken@charlier.dev', authStatus: hint?.authStatus };
        }
      },
      {
        getCachedMetric: () => ({ plan: 'PRO', codex5h: '40%', codex7d: '40%', updatedAt: Date.now() }),
        getActiveAuthHealth: () => ({ authStatus: 'revoked', authErrorCode: 'token_revoked' }),
        invalidateCache: () => {},
        refreshProfileQuota: async () => null,
        buildCodexHoverTooltip: () => 'hover'
      }
    );
    cxCtrl.update = async () => {};
    await cxCtrl.handleSaveCurrent('codex');
    assert.equal(savedHints.length, 1);
    assert.equal(savedHints[0].hint?.authStatus, 'revoked', 'handleSaveCurrent must forward revoked authHealthHint');
    cxCtrl.dispose();
  } finally {
    vscode.window.showInputBox = prevShowInput;
  }

  // 3. executePendingAntigravityDrain passes skipSiblingDaemonPids on usage_limit too
  const switchOptsCaptured = [];
  ctrl.handleSwitch = async (_id, _prov, _cli, opts) => {
    switchOptsCaptured.push(opts);
  };
  ctrl.pendingAntigravityDrain = {
    targetProfileId: 'a2',
    targetProfileName: 'Two',
    isAutoFailover: false,
    origin: 'cockpit',
    queuedAt: Date.now(),
    activeCount: 1,
    hasWaitingPrompt: false,
    hasDaemonTasks: false,
    trackedRunningCascades: new Map(),
    pollTimer: null,
    pollInFlight: false
  };
  await ctrl.executePendingAntigravityDrain(
    'usage_limit',
    [],
    {
      blockingCascades: [],
      resumeCandidates: [],
      errorTerminatedRoots: [],
      busyDaemonPids: new Set([8888]),
      idleDaemonTaskCount: 0,
      hasWaitingPrompt: false
    }
  );
  assert.equal(switchOptsCaptured.length, 1);
  assert.equal(switchOptsCaptured[0]?.skipSiblingDaemonPids?.has(8888), true, 'usage_limit drain must forward busy sibling PIDs to skipSiblingDaemonPids');
  ctrl.dispose();
});

test('Relay simulation test picker (0% Cutoff vs 5% Drain + re-entry), deferred fromProfileId abort, B->C emergency cooldown, and stale-window metric guard', async () => {
  const fs = nodeRequire('fs');
  const os = nodeRequire('os');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'charlier-codex-e2e-'));
  const origHome = process.env.USERPROFILE;
  const origHomePosix = process.env.HOME;
  const origShowQuickPick = vscode.window.showQuickPick;
  const origShowWarning = vscode.window.showWarningMessage;
  const origShowError = vscode.window.showErrorMessage;
  const origSetStatusBar = vscode.window.setStatusBarMessage;
  const origWithProgress = vscode.window.withProgress;
  const origTerminals = vscode.window.terminals;
  process.env.USERPROFILE = tmpDir;
  process.env.HOME = tmpDir;
  try {
    let quickPickCalls = [];
    let nextQuickPickChoice = null;
    const warnings = [];
    const errors = [];
    vscode.window.showQuickPick = async (items) => {
      quickPickCalls.push(items);
      return nextQuickPickChoice ? items.find((i) => i.mode === nextQuickPickChoice) : undefined;
    };
    vscode.window.showWarningMessage = async (m) => {
      warnings.push(m);
      return undefined;
    };
    vscode.window.showErrorMessage = async (m) => {
      errors.push(m);
      return undefined;
    };
    vscode.window.setStatusBarMessage = () => ({ dispose() {} });
    vscode.window.withProgress = (_o, task) => Promise.resolve(task({ report() {} }));
    vscode.window.terminals = [];

    const now = Date.now();
    const pA = { id: 'cx-a', name: 'Plus A', email: 'a@charlier.dev', accountId: 'acc-a', planOverride: 'PLUS', authMode: 'chatgpt', authStatus: 'ok', cachedQuota: { plan: 'PLUS', codex5h: '0%', codex7d: '90%', updatedAt: now + 5000 } };
    const pB = { id: 'cx-b', name: 'Plus B', email: 'b@charlier.dev', accountId: 'acc-b', planOverride: 'PLUS', authMode: 'chatgpt', authStatus: 'ok', cachedQuota: { plan: 'PLUS', codex5h: '95%', codex7d: '95%', updatedAt: now } };
    const pC = { id: 'cx-c', name: 'Plus C', email: 'c@charlier.dev', accountId: 'acc-c', planOverride: 'PLUS', authMode: 'chatgpt', authStatus: 'ok', cachedQuota: { plan: 'PLUS', codex5h: '90%', codex7d: '90%', updatedAt: now } };
    let activeId = 'cx-a';
    let activeTurns = ['t-live'];
    let railState = { enabled: false, queue: ['cx-b', 'cx-c'] };
    const swapLog = [];
    const quotaWriteLog = [];

    const vaultMock = {
      getState: () => ({ activeProfileId: null, activeCodexProfileId: activeId, failoverRail: { antigravity: { enabled: false, queue: [] }, codex: railState } }),
      saveState: (patch) => { if (patch.failoverRail?.codex) railState = patch.failoverRail.codex; },
      listProfiles: () => [],
      getLiveSessionInfo: () => ({ email: null, hasOAuthCreds: false }),
      setActiveCodexProfileId: (id) => { activeId = id; },
      getFailoverRail: (p) => (p === 'codex' ? railState : { enabled: false, queue: [] }),
      setFailoverRail: (p, r) => { if (p === 'codex') railState = { enabled: Boolean(r.enabled), queue: [...r.queue] }; },
      pruneProfileFromFailoverRail: (p, id) => { if (p === 'codex') railState = { ...railState, queue: railState.queue.filter((x) => x !== id) }; }
    };
    const codexVaultMock = {
      listProfiles: () => [pA, pB, pC],
      getLiveSessionInfo: () => {
        const cur = [pA, pB, pC].find((p) => p.id === activeId);
        return { email: cur.email, accountId: cur.accountId, planTier: cur.planOverride, authMode: 'chatgpt', hasOAuthCreds: true };
      },
      findMatchingProfile: () => [pA, pB, pC].find((p) => p.id === activeId),
      autoSaveUnsavedActiveSession: () => null,
      switchProfile: async (id) => { activeId = id; return [pA, pB, pC].find((p) => p.id === id); },
      readDecodedActiveAuth: () => ({ authMode: 'chatgpt', planTier: 'PLUS', accountId: [pA, pB, pC].find((p) => p.id === activeId).accountId }),
      updateProfileCachedQuota: (id, m) => { quotaWriteLog.push({ id, m }); },
      invalidateLiveSessionCache: () => {}
    };
    const codexQuotaMock = {
      getActiveTurnThreadIds: () => [...activeTurns],
      getWaitingForUserThreadIds: () => [],
      getObservedGoalThreadIds: () => [],
      getPendingExternalAuthSync: () => null,
      // Stale Window A cache (updatedAt = now, older than pA's fresher 0% disk snapshot at now + 5000)
      getCachedMetric: () => ({ plan: 'PLUS', codex5h: '80%', codex7d: '90%', updatedAt: now }),
      hotSwapCodexAppServer: async (mode, opts) => { swapLog.push({ mode, opts, activeId }); return 'swapped'; },
      primeActiveAccountKey: () => {},
      refreshProfileQuota: async () => null,
      invalidateCache: () => {},
      getActiveQuotaSummary: async () => null,
      buildCodexHoverTooltip: () => 'hover'
    };

    const ctrl = new UIController(vaultMock, { getCachedSummary: () => null, buildAccountsHoverTooltip: () => 'hover' }, codexVaultMock, codexQuotaMock);
    ctrl.update = async () => {};
    ctrl.refreshQuota = async () => {};

    // 1. Mid-turn Test Autopilot Relay Cut -> picker selects 0% Hard Cutoff -> immediate cut + isUsageLimitRecovery=true, zero cooldown, stale metric does NOT clobber fresher disk 0%
    nextQuickPickChoice = 'cutoff';
    await ctrl.handleTestAutoFailover('codex');
    assert.equal(quickPickCalls.length, 1, 'mid-turn Test Autopilot Relay Cut must show 2-option picker');
    assert.deepEqual(errors, [], '0% cutoff test must produce zero switch errors');
    assert.deepEqual(warnings, [], '0% cutoff test must produce zero skip warnings');
    assert.equal(swapLog.length, 1, '0% cutoff test must execute immediately without queuing drain');
    assert.equal(swapLog[0].opts.isUsageLimitRecovery, true, '0% cutoff test must set isUsageLimitRecovery=true');
    assert.deepEqual(swapLog[0].opts.retryUsageLimitChatThreadIds, ['t-live'], '0% cutoff test must forward active turns for auto-resume');
    assert.equal(ctrl.lastAutoFailoverAt.codex, 0, '0% cutoff test must never pollute 60s cooldown');
    assert.equal(quotaWriteLog.filter((w) => w.id === 'cx-a').length, 0, 'stale Window A cachedActiveMetric must NOT clobber fresher disk snapshot');

    // 2. Mid-turn Test Autopilot Relay Cut -> picker selects 5% Soft Drain -> queues drain, and 2nd invocation cuts cleanly instead of duplicating
    activeId = 'cx-a';
    railState = { enabled: false, queue: ['cx-b', 'cx-c'] };
    swapLog.length = 0;
    nextQuickPickChoice = 'drain';
    await ctrl.handleTestAutoFailover('codex');
    assert.equal(ctrl.getPendingCodexDrain()?.targetProfileId, 'cx-b', '5% drain test must queue drain');
    assert.equal(swapLog.length, 0);
    await ctrl.handleTestAutoFailover('codex');
    assert.equal(swapLog.length, 1, '2nd Test Autopilot Relay Cut while test drain is queued must execute Cut Now cleanly');
    assert.equal(ctrl.getPendingCodexDrain(), null);

    // 3. Idle Test Autopilot Relay Cut skips picker completely
    activeId = 'cx-a';
    railState = { enabled: false, queue: ['cx-b', 'cx-c'] };
    activeTurns = [];
    swapLog.length = 0;
    const beforePicks = quickPickCalls.length;
    await ctrl.handleTestAutoFailover('codex');
    assert.equal(quickPickCalls.length, beforePicks, 'idle Test Autopilot Relay Cut must skip picker');
    assert.equal(swapLog.length, 1);

    // 4. pendingCodexUsageLimitChats must NOT accumulate when Relay is OFF and no drain is queued
    railState = { enabled: false, queue: ['cx-b'] };
    ctrl.handleCodexTurnLifecycleEvent({ type: 'usage_limit', threadId: 't-ignored', remainingActiveCount: 0 });
    assert.equal(ctrl.pendingCodexUsageLimitChats.size, 0, 'usage_limit while Relay is OFF must not leak into pendingCodexUsageLimitChats');

    // 5. executeDeferredCodexAutoFailover aborts cleanly if active profile changed externally during drain (fromProfileId mismatch)
    railState = { enabled: true, queue: ['cx-b', 'cx-c'] };
    activeId = 'cx-c';
    swapLog.length = 0;
    await ctrl.executeDeferredCodexAutoFailover(
      {
        targetProfileId: 'cx-b',
        targetProfileName: 'Plus B',
        fromProfileId: 'cx-a',
        isAutoFailover: true,
        origin: 'autopilot',
        queuedAt: now,
        drainedThreadIds: new Set(['t1']),
        usageLimitThreadIds: new Set(),
        usageLimitGoalIds: new Set(),
        boundaryTimer: null
      },
      { triggerKind: 'boundary', boundaryDrainedThreadIds: ['t1'], usageLimitChatThreadIds: [], usageLimitGoalThreadIds: [], isUsageLimitRecovery: false }
    );
    assert.equal(swapLog.length, 0, 'deferred drain must abort if sibling window already switched active profile A -> C');

    // 6. executeDeferredCodexAutoFailover allows B -> C emergency 0% failover within 60s of A -> B
    activeId = 'cx-b';
    ctrl.lastAutoFailoverAt.codex = Date.now();
    ctrl.lastAutoFailoverFromProfileId.codex = 'cx-a';
    await ctrl.executeDeferredCodexAutoFailover(
      {
        targetProfileId: 'cx-c',
        targetProfileName: 'Plus C',
        fromProfileId: 'cx-b',
        isAutoFailover: true,
        origin: 'autopilot',
        queuedAt: now,
        drainedThreadIds: new Set(['t2']),
        usageLimitThreadIds: new Set(['t2']),
        usageLimitGoalIds: new Set(),
        boundaryTimer: null
      },
      { triggerKind: 'usage_limit', boundaryDrainedThreadIds: ['t2'], usageLimitChatThreadIds: ['t2'], usageLimitGoalThreadIds: [], isUsageLimitRecovery: true }
    );
    assert.equal(swapLog.length, 1, 'deferred B -> C emergency 0% failover must bypass A -> B 60s cooldown');
    assert.equal(activeId, 'cx-c');

    ctrl.dispose();
  } finally {
    vscode.window.showQuickPick = origShowQuickPick;
    vscode.window.showWarningMessage = origShowWarning;
    vscode.window.showErrorMessage = origShowError;
    vscode.window.setStatusBarMessage = origSetStatusBar;
    vscode.window.withProgress = origWithProgress;
    vscode.window.terminals = origTerminals;
    if (origHome !== undefined) process.env.USERPROFILE = origHome;
    if (origHomePosix !== undefined) process.env.HOME = origHomePosix;
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('Antigravity end-to-end hardening: unknown agy fails safe to reconnect, Cut Now merges errorTerminatedRoots, local restoreCascadeId beats sibling, transient daemonsQueried=0 retries, failoverInFlight preserves drain, and dual-window external sync mirrors Codex', async () => {
  const now = Date.now();
  const profA = {
    id: 'agy-a',
    name: 'Pro A',
    email: 'a@charlier.dev',
    authStatus: 'ok',
    cachedQuota: { plan: 'PRO', gemini: '20%', claudeGpt: '40%', argon: '--', updatedAt: now + 5000 }
  };
  const profB = {
    id: 'agy-b',
    name: 'Pro B',
    email: 'b@charlier.dev',
    authStatus: 'ok',
    cachedQuota: { plan: 'PRO', gemini: '95%', claudeGpt: '95%', argon: '--', updatedAt: now }
  };
  let activeId = 'agy-a';
  let liveEmail = 'a@charlier.dev';
  const quotaWrites = [];
  const hydrateCalls = [];
  const resumeCalls = [];
  const localDaemon = { httpPort: 6101, pid: 2101, csrfToken: 'tok-local' };
  const siblingDaemon = { httpPort: 6102, pid: 2102, csrfToken: 'tok-sib' };
  let detectedAgyVer = { version: null, forcesSessionEpochReload: false };
  let allInspection = {
    daemonsQueried: 1,
    blockingCascades: [],
    resumeCandidates: [],
    errorTerminatedRoots: [],
    busyDaemonPids: new Set(),
    idleDaemonTaskCount: 0
  };
  let localInspection = {
    daemonsQueried: 1,
    blockingCascades: [],
    resumeCandidates: [],
    errorTerminatedRoots: [],
    busyDaemonPids: new Set(),
    idleDaemonTaskCount: 0
  };
  let liveDaemonPresent = true;

  const vaultMock = {
    getState: () => ({ selectedProvider: 'antigravity', activeProfileId: activeId }),
    listProfiles: () => [profA, profB],
    getProfile: (id) => [profA, profB].find((p) => p.id === id) || null,
    getLiveSessionInfo: () => ({ email: liveEmail, hasOAuthCreds: true, authStatus: 'ok' }),
    getLiveSessionInfoAsync: async () => ({ email: liveEmail, hasOAuthCreds: true, authStatus: 'ok' }),
    getProfileRefreshToken: () => 'rt-ok',
    autoSaveUnsavedActiveSession: () => null,
    autoSaveUnsavedActiveSessionAsync: async () => null,
    updateProfileCachedQuota: (id, m) => { quotaWrites.push({ id, m }); },
    updateProfileAuthHealth: () => {},
    switchProfile: async (id) => {
      activeId = id;
      const p = [profA, profB].find((x) => x.id === id);
      liveEmail = p.email;
      return p;
    },
    saveState: () => {},
    setSelectedProvider: () => {},
    getFailoverRail: () => ({ enabled: false, queue: [] }),
    setFailoverRail: () => {},
    pruneProfileFromFailoverRail: () => {},
    invalidateLiveSessionCache: () => {}
  };
  const quotaMock = {
    getCachedSummary: () => ({
      email: 'a@charlier.dev',
      planTier: 'PRO',
      groups: [{ displayName: 'Gemini Models', buckets: [{ window: '5h', remainingFraction: 0.8 }] }],
      fetchedAt: now // stale vs profA's disk snapshot at now + 5000
    }),
    parseMetrics: (s) => ({ plan: s.planTier, gemini: '80%', claudeGpt: '80%', argon: '--', updatedAt: s.fetchedAt || now }),
    invalidate: () => {},
    detectAgyVersionAsync: async () => detectedAgyVer,
    getLocalHubPids: () => new Set([2101]),
    hasLiveDaemons: () => liveDaemonPresent,
    resolveLocalWindowDaemonAsync: async () => localDaemon,
    getMostRecentWorkspaceCascadeId: async () => 'cid-local-workspace',
    getMcpServerCountSnapshot: async () => 1,
    inspectAllActiveAntigravityCascades: async () => allInspection,
    inspectLocalAntigravityCascades: async () => localInspection,
    hydrateActiveDaemonInPlace: async (email, _cb, opts) => {
      hydrateCalls.push({ email, opts });
      opts?.onVerifiedMatch?.();
      return 'hydrated';
    },
    waitForMcpServersReady: async () => true,
    resumeAntigravityCascade: async (cid, reason, daemon) => {
      resumeCalls.push({ cid, reason, daemon });
      return 'agent-message';
    },
    respawnActiveDaemon: async () => 'respawned',
    refreshInactiveProfile: async () => null,
    getQuotaSummary: async () => null,
    formatResetCompact: () => '',
    buildAccountsHoverTooltip: () => 'hover'
  };
  const codexVaultMock = {
    listProfiles: () => [],
    getLiveSessionInfo: () => ({ isAuthenticated: false }),
    findMatchingProfile: () => null
  };
  const codexQuotaMock = {
    getCachedMetric: () => null,
    buildCodexHoverTooltip: () => 'hover'
  };

  const origShowError = vscode.window.showErrorMessage;
  const origSetStatusBar = vscode.window.setStatusBarMessage;
  const origWithProgress = vscode.window.withProgress;
  const errors = [];
  vscode.window.showErrorMessage = async (msg) => { errors.push(msg); return undefined; };
  vscode.window.setStatusBarMessage = () => ({ dispose() {} });
  vscode.window.withProgress = async (_opts, task) => task({ report() {} });

  const ctrl = new UIController(vaultMock, quotaMock, codexVaultMock, codexQuotaMock);
  ctrl.update = async () => {};
  const sidebarStates = [];
  ctrl.attachSidebar({ render: (s) => sidebarStates.push(s), notifyLiveCut: () => {} });

  try {
    // 1. Unknown agy version fails safe to reconnect=true, sibling-PID resumed cascade never leaks into
    //    Window 1 restoreCascadeId (stays null so antigravity.reconnect keeps Window 1's own lastConversationId),
    //    and stale cachedSummary does not clobber fresher profA disk snapshot
    await ctrl.handleSwitch('agy-b', 'antigravity', false, {
      forceImmediate: true,
      resumeAntigravityCascades: [{ cascadeId: 'cid-sibling', daemon: siblingDaemon }]
    });
    assert.deepEqual(errors, [], 'Antigravity switch must produce zero errors');
    assert.equal(hydrateCalls.length, 1);
    assert.equal(hydrateCalls[0].opts.reconnect, true, 'unknown agy version must fail safe to reconnect=true');
    assert.equal(
      hydrateCalls[0].opts.restoreCascadeId,
      null,
      'Window 1 must never restore a sibling Window 2 cascadeId (trusts local lastConversationId instead)'
    );
    assert.equal(
      quotaWrites.filter((w) => w.id === 'agy-a').length,
      0,
      'stale outgoing Antigravity cachedSummary must not clobber fresher disk snapshot'
    );

    // 2. Transient daemonsQueried=0 while live daemons exist retries poll instead of firing premature boundary cut; failoverInFlight preserves drain; Cut Now merges errorTerminatedRoots
    activeId = 'agy-a';
    liveEmail = 'a@charlier.dev';
    detectedAgyVer = { version: '1.5.30', forcesSessionEpochReload: true };
    hydrateCalls.length = 0;
    resumeCalls.length = 0;
    const busyLocal = {
      daemonsQueried: 1,
      blockingCascades: [{ cascadeId: 'cid-run', daemon: localDaemon, isWaitingOnUser: false, isRunning: true, isSubagent: false, hasDaemonTasks: false, terminatedWithError: false, lastModifiedMs: now }],
      resumeCandidates: [{ cascadeId: 'cid-run', daemon: localDaemon, isWaitingOnUser: false, isRunning: true, isSubagent: false, hasDaemonTasks: false, terminatedWithError: false, lastModifiedMs: now }],
      errorTerminatedRoots: [],
      busyDaemonPids: new Set([2101]),
      idleDaemonTaskCount: 0
    };
    localInspection = busyLocal;
    allInspection = busyLocal;
    await ctrl.handleSwitch('agy-b', 'antigravity', false);
    assert.ok(ctrl.getPendingAntigravityDrain(), 'busy agy 1.5.30 switch must queue drain');

    // Transient RPC timeout (daemonsQueried === 0 while live daemons exist) must NOT cut
    const emptyTimeout = { daemonsQueried: 0, blockingCascades: [], resumeCandidates: [], errorTerminatedRoots: [], busyDaemonPids: new Set(), idleDaemonTaskCount: 0 };
    localInspection = emptyTimeout;
    allInspection = emptyTimeout;
    await ctrl.pollAntigravityDrainOnce();
    assert.ok(ctrl.getPendingAntigravityDrain(), 'daemonsQueried=0 with live daemons must retry poll instead of prematurely cutting');
    assert.equal(hydrateCalls.length, 0);

    // Active failoverInFlight must preserve pending auto-drain instead of dropping it
    ctrl.pendingAntigravityDrain.isAutoFailover = true;
    ctrl.failoverInFlight.add('antigravity');
    await ctrl.executePendingAntigravityDrain('boundary', [], localInspection);
    assert.ok(ctrl.getPendingAntigravityDrain(), 'executePendingAntigravityDrain must keep drain intact while failoverInFlight is active');
    ctrl.failoverInFlight.delete('antigravity');
    ctrl.pendingAntigravityDrain.isAutoFailover = false;

    // Cut Now between polls when tracked cascade just hit 0% errorTerminatedRoots must still auto-resume it!
    localInspection = {
      daemonsQueried: 1,
      blockingCascades: [],
      resumeCandidates: [],
      errorTerminatedRoots: [{ cascadeId: 'cid-run', daemon: localDaemon, isWaitingOnUser: false, isRunning: false, isSubagent: false, hasDaemonTasks: false, terminatedWithError: true, lastModifiedMs: Date.now() }],
      busyDaemonPids: new Set(),
      idleDaemonTaskCount: 0
    };
    allInspection = localInspection;
    await ctrl.handleCutNowAntigravity();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(hydrateCalls.length, 1);
    assert.equal(resumeCalls.length, 1, 'Cut Now must merge errorTerminatedRoots so 0%-stopped cascade auto-resumes');
    assert.equal(resumeCalls[0].cid, 'cid-run');

    // 3. Dual-window Antigravity external auth sync:
    // (a) Same-email routine OAuth refresh -> no-op (zero reconnect)
    hydrateCalls.length = 0;
    resumeCalls.length = 0;
    liveEmail = 'b@charlier.dev';
    assert.equal(await ctrl.syncExternalAntigravityAuthChange(), false, 'same-email OAuth refresh must not reconnect');
    assert.equal(hydrateCalls.length, 0);

    // (b) Idle Window B when Window A switches B -> A -> immediate localOnly hydration + reconnect trusting lastConversationId
    liveEmail = 'a@charlier.dev';
    localInspection = { daemonsQueried: 1, blockingCascades: [], resumeCandidates: [], errorTerminatedRoots: [], busyDaemonPids: new Set(), idleDaemonTaskCount: 0 };
    assert.equal(await ctrl.syncExternalAntigravityAuthChange(), 'synced');
    assert.equal(hydrateCalls.length, 1);
    assert.equal(hydrateCalls[0].opts.localOnly, true, 'Window B external sync must be localOnly (never bounce back to Window A)');
    assert.equal(hydrateCalls[0].opts.reconnect, true, 'Idle Window B on agy >= 1.5.26 must reconnect immediately');
    assert.equal(hydrateCalls[0].opts.restoreCascadeId, null, 'Idle Window B sync must trust antigravity.reconnect lastConversationId');

    // (c) Busy Window B when Window A switches A -> B -> defers into pendingAntigravityExternalSync, then Cut Now hydrates localOnly + auto-resumes!
    hydrateCalls.length = 0;
    resumeCalls.length = 0;
    liveEmail = 'b@charlier.dev';
    localInspection = {
      daemonsQueried: 1,
      blockingCascades: [{ cascadeId: 'cid-winb-busy', daemon: localDaemon, isWaitingOnUser: false, isRunning: true, isSubagent: false, hasDaemonTasks: false, terminatedWithError: false, lastModifiedMs: Date.now() }],
      resumeCandidates: [{ cascadeId: 'cid-winb-busy', daemon: localDaemon, isWaitingOnUser: false, isRunning: true, isSubagent: false, hasDaemonTasks: false, terminatedWithError: false, lastModifiedMs: Date.now() }],
      errorTerminatedRoots: [],
      busyDaemonPids: new Set([2101]),
      idleDaemonTaskCount: 0
    };
    assert.equal(await ctrl.syncExternalAntigravityAuthChange(), 'deferred');
    assert.equal(hydrateCalls.length, 0, 'Busy Window B must NOT kill its own active turn when Window A switches');
    assert.equal(ctrl.getPendingAntigravityExternalSync()?.targetProfileName, 'Pro B');

    // Autopilot evaluateAutoFailover must bail while external sync is pending (no premature B -> C)
    const evalSkipped = await ctrl.evaluateAutoFailover('antigravity');
    assert.equal(evalSkipped.triggered, false);
    assert.equal(evalSkipped.skippedReason, 'external-sync-pending');

    await ctrl.handleCutNowAntigravity();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(ctrl.getPendingAntigravityExternalSync(), null);
    assert.equal(hydrateCalls.length, 1);
    assert.equal(hydrateCalls[0].opts.localOnly, true);
    assert.equal(resumeCalls.length, 1);
    assert.equal(resumeCalls[0].cid, 'cid-winb-busy');
  } finally {
    ctrl.dispose();
    vscode.window.showErrorMessage = origShowError;
    vscode.window.setStatusBarMessage = origSetStatusBar;
    vscode.window.withProgress = origWithProgress;
  }
});

test('Optimistic instant Antigravity auto-resume, busy sibling N-window Hero pinning without auth bleed, and blank-canvas Add Account copy', async () => {
  const now = Date.now();
  const profA = {
    id: 'agy-a',
    name: 'Sernine Pro',
    email: 'a@charlier.dev',
    authStatus: 'ok',
    cachedQuota: { plan: 'PRO', gemini: '80%', gemini5h: '80%', claude: '75%', updatedAt: now }
  };
  const profB = {
    id: 'agy-b',
    name: 'Hortense Unverified',
    email: 'b@charlier.dev',
    authStatus: 'unverified',
    authErrorCode: 'VALIDATION_REQUIRED',
    cachedQuota: { plan: 'PRO', gemini: '90%', gemini5h: '90%', claude: '90%', updatedAt: now }
  };
  const codexA = {
    id: 'cx-a',
    name: 'Sernine Plus',
    email: 'cx-a@charlier.dev',
    accountId: 'acc-a',
    authMode: 'chatgpt',
    authStatus: 'ok',
    cachedQuota: { plan: 'PLUS', codex5h: '72%', codex7d: '88%', updatedAt: now }
  };
  const codexB = {
    id: 'cx-b',
    name: 'Hortense Revoked',
    email: 'cx-b@charlier.dev',
    accountId: 'acc-b',
    authMode: 'chatgpt',
    authStatus: 'revoked',
    cachedQuota: { plan: 'PLUS', codex5h: '95%', codex7d: '95%', updatedAt: now }
  };

  let activeAgyId = 'agy-a';
  let agyLiveEmail = 'a@charlier.dev';
  let codexLive = { email: 'cx-b@charlier.dev', accountId: 'acc-b', hasOAuthCreds: true, authMode: 'chatgpt' };
  const stateWrites = [];
  const authHealthWrites = [];
  const localDaemon = { httpPort: 7201, pid: 8201, csrfToken: 'tok-local' };
  const respawnedDaemon = { httpPort: 7299, pid: 8299, csrfToken: 'tok-fresh' };
  let activeLocalDaemon = localDaemon;
  const resumeEvents = [];
  const respawnCalls = [];
  let mismatchTrigger = null;
  let codexLiveProbes = 0;

  const vaultMock = {
    getState: () => ({ selectedProvider: 'antigravity', activeProfileId: activeAgyId, activeCodexProfileId: 'cx-a' }),
    saveState: (patch) => { stateWrites.push(patch); if (patch.activeProfileId) activeAgyId = patch.activeProfileId; },
    setActiveCodexProfileId: (id) => { stateWrites.push({ activeCodexProfileId: id }); },
    listProfiles: () => [profA, profB],
    getProfile: (id) => [profA, profB].find((p) => p.id === id) || null,
    getLiveSessionInfo: () => ({ email: agyLiveEmail, hasOAuthCreds: Boolean(agyLiveEmail), isExpired: false }),
    getLiveSessionInfoAsync: async () => ({ email: agyLiveEmail, hasOAuthCreds: Boolean(agyLiveEmail), isExpired: false }),
    switchProfile: async (id) => {
      activeAgyId = id;
      const target = [profA, profB].find((p) => p.id === id);
      agyLiveEmail = target.email;
      return target;
    },
    updateProfileCachedQuota: () => {},
    updateProfileAuthHealth: (id, patch) => { authHealthWrites.push({ id, patch }); },
    syncActiveCredentialsToProfileAsync: async () => {},
    autoSaveUnsavedActiveSession: () => null,
    autoSaveUnsavedActiveSessionAsync: async () => null,
    getProfileRefreshToken: () => 'rt-ok',
    getFailoverRail: () => ({ enabled: false, queue: [] }),
    setFailoverRail: () => {},
    pruneProfileFromFailoverRail: () => {},
    invalidateLiveSessionCache: () => {},
    prepareNewLoginAsync: async () => ({ backedUpProfile: null, wasExisting: false })
  };
  const quotaMock = {
    invalidate: () => {},
    getCachedSummary: () => null,
    getActiveAuthHealth: (em) => (em === 'b@charlier.dev' && profB.authStatus === 'unverified' ? { authStatus: 'unverified', authErrorCode: 'VALIDATION_REQUIRED' } : null),
    detectAgyVersionAsync: async () => ({ version: '1.5.30', forcesSessionEpochReload: true }),
    getLocalHubPids: () => new Set([8201]),
    resolveLocalWindowDaemonAsync: async () => activeLocalDaemon,
    getMostRecentWorkspaceCascadeId: async () => 'cid-respawn-fallback',
    getMcpServerCountSnapshot: async () => 1,
    inspectLocalAntigravityCascades: async () => ({
      daemonsQueried: 1,
      blockingCascades: [{ cascadeId: 'cid-fast-resume', daemon: localDaemon, isWaitingOnUser: false, isRunning: true, isSubagent: false, hasDaemonTasks: false, terminatedWithError: false, lastModifiedMs: now }],
      resumeCandidates: [{ cascadeId: 'cid-fast-resume', daemon: localDaemon, isWaitingOnUser: false, isRunning: true, isSubagent: false, hasDaemonTasks: false, terminatedWithError: false, lastModifiedMs: now }],
      errorTerminatedRoots: [],
      busyDaemonPids: new Set([8201]),
      idleDaemonTaskCount: 0
    }),
    hydrateActiveDaemonInPlace: async (_email, _onHydrated, opts) => {
      mismatchTrigger = opts?.onMismatch || null;
      // Deliberately NEVER invoke onVerifiedMatch immediately (simulating 1.5s-2.5s cloud GetUserStatus)
      return 'hydrated';
    },
    waitForMcpServersReady: async () => true,
    resumeAntigravityCascade: async (cid, reason, daemon) => {
      resumeEvents.push({ cid, reason, daemonPort: daemon?.httpPort, at: Date.now() });
      return 'agent-message';
    },
    respawnActiveDaemon: async (onReady, restoreCid) => {
      respawnCalls.push({ restoreCid });
      activeLocalDaemon = respawnedDaemon;
      onReady?.();
      return 'respawned';
    },
    refreshInactiveProfile: async () => null,
    getQuotaSummary: async () => null,
    formatResetCompact: () => '',
    buildAccountsHoverTooltip: () => 'hover'
  };
  const codexVaultMock = {
    listProfiles: () => [codexA, codexB],
    getLiveSessionInfo: () => ({ ...codexLive }),
    findMatchingProfile: (id) =>
      [codexA, codexB].find(
        (p) => (id?.accountId && p.accountId === id.accountId) || (id?.email && p.email === id.email)
      ) || null,
    prepareNewLoginAsync: async () => ({ backedUpProfile: null, wasExisting: false })
  };
  let pendingCodexExtState = {
    targetName: 'Hortense Revoked',
    targetMode: 'chatgpt',
    prevEmail: 'cx-a@charlier.dev',
    prevAccountId: 'acc-a',
    activeCount: 1,
    hasWaitingPrompt: false
  };
  const codexQuotaMock = {
    getCachedMetric: () => null,
    getCachedSummary: () => null,
    getActiveAuthHealth: () => ({ authStatus: 'revoked', authErrorCode: 'token_revoked' }),
    getActiveQuotaSummary: async () => { codexLiveProbes++; return null; },
    getPendingExternalAuthSync: () => pendingCodexExtState,
    ensureStdoutObserver: () => {},
    markLoggingOut: () => {},
    hotSwapCodexAppServer: async () => 'swapped',
    invalidateCache: () => {},
    buildCodexHoverTooltip: () => 'hover'
  };

  const origSetStatusBar = vscode.window.setStatusBarMessage;
  const origWithProgress = vscode.window.withProgress;
  const origShowInfo = vscode.window.showInformationMessage;
  const infoMsgs = [];
  vscode.window.setStatusBarMessage = () => ({ dispose() {} });
  vscode.window.withProgress = async (_opts, task) => task({ report() {} });
  vscode.window.showInformationMessage = async (msg) => { infoMsgs.push(msg); return undefined; };

  const ctrl = new UIController(vaultMock, quotaMock, codexVaultMock, codexQuotaMock);
  const renderedStates = [];
  ctrl.attachSidebar({ render: (s) => renderedStates.push(s), notifyLiveCut: () => {} });

  try {
    // 1. Busy sibling Window B pins BOTH Antigravity & Codex Heroes honestly on in-RAM Account A
    //    without mutating disk activeProfileId/activeCodexProfileId, probing Codex B over HTTPS,
    //    or letting Account B's unverified/revoked status bleed onto Account A!
    agyLiveEmail = 'b@charlier.dev';
    assert.equal(await ctrl.syncExternalAntigravityAuthChange(), 'deferred');
    ctrl.pendingAntigravityExternalSync.fromEmail = 'a@charlier.dev';
    stateWrites.length = 0;
    authHealthWrites.length = 0;
    await ctrl.update(true);
    const latest = renderedStates[renderedStates.length - 1];
    assert.equal(latest.antigravity.activeProfileId, 'agy-a', 'busy sibling Antigravity Hero must stay pinned on in-RAM Account A');
    assert.equal(latest.antigravity.liveSession?.authStatus, 'ok', 'disk Account B unverified must NOT bleed onto pinned Account A');
    assert.equal(latest.antigravity.pendingDrain?.targetProfileName, 'Hortense Unverified');
    assert.equal(latest.antigravity.pendingDrain?.isExternalSync, true);
    assert.equal(latest.codex.activeProfileId, 'cx-a', 'busy sibling Codex Hero must stay pinned on in-RAM Account A');
    assert.equal(latest.codex.liveSession?.authStatus, 'ok', 'disk Codex B revoked must NOT bleed onto pinned Codex A');
    assert.equal(codexLiveProbes, 0, 'busy sibling Codex window must NOT probe disk Account B over HTTPS while draining');
    assert.equal(stateWrites.length, 0, 'busy sibling Hero pinning must NOT mutate disk state.json activeProfileId');
    assert.equal(authHealthWrites.length, 0, 'busy sibling Hero pinning must NOT write Account B auth health onto Account A');

    // Clear external sync states before testing optimistic instant auto-resume
    ctrl.pendingAntigravityExternalSync = null;
    pendingCodexExtState = null;

    // 2. Optimistic instant auto-resume fires immediately after HasAuthToken 200 OK without waiting for GetUserStatus
    profB.authStatus = 'ok';
    activeAgyId = 'agy-a';
    agyLiveEmail = 'a@charlier.dev';
    const startTs = Date.now();
    await ctrl.handleSwitch('agy-b', 'antigravity', false, {
      forceImmediate: true,
      resumeAntigravityCascades: [{ cascadeId: 'cid-fast-resume', daemon: localDaemon }]
    });
    await new Promise((r) => setTimeout(r, 35));
    assert.equal(resumeEvents.length, 1, 'auto-resume must fire immediately after HasAuthToken without waiting on slow GetUserStatus');
    assert.equal(resumeEvents[0].cid, 'cid-fast-resume');
    assert.equal(resumeEvents[0].daemonPort, 7201);
    assert.ok(resumeEvents[0].at - startTs < 250, 'optimistic resume must not incur 1.5s GetUserStatus delay');

    // Mismatch safety net: if background GetUserStatus later detects mismatch and respawns daemon, resume re-fires on fresh local daemon
    assert.ok(typeof mismatchTrigger === 'function');
    mismatchTrigger();
    await new Promise((r) => setTimeout(r, 35));
    assert.equal(respawnCalls.length, 1);
    assert.equal(respawnCalls[0].restoreCid, 'cid-fast-resume');
    assert.equal(resumeEvents.length, 2, 'mismatch respawn safety net must re-resume cascade on fresh local daemon');
    assert.equal(resumeEvents[1].daemonPort, 7299);

    // 3. First-time blank canvas Add Account copy ("Ready to sign in..." when 0 profiles & no prior session)
    const emptyVault = {
      ...vaultMock,
      listProfiles: () => [],
      getLiveSessionInfo: () => ({ hasOAuthCreds: false, isExpired: false }),
      getLiveSessionInfoAsync: async () => ({ hasOAuthCreds: false, isExpired: false })
    };
    const emptyCodexVault = {
      ...codexVaultMock,
      listProfiles: () => [],
      getLiveSessionInfo: () => ({ hasOAuthCreds: false, isExpired: false }),
      getLiveSessionInfoAsync: async () => ({ hasOAuthCreds: false, isExpired: false })
    };
    const blankCtrl = new UIController(emptyVault, quotaMock, emptyCodexVault, codexQuotaMock);
    blankCtrl.update = async () => {};
    try {
      infoMsgs.length = 0;
      await blankCtrl.handleAddAccount('antigravity');
      assert.ok(
        infoMsgs.some((m) => m.startsWith('Ready to sign in.')),
        'blank-canvas Antigravity Add Account must say "Ready to sign in." instead of "Session cleared."'
      );
      infoMsgs.length = 0;
      await blankCtrl.handleAddAccount('codex');
      assert.ok(
        infoMsgs.some((m) => m.startsWith('Ready to sign in.')),
        'blank-canvas Codex Add Account must say "Ready to sign in." instead of "Session cleared."'
      );
    } finally {
      blankCtrl.dispose();
    }
  } finally {
    ctrl.dispose();
    vscode.window.setStatusBarMessage = origSetStatusBar;
    vscode.window.withProgress = origWithProgress;
    vscode.window.showInformationMessage = origShowInfo;
  }
});

test('Unified multi-window switch & external sync cores: Antigravity bg-script deferral, Cut Now no-surprise-resume, boundary re-defer, shared respawn/mismatch, and Codex reconciliation + shared swap options', async () => {
  const localDaemon = { httpPort: 7401, pid: 7401, csrfToken: 't-7401' };
  const freshDaemon = { httpPort: 7499, pid: 7499, csrfToken: 't-7499' };
  const agyProfiles = [
    { id: 'agy-a', name: 'Sernine', email: 'a@charlier.dev', planOverride: 'PRO', authStatus: 'ok', updatedAt: Date.now() },
    { id: 'agy-b', name: 'Hortense', email: 'b@charlier.dev', planOverride: 'PRO', authStatus: 'ok', updatedAt: Date.now() }
  ];
  const codexProfiles = [
    { id: 'cx-a', name: 'Sernine Codex', email: 'ca@charlier.dev', accountId: 'acc-a', authMode: 'chatgpt', authStatus: 'ok', planOverride: 'PRO', updatedAt: Date.now() },
    { id: 'cx-b', name: 'Hortense Codex', email: 'cb@charlier.dev', accountId: 'acc-b', authMode: 'chatgpt', authStatus: 'ok', planOverride: 'PRO', updatedAt: Date.now() }
  ];
  let activeAgyId = 'agy-a';
  let activeCodexId = 'cx-a';
  let agyLiveEmail = 'a@charlier.dev';
  let localInspection = {
    daemonsQueried: 1,
    blockingCascades: [
      { cascadeId: 'cid-bg-script', daemon: localDaemon, isRunning: false, isWaitingOnUser: false, isSubagent: false, isBackgroundTask: true, lastModifiedMs: Date.now() }
    ],
    resumeCandidates: [],
    errorTerminatedRoots: [],
    idleDaemonTaskCount: 0,
    busyDaemonPids: new Set([7401])
  };
  let hydrateMode = 'hydrated';
  let mismatchCb = null;
  let respawnCalls = [];
  let resumeCalls = [];

  const vaultMock = {
    getState: () => ({ selectedProvider: 'antigravity', activeProfileId: activeAgyId, activeCodexProfileId: activeCodexId }),
    saveState: (patch) => { if (patch && 'activeProfileId' in patch) activeAgyId = patch.activeProfileId; },
    setActiveCodexProfileId: (id) => { activeCodexId = id; },
    listProfiles: () => agyProfiles,
    getProfile: (id) => agyProfiles.find((p) => p.id === id) || null,
    getLiveSessionInfo: () => ({ email: agyLiveEmail, hasOAuthCreds: true, isExpired: false }),
    getLiveSessionInfoAsync: async () => ({ email: agyLiveEmail, hasOAuthCreds: true, isExpired: false }),
    autoSaveUnsavedActiveSessionAsync: async () => null,
    switchProfile: async (id) => {
      activeAgyId = id;
      const p = agyProfiles.find((x) => x.id === id);
      agyLiveEmail = p.email;
      return p;
    },
    updateProfileCachedQuota: () => {},
    updateProfileAuthHealth: () => {}
  };
  const quotaMock = {
    getCachedSummary: () => null,
    getQuotaSummary: async () => null,
    invalidate: () => {},
    detectAgyVersionAsync: async () => ({ version: '1.5.30', forcesSessionEpochReload: true }),
    resolveLocalWindowDaemonAsync: async () => (respawnCalls.length > 0 ? freshDaemon : localDaemon),
    peekDaemonIdentityAsync: async () => ({ email: 'a@charlier.dev' }),
    inspectLocalAntigravityCascades: async () => localInspection,
    getMcpServerCountSnapshot: async () => 1,
    getMostRecentWorkspaceCascadeId: async () => 'cid-ws-1',
    waitForMcpServersReady: async () => true,
    resumeAntigravityCascade: async (cid, reason, d, opts) => {
      resumeCalls.push({ cid, reason, port: d?.httpPort, skipIfAlreadyRunning: Boolean(opts?.skipIfAlreadyRunning) });
      return 'agent-message';
    },
    hydrateActiveDaemonInPlace: async (_email, _cb, opts) => {
      mismatchCb = opts?.onMismatch || null;
      return hydrateMode;
    },
    respawnActiveDaemon: async (onReady, restoreCid) => {
      respawnCalls.push({ restoreCid });
      onReady?.();
      return 'respawned';
    },
    refreshInactiveProfile: async () => null,
    refreshAllInactiveProfiles: async () => 0,
    parseMetrics: () => ({ plan: 'PRO', gemini: '90%', claudeGpt: '90%', argon: '--', updatedAt: Date.now() }),
    formatResetCompact: () => '2h',
    buildAccountsHoverTooltip: () => 'hover'
  };

  let codexWork = {
    totalBlockingCount: 1,
    activeRootThreadIds: [],
    activeSubagentThreadIds: [],
    activeBackgroundProcessCount: 1,
    waitingThreadIds: [],
    hasBackgroundOnly: true
  };
  let reconcileAction = () => {};
  const codexSwapLog = [];
  let codexLifecycleCb = null;
  const codexVaultMock = {
    listProfiles: () => codexProfiles,
    getLiveSessionInfo: () => {
      const cur = codexProfiles.find((p) => p.id === activeCodexId);
      return { email: cur.email, accountId: cur.accountId, authMode: 'chatgpt', planTier: 'PRO', hasOAuthCreds: true };
    },
    readDecodedActiveAuth: () => {
      const cur = codexProfiles.find((p) => p.id === activeCodexId);
      return { email: cur.email, accountId: cur.accountId, authMode: 'chatgpt', planTier: 'PRO' };
    },
    findMatchingProfile: (info) => codexProfiles.find((p) => p.accountId === info?.accountId || p.email === info?.email) || null,
    autoSaveUnsavedActiveSession: () => null,
    updateProfileCachedQuota: () => {},
    switchProfile: async (id) => {
      activeCodexId = id;
      return codexProfiles.find((p) => p.id === id);
    }
  };
  const codexQuotaMock = {
    getCachedMetric: () => ({ plan: 'PRO', codex5h: '80%', codex7d: '80%', updatedAt: Date.now() }),
    getCachedSummary: () => null,
    getActiveWorkSummary: () => ({ ...codexWork }),
    getActiveTurnThreadIds: () => [...codexWork.activeRootThreadIds, ...codexWork.activeSubagentThreadIds],
    getWaitingForUserThreadIds: () => [...codexWork.waitingThreadIds],
    getObservedGoalThreadIds: () => ['goal-1'],
    reconcileActiveCodexWorkAsync: async () => {
      reconcileAction();
      return { verified: true, totalBlockingCount: codexWork.totalBlockingCount, prunedThreadIds: [], discoveredThreadIds: [] };
    },
    buildCodexHotSwapOptions: (params) => ({
      continueActiveChats: params.triggerKind !== 'boundary',
      skipStreamingProseChats: true,
      skipRegularChatInterrupt: params.triggerKind === 'boundary',
      remountUi: false,
      resumeGoalThreadIds: Array.from(new Set([...(params.drainedThreadIds || []), 'goal-1'])),
      isUsageLimitRecovery: params.triggerKind === 'usage_limit'
    }),
    onTurnLifecycleEvent: (cb) => { codexLifecycleCb = cb; return () => {}; },
    getPendingExternalAuthSync: () => null,
    primeActiveAccountKey: () => {},
    invalidateCache: () => {},
    hotSwapCodexAppServer: async (mode, opts) => {
      codexSwapLog.push({ mode, opts });
      return 'swapped';
    },
    refreshProfileQuota: async () => null,
    refreshAllProfiles: async () => 0,
    buildCodexHoverTooltip: () => 'hover'
  };

  const prevSetSB = vscode.window.setStatusBarMessage;
  const prevWP = vscode.window.withProgress;
  const prevSI = vscode.window.showInformationMessage;
  vscode.window.setStatusBarMessage = () => ({ dispose() {} });
  vscode.window.withProgress = async (_o, t) => t({ report() {} });
  vscode.window.showInformationMessage = async () => undefined;

  const ctrl = new UIController(vaultMock, quotaMock, codexVaultMock, codexQuotaMock);
  const rendered = [];
  ctrl.attachSidebar({ render: (s) => rendered.push(s), notifyLiveCut: () => {} });

  try {
    // 1. Antigravity sibling Window B defers on finite background script (hasBackgroundOnly: true);
    //    Cut Now switches cleanly WITHOUT injecting a surprise prompt into the idle parent!
    agyLiveEmail = 'b@charlier.dev';
    assert.equal(await ctrl.syncExternalAntigravityAuthChange(), 'deferred');
    assert.equal(ctrl.getPendingAntigravityExternalSync()?.hasBackgroundOnly, true);
    await ctrl.update(true);
    assert.equal(rendered[rendered.length - 1].antigravity.pendingDrain?.hasBackgroundOnly, true);
    await ctrl.handleCutNowAntigravity();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(ctrl.getPendingAntigravityExternalSync(), null);
    assert.equal(resumeCalls.length, 0, 'Cut Now on detached background script alone must NOT inject surprise prompt into idle parent');

    // 2. Antigravity boundary external sync re-defers cleanly if live check finds new work,
    //    and handles needs-respawn + onMismatch via shared executeLocalAntigravityHydrationAndResume!
    ctrl.lastHydratedAntigravityEmail = 'a@charlier.dev';
    agyLiveEmail = 'b@charlier.dev';
    localInspection = {
      daemonsQueried: 1,
      blockingCascades: [
        { cascadeId: 'cid-goal-run', daemon: localDaemon, isRunning: true, isWaitingOnUser: false, isSubagent: false, isBackgroundTask: false, lastModifiedMs: Date.now() }
      ],
      resumeCandidates: [{ cascadeId: 'cid-goal-run', daemon: localDaemon }],
      errorTerminatedRoots: [],
      idleDaemonTaskCount: 0,
      busyDaemonPids: new Set([7401])
    };
    assert.equal(await ctrl.syncExternalAntigravityAuthChange(), 'deferred');
    const flushedWhileBusy = await ctrl.flushPendingAntigravityExternalSync('boundary', []);
    assert.equal(flushedWhileBusy, false, 'Antigravity boundary external sync must re-defer if live check sees active turn');
    assert.ok(ctrl.getPendingAntigravityExternalSync(), 'pendingAntigravityExternalSync must stay armed on re-defer');

    // Now test Cut Now on active run + async onMismatch -> re-resumes against fresh local daemon (shared core parity!)
    hydrateMode = 'hydrated';
    respawnCalls = [];
    resumeCalls = [];
    await ctrl.handleCutNowAntigravity();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(resumeCalls.length, 1, 'external sync Cut Now must auto-resume active root chat/Goal');
    assert.equal(resumeCalls[0].port, 7401);
    assert.ok(typeof mismatchCb === 'function', 'external sync must wire shared onMismatch handler');
    mismatchCb();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(respawnCalls.length, 1, 'external sync onMismatch must respawn local daemon cleanly');
    assert.equal(resumeCalls.length, 2, 'external sync mismatch respawn must re-resume on fresh local daemon');
    assert.equal(resumeCalls[1].port, 7499);

    // 2b. Verify onDaemonMismatch firing WHILE concurrentTask is still awaiting does NOT
    //     let post-await triggerPostReadyAutoResume(false) starve onRespawnReady's fresh-daemon resume!
    respawnCalls = [];
    resumeCalls = [];
    let releaseRespawn = null;
    const origRespawn = quotaMock.respawnActiveDaemon;
    const origHydrate = quotaMock.hydrateActiveDaemonInPlace;
    quotaMock.hydrateActiveDaemonInPlace = async (_email, _cb, opts) => {
      // Trigger mismatch immediately before concurrentTask finishes
      setTimeout(() => opts?.onMismatch?.(), 5);
      return 'hydrated';
    };
    quotaMock.respawnActiveDaemon = async (onReady, restoreCid, hint) => {
      respawnCalls.push({ restoreCid, hintPort: hint?.httpPort });
      await new Promise((r) => { releaseRespawn = r; });
      onReady?.();
      return 'respawned';
    };
    try {
      const slowConcurrent = new Promise((r) => setTimeout(r, 25));
      await ctrl.executeLocalAntigravityHydrationAndResume({
        targetEmail: 'b@charlier.dev',
        daemonHint: localDaemon,
        shouldReconnectUi: true,
        restoreCascadeId: 'cid-goal-run',
        respawnRestoreCascadeId: 'cid-goal-run',
        shouldAutoResume: true,
        resumeCascades: [{ cascadeId: 'cid-goal-run', daemon: localDaemon }],
        resumeReason: 'cut_now',
        preSwitchMcpCount: 1,
        isSeqCurrent: () => true,
        isStillValid: () => true,
        onDaemonSynced: () => {},
        concurrentTask: slowConcurrent
      });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(resumeCalls.length, 0, 'mismatch during concurrentTask must skip stale old-daemon auto-resume');
      assert.equal(respawnCalls[0]?.hintPort, 7401, 'respawnActiveDaemon must receive daemonHint');
      releaseRespawn?.();
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(resumeCalls.length, 1, 'onRespawnReady must resume cleanly on fresh local daemon');
      assert.equal(resumeCalls[0].port, 7499);
      assert.equal(resumeCalls[0].skipIfAlreadyRunning, true, 'fresh respawned daemon resume must pass skipIfAlreadyRunning: true');
    } finally {
      quotaMock.respawnActiveDaemon = origRespawn;
      quotaMock.hydrateActiveDaemonInPlace = origHydrate;
    }

    // 2c. Cold-boot reload protection (Windows/macOS/Linux):
    //     (a) Saved activeProfileId primes lastHydratedAntigravityEmail synchronously -> same-email boot OAuth refresh is a no-op
    //     (b) Unsaved cold boot where peekDaemonIdentityAsync returns null during 4s agy startup adopts nextEmail without reconnecting
    let bootHydrates = 0;
    const coldQuotaMock = {
      ...quotaMock,
      peekDaemonIdentityAsync: async () => null,
      hydrateActiveDaemonInPlace: async () => { bootHydrates++; return 'hydrated'; }
    };
    const coldCodexMock = { ...codexQuotaMock, onTurnLifecycleEvent: undefined };
    const coldSavedCtrl = new UIController(
      { ...vaultMock, getState: () => ({ selectedProvider: 'antigravity', activeProfileId: 'agy-a', activeCodexProfileId: null }), getLiveSessionInfoAsync: async () => ({ email: 'a@charlier.dev', hasOAuthCreds: true, isExpired: false }) },
      coldQuotaMock,
      codexVaultMock,
      coldCodexMock
    );
    try {
      assert.equal(await coldSavedCtrl.syncExternalAntigravityAuthChange(), false, 'primed activeProfileId must treat cold-boot same-email OAuth refresh as no-op');
      assert.equal(bootHydrates, 0);
    } finally {
      coldSavedCtrl.dispose();
    }
    const coldUnsavedCtrl = new UIController(
      { ...vaultMock, listProfiles: () => [], getState: () => ({ selectedProvider: 'antigravity', activeProfileId: null, activeCodexProfileId: null }), getLiveSessionInfoAsync: async () => ({ email: 'unsaved@charlier.dev', hasOAuthCreds: true, isExpired: false }) },
      coldQuotaMock,
      codexVaultMock,
      coldCodexMock
    );
    try {
      coldUnsavedCtrl.lastHydratedAntigravityEmail = null;
      assert.equal(await coldUnsavedCtrl.syncExternalAntigravityAuthChange(), false, 'cold-booting daemon (peekDaemonIdentityAsync === null) must adopt baseline instead of reconnecting');
      assert.equal(bootHydrates, 0);
    } finally {
      coldUnsavedCtrl.dispose();
    }

    // 3. Codex: background process blocks handleSwitch (hasBackgroundOnly: true), boundary flush re-defers
    //    when new work starts during debounce, and passes continueActiveChats:false + skipRegularChatInterrupt:true when idle!
    await ctrl.handleSwitch('cx-b', 'codex', false, { origin: 'cockpit' });
    assert.equal(ctrl.getPendingCodexDrain()?.targetProfileId, 'cx-b', 'Codex background process must defer switch');
    await ctrl.update(true);
    assert.equal(rendered[rendered.length - 1].codex.pendingDrain?.hasBackgroundOnly, true);

    // Simulate boundary firing, but live reconciliation discovers a new root turn started -> re-defer!
    reconcileAction = () => {
      codexWork = {
        totalBlockingCount: 1,
        activeRootThreadIds: ['thr-brand-new'],
        activeSubagentThreadIds: [],
        activeBackgroundProcessCount: 0,
        waitingThreadIds: [],
        hasBackgroundOnly: false
      };
    };
    codexLifecycleCb({ type: 'turn_settled', remainingActiveCount: 0 });
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(activeCodexId, 'cx-a', 'Codex boundary drain must re-defer if live reconciliation sees brand-new work');
    assert.equal(ctrl.getPendingCodexDrain()?.targetProfileId, 'cx-b');

    // Now live server is genuinely idle -> boundary drain cuts with shared buildCodexHotSwapOptions!
    reconcileAction = () => {
      codexWork = {
        totalBlockingCount: 0,
        activeRootThreadIds: [],
        activeSubagentThreadIds: [],
        activeBackgroundProcessCount: 0,
        waitingThreadIds: [],
        hasBackgroundOnly: false
      };
    };
    codexLifecycleCb({ type: 'turn_settled', remainingActiveCount: 0 });
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(activeCodexId, 'cx-b', 'Codex boundary drain must cut once live reconciliation confirms 0 blocking work');
    assert.equal(codexSwapLog.length, 1);
    assert.equal(codexSwapLog[0].opts.continueActiveChats, false);
    assert.equal(codexSwapLog[0].opts.skipRegularChatInterrupt, true);
    assert.ok(codexSwapLog[0].opts.resumeGoalThreadIds.includes('goal-1'));
  } finally {
    ctrl.dispose();
    vscode.window.setStatusBarMessage = prevSetSB;
    vscode.window.withProgress = prevWP;
    vscode.window.showInformationMessage = prevSI;
  }
});

test('Antigravity cross-window shared-keyring drain protection, local-only Cut All Now, and external main.js focus-hijack auto-recovery', async () => {
  const localDaemon = { httpPort: 7801, pid: 7801, csrfToken: 'tok-7801' };
  const siblingDaemon = { httpPort: 7802, pid: 7802, csrfToken: 'tok-7802' };
  const now = Date.now();
  const profiles = [
    { id: 'agy-a', name: 'Sernine', email: 'a@charlier.dev', planOverride: 'PRO', authStatus: 'ok', updatedAt: now },
    { id: 'agy-b', name: 'Hortense', email: 'b@charlier.dev', planOverride: 'PRO', authStatus: 'ok', updatedAt: now }
  ];
  let activeId = 'agy-a';
  let liveEmail = 'a@charlier.dev';
  let switchWrites = 0;
  let hydrateCalls = 0;
  const openConvCalls = [];
  const resumeCalls = [];
  let peekEmail = 'a@charlier.dev';
  let allInspection = {
    daemonsQueried: 2,
    blockingCascades: [
      {
        cascadeId: 'cid-sib-sub',
        daemon: siblingDaemon,
        isWaitingOnUser: false,
        isRunning: true,
        isSubagent: true,
        isSiblingDaemon: true,
        parentRootCascadeId: 'cid-sib-parent',
        hasDaemonTasks: false,
        terminatedWithError: false,
        lastModifiedMs: now
      }
    ],
    resumeCandidates: [],
    subagentParentCandidates: [
      {
        cascadeId: 'cid-sib-parent',
        daemon: siblingDaemon,
        isWaitingOnUser: false,
        isRunning: true,
        isSubagent: false,
        isSubagentParent: true,
        isSiblingDaemon: true,
        hasDaemonTasks: false,
        terminatedWithError: false,
        lastModifiedMs: now
      }
    ],
    errorTerminatedRoots: [],
    userCanceledEntries: [],
    busyDaemonPids: new Set([7802]),
    localBlockingCount: 0,
    siblingBlockingCount: 1,
    siblingWindowCount: 1,
    idleDaemonTaskCount: 0
  };
  let localInspection = {
    daemonsQueried: 1,
    blockingCascades: [],
    resumeCandidates: [],
    subagentParentCandidates: [],
    errorTerminatedRoots: [],
    userCanceledEntries: [],
    busyDaemonPids: new Set(),
    localBlockingCount: 0,
    siblingBlockingCount: 0,
    siblingWindowCount: 0,
    idleDaemonTaskCount: 0
  };

  const vaultMock = {
    getState: () => ({ selectedProvider: 'antigravity', activeProfileId: activeId, activeCodexProfileId: null }),
    saveState: (p) => { if (p && 'activeProfileId' in p) activeId = p.activeProfileId; },
    listProfiles: () => profiles,
    getProfile: (id) => profiles.find((p) => p.id === id) || null,
    getLiveSessionInfo: () => ({ email: liveEmail, hasOAuthCreds: true, isExpired: false }),
    getLiveSessionInfoAsync: async () => ({ email: liveEmail, hasOAuthCreds: true, isExpired: false }),
    autoSaveUnsavedActiveSessionAsync: async () => null,
    switchProfile: async (id) => {
      switchWrites++;
      activeId = id;
      const p = profiles.find((x) => x.id === id);
      liveEmail = p.email;
      return p;
    },
    updateProfileCachedQuota: () => {},
    updateProfileAuthHealth: () => {},
    getFailoverRail: () => ({ enabled: false, queue: [] }),
    setFailoverRail: () => {},
    pruneProfileFromFailoverRail: () => {}
  };
  const quotaMock = {
    getCachedSummary: () => null,
    getQuotaSummary: async () => null,
    invalidate: () => {},
    detectAgyVersionAsync: async () => ({ version: '1.5.32', forcesSessionEpochReload: true }),
    getLocalHubPids: () => new Set([7801]),
    hasLiveDaemons: () => true,
    resolveLocalWindowDaemonAsync: async () => localDaemon,
    peekDaemonIdentityAsync: async () => (peekEmail === null ? null : { email: peekEmail }),
    inspectAllActiveAntigravityCascades: async () => allInspection,
    inspectLocalAntigravityCascades: async () => localInspection,
    getMcpServerCountSnapshot: async () => 1,
    getMostRecentWorkspaceCascadeId: async () => 'cid-ws-local',
    waitForMcpServersReady: async () => true,
    resumeAntigravityCascade: async (cid, reason, d, opts) => {
      resumeCalls.push({ cid, reason, port: d?.httpPort, skipIfAlreadyRunning: Boolean(opts?.skipIfAlreadyRunning) });
      return 'agent-message';
    },
    hydrateActiveDaemonInPlace: async () => {
      hydrateCalls++;
      return 'hydrated';
    },
    respawnActiveDaemon: async () => 'respawned',
    refreshInactiveProfile: async () => null,
    refreshAllInactiveProfiles: async () => 0,
    parseMetrics: () => ({ plan: 'PRO', gemini: '90%', claudeGpt: '90%', argon: '--', updatedAt: now }),
    formatResetCompact: () => '2h',
    buildAccountsHoverTooltip: () => 'hover'
  };
  const codexVaultMock = {
    listProfiles: () => [],
    getLiveSessionInfo: () => ({ isAuthenticated: false }),
    findMatchingProfile: () => null
  };
  const codexQuotaMock = {
    getCachedMetric: () => null,
    buildCodexHoverTooltip: () => 'hover'
  };

  const origExec = vscode.commands.executeCommand;
  const origSB = vscode.window.setStatusBarMessage;
  const origWP = vscode.window.withProgress;
  const origSI = vscode.window.showInformationMessage;
  vscode.commands.executeCommand = async (cmd, ...args) => {
    if (cmd === 'antigravity.openConversation') openConvCalls.push(args[0]);
    return undefined;
  };
  vscode.window.setStatusBarMessage = () => ({ dispose() {} });
  vscode.window.withProgress = async (_opts, task) => task({ report() {} });
  vscode.window.showInformationMessage = async () => undefined;

  const fsMod = nodeRequire('fs');
  const osMod = nodeRequire('os');
  const tmpHome = fsMod.mkdtempSync(path.join(osMod.tmpdir(), 'charlier-dec068-home-'));
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;

  const ctrl = new UIController(vaultMock, quotaMock, codexVaultMock, codexQuotaMock);
  ctrl.update = async () => {};

  try {
    // 1. Idle Window 2 switching while Sibling Window 1 has a running subagent MUST hold
    //    the shared OS Keyring write (switchWrites === 0) and report siblingWindowCount=1!
    await ctrl.handleSwitch('agy-b', 'antigravity', false, { origin: 'cockpit' });
    assert.equal(switchWrites, 0, 'idle Window 2 must hold shared OS Keyring write while sibling Window 1 has active subagent');
    const queued = ctrl.getPendingAntigravityDrain();
    assert.ok(queued, 'drain must be queued on Window 2');
    assert.equal(queued.siblingWindowCount, 1);
    assert.equal(queued.hasLocalWork, false);

    // 2. Cut All Now on Window 2 with BOTH local subagent-waiting parent AND sibling subagent:
    //    Window 2 writes keyring and resumes ONLY local parent (`subagent_cut`), NEVER sibling!
    allInspection = {
      ...allInspection,
      blockingCascades: [
        ...allInspection.blockingCascades,
        {
          cascadeId: 'cid-local-sub',
          daemon: localDaemon,
          isWaitingOnUser: false,
          isRunning: true,
          isSubagent: true,
          parentRootCascadeId: 'cid-local-parent',
          hasDaemonTasks: false,
          terminatedWithError: false,
          lastModifiedMs: now
        }
      ],
      subagentParentCandidates: [
        ...allInspection.subagentParentCandidates,
        {
          cascadeId: 'cid-local-parent',
          daemon: localDaemon,
          isWaitingOnUser: false,
          isRunning: true,
          isSubagent: false,
          isSubagentParent: true,
          hasDaemonTasks: false,
          terminatedWithError: false,
          lastModifiedMs: now
        }
      ],
      localBlockingCount: 1,
      siblingBlockingCount: 1,
      siblingWindowCount: 1
    };
    await ctrl.handleCutNowAntigravity();
    await new Promise((r) => setTimeout(r, 35));
    assert.equal(switchWrites, 1, 'Cut All Now must execute shared keyring switch');
    assert.equal(resumeCalls.length, 1, 'Window 2 Cut All Now must resume ONLY Window 2 local parent, never sibling');
    assert.equal(resumeCalls[0].cid, 'cid-local-parent');
    assert.equal(resumeCalls[0].reason, 'subagent_cut');

    // 3. Window 1 external sync: subagent running -> user focuses Window 1 -> `agy` `oCb()`
    //    cancels subagent (USER_CANCELED) while GetUserStatus is temporarily null -> holds
    //    without duplicate HasAuthToken -> next poll sees daemonEmail === 'b@charlier.dev' ->
    //    rescues parent via openConversation and auto-resumes with `subagent_cut`!
    activeId = 'agy-a';
    liveEmail = 'b@charlier.dev';
    peekEmail = 'a@charlier.dev';
    ctrl.lastHydratedAntigravityEmail = 'a@charlier.dev';
    hydrateCalls = 0;
    resumeCalls.length = 0;
    openConvCalls.length = 0;

    localInspection = {
      daemonsQueried: 1,
      blockingCascades: [
        {
          cascadeId: 'cid-w1-sub',
          daemon: localDaemon,
          isWaitingOnUser: false,
          isRunning: true,
          isSubagent: true,
          parentRootCascadeId: 'cid-w1-parent',
          hasDaemonTasks: false,
          terminatedWithError: false,
          lastModifiedMs: Date.now()
        }
      ],
      resumeCandidates: [],
      subagentParentCandidates: [
        {
          cascadeId: 'cid-w1-parent',
          daemon: localDaemon,
          isWaitingOnUser: false,
          isRunning: true,
          isSubagent: false,
          isSubagentParent: true,
          hasDaemonTasks: false,
          terminatedWithError: false,
          lastModifiedMs: Date.now()
        }
      ],
      errorTerminatedRoots: [],
      userCanceledEntries: [],
      busyDaemonPids: new Set([7801]),
      localBlockingCount: 1,
      siblingBlockingCount: 0,
      siblingWindowCount: 0,
      idleDaemonTaskCount: 0
    };
    assert.equal(await ctrl.syncExternalAntigravityAuthChange(), 'deferred');
    assert.ok(ctrl.getPendingAntigravityExternalSync());
    assert.equal(hydrateCalls, 0);

    // Focus Window 1 -> stamps lastFocusAt
    ctrl.handleWindowFocusChanged(true);
    assert.ok(ctrl.pendingAntigravityExternalSync.lastFocusAt > 0);

    // Poll 1: `oCb()` just killed cid-w1-sub (USER_CANCELED) and GetUserStatus is null mid-loadCodeAssist!
    localInspection = {
      daemonsQueried: 1,
      blockingCascades: [],
      resumeCandidates: [],
      subagentParentCandidates: [],
      errorTerminatedRoots: [],
      userCanceledEntries: [
        {
          cascadeId: 'cid-w1-sub',
          daemon: localDaemon,
          isWaitingOnUser: false,
          isRunning: false,
          isSubagent: true,
          parentRootCascadeId: 'cid-w1-parent',
          hasDaemonTasks: false,
          terminatedWithError: false,
          terminatedByUserCancel: true,
          lastModifiedMs: Date.now()
        }
      ],
      busyDaemonPids: new Set(),
      localBlockingCount: 0,
      siblingBlockingCount: 0,
      siblingWindowCount: 0,
      idleDaemonTaskCount: 0
    };
    peekEmail = null;
    await ctrl.pollAntigravityExternalSyncOnce();
    assert.ok(
      ctrl.getPendingAntigravityExternalSync(),
      'must wait cleanly during transient null GetUserStatus after tracked USER_CANCELED instead of firing duplicate boundary reconnect'
    );
    assert.equal(hydrateCalls, 0);

    // Poll 2: loadCodeAssist settled on Account B -> external hijack confirmed!
    peekEmail = 'b@charlier.dev';
    await ctrl.pollAntigravityExternalSyncOnce();
    assert.equal(ctrl.getPendingAntigravityExternalSync(), null, 'hijack recovery must clear pending external sync');
    assert.equal(hydrateCalls, 0, 'hijack recovery must NOT fire duplicate HasAuthToken/antigravity.reconnect');
    assert.ok(
      openConvCalls.includes('cid-w1-parent'),
      'hijack recovery must rescue parent chat from qCb() blank / redirect via antigravity.openConversation'
    );
    assert.equal(resumeCalls.length, 1);
    assert.equal(resumeCalls[0].cid, 'cid-w1-parent');
    assert.equal(resumeCalls[0].reason, 'subagent_cut');
    assert.equal(resumeCalls[0].skipIfAlreadyRunning, true);

    // 4. Manual user Stop immunity: subagent USER_CANCELED while daemon stays on Account A
    //    must flush clean boundary sync with ZERO false auto-resume!
    ctrl.lastHydratedAntigravityEmail = 'a@charlier.dev';
    peekEmail = 'a@charlier.dev';
    hydrateCalls = 0;
    resumeCalls.length = 0;
    localInspection = {
      daemonsQueried: 1,
      blockingCascades: [
        {
          cascadeId: 'cid-stop-sub',
          daemon: localDaemon,
          isWaitingOnUser: false,
          isRunning: true,
          isSubagent: true,
          parentRootCascadeId: 'cid-stop-parent',
          hasDaemonTasks: false,
          terminatedWithError: false,
          lastModifiedMs: Date.now()
        }
      ],
      resumeCandidates: [],
      subagentParentCandidates: [
        {
          cascadeId: 'cid-stop-parent',
          daemon: localDaemon,
          isWaitingOnUser: false,
          isRunning: true,
          isSubagent: false,
          isSubagentParent: true,
          hasDaemonTasks: false,
          terminatedWithError: false,
          lastModifiedMs: Date.now()
        }
      ],
      errorTerminatedRoots: [],
      userCanceledEntries: [],
      busyDaemonPids: new Set([7801]),
      localBlockingCount: 1,
      siblingBlockingCount: 0,
      siblingWindowCount: 0,
      idleDaemonTaskCount: 0
    };
    assert.equal(await ctrl.syncExternalAntigravityAuthChange(), 'deferred');
    localInspection = {
      ...localInspection,
      blockingCascades: [],
      subagentParentCandidates: [],
      userCanceledEntries: [
        {
          cascadeId: 'cid-stop-sub',
          daemon: localDaemon,
          isWaitingOnUser: false,
          isRunning: false,
          isSubagent: true,
          parentRootCascadeId: 'cid-stop-parent',
          hasDaemonTasks: false,
          terminatedWithError: false,
          terminatedByUserCancel: true,
          lastModifiedMs: Date.now()
        }
      ]
    };
    await ctrl.pollAntigravityExternalSyncOnce();
    assert.equal(hydrateCalls, 1, 'genuine manual Stop on Account A must run clean boundary hydration');
    assert.equal(resumeCalls.length, 0, 'genuine manual Stop must NEVER auto-resume');

    // 5. Fast race where `oCb()` beat the 150ms watcher debounce: daemon already flipped to B
    //    and subagent was USER_CANCELED <4.5s ago -> zero duplicate hydrate, rescues & resumes parent!
    ctrl.lastHydratedAntigravityEmail = 'a@charlier.dev';
    peekEmail = 'b@charlier.dev';
    hydrateCalls = 0;
    resumeCalls.length = 0;
    openConvCalls.length = 0;
    localInspection = {
      daemonsQueried: 1,
      blockingCascades: [],
      resumeCandidates: [],
      subagentParentCandidates: [],
      errorTerminatedRoots: [],
      userCanceledEntries: [
        {
          cascadeId: 'cid-fast-sub',
          daemon: localDaemon,
          isWaitingOnUser: false,
          isRunning: false,
          isSubagent: true,
          parentRootCascadeId: 'cid-fast-parent',
          hasDaemonTasks: false,
          terminatedWithError: false,
          terminatedByUserCancel: true,
          lastModifiedMs: Date.now() - 500
        }
      ],
      busyDaemonPids: new Set(),
      localBlockingCount: 0,
      siblingBlockingCount: 0,
      siblingWindowCount: 0,
      idleDaemonTaskCount: 0
    };
    assert.equal(await ctrl.syncExternalAntigravityAuthChange(), 'synced');
    assert.equal(hydrateCalls, 0, 'already-hijacked daemon must skip duplicate HasAuthToken/reconnect');
    assert.ok(openConvCalls.includes('cid-fast-parent'));
    assert.equal(resumeCalls.length, 1);
    assert.equal(resumeCalls[0].cid, 'cid-fast-parent');
    assert.equal(resumeCalls[0].reason, 'subagent_cut');

    // 6. Routine same-email 1h OAuth refresh must NOT clear an active queued pendingAntigravityDrain
    activeId = 'agy-a';
    liveEmail = 'a@charlier.dev';
    peekEmail = 'a@charlier.dev';
    ctrl.lastHydratedAntigravityEmail = 'a@charlier.dev';
    switchWrites = 0;
    allInspection = {
      daemonsQueried: 2,
      blockingCascades: [
        {
          cascadeId: 'cid-sib-sub',
          daemon: siblingDaemon,
          isWaitingOnUser: false,
          isRunning: true,
          isSubagent: true,
          isSiblingDaemon: true,
          parentRootCascadeId: 'cid-sib-parent',
          hasDaemonTasks: false,
          terminatedWithError: false,
          lastModifiedMs: Date.now()
        }
      ],
      resumeCandidates: [],
      subagentParentCandidates: [],
      errorTerminatedRoots: [],
      userCanceledEntries: [],
      busyDaemonPids: new Set([7802]),
      localBlockingCount: 0,
      siblingBlockingCount: 1,
      siblingWindowCount: 1,
      idleDaemonTaskCount: 0
    };
    await ctrl.handleSwitch('agy-b', 'antigravity', false, { origin: 'cockpit' });
    assert.ok(ctrl.getPendingAntigravityDrain(), 'drain must be queued');
    assert.equal(await ctrl.handleExternalAntigravityAuthSwitched(), false, 'same-email 1h OAuth refresh must be a no-op');
    assert.ok(ctrl.getPendingAntigravityDrain(), 'same-email 1h OAuth refresh must NOT wipe pendingAntigravityDrain');
    ctrl.handleCancelAntigravityDrain();

    // 7. Fast `oCb` race on a regular root chat (not a subagent) rescues & resumes with `cut_now`
    liveEmail = 'b@charlier.dev';
    peekEmail = 'b@charlier.dev';
    ctrl.lastHydratedAntigravityEmail = 'a@charlier.dev';
    hydrateCalls = 0;
    resumeCalls.length = 0;
    openConvCalls.length = 0;
    localInspection = {
      daemonsQueried: 1,
      blockingCascades: [],
      resumeCandidates: [],
      subagentParentCandidates: [],
      errorTerminatedRoots: [],
      userCanceledEntries: [
        {
          cascadeId: 'cid-fast-root',
          daemon: localDaemon,
          isWaitingOnUser: false,
          isRunning: false,
          isSubagent: false,
          hasDaemonTasks: false,
          terminatedWithError: false,
          terminatedByUserCancel: true,
          lastModifiedMs: Date.now() - 400
        }
      ],
      busyDaemonPids: new Set(),
      localBlockingCount: 0,
      siblingBlockingCount: 0,
      siblingWindowCount: 0,
      idleDaemonTaskCount: 0
    };
    assert.equal(await ctrl.syncExternalAntigravityAuthChange(), 'synced');
    assert.equal(hydrateCalls, 0);
    assert.ok(openConvCalls.includes('cid-fast-root'));
    assert.equal(resumeCalls.length, 1);
    assert.equal(resumeCalls[0].cid, 'cid-fast-root');
    assert.equal(resumeCalls[0].reason, 'cut_now');

    // 8. Naturally completed Chat 1 is pruned while Chat 2 stays active, so a later `oCb` hijack
    //    resumes ONLY Chat 2 (never completed Chat 1) and Cut Now on already-flipped extSync avoids duplicate hydrate!
    liveEmail = 'b@charlier.dev';
    peekEmail = 'a@charlier.dev';
    ctrl.lastHydratedAntigravityEmail = 'a@charlier.dev';
    hydrateCalls = 0;
    resumeCalls.length = 0;
    openConvCalls.length = 0;
    localInspection = {
      daemonsQueried: 1,
      blockingCascades: [
        { cascadeId: 'cid-chat-1', daemon: localDaemon, isWaitingOnUser: false, isRunning: true, isSubagent: false, hasDaemonTasks: false, terminatedWithError: false, lastModifiedMs: Date.now() },
        { cascadeId: 'cid-chat-2', daemon: localDaemon, isWaitingOnUser: false, isRunning: true, isSubagent: false, hasDaemonTasks: false, terminatedWithError: false, lastModifiedMs: Date.now() }
      ],
      resumeCandidates: [
        { cascadeId: 'cid-chat-1', daemon: localDaemon, isWaitingOnUser: false, isRunning: true, isSubagent: false, hasDaemonTasks: false, terminatedWithError: false, lastModifiedMs: Date.now() },
        { cascadeId: 'cid-chat-2', daemon: localDaemon, isWaitingOnUser: false, isRunning: true, isSubagent: false, hasDaemonTasks: false, terminatedWithError: false, lastModifiedMs: Date.now() }
      ],
      subagentParentCandidates: [],
      errorTerminatedRoots: [],
      userCanceledEntries: [],
      busyDaemonPids: new Set([7801]),
      localBlockingCount: 2,
      siblingBlockingCount: 0,
      siblingWindowCount: 0,
      idleDaemonTaskCount: 0
    };
    assert.equal(await ctrl.syncExternalAntigravityAuthChange(), 'deferred');
    // Chat 1 finishes naturally while Chat 2 keeps running
    localInspection = {
      ...localInspection,
      blockingCascades: [localInspection.blockingCascades[1]],
      resumeCandidates: [localInspection.resumeCandidates[1]],
      localBlockingCount: 1
    };
    await ctrl.pollAntigravityExternalSyncOnce();
    // Now `oCb` flips daemon to B right before user clicks Cut Now!
    peekEmail = 'b@charlier.dev';
    localInspection = {
      ...localInspection,
      blockingCascades: [],
      resumeCandidates: [],
      localBlockingCount: 0
    };
    await ctrl.handleCutNowAntigravity();
    assert.equal(hydrateCalls, 0, 'Cut Now on already-flipped extSync must route to hijack recovery without double-hydrating');
    assert.equal(resumeCalls.length, 1, 'completed Chat 1 must be pruned and NEVER falsely resumed');
    assert.equal(resumeCalls[0].cid, 'cid-chat-2');

    // 9. A -> B -> A revert when `oCb` had already flipped localDaemon onto B must re-hydrate back to A!
    liveEmail = 'b@charlier.dev';
    peekEmail = 'a@charlier.dev';
    ctrl.lastHydratedAntigravityEmail = 'a@charlier.dev';
    localInspection = {
      ...localInspection,
      blockingCascades: [
        { cascadeId: 'cid-rev', daemon: localDaemon, isWaitingOnUser: false, isRunning: true, isSubagent: false, hasDaemonTasks: false, terminatedWithError: false, lastModifiedMs: Date.now() }
      ],
      resumeCandidates: [
        { cascadeId: 'cid-rev', daemon: localDaemon, isWaitingOnUser: false, isRunning: true, isSubagent: false, hasDaemonTasks: false, terminatedWithError: false, lastModifiedMs: Date.now() }
      ],
      localBlockingCount: 1
    };
    assert.equal(await ctrl.syncExternalAntigravityAuthChange(), 'deferred');
    // Daemon flipped onto B, and disk reverted back to A while local window is now idle
    peekEmail = 'b@charlier.dev';
    liveEmail = 'a@charlier.dev';
    localInspection = { ...localInspection, blockingCascades: [], resumeCandidates: [], localBlockingCount: 0 };
    hydrateCalls = 0;
    assert.equal(await ctrl.syncExternalAntigravityAuthChange(), 'synced', 'A -> B -> A revert with drifted daemon on B must re-hydrate back onto A');
    assert.equal(hydrateCalls, 1);
  } finally {
    ctrl.dispose();
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile;
    try { fsMod.rmSync(tmpHome, { recursive: true, force: true }); } catch {}
    vscode.commands.executeCommand = origExec;
    vscode.window.setStatusBarMessage = origSB;
    vscode.window.withProgress = origWP;
    vscode.window.showInformationMessage = origSI;
  }
});

test('DEC-069: Cross-window 2nd-click card guard, coordinated Cut All Now & 0% signal, sibling parallel auto-resume, and finite background-script safety pause', async () => {
  const fsMod = nodeRequire('fs');
  const osMod = nodeRequire('os');
  const tmpHome = fsMod.mkdtempSync(path.join(osMod.tmpdir(), 'charlier-dec069-home-'));
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;

  const now = Date.now();
  const win2Daemon = { httpPort: 14102, pid: 8802, csrfToken: 'csrf-w2' };
  const win1Daemon = { httpPort: 14101, pid: 8801, csrfToken: 'csrf-w1' };
  const profiles = [
    { id: 'agy-a', name: 'Sernine', email: 'a@charlier.dev', planOverride: 'PRO', cachedQuota: { plan: 'PRO', gemini: '80%', claudeGpt: '80%', argon: '--', updatedAt: now } },
    { id: 'agy-b', name: 'Hortense', email: 'b@charlier.dev', planOverride: 'PRO', cachedQuota: { plan: 'PRO', gemini: '95%', claudeGpt: '95%', argon: '--', updatedAt: now } }
  ];

  let activeId = 'agy-a';
  let liveEmail = 'a@charlier.dev';
  let win2SwitchWrites = 0;
  let win2Hydrates = 0;
  let win1Hydrates = 0;
  const win1ResumeCalls = [];
  const win1OpenConvCalls = [];
  const statusBarMessages = [];
  const infoMessages = [];

  const makeVaultMock = () => ({
    getState: () => ({ selectedProvider: 'antigravity', activeProfileId: activeId }),
    saveState: () => {},
    listProfiles: () => profiles,
    getProfile: (id) => profiles.find((p) => p.id === id) || null,
    getLiveSessionInfo: () => ({ email: liveEmail, hasOAuthCreds: true, isExpired: false }),
    getLiveSessionInfoAsync: async () => ({ email: liveEmail, hasOAuthCreds: true, isExpired: false }),
    switchProfile: async (id) => {
      win2SwitchWrites++;
      activeId = id;
      const target = profiles.find((p) => p.id === id);
      liveEmail = target.email;
      return target;
    },
    autoSaveUnsavedActiveSessionAsync: async () => null,
    updateProfileCachedQuota: () => {},
    updateProfileAuthHealth: () => {},
    getFailoverRail: () => ({ enabled: true, queue: ['agy-b'] }),
    setFailoverRail: () => {},
    pruneProfileFromFailoverRail: () => {},
    isLinuxSecretToolMissing: () => false
  });

  let win2AllInspection = {
    daemonsQueried: 2,
    blockingCascades: [
      { cascadeId: 'cid-w1-sub', daemon: win1Daemon, isWaitingOnUser: false, isRunning: true, isSubagent: true, isSiblingDaemon: true, parentRootCascadeId: 'cid-w1-parent', hasDaemonTasks: false, terminatedWithError: false, lastModifiedMs: now }
    ],
    resumeCandidates: [],
    subagentParentCandidates: [],
    errorTerminatedRoots: [],
    userCanceledEntries: [],
    busyDaemonPids: new Set([8801]),
    localBlockingCount: 0,
    siblingBlockingCount: 1,
    siblingWindowCount: 1,
    idleDaemonTaskCount: 0
  };
  let win1PeekEmail = 'a@charlier.dev';
  let win1LocalInspection = {
    daemonsQueried: 1,
    blockingCascades: [
      { cascadeId: 'cid-w1-root', daemon: win1Daemon, isWaitingOnUser: false, isRunning: true, isSubagent: false, hasDaemonTasks: false, terminatedWithError: false, lastModifiedMs: now },
      { cascadeId: 'cid-w1-sub', daemon: win1Daemon, isWaitingOnUser: false, isRunning: true, isSubagent: true, parentRootCascadeId: 'cid-w1-parent', hasDaemonTasks: false, terminatedWithError: false, lastModifiedMs: now },
      { cascadeId: 'cid-w1-bg', daemon: win1Daemon, isWaitingOnUser: false, isRunning: false, isSubagent: false, isBackgroundTask: true, hasDaemonTasks: false, terminatedWithError: false, lastModifiedMs: now }
    ],
    resumeCandidates: [
      { cascadeId: 'cid-w1-root', daemon: win1Daemon, isWaitingOnUser: false, isRunning: true, isSubagent: false, hasDaemonTasks: false, terminatedWithError: false, lastModifiedMs: now }
    ],
    subagentParentCandidates: [
      { cascadeId: 'cid-w1-parent', daemon: win1Daemon, isWaitingOnUser: false, isRunning: true, isSubagent: false, isSubagentParent: true, hasDaemonTasks: false, terminatedWithError: false, lastModifiedMs: now }
    ],
    errorTerminatedRoots: [],
    userCanceledEntries: [],
    busyDaemonPids: new Set([8801]),
    localBlockingCount: 3,
    siblingBlockingCount: 0,
    siblingWindowCount: 0,
    idleDaemonTaskCount: 0
  };

  const makeQuotaMock = (isWin1) => ({
    getCachedSummary: () => null,
    getQuotaSummary: async () => null,
    invalidate: () => {},
    detectAgyVersionAsync: async () => ({ version: '1.5.32', forcesSessionEpochReload: true }),
    hasLiveDaemons: () => true,
    getLocalHubPids: () => new Set([isWin1 ? 8801 : 8802]),
    resolveLocalWindowDaemonAsync: async () => (isWin1 ? win1Daemon : win2Daemon),
    peekDaemonIdentityAsync: async () => ({ email: isWin1 ? win1PeekEmail : liveEmail }),
    inspectAllActiveAntigravityCascades: async () => win2AllInspection,
    inspectLocalAntigravityCascades: async () => (isWin1 ? win1LocalInspection : win2AllInspection),
    getMcpServerCountSnapshot: async () => 1,
    getMostRecentWorkspaceCascadeId: async () => (isWin1 ? 'cid-w1-ws' : 'cid-w2-ws'),
    waitForMcpServersReady: async () => true,
    resumeAntigravityCascade: async (cid, reason, d) => {
      if (isWin1) win1ResumeCalls.push({ cid, reason, port: d?.httpPort });
      return 'agent-message';
    },
    hydrateActiveDaemonInPlace: async () => {
      if (isWin1) {
        win1Hydrates++;
        win1PeekEmail = liveEmail;
      } else {
        win2Hydrates++;
      }
      return 'hydrated';
    },
    respawnActiveDaemon: async () => 'respawned',
    refreshInactiveProfile: async () => null,
    refreshAllInactiveProfiles: async () => 0,
    parseMetrics: () => ({ plan: 'PRO', gemini: '90%', claudeGpt: '90%', argon: '--', updatedAt: now }),
    formatResetCompact: () => '2h',
    buildAccountsHoverTooltip: () => 'hover'
  });

  const codexVaultMock = {
    listProfiles: () => [],
    getLiveSessionInfo: () => ({ isAuthenticated: false }),
    findMatchingProfile: () => null
  };
  const codexQuotaMock = {
    getCachedMetric: () => null,
    buildCodexHoverTooltip: () => 'hover'
  };

  const origExec = vscode.commands.executeCommand;
  const origSB = vscode.window.setStatusBarMessage;
  const origWP = vscode.window.withProgress;
  const origSI = vscode.window.showInformationMessage;
  vscode.commands.executeCommand = async (cmd, ...args) => {
    if (cmd === 'antigravity.openConversation') win1OpenConvCalls.push(args[0]);
    return undefined;
  };
  vscode.window.setStatusBarMessage = (msg) => {
    statusBarMessages.push(String(msg || ''));
    return { dispose() {} };
  };
  vscode.window.withProgress = async (_opts, task) => task({ report() {} });
  vscode.window.showInformationMessage = async (msg) => {
    infoMessages.push(String(msg || ''));
    return undefined;
  };

  const win2 = new UIController(makeVaultMock(), makeQuotaMock(false), codexVaultMock, codexQuotaMock);
  const win1 = new UIController(makeVaultMock(), makeQuotaMock(true), codexVaultMock, codexQuotaMock);
  win2.update = async () => {};
  win1.update = async () => {};
  win1.lastHydratedAntigravityEmail = 'a@charlier.dev';

  try {
    // 1. Click 1 on Window 2 queues cross-window wait (`siblingWindowCount = 1`);
    //    clicking the queued account card a 2nd time must NOT accidentally force-cut Window 1!
    await win2.handleSwitch('agy-b', 'antigravity', false, { origin: 'cockpit' });
    assert.equal(win2SwitchWrites, 0);
    assert.equal(win2.getPendingAntigravityDrain()?.siblingWindowCount, 1);

    statusBarMessages.length = 0;
    await win2.handleSwitch('agy-b', 'antigravity', false, { origin: 'cockpit' });
    assert.equal(win2SwitchWrites, 0, '2nd click on queued card must NOT cut when siblingWindowCount > 0');
    assert.ok(win2.getPendingAntigravityDrain(), 'drain must remain safely queued after blocked 2nd click');
    assert.ok(
      statusBarMessages.some((m) => m.includes('Cut All Now')),
      'blocked 2nd click must guide the user to explicit Cut All Now in the banner'
    );

    // 2. Clicking explicit Cut All Now on Window 2 swaps credentials, writes committed cut signal,
    //    and Window 1 immediately executes coordinated cut + resume (NO 5s wait for Google authSync),
    //    auto-resuming active root (`cut_now`) + subagent parent (`subagent_cut`), while leaving the
    //    finite background script (`cid-w1-bg`) paused with an honest non-blocking safety notice!
    await win2.handleCutNowAntigravity();
    assert.equal(win2SwitchWrites, 1);
    assert.equal(win2Hydrates, 1);
    const sigPath = path.join(tmpHome, '.gemini', 'charlier', 'antigravity-cut-signal.json');
    assert.ok(fsMod.existsSync(sigPath), 'Cut All Now must write committed antigravity-cut-signal.json');
    const sigData = JSON.parse(fsMod.readFileSync(sigPath, 'utf8'));
    assert.equal(sigData.committed, true);
    assert.equal(sigData.triggerKind, 'cut_now');
    assert.equal(sigData.targetEmail, 'b@charlier.dev');

    win1OpenConvCalls.length = 0;
    infoMessages.length = 0;
    const w1Sync = await win1.syncExternalAntigravityAuthChange();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(w1Sync, 'synced', 'Window 1 must execute coordinated cut immediately instead of deferring');
    assert.equal(win1.getPendingAntigravityExternalSync(), null, 'Window 1 must NOT leave a stale Syncing banner');
    assert.equal(win1Hydrates, 1, 'Window 1 must hydrate its own local daemon immediately');
    assert.equal(win1ResumeCalls.length, 2, 'Window 1 must auto-resume root + subagent parent only');
    assert.ok(win1ResumeCalls.some((r) => r.cid === 'cid-w1-root' && r.reason === 'cut_now'));
    assert.ok(win1ResumeCalls.some((r) => r.cid === 'cid-w1-parent' && r.reason === 'subagent_cut'));
    assert.ok(!win1ResumeCalls.some((r) => r.cid === 'cid-w1-bg'), 'finite background script must NEVER be auto-resumed');
    assert.ok(
      infoMessages.some((m) => m.includes('stopped by agy and left paused for safety')),
      'Window 1 must surface non-blocking safety notice for stopped finite background task'
    );

    // 3. Duplicate watcher burst on Window 1 after coordinated cut must be a strict no-op
    assert.equal(await win1.syncExternalAntigravityAuthChange(), false);
    assert.equal(win1Hydrates, 1);

    // 4. Sibling holding ONLY an unanswered /grill-me waiting prompt during a coordinated cut
    //    syncs immediately, preserves native lastConversationId (no forced openConversation),
    //    and NEVER auto-answers!
    win1PeekEmail = 'b@charlier.dev';
    win1.lastHydratedAntigravityEmail = 'b@charlier.dev';
    win1ResumeCalls.length = 0;
    win1OpenConvCalls.length = 0;
    win1Hydrates = 0;
    win1LocalInspection = {
      daemonsQueried: 1,
      blockingCascades: [
        { cascadeId: 'cid-grill', daemon: win1Daemon, isWaitingOnUser: true, isRunning: false, isSubagent: false, hasDaemonTasks: false, terminatedWithError: false, lastModifiedMs: Date.now() }
      ],
      resumeCandidates: [],
      subagentParentCandidates: [],
      errorTerminatedRoots: [],
      userCanceledEntries: [],
      busyDaemonPids: new Set([8801]),
      localBlockingCount: 1,
      siblingBlockingCount: 0,
      siblingWindowCount: 0,
      idleDaemonTaskCount: 0
    };
    win2AllInspection = {
      ...win2AllInspection,
      blockingCascades: [
        { cascadeId: 'cid-grill', daemon: win1Daemon, isWaitingOnUser: true, isRunning: false, isSubagent: false, isSiblingDaemon: true, hasDaemonTasks: false, terminatedWithError: false, lastModifiedMs: Date.now() }
      ]
    };
    await win2.handleSwitch('agy-a', 'antigravity', false, { origin: 'cockpit' });
    await win2.handleCutNowAntigravity();
    assert.equal(await win1.syncExternalAntigravityAuthChange(), 'synced');
    assert.equal(win1Hydrates, 1);
    assert.equal(win1ResumeCalls.length, 0, 'waiting /grill-me prompt must NEVER be auto-answered on coordinated cut');
    assert.equal(win1OpenConvCalls.length, 0, 'paused waiting prompt must keep native reconnect view without overriding chat');

    // 5. Normal idle boundary switch (NO Cut All Now) clears any stale cut signal so a sibling
    //    that starts work right after still defers safely into pendingAntigravityExternalSync.
    win2AllInspection = {
      daemonsQueried: 2,
      blockingCascades: [],
      resumeCandidates: [],
      subagentParentCandidates: [],
      errorTerminatedRoots: [],
      userCanceledEntries: [],
      busyDaemonPids: new Set(),
      localBlockingCount: 0,
      siblingBlockingCount: 0,
      siblingWindowCount: 0,
      idleDaemonTaskCount: 0
    };
    await win2.handleSwitch('agy-b', 'antigravity', false, { origin: 'cockpit' });
    assert.equal(fsMod.existsSync(sigPath), false, 'normal idle switch must clear stale antigravity-cut-signal.json');
    win1PeekEmail = 'a@charlier.dev';
    win1.lastHydratedAntigravityEmail = 'a@charlier.dev';
    win1LocalInspection = {
      ...win1LocalInspection,
      blockingCascades: [
        { cascadeId: 'cid-late-root', daemon: win1Daemon, isWaitingOnUser: false, isRunning: true, isSubagent: false, hasDaemonTasks: false, terminatedWithError: false, lastModifiedMs: Date.now() }
      ],
      resumeCandidates: [
        { cascadeId: 'cid-late-root', daemon: win1Daemon, isWaitingOnUser: false, isRunning: true, isSubagent: false, hasDaemonTasks: false, terminatedWithError: false, lastModifiedMs: Date.now() }
      ]
    };
    assert.equal(await win1.syncExternalAntigravityAuthChange(), 'deferred', 'without coordinated cut signal, busy sibling must defer cleanly');

    // 6. Hard 0% Autopilot Relay cutoff emits committed `usage_limit` cut signal, while soft <=5%
    //    drain holds the shared keyring without writing a cut signal.
    win1.clearPendingAntigravityExternalSync?.(false);
    win2AllInspection = {
      daemonsQueried: 2,
      blockingCascades: [
        { cascadeId: 'cid-w1-sub', daemon: win1Daemon, isWaitingOnUser: false, isRunning: true, isSubagent: true, isSiblingDaemon: true, parentRootCascadeId: 'cid-w1-parent', hasDaemonTasks: false, terminatedWithError: false, lastModifiedMs: Date.now() }
      ],
      resumeCandidates: [],
      subagentParentCandidates: [],
      errorTerminatedRoots: [],
      userCanceledEntries: [],
      busyDaemonPids: new Set([8801]),
      localBlockingCount: 0,
      siblingBlockingCount: 1,
      siblingWindowCount: 1,
      idleDaemonTaskCount: 0
    };
    activeId = 'agy-a';
    liveEmail = 'a@charlier.dev';
    const softRes = await win2.evaluateAutoFailover('antigravity', { forceTest: true, forceTestMode: 'drain' });
    assert.equal(softRes.queuedForBoundary, true, 'soft <=5% Autopilot must enter cross-window wait');
    assert.equal(fsMod.existsSync(sigPath), false, 'soft <=5% wait must NOT emit a coordinated cut signal');
    win2.handleCancelAntigravityDrain();

    const hardRes = await win2.evaluateAutoFailover('antigravity', { forceTest: true, forceTestMode: 'cutoff' });
    assert.equal(hardRes.triggered, true, 'hard 0% Autopilot must execute immediately');
    assert.ok(fsMod.existsSync(sigPath), 'hard 0% Autopilot must emit committed coordinated cut signal');
    const hardSig = JSON.parse(fsMod.readFileSync(sigPath, 'utf8'));
    assert.equal(hardSig.committed, true);
    assert.equal(hardSig.triggerKind, 'usage_limit');
    assert.equal(hardSig.isAutoFailover, true);

    // 7. Subagent-only sibling (detached subagent parent + running subagent, zero finite scripts)
    //    must resume subagent parent WITHOUT falsely popping the finite background-task safety notice!
    win1PeekEmail = 'a@charlier.dev';
    win1.lastHydratedAntigravityEmail = 'a@charlier.dev';
    win1ResumeCalls.length = 0;
    infoMessages.length = 0;
    win1LocalInspection = {
      daemonsQueried: 1,
      blockingCascades: [
        { cascadeId: 'cid-only-sub-parent', daemon: win1Daemon, isWaitingOnUser: false, isRunning: true, isSubagent: false, isBackgroundTask: true, isFiniteBackgroundTask: false, hasDaemonTasks: false, terminatedWithError: false, lastModifiedMs: Date.now() },
        { cascadeId: 'cid-only-sub', daemon: win1Daemon, isWaitingOnUser: false, isRunning: true, isSubagent: true, isBackgroundTask: true, isFiniteBackgroundTask: false, parentRootCascadeId: 'cid-only-sub-parent', hasDaemonTasks: false, terminatedWithError: false, lastModifiedMs: Date.now() }
      ],
      resumeCandidates: [],
      subagentParentCandidates: [
        { cascadeId: 'cid-only-sub-parent', daemon: win1Daemon, isWaitingOnUser: false, isRunning: true, isSubagent: false, isSubagentParent: true, hasDaemonTasks: false, terminatedWithError: false, lastModifiedMs: Date.now() }
      ],
      errorTerminatedRoots: [],
      userCanceledEntries: [],
      busyDaemonPids: new Set([8801]),
      localBlockingCount: 2,
      siblingBlockingCount: 0,
      siblingWindowCount: 0,
      idleDaemonTaskCount: 0
    };
    const subOnlySync = await win1.syncExternalAntigravityAuthChange();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(subOnlySync, 'synced');
    assert.equal(win1ResumeCalls.length, 1);
    assert.equal(win1ResumeCalls[0].cid, 'cid-only-sub-parent');
    assert.equal(win1ResumeCalls[0].reason, 'subagent_cut');
    assert.equal(
      infoMessages.some((m) => m.includes('stopped by agy and left paused for safety')),
      false,
      'subagent-only coordinated cut must NOT pop a false background-task safety notice'
    );

    // 8. Flushing token clears cleanly even if a newer seq supersedes mid-flight and returns early
    win1.lastHydratedAntigravityEmail = 'a@charlier.dev';
    win1PeekEmail = 'a@charlier.dev';
    let releaseSlowHydrate = null;
    const origHydrate = win1.quotaService.hydrateActiveDaemonInPlace;
    win1.quotaService.hydrateActiveDaemonInPlace = async () =>
      new Promise((resolve) => {
        releaseSlowHydrate = () => resolve('hydrated');
      });
    fsMod.writeFileSync(
      sigPath,
      JSON.stringify({
        id: 'sig-flush-tok-1',
        originWindowId: 'win-foreign-tok',
        originPid: process.pid,
        fromEmail: 'a@charlier.dev',
        targetEmail: 'b@charlier.dev',
        targetProfileName: 'Hortense',
        triggerKind: 'cut_now',
        isAutoFailover: false,
        committed: true,
        createdAt: Date.now()
      })
    );
    const slowSyncP = win1.syncExternalAntigravityAuthChange();
    await new Promise((r) => setTimeout(r, 15));
    // Supersede seq mid-flight without taking over flushing (simulating rapid A->B->C early return)
    win1.externalAgySyncSeq++;
    if (releaseSlowHydrate) releaseSlowHydrate();
    await slowSyncP;
    win1.quotaService.hydrateActiveDaemonInPlace = origHydrate;
    assert.equal(
      win1.flushingAntigravityExternalSyncEmail,
      null,
      'flushingAntigravityExternalSyncEmail must never stay stuck after seq superseding'
    );

    // 9. Concurrent syncExternalAntigravityAuthChange during peekDaemonIdentityAsync must NOT
    //    prematurely burn lastConsumedAgyCutSignalId so Call 2 still executes the coordinated cut!
    win1.lastHydratedAntigravityEmail = 'a@charlier.dev';
    win1PeekEmail = 'a@charlier.dev';
    win1Hydrates = 0;
    win1ResumeCalls.length = 0;
    let releaseFirstPeek = null;
    let peekCallCount = 0;
    const origPeek = win1.quotaService.peekDaemonIdentityAsync;
    win1.quotaService.peekDaemonIdentityAsync = async () => {
      peekCallCount++;
      if (peekCallCount === 1) {
        await new Promise((resolve) => {
          releaseFirstPeek = resolve;
        });
      }
      return { email: win1PeekEmail, authStatus: 'ok' };
    };
    fsMod.writeFileSync(
      sigPath,
      JSON.stringify({
        id: 'sig-concurrent-peek-1',
        originWindowId: 'win-foreign-race',
        originPid: process.pid,
        fromEmail: 'a@charlier.dev',
        targetEmail: 'b@charlier.dev',
        targetProfileName: 'Hortense',
        triggerKind: 'cut_now',
        isAutoFailover: false,
        committed: true,
        createdAt: Date.now() - 1200
      })
    );
    const call1P = win1.syncExternalAntigravityAuthChange();
    await new Promise((r) => setTimeout(r, 15));
    const call2P = win1.syncExternalAntigravityAuthChange();
    if (releaseFirstPeek) releaseFirstPeek();
    const [call1Res, call2Res] = await Promise.all([call1P, call2P]);
    win1.quotaService.peekDaemonIdentityAsync = origPeek;
    assert.equal(call1Res, false, 'superseded Call 1 must abort cleanly');
    assert.equal(call2Res, 'synced', 'Call 2 must still see and execute the unburned coordinated cut signal');
    assert.equal(win1Hydrates, 1);

    // 10. Coordinated sibling reconnect stagger sleeps 450..850ms on fresh signals and 0ms when already elapsed
    win1.lastHydratedAntigravityEmail = 'a@charlier.dev';
    win1PeekEmail = 'a@charlier.dev';
    win1Hydrates = 0;
    const freshStart = Date.now();
    fsMod.writeFileSync(
      sigPath,
      JSON.stringify({
        id: 'sig-stagger-fresh',
        originWindowId: 'win-foreign-stagger',
        originPid: process.pid,
        fromEmail: 'a@charlier.dev',
        targetEmail: 'b@charlier.dev',
        targetProfileName: 'Hortense',
        triggerKind: 'cut_now',
        isAutoFailover: false,
        committed: true,
        createdAt: freshStart
      })
    );
    const staggerRes = await win1.syncExternalAntigravityAuthChange();
    const staggerElapsed = Date.now() - freshStart;
    assert.equal(staggerRes, 'synced');
    assert.ok(staggerElapsed >= 420, `expected deterministic sibling stagger >= 420ms, got ${staggerElapsed}ms`);

    // 11. performSwitch shortens external watcher mute cleanly after Antigravity switch completes
    const shortenedMutes = [];
    win2.attachWatcherShortener((ms) => shortenedMutes.push(ms));
    win2AllInspection = {
      daemonsQueried: 2,
      blockingCascades: [],
      resumeCandidates: [],
      subagentParentCandidates: [],
      errorTerminatedRoots: [],
      userCanceledEntries: [],
      busyDaemonPids: new Set(),
      localBlockingCount: 0,
      siblingBlockingCount: 0,
      siblingWindowCount: 0,
      idleDaemonTaskCount: 0
    };
    await win2.handleSwitch('agy-a', 'antigravity', false, { origin: 'cockpit' });
    assert.ok(
      shortenedMutes.some((ms) => ms <= 400),
      'performSwitch must shorten the 8000ms external watcher mute right after switch settles'
    );

    // 12. Switch-anchored hijack rescue must NOT resurrect a chat the user manually stopped 3s BEFORE the switch!
    const oauthDiskPath = path.join(tmpHome, '.gemini', 'oauth_creds.json');
    fsMod.writeFileSync(oauthDiskPath, JSON.stringify({ access_token: 'tok-now', expiry_date: Date.now() + 3600_000 }));
    const switchMtime = fsMod.statSync(oauthDiskPath).mtimeMs;
    win1.lastHydratedAntigravityEmail = 'a@charlier.dev';
    win1PeekEmail = 'b@charlier.dev'; // agy focus-probe already flipped daemon to B
    win1ResumeCalls.length = 0;
    win1LocalInspection = {
      daemonsQueried: 1,
      blockingCascades: [],
      resumeCandidates: [],
      subagentParentCandidates: [],
      errorTerminatedRoots: [],
      userCanceledEntries: [
        { cascadeId: 'cid-manual-stop-before', daemon: win1Daemon, isWaitingOnUser: false, isRunning: false, isSubagent: false, hasDaemonTasks: false, terminatedWithError: false, lastModifiedMs: switchMtime - 3200 },
        { cascadeId: 'cid-killed-by-switch', daemon: win1Daemon, isWaitingOnUser: false, isRunning: false, isSubagent: false, hasDaemonTasks: false, terminatedWithError: false, lastModifiedMs: switchMtime + 100 }
      ],
      busyDaemonPids: new Set(),
      localBlockingCount: 0,
      siblingBlockingCount: 0,
      siblingWindowCount: 0,
      idleDaemonTaskCount: 0
    };
    liveEmail = 'b@charlier.dev';
    const hijackAnchorRes = await win1.syncExternalAntigravityAuthChange();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(hijackAnchorRes, 'synced');
    assert.ok(
      !win1ResumeCalls.some((r) => r.cid === 'cid-manual-stop-before'),
      'chat manually stopped 3.2s before oauth_creds.json write must NOT be resurrected'
    );
    assert.ok(
      win1ResumeCalls.some((r) => r.cid === 'cid-killed-by-switch' && r.reason === 'cut_now'),
      'chat canceled right after oauth_creds.json write must still be rescued'
    );

    // 13. Sibling clearing disk auth for Add Account (`!nextEmail`) while localDaemon holds Account A
    //     must clear any stale `Syncing -> B` banner instead of leaving it stuck!
    win1.pendingAntigravityExternalSync = {
      targetEmail: 'b@charlier.dev',
      targetProfileId: 'agy-b',
      targetProfileName: 'Hortense',
      fromEmail: 'a@charlier.dev',
      targetPlan: 'PRO',
      targetAuthStatus: 'ok',
      localDaemon: win1Daemon,
      queuedAt: Date.now(),
      activeCount: 1,
      hasWaitingPrompt: false,
      hasDaemonTasks: false,
      hasBackgroundOnly: false,
      finiteBgTaskCount: 0,
      trackedRunningCascades: new Map(),
      trackedSubagentParents: new Map(),
      trackedSubagentIds: new Set(),
      lastFocusAt: 0,
      lastIdentityPeekAt: 0,
      hijackConfirmUntil: null,
      pollTimer: null,
      pollInFlight: false
    };
    liveEmail = '';
    win1PeekEmail = 'a@charlier.dev';
    assert.equal(await win1.syncExternalAntigravityAuthChange(), false);
    assert.equal(
      win1.getPendingAntigravityExternalSync(),
      null,
      'stale Syncing -> B banner must clear when sibling wipes disk auth for Add Account'
    );
  } finally {
    win1.dispose();
    win2.dispose();
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile;
    try { fsMod.rmSync(tmpHome, { recursive: true, force: true }); } catch {}
    vscode.commands.executeCommand = origExec;
    vscode.window.setStatusBarMessage = origSB;
    vscode.window.withProgress = origWP;
    vscode.window.showInformationMessage = origSI;
  }
});

test('Multi-window live metadata usage sync, CLI terminal lifecycle guards, fail-fast save, non-blocking re-auth toast, and Relay test alignment', async () => {
  const now = Date.now();
  let agyDiskQuota = { plan: 'PRO', gemini: '80%', gemini5h: '80%', gemini7d: '80%', claudeGpt: '90%', claude5h: '90%', claude7d: '90%', argon: '--', updatedAt: now };
  let codexDiskQuota = { plan: 'PRO', gemini: '75%', claudeGpt: '85%', argon: '--', codex5h: '75%', codex7d: '85%', updatedAt: now };
  let agySummaryInMem = {
    email: 'a@charlier.dev',
    planTier: 'PRO',
    groups: [
      { displayName: 'Gemini', buckets: [{ window: '5h', remainingFraction: 0.8 }, { window: 'weekly', remainingFraction: 0.8 }] },
      { displayName: 'Claude & GPT', buckets: [{ window: '5h', remainingFraction: 0.9 }, { window: 'weekly', remainingFraction: 0.9 }] }
    ],
    fetchedAt: now
  };
  let codexMetricInMem = { ...codexDiskQuota };
  let agyLiveSignedIn = true;
  let codexLiveSignedIn = true;

  const agyProfiles = [
    { id: 'agy-a', name: 'Sernine', email: 'a@charlier.dev', get cachedQuota() { return agyDiskQuota; }, set cachedQuota(v) { agyDiskQuota = v; }, updatedAt: now }
  ];
  const codexProfiles = [
    { id: 'cx-a', name: 'Sernine Cx', email: 'cx@charlier.dev', accountId: 'acc-1', authMode: 'chatgpt', get cachedQuota() { return codexDiskQuota; }, set cachedQuota(v) { codexDiskQuota = v; }, updatedAt: now },
    { id: 'cx-b', name: 'Renine Cx', email: 'renine@charlier.dev', accountId: 'acc-2', authMode: 'chatgpt', cachedQuota: { plan: 'PRO', codex5h: '95%', codex7d: '95%', updatedAt: now }, updatedAt: now }
  ];

  const vaultMock = {
    getState: () => ({ selectedProvider: 'antigravity', activeProfileId: agyLiveSignedIn ? 'agy-a' : null, activeCodexProfileId: codexLiveSignedIn ? 'cx-a' : null }),
    saveState: () => {},
    setActiveCodexProfileId: () => {},
    listProfiles: () => agyProfiles.map((p) => ({ ...p, cachedQuota: p.cachedQuota ? { ...p.cachedQuota } : undefined })),
    getProfile: (id) => {
      const p = agyProfiles.find((x) => x.id === id);
      return p ? { ...p, cachedQuota: p.cachedQuota ? { ...p.cachedQuota } : undefined } : null;
    },
    getLiveSessionInfo: () => (agyLiveSignedIn ? { email: 'a@charlier.dev', hasOAuthCreds: true, authStatus: 'ok' } : { email: null, hasOAuthCreds: false }),
    getLiveSessionInfoAsync: async () => (agyLiveSignedIn ? { email: 'a@charlier.dev', hasOAuthCreds: true, authStatus: 'ok' } : { email: null, hasOAuthCreds: false }),
    deleteProfile: (id) => {
      const idx = agyProfiles.findIndex((p) => p.id === id);
      if (idx >= 0) agyProfiles.splice(idx, 1);
    },
    updateProfileCachedQuota: (_id, m) => { agyDiskQuota = m; },
    updateProfileAuthHealth: () => {},
    getFailoverRail: () => ({ enabled: true, queue: ['cx-b'] }),
    setFailoverRail: () => {},
    pruneProfileFromFailoverRail: () => {},
    invalidateLiveSessionCache: () => {}
  };
  let agyInvalidatedOlderAt = 0;
  const quotaMock = {
    getCachedSummary: () => agySummaryInMem,
    getQuotaSummary: async () => agySummaryInMem,
    invalidate: () => { agySummaryInMem = null; },
    invalidateSummaryIfOlderThan: (ts) => {
      if (agySummaryInMem && (agySummaryInMem.fetchedAt || 0) < ts) {
        agyInvalidatedOlderAt = ts;
        agySummaryInMem = null;
        return true;
      }
      return false;
    },
    parseMetrics: (s) => ({
      plan: s.planTier,
      gemini: `${Math.round(s.groups[0].buckets[0].remainingFraction * 100)}%`,
      gemini5h: `${Math.round(s.groups[0].buckets[0].remainingFraction * 100)}%`,
      gemini7d: `${Math.round(s.groups[0].buckets[1].remainingFraction * 100)}%`,
      claudeGpt: '90%',
      argon: '--',
      updatedAt: s.fetchedAt
    }),
    refreshAllInactiveProfiles: async () => {},
    buildAccountsHoverTooltip: () => 'agy-hover'
  };
  let codexAdoptedAt = 0;
  const codexVaultMock = {
    listProfiles: () => codexProfiles.map((p) => ({ ...p, cachedQuota: p.cachedQuota ? { ...p.cachedQuota } : undefined })),
    getLiveSessionInfo: () => (codexLiveSignedIn ? { email: 'cx@charlier.dev', accountId: 'acc-1', hasOAuthCreds: true, authMode: 'chatgpt' } : { email: null, accountId: null, hasOAuthCreds: false }),
    findMatchingProfile: (q) => codexProfiles.find((p) => (q?.accountId && p.accountId === q.accountId) || (q?.email && p.email === q.email)) || null,
    deleteProfile: (id) => {
      const idx = codexProfiles.findIndex((p) => p.id === id);
      if (idx >= 0) codexProfiles.splice(idx, 1);
    },
    invalidateLiveSessionCache: () => {}
  };
  let pendingCodexExt = null;
  const codexQuotaMock = {
    getCachedSummary: () => ({ email: 'cx@charlier.dev', accountId: 'acc-1', planTier: 'PRO', fetchedAt: codexMetricInMem.updatedAt }),
    getCachedMetric: () => codexMetricInMem,
    isCacheFresh: () => true,
    adoptFresherDiskMetric: (m) => {
      if (m.updatedAt > codexMetricInMem.updatedAt) {
        codexAdoptedAt = m.updatedAt;
        codexMetricInMem = m;
        return true;
      }
      return false;
    },
    getActiveQuotaSummary: async () => ({ metric: codexMetricInMem }),
    getPendingExternalAuthSync: () => pendingCodexExt,
    invalidateCache: () => {},
    refreshAllProfiles: async () => 0,
    buildCodexHoverTooltip: () => 'codex-hover'
  };

  const origShowWarn = vscode.window.showWarningMessage;
  const origShowInput = vscode.window.showInputBox;
  const origShowInfo = vscode.window.showInformationMessage;
  const origStatusBar = vscode.window.setStatusBarMessage;
  const warnings = [];
  let inputBoxCalls = 0;
  vscode.window.showWarningMessage = async (msg) => { warnings.push(msg); return undefined; };
  vscode.window.showInputBox = async () => { inputBoxCalls++; return 'MyProfile'; };
  vscode.window.showInformationMessage = async () => undefined;
  vscode.window.setStatusBarMessage = () => ({ dispose() {} });

  const ctrl = new UIController(vaultMock, quotaMock, codexVaultMock, codexQuotaMock);
  const renderedFrames = [];
  ctrl.attachSidebar({ render: (s) => renderedFrames.push(s), notifyLiveCut: () => {} });

  try {
    // 1. Initial render populates lastFrame at `now`
    await ctrl.update(true);
    assert.equal(ctrl.lastFrame.agy.metrics.gemini, '80%');
    assert.equal(ctrl.lastFrame.codex.metrics.codex5h, '75%');

    // Calling handleExternalMetadataSync with unchanged disk metadata must be a zero-repaint no-op
    let scheduledCount = 0;
    const origSchedule = ctrl.scheduleUpdate.bind(ctrl);
    ctrl.scheduleUpdate = (...args) => { scheduledCount++; return origSchedule(...args); };
    ctrl.handleExternalMetadataSync();
    assert.equal(scheduledCount, 0, 'unchanged disk metadata must NOT trigger redundant repaint');

    // 2. Window 1 writes fresher Antigravity & Codex usage to metadata.json -> Window 2 adopts fresher disk over stale RAM!
    agyDiskQuota = { ...agyDiskQuota, gemini: '54%', gemini5h: '54%', updatedAt: now + 10_000 };
    codexDiskQuota = { ...codexDiskQuota, codex5h: '42%', updatedAt: now + 12_000 };
    ctrl.handleExternalMetadataSync();
    assert.equal(scheduledCount, 1, 'fresher disk metadata must trigger lightweight fast repaint');
    assert.equal(agyInvalidatedOlderAt, now + 10_000, 'older Antigravity in-memory summary must be invalidated');
    assert.equal(codexAdoptedAt, now + 12_000, 'fresher Codex disk metric must be adopted into cache');
    await ctrl.update(true);
    assert.equal(ctrl.lastFrame.codex.metrics.codex5h, '42%');

    // Also test direct disk-beats-stale-RAM inside performUpdate when agySummaryInMem is older than disk
    agySummaryInMem = {
      email: 'a@charlier.dev',
      planTier: 'PRO',
      groups: [{ displayName: 'Gemini', buckets: [{ window: '5h', remainingFraction: 0.8 }, { window: 'weekly', remainingFraction: 0.8 }] }],
      fetchedAt: now
    };
    await ctrl.update(true);
    assert.equal(ctrl.lastFrame.agy.metrics.gemini, '54%', 'performUpdate must prefer fresher disk cachedQuota over stale in-memory QuotaSummary');
    assert.equal(ctrl.lastFrame.agy.quota, null, 'stale QuotaSummary must not leak into frame.agy.quota when disk is fresher');

    // 3. CLI terminal custom executable basename release + deleted profile no-zombie claim
    const fakeTermA = { name: 'Charlier · Codex (Renine Cx)' };
    const fakeTermB = { name: 'Charlier · Codex (Renine Cx) 2' };
    ctrl.launchedCliTerminals.set(fakeTermA, { provider: 'codex', profileId: 'cx-b', profileName: 'Renine Cx', executableBasename: 'codex-nightly.exe' });
    ctrl.claimedTerminals.set('codex:cx-b', { terminal: fakeTermA, provider: 'codex', profileId: 'cx-b', profileName: 'Renine Cx', executableBasename: 'codex-nightly.exe' });
    ctrl.handleTerminalCommandEnded(fakeTermA, 'codex-nightly --no-daemon');
    assert.equal(ctrl.getClaimedProfileIds('codex').has('cx-b'), false, 'custom executable basename must release CLI claim on command end');

    // Second live terminal owning claim must not be clobbered by old tab re-running CLI
    ctrl.claimedTerminals.set('codex:cx-b', { terminal: fakeTermB, provider: 'codex', profileId: 'cx-b', profileName: 'Renine Cx' });
    ctrl.handleTerminalCommandStarted(fakeTermA, 'codex-nightly');
    assert.equal(ctrl.claimedTerminals.get('codex:cx-b').terminal, fakeTermB, 'second live terminal claim must not be clobbered by another tab');

    // Release active claim, then deleting profile must purge launchedCliTerminals so re-running CLI never creates a zombie claim
    ctrl.handleTerminalCommandEnded(fakeTermB, 'codex');
    vscode.window.showWarningMessage = async () => 'Delete Profile';
    await ctrl.handleDelete('cx-b', 'codex');
    assert.equal(ctrl.launchedCliTerminals.has(fakeTermA), false, 'handleDelete must purge launchedCliTerminals for deleted profile');
    ctrl.handleTerminalCommandStarted(fakeTermA, 'codex-nightly');
    assert.equal(ctrl.getClaimedProfileIds('codex').has('cx-b'), false, 'deleted profile must never re-create zombie CLI claim');
    vscode.window.showWarningMessage = async (msg) => { warnings.push(msg); return undefined; };

    // 4. handleSaveCurrent fails fast BEFORE showInputBox when signed out
    agyLiveSignedIn = false;
    codexLiveSignedIn = false;
    warnings.length = 0;
    inputBoxCalls = 0;
    await ctrl.handleSaveCurrent('codex');
    await ctrl.handleSaveCurrent('antigravity');
    assert.equal(inputBoxCalls, 0, 'signed-out handleSaveCurrent must fail fast before prompting showInputBox');
    assert.equal(warnings.length, 2);

    // 5. handleTestAutoFailover blocks upfront during pending external sync (even with forceTest)
    codexLiveSignedIn = true;
    codexProfiles.push({ id: 'cx-c', name: 'Victoire', email: 'v@charlier.dev', accountId: 'acc-3', authMode: 'chatgpt', cachedQuota: { plan: 'PRO', codex5h: '90%', codex7d: '90%', updatedAt: now }, updatedAt: now });
    vaultMock.getFailoverRail = () => ({ enabled: true, queue: ['cx-c'] });
    pendingCodexExt = { targetName: 'Victoire', prevEmail: 'cx@charlier.dev', prevAccountId: 'acc-1' };
    warnings.length = 0;
    await ctrl.handleTestAutoFailover('codex');
    assert.ok(warnings.some((w) => w.includes('syncing an external switch')), 'handleTestAutoFailover must block while external sync is pending');
    const evalRes = await ctrl.evaluateAutoFailover('codex', { forceTest: true });
    assert.equal(evalRes.skippedReason, 'external-sync-pending');
    pendingCodexExt = null;

    // 6. applyUnifiedStatusBar emits `pool depleted` when partial pool is 0% vs `quota depleted` when all pools are 0%
    ctrl.applyUnifiedStatusBar('antigravity', 'Sernine', false, false, true, 'G 0% · C 100%', 0, 'tip', 0, null, false);
    assert.match(ctrl.statusBarItem.accessibilityInformation.label, /pool depleted/);
    ctrl.applyUnifiedStatusBar('antigravity', 'Sernine', false, false, true, 'G 0% · C 0%', 0, 'tip', 0, null, true);
    assert.match(ctrl.statusBarItem.accessibilityInformation.label, /quota depleted/);
  } finally {
    ctrl.dispose();
    vscode.window.showWarningMessage = origShowWarn;
    vscode.window.showInputBox = origShowInput;
    vscode.window.showInformationMessage = origShowInfo;
    vscode.window.setStatusBarMessage = origStatusBar;
  }
});

test('Instant focus-regain auth recovery (VERIFY NEEDED / Add Account) and guarded focus auto-switch during Codex drains, active turns, and Cockpit clicks', async () => {
  const origShowInfo = vscode.window.showInformationMessage;
  const origSetSb = vscode.window.setStatusBarMessage;
  const infoMsgs = [];
  vscode.window.showInformationMessage = async (msg) => { infoMsgs.push(msg); return undefined; };
  vscode.window.setStatusBarMessage = () => ({ dispose() {} });

  let agyAuthStatus = 'unverified';
  let agyDaemonGroups = [];
  let agySummaryCalls = 0;
  let agyProbeCalls = 0;
  let agyProbeResult = 'unverified';
  let codexBlockingCount = 0;
  let codexExtSync = null;

  const agyProfile = {
    id: 'agy-v',
    name: 'Verify Me',
    email: 'v@charlier.dev',
    authStatus: 'unverified',
    cachedQuota: { plan: 'FREE', gemini: '--', claudeGpt: '--', argon: '--', updatedAt: Date.now() - 10_000 },
    updatedAt: Date.now() - 10_000
  };
  const vaultMock = {
    getState: () => ({ selectedProvider: 'antigravity', activeProfileId: 'agy-v', activeCodexProfileId: 'cx-1' }),
    listProfiles: () => [{ ...agyProfile, authStatus: agyAuthStatus }],
    getProfile: (id) => (id === 'agy-v' ? { ...agyProfile, authStatus: agyAuthStatus } : undefined),
    getLiveSessionInfoAsync: async () => ({ email: 'v@charlier.dev', hasOAuthCreds: true, authStatus: agyAuthStatus }),
    invalidateLiveSessionCache: () => {},
    updateProfileCachedQuota: () => {},
    updateProfileAuthHealth: (_id, h) => { agyAuthStatus = h.authStatus; return true; },
    syncActiveCredentialsToProfileAsync: async () => true,
    setSelectedProviderForHost: () => {},
    setSelectedProvider: () => {},
    saveState: () => {}
  };
  const quotaMock = {
    getQuotaSummary: async () => {
      agySummaryCalls++;
      return agyDaemonGroups.length
        ? { email: 'v@charlier.dev', planTier: 'FREE', groups: agyDaemonGroups, fetchedAt: Date.now() }
        : { email: 'v@charlier.dev', planTier: 'FREE', groups: [], authStatus: 'unverified', fetchedAt: Date.now() };
    },
    getCachedSummary: () =>
      agyDaemonGroups.length
        ? { email: 'v@charlier.dev', planTier: 'FREE', groups: agyDaemonGroups, fetchedAt: Date.now() }
        : null,
    getActiveAuthHealth: () => ({ email: 'v@charlier.dev', authStatus: agyAuthStatus, checkedAt: Date.now() }),
    probeActiveAccountHealth: async () => {
      agyProbeCalls++;
      if (agyProbeResult === 'ok') {
        agyAuthStatus = 'ok';
        agyDaemonGroups = [{ displayName: 'Gemini Models', buckets: [{ window: 'weekly', remainingFraction: 1 }] }];
      }
      return agyProbeResult;
    },
    invalidate: () => {},
    parseMetrics: () => ({ plan: 'FREE', gemini: '100%', gemini7d: '100%', claudeGpt: '--', argon: '--', updatedAt: Date.now() }),
    buildAccountsHoverTooltip: () => 'agy-hover',
    refreshAllInactiveProfiles: async () => {}
  };
  const codexVaultMock = {
    listProfiles: () => [{ id: 'cx-1', name: 'Sernine', email: 's@charlier.dev', accountId: 'acc-1', authMode: 'chatgpt', cachedQuota: { plan: 'PRO', codex5h: '90%', codex7d: '85%', updatedAt: Date.now() } }],
    getLiveSessionInfo: () => ({ email: 's@charlier.dev', accountId: 'acc-1', authMode: 'chatgpt', hasOAuthCreds: true }),
    invalidateLiveSessionCache: () => {},
    findMatchingProfile: () => ({ id: 'cx-1', name: 'Sernine', email: 's@charlier.dev', accountId: 'acc-1', authMode: 'chatgpt' }),
    readDecodedActiveAuth: () => null
  };
  const codexQuotaMock = {
    getActiveQuotaSummary: async () => ({ metric: { plan: 'PRO', codex5h: '90%', codex7d: '85%', updatedAt: Date.now() } }),
    getCachedMetric: () => ({ plan: 'PRO', codex5h: '90%', codex7d: '85%', updatedAt: Date.now() }),
    getLastFetchTime: () => Date.now(),
    getActiveWorkSummary: () => ({ totalBlockingCount: codexBlockingCount }),
    getPendingExternalAuthSync: () => codexExtSync,
    buildCodexHoverTooltip: () => 'codex-hover',
    refreshAllProfiles: async () => 0
  };

  const ctrl = new UIController(vaultMock, quotaMock, codexVaultMock, codexQuotaMock);
  try {
    await ctrl.update(true);

    // 1. Returning focus while verifyOnly watch is sleeping (2000ms before) wakes & heals in <150ms!
    ctrl.startAwaitingLoginWatch('antigravity', undefined, 300_000, { verifyOnly: true });
    const callsBeforeFocus = agySummaryCalls;
    agyProbeResult = 'ok';
    const t0 = Date.now();
    ctrl.handleWindowFocusChanged(true);
    await new Promise((r) => setTimeout(r, 80));
    const elapsed = Date.now() - t0;
    assert.ok(agySummaryCalls > callsBeforeFocus, 'handleWindowFocusChanged(true) must immediately wake sleeping awaitingLoginWatch');
    assert.ok(agyProbeCalls >= 1, 'focus wake must run Cloud Code probe when local daemon still caches unverified');
    assert.equal(ctrl.isAwaitingNewLogin(), false, 'verified account must stop awaitingLoginWatch immediately');
    assert.equal(agyAuthStatus, 'ok');
    assert.ok(elapsed < 400, `focus auth recovery must finish well under 400ms (got ${elapsed}ms)`);

    // 2. Even WITHOUT awaitingLoginWatch active (e.g. user clicked Google's native Verify button),
    //    returning focus to an unverified active Hero probes immediately bypassing maxActiveAgeMs,
    //    and populates live Cloud Code quota even if the local daemon is still stale!
    agyAuthStatus = 'unverified';
    agyDaemonGroups = [];
    agyProbeResult = 'ok';
    let inactiveHydrateCount = 0;
    quotaMock.refreshInactiveProfile = async () => {
      inactiveHydrateCount++;
      return { plan: 'FREE', gemini: '100%', gemini7d: '100%', claudeGpt: '--', argon: '--', updatedAt: Date.now() };
    };
    await ctrl.update(true);
    const probeBefore = agyProbeCalls;
    ctrl.handleWindowFocusChanged(true);
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(agyProbeCalls > probeBefore, 'focus return on auth-gated Hero without awaitingLoginWatch must still probe immediately');
    assert.ok(inactiveHydrateCount >= 1, 'Cloud Code ok recovery must hydrate active profile quota even while local daemon lags');
    assert.equal(agyAuthStatus, 'ok');
    assert.ok(infoMsgs.some((m) => m.includes('Verified & synced Antigravity profile')), 'must emit Verified & synced toast on Cloud Code recovery');

    // 3. Guarded focus auto-switch: Codex pending drain / external sync / active turn / Cockpit click
    //    must NEVER flip to Antigravity on passive stream or artifact signals!
    await ctrl.switchProvider('codex', { manual: false });
    ctrl.manualProviderPinUntil = 0;
    ctrl.cockpitStreamPinUntil = 0;

    // 3a. Pending Codex drain blocks ALL focus flips (even editor/terminal)
    ctrl.pendingCodexDrain = { targetProfileId: 'cx-2', targetName: 'Next', mode: 'manual', startedAt: Date.now() };
    ctrl.handleFocusSignal('antigravity', 'stream');
    ctrl.handleFocusSignal('antigravity', 'editor');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(ctrl.getSelectedProvider(), 'codex', 'pendingCodexDrain must hard-lock Cockpit on Codex');
    ctrl.pendingCodexDrain = null;

    // 3b. Pending Codex external sync blocks focus flips
    codexExtSync = { targetName: 'Next' };
    ctrl.handleFocusSignal('antigravity', 'stream');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(ctrl.getSelectedProvider(), 'codex', 'pending Codex external sync must hard-lock Cockpit on Codex');
    codexExtSync = null;

    // 3c. Active Codex turn blocks passive Antigravity stream & brain artifact flips (explicit editor still allowed)
    codexBlockingCount = 1;
    ctrl.handleFocusSignal('antigravity', 'stream');
    ctrl.handleFocusSignal('antigravity', 'artifact');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(ctrl.getSelectedProvider(), 'codex', 'active Codex turn must block passive Antigravity stream/artifact steals');
    codexBlockingCount = 0;

    // 3d. Manual deck flip pins Cockpit against background stream for 12s even after 1.2s hard pin clears
    await ctrl.switchProvider('codex', { manual: true });
    ctrl.manualProviderPinUntil = 0;
    ctrl.handleFocusSignal('antigravity', 'stream');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(ctrl.getSelectedProvider(), 'codex', 'Cockpit 12s stream pin must block background Antigravity stream flip');
    // Clearing stream pin allows a genuine active stream flip when Codex is idle
    ctrl.cockpitStreamPinUntil = 0;
    ctrl.handleFocusSignal('antigravity', 'stream');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(ctrl.getSelectedProvider(), 'antigravity', 'idle Codex deck flips cleanly when genuine Antigravity stream arrives');
  } finally {
    ctrl.dispose();
    vscode.window.showInformationMessage = origShowInfo;
    vscode.window.setStatusBarMessage = origSetSb;
  }
});

test('v0.4.1 Autopilot Relay forces live probe on locally healed expired resets, suppresses Codex usage_limit no-successor toast spam, emits weekly poolKey, and fails fast in handleTestAutoFailover', async () => {
  const origShowWarn = vscode.window.showWarningMessage;
  const origShowQuickPick = vscode.window.showQuickPick;
  const warnings = [];
  let quickPickCalls = 0;
  vscode.window.showWarningMessage = async (msg) => {
    warnings.push(String(msg));
    return undefined;
  };
  vscode.window.showQuickPick = async () => {
    quickPickCalls++;
    return undefined;
  };

  const now = Date.now();
  let agyProbeCalls = 0;
  let agyProbeReturnsZero = true;
  let agyProfiles = [
    {
      id: 'a-act',
      name: 'Active Pro',
      email: 'act@charlier.dev',
      planOverride: 'PRO',
      cachedQuota: { plan: 'PRO', gemini: '4%', claudeGpt: '90%', argon: '--', updatedAt: now },
      updatedAt: now
    },
    {
      id: 'a-stale-reset',
      name: 'Just Reset Pro',
      email: 'rst@charlier.dev',
      planOverride: 'PRO',
      // Fresh (<90s) snapshot at 0% whose resetAt passed 10s ago (`updatedAt < resetAt <= now`)!
      cachedQuota: {
        plan: 'PRO',
        gemini: '0%',
        gemini5h: '0%',
        gemini5hReset: new Date(now - 10_000).toISOString(),
        gemini7d: '80%',
        claudeGpt: '90%',
        argon: '--',
        updatedAt: now - 30_000
      },
      updatedAt: now - 30_000
    }
  ];
  let cxProfiles = [
    {
      id: 'c-act',
      name: 'Weekly Active',
      email: 'wk@daspry.dev',
      accountId: 'acc-wk',
      authMode: 'chatgpt',
      planOverride: 'GO',
      cachedQuota: { plan: 'GO', codex5h: '--', codex7d: '0%', codex7dWindowMins: 10080, updatedAt: now },
      updatedAt: now
    },
    {
      id: 'c-dep',
      name: 'Empty Standby',
      email: 'emp@daspry.dev',
      accountId: 'acc-emp',
      authMode: 'chatgpt',
      planOverride: 'GO',
      cachedQuota: { plan: 'GO', codex5h: '--', codex7d: '0%', codex7dResetAtMs: now + 3600_000, codex7dWindowMins: 10080, updatedAt: now },
      updatedAt: now
    }
  ];
  let railState = {
    antigravity: { enabled: true, queue: ['a-stale-reset'] },
    codex: { enabled: true, queue: ['c-dep'] }
  };

  const vaultMock = {
    listProfiles: () => agyProfiles,
    getState: () => ({ activeProfileId: 'a-act', activeCodexProfileId: 'c-act', failoverRail: railState }),
    getFailoverRail: (p) => railState[p] || { enabled: false, queue: [] },
    setFailoverRail: (p, r) => { railState[p] = r; return r; },
    getLiveSessionInfo: () => ({ email: 'act@charlier.dev', hasOAuthCreds: true }),
    getLiveSessionInfoAsync: async () => ({ email: 'act@charlier.dev', hasOAuthCreds: true }),
    invalidateLiveSessionCache: () => {}
  };
  const quotaMock = {
    getCachedSummary: () => null,
    getQuotaSummary: async () => null,
    invalidate: () => {},
    buildAccountsHoverTooltip: () => 'agy-hover',
    refreshInactiveProfile: async (prof) => {
      agyProbeCalls++;
      if (agyProbeReturnsZero) {
        // Server confirms it is STILL 0% despite local clock crossing resetAt!
        const nextMetric = {
          plan: 'PRO',
          gemini: '0%',
          gemini5h: '0%',
          gemini5hReset: new Date(Date.now() + 600_000).toISOString(),
          gemini7d: '80%',
          claudeGpt: '90%',
          argon: '--',
          updatedAt: Date.now()
        };
        agyProfiles = agyProfiles.map((p) => (p.id === prof.id ? { ...p, cachedQuota: nextMetric } : p));
        return nextMetric;
      }
      return null;
    }
  };
  const codexVaultMock = {
    listProfiles: () => cxProfiles,
    getLiveSessionInfo: () => ({ email: 'wk@daspry.dev', accountId: 'acc-wk', authMode: 'chatgpt', planTier: 'GO', hasOAuthCreds: true }),
    findMatchingProfile: () => cxProfiles[0]
  };
  const codexQuotaMock = {
    getCachedMetric: () => ({ plan: 'GO', codex5h: '--', codex7d: '0%', codex7dWindowMins: 10080, updatedAt: now }),
    getActiveQuotaSummary: async () => ({ summary: null, metric: null }),
    getActiveAuthHealth: () => ({ authStatus: 'ok' }),
    getPendingExternalAuthSync: () => null,
    getActiveWorkSummary: () => ({ activeTurnCount: 1, totalBlockingCount: 1, activeThreadIds: ['t-1'], waitingApprovalCount: 0, waitingInputCount: 0, activeSubagentCount: 0, activeProcessCount: 0 }),
    reconcileActiveCodexWorkAsync: async () => {},
    refreshProfileQuota: async () => null,
    buildCodexHoverTooltip: () => 'cx-hover'
  };

  const ctrl = new UIController(vaultMock, quotaMock, codexVaultMock, codexQuotaMock);
  try {
    // 1. Seed baseline at 20%, then burn to 4%: locally healed expired-reset standby MUST be live-probed
    //    (not trusted blindly at 100%!) and skipped when the probe confirms 0%.
    await ctrl.evaluateAutoFailover('antigravity', {
      liveMetrics: { plan: 'PRO', gemini: '20%', claudeGpt: '90%', argon: '--', updatedAt: now }
    });
    const res = await ctrl.evaluateAutoFailover('antigravity', {
      liveMetrics: { plan: 'PRO', gemini: '4%', claudeGpt: '90%', argon: '--', updatedAt: now + 1000 }
    });
    assert.equal(agyProbeCalls, 1, 'unconfirmed expired reset (<=90s cache) MUST force live pre-flight probe');
    assert.equal(res.skippedReason, 'no-healthy-successor', 'must NOT cut blindly onto locally healed 0% standby');

    // 2. handleTestAutoFailover skips cleanly BEFORE popping Cutoff/Drain QuickPick when all queued standbys are freshly depleted
    warnings.length = 0;
    quickPickCalls = 0;
    await ctrl.handleTestAutoFailover('codex');
    assert.equal(quickPickCalls, 0, 'handleTestAutoFailover must not pop QuickPick when zero viable standbys exist');
    assert.ok(warnings.some((w) => w.includes('no eligible healthy standby')));

    // 3. Repeated Codex usage_limit events on weekly-only account emit '7d Weekly' and obey 60s cooldown (1 warning, not 2)
    warnings.length = 0;
    ctrl.handleCodexTurnLifecycleEvent({ type: 'usage_limit', threadId: 't-wk-1' });
    await new Promise((r) => setTimeout(r, 60));
    ctrl.handleCodexTurnLifecycleEvent({ type: 'usage_limit', threadId: 't-wk-1' });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(warnings.length, 1, 'repeated usage_limit with no healthy successor must respect 60s cooldown');
    assert.ok(warnings[0].includes('7d Weekly'), `weekly-only Codex usage_limit must report 7d Weekly (got: ${warnings[0]})`);
  } finally {
    ctrl.dispose();
    vscode.window.showWarningMessage = origShowWarn;
    vscode.window.showQuickPick = origShowQuickPick;
  }
});

test('v0.4.1 Round 2: strict handleToggleFailoverProfile guard, lastBurnedAntigravityPool fallback, and activeModelPool-aware handleTestAutoFailover', async () => {
  const origShowInfo = vscode.window.showInformationMessage;
  const origShowWarn = vscode.window.showWarningMessage;
  const origShowQuickPick = vscode.window.showQuickPick;
  const infos = [];
  const warnings = [];
  let quickPickCalls = 0;
  vscode.window.showInformationMessage = async (msg) => {
    infos.push(String(msg));
    return undefined;
  };
  vscode.window.showWarningMessage = async (msg) => {
    warnings.push(String(msg));
    return undefined;
  };
  vscode.window.showQuickPick = async () => {
    quickPickCalls++;
    return undefined;
  };

  const now = Date.now();
  const in2h = new Date(now + 2 * 3600_000).toISOString();
  const agyProfiles = [
    {
      id: 'a-act',
      name: 'Active Pro',
      email: 'act@charlier.dev',
      planOverride: 'PRO',
      cachedQuota: { plan: 'PRO', gemini: '90%', claudeGpt: '90%', argon: '--', updatedAt: now },
      updatedAt: now
    },
    {
      id: 'a-conly',
      name: 'Claude Only Pro',
      email: 'conly@charlier.dev',
      planOverride: 'PRO',
      cachedQuota: {
        plan: 'PRO',
        gemini: '0%',
        gemini7d: '0%',
        gemini7dReset: in2h,
        claudeGpt: '100%',
        claude7d: '100%',
        argon: '--',
        updatedAt: now
      },
      updatedAt: now
    },
    {
      id: 'a-gonly',
      name: 'Gemini Only Pro',
      email: 'gonly@charlier.dev',
      planOverride: 'PRO',
      cachedQuota: {
        plan: 'PRO',
        gemini: '100%',
        gemini7d: '100%',
        claudeGpt: '0%',
        claude7d: '0%',
        claude7dReset: in2h,
        argon: '--',
        updatedAt: now
      },
      updatedAt: now
    },
    {
      id: 'a-nodata',
      name: 'Unfetched Pro',
      email: 'nodata@charlier.dev',
      planOverride: 'PRO',
      cachedQuota: undefined,
      updatedAt: now
    },
    {
      id: 'a-full',
      name: 'Full Pro',
      email: 'full@charlier.dev',
      planOverride: 'PRO',
      cachedQuota: { plan: 'PRO', gemini: '80%', claudeGpt: '80%', argon: '--', updatedAt: now },
      updatedAt: now
    }
  ];
  let railState = {
    antigravity: { enabled: false, queue: [] },
    codex: { enabled: false, queue: [] }
  };
  let liveSummary = {
    email: 'act@charlier.dev',
    planTier: 'PRO',
    groups: [],
    activeModelPool: 'gemini',
    fetchedAt: now
  };

  const vaultMock = {
    listProfiles: () => agyProfiles,
    getState: () => ({ activeProfileId: 'a-act', failoverRail: railState }),
    getFailoverRail: (p) => railState[p] || { enabled: false, queue: [] },
    setFailoverRail: (p, r) => { railState[p] = r; return r; },
    getLiveSessionInfo: () => ({ email: 'act@charlier.dev', hasOAuthCreds: true }),
    getLiveSessionInfoAsync: async () => ({ email: 'act@charlier.dev', hasOAuthCreds: true }),
    invalidateLiveSessionCache: () => {}
  };
  const quotaMock = {
    getCachedSummary: () => liveSummary,
    getQuotaSummary: async () => liveSummary,
    invalidate: () => {},
    buildAccountsHoverTooltip: () => 'agy-hover'
  };
  const codexVaultMock = {
    listProfiles: () => [],
    getLiveSessionInfo: () => ({ hasOAuthCreds: false }),
    findMatchingProfile: () => null
  };
  const codexQuotaMock = {
    getCachedMetric: () => null,
    getActiveQuotaSummary: async () => ({ summary: null, metric: null }),
    getActiveAuthHealth: () => ({ authStatus: 'ok' }),
    getPendingExternalAuthSync: () => null,
    getActiveWorkSummary: () => ({ activeTurnCount: 0, totalBlockingCount: 0, activeThreadIds: [], waitingThreadIds: [], waitingApprovalCount: 0, waitingInputCount: 0, activeSubagentCount: 0, activeProcessCount: 0 }),
    buildCodexHoverTooltip: () => 'cx-hover'
  };

  const ctrl = new UIController(vaultMock, quotaMock, codexVaultMock, codexQuotaMock);
  ctrl.update = async () => {};
  const switchedIds = [];
  ctrl.performSwitch = async (id) => {
    switchedIds.push(id);
  };
  try {
    // 1. Active model is Gemini -> reject G 0% / C 100% standby and unfetched -- standby
    await ctrl.handleToggleFailoverProfile('antigravity', 'a-conly');
    assert.deepEqual(railState.antigravity.queue, [], 'must reject G 0% / C 100% standby when active model is Gemini');
    assert.match(infos[infos.length - 1], /active model is Gemini/);

    await ctrl.handleToggleFailoverProfile('antigravity', 'a-nodata');
    assert.deepEqual(railState.antigravity.queue, [], 'must reject -- unknown quota standby until refreshed');
    assert.match(infos[infos.length - 1], /Refresh limits to verify quota/);

    // 2. Accept G 100% / C 0% standby when active model is Gemini
    await ctrl.handleToggleFailoverProfile('antigravity', 'a-gonly');
    assert.deepEqual(railState.antigravity.queue, ['a-gonly']);
    assert.equal(railState.antigravity.enabled, true);

    // 3. Switch active model to Claude -> clicking already-queued a-gonly MUST still remove it!
    liveSummary = { ...liveSummary, activeModelPool: 'claude' };
    await ctrl.handleToggleFailoverProfile('antigravity', 'a-gonly');
    assert.deepEqual(railState.antigravity.queue, [], 'must always allow removing an already-queued mismatched chip');

    // 4. Signal 2 fallback (lastBurnedAntigravityPool): when JetboxSubscribeToState activeModelPool is absent,
    //    burning Gemini (90% -> 80%) sets lastBurnedAntigravityPool='gemini' and blocks a-conly while allowing a-gonly!
    liveSummary = { email: 'act@charlier.dev', planTier: 'PRO', groups: [], fetchedAt: now };
    await ctrl.evaluateAutoFailover('antigravity', {
      liveMetrics: { plan: 'PRO', gemini: '90%', claudeGpt: '90%', argon: '--', updatedAt: now }
    });
    await ctrl.evaluateAutoFailover('antigravity', {
      liveMetrics: { plan: 'PRO', gemini: '80%', claudeGpt: '90%', argon: '--', updatedAt: now + 1000 }
    });
    infos.length = 0;
    await ctrl.handleToggleFailoverProfile('antigravity', 'a-conly');
    assert.deepEqual(railState.antigravity.queue, [], 'lastBurnedAntigravityPool=gemini must reject G 0%/C 100% standby');
    assert.match(infos[0], /active model is Gemini/);

    // 5. handleTestAutoFailover respects activeModelPool:
    //    5a) Only a-conly queued while active is Gemini -> fails fast before QuickPick
    railState.antigravity = { enabled: true, queue: ['a-conly'] };
    warnings.length = 0;
    quickPickCalls = 0;
    await ctrl.handleTestAutoFailover('antigravity');
    assert.equal(quickPickCalls, 0);
    assert.ok(warnings.some((w) => w.includes('no eligible healthy standby')));

    //    5b) [a-conly, a-full] queued while active is Gemini -> skips a-conly and cuts straight to a-full!
    railState.antigravity = { enabled: true, queue: ['a-conly', 'a-full'] };
    switchedIds.length = 0;
    await ctrl.handleTestAutoFailover('antigravity');
    assert.deepEqual(switchedIds, ['a-full'], 'Test Autopilot Relay Cut must skip G 0%/C 100% and cut to Full Pro');

    // 6. On-demand refreshActiveModelPoolFast updates active pool immediately on + Relay click (zero 15s TTL lag)
    railState.antigravity = { enabled: false, queue: [] };
    liveSummary = { email: 'act@charlier.dev', planTier: 'PRO', groups: [], activeModelPool: 'gemini', fetchedAt: now };
    quotaMock.refreshActiveModelPoolFast = async () => {
      liveSummary = { ...liveSummary, activeModelPool: 'claude' };
      return 'claude';
    };
    await ctrl.handleToggleFailoverProfile('antigravity', 'a-conly');
    assert.deepEqual(
      railState.antigravity.queue,
      ['a-conly'],
      'refreshActiveModelPoolFast must pick up fresh Claude dropdown selection immediately on + Relay click'
    );
  } finally {
    ctrl.dispose();
    vscode.window.showInformationMessage = origShowInfo;
    vscode.window.showWarningMessage = origShowWarn;
    vscode.window.showQuickPick = origShowQuickPick;
  }
});

test('v0.4.1 Full-Lifecycle E2E Simulation: Claude->Gemini flip on focus tick, stale-button rejection repaint, Gemini depletion skip #1->#2, and fallback prune disarm', async () => {
  const origShowInfo = vscode.window.showInformationMessage;
  const origShowWarn = vscode.window.showWarningMessage;
  const origSetSb = vscode.window.setStatusBarMessage;
  const infos = [];
  vscode.window.showInformationMessage = async (msg) => {
    infos.push(String(msg));
    return undefined;
  };
  vscode.window.showWarningMessage = async () => undefined;
  vscode.window.setStatusBarMessage = () => ({ dispose: () => {} });

  const now = Date.now();
  const in2h = new Date(now + 2 * 3600_000).toISOString();
  const profiles = [
    {
      id: 'p-act',
      name: 'Active Pro',
      email: 'act@charlier.dev',
      planOverride: 'PRO',
      cachedQuota: { plan: 'PRO', gemini: '40%', claudeGpt: '90%', argon: '--', updatedAt: now },
      updatedAt: now
    },
    {
      id: 'p-conly',
      name: 'Claude Only Pro',
      email: 'conly@charlier.dev',
      planOverride: 'PRO',
      cachedQuota: { plan: 'PRO', gemini: '0%', gemini7d: '0%', gemini7dReset: in2h, claudeGpt: '100%', claude7d: '100%', argon: '--', updatedAt: now },
      updatedAt: now
    },
    {
      id: 'p-conly2',
      name: 'Claude Only 2',
      email: 'conly2@charlier.dev',
      planOverride: 'PRO',
      cachedQuota: { plan: 'PRO', gemini: '0%', gemini7d: '0%', gemini7dReset: in2h, claudeGpt: '100%', claude7d: '100%', argon: '--', updatedAt: now },
      updatedAt: now
    },
    {
      id: 'p-full',
      name: 'Full Pro',
      email: 'full@charlier.dev',
      planOverride: 'PRO',
      cachedQuota: { plan: 'PRO', gemini: '90%', claudeGpt: '90%', argon: '--', updatedAt: now },
      updatedAt: now
    }
  ];
  let railState = {
    antigravity: { enabled: false, queue: [] },
    codex: { enabled: false, queue: [] }
  };
  let liveSummary = {
    email: 'act@charlier.dev',
    planTier: 'PRO',
    groups: [],
    activeModelPool: 'claude',
    fetchedAt: now
  };
  let dropdownPool = 'claude';
  let updateCalls = 0;
  let scheduleUpdateCalls = 0;
  const switchedTo = [];

  // Deliberately omit `pruneProfileFromFailoverRail` to verify UIController fallback disarm!
  const vaultMock = {
    listProfiles: () => profiles,
    getState: () => ({ activeProfileId: 'p-act', failoverRail: railState }),
    getFailoverRail: (p) => railState[p] || { enabled: false, queue: [] },
    setFailoverRail: (p, r) => { railState[p] = r; return r; },
    getLiveSessionInfo: () => ({ email: 'act@charlier.dev', hasOAuthCreds: true }),
    getLiveSessionInfoAsync: async () => ({ email: 'act@charlier.dev', hasOAuthCreds: true }),
    invalidateLiveSessionCache: () => {}
  };
  const quotaMock = {
    getCachedSummary: () => liveSummary,
    getQuotaSummary: async () => liveSummary,
    invalidate: () => {},
    refreshActiveModelPoolFast: async () => {
      liveSummary = { ...liveSummary, activeModelPool: dropdownPool };
      return dropdownPool;
    },
    buildAccountsHoverTooltip: () => 'agy-hover'
  };
  const codexVaultMock = {
    listProfiles: () => [],
    getLiveSessionInfo: () => ({ hasOAuthCreds: false }),
    findMatchingProfile: () => null
  };
  const codexQuotaMock = {
    getCachedMetric: () => null,
    getActiveQuotaSummary: async () => ({ summary: null, metric: null }),
    getActiveAuthHealth: () => ({ authStatus: 'ok' }),
    getPendingExternalAuthSync: () => null,
    getActiveWorkSummary: () => ({ activeTurnCount: 0, totalBlockingCount: 0, activeThreadIds: [], waitingThreadIds: [], waitingApprovalCount: 0, waitingInputCount: 0, activeSubagentCount: 0, activeProcessCount: 0 }),
    buildCodexHoverTooltip: () => 'cx-hover'
  };

  const ctrl = new UIController(vaultMock, quotaMock, codexVaultMock, codexQuotaMock);
  ctrl.update = async () => {
    updateCalls++;
  };
  ctrl.scheduleUpdate = () => {
    scheduleUpdateCalls++;
  };
  ctrl.performSwitch = async (id) => {
    switchedTo.push(id);
  };

  try {
    // Step 1: On Claude, user queues [p-conly, p-full]
    await ctrl.handleToggleFailoverProfile('antigravity', 'p-conly');
    await ctrl.handleToggleFailoverProfile('antigravity', 'p-full');
    assert.deepEqual(railState.antigravity, { enabled: true, queue: ['p-conly', 'p-full'] });

    // Step 2: User flips Antigravity dropdown Claude -> Gemini; within 15s TTL, focus tick detects flip via <5ms fast probe & repaints
    dropdownPool = 'gemini';
    scheduleUpdateCalls = 0;
    await ctrl.runAutoRefreshTick({ forceActive: true, maxActiveAgeMs: 60_000 });
    assert.equal(liveSummary.activeModelPool, 'gemini', 'focus tick must pick up fresh Gemini dropdown within 15s TTL');
    assert.ok(scheduleUpdateCalls >= 1, 'focus tick must schedule repaint when activeModelPool flipped');

    // Step 3: Simulate stale UI click right after Claude -> Gemini flip on unqueued p-conly2:
    //         must reject with explanation AND trigger immediate repaint (update) so button turns grey!
    liveSummary = { ...liveSummary, activeModelPool: 'claude' };
    dropdownPool = 'gemini';
    updateCalls = 0;
    infos.length = 0;
    await ctrl.handleToggleFailoverProfile('antigravity', 'p-conly2');
    assert.deepEqual(railState.antigravity.queue, ['p-conly', 'p-full'], 'must not add p-conly2 on Gemini');
    assert.match(infos[0], /active model is Gemini/);
    assert.equal(updateCalls, 1, 'rejecting stale-enabled button after model flip must repaint Cockpit immediately');

    // Step 4 (HIGH blast-radius catch): no-healthy-successor throttles warning toast ONLY (lastNoSuccessorWarnAt),
    // never blocking a real recovery cut 2s later once a healthy standby joins/recovers!
    const warnings = [];
    vscode.window.showWarningMessage = async (msg) => {
      warnings.push(String(msg));
      return undefined;
    };
    railState.antigravity = { enabled: true, queue: ['p-conly'] };
    switchedTo.length = 0;
    const noSucc1 = await ctrl.evaluateAutoFailover('antigravity', {
      forceDepletedTrigger: { poolKey: 'gemini', poolLabel: 'Gemini', prevPct: 10, currPct: 0 },
      now: now + 500
    });
    assert.equal(noSucc1.skippedReason, 'no-healthy-successor');
    assert.equal(warnings.length, 1, 'first no-healthy-successor must warn');
    await ctrl.evaluateAutoFailover('antigravity', {
      forceDepletedTrigger: { poolKey: 'gemini', poolLabel: 'Gemini', prevPct: 10, currPct: 0 },
      now: now + 600
    });
    assert.equal(warnings.length, 1, 'repeated no-healthy-successor within 60s must throttle warning toast');
    // 2 seconds later, Active Pro burns Gemini 40% -> 4% with [p-conly, p-full] queued:
    // MUST NOT be blocked by the prior no-healthy-successor, skips #1 (p-conly: G 0%/C 100%), and cuts to #2 (p-full)!
    railState.antigravity = { enabled: true, queue: ['p-conly', 'p-full'] };
    await ctrl.evaluateAutoFailover('antigravity', {
      liveMetrics: { plan: 'PRO', gemini: '40%', claudeGpt: '90%', argon: '--', updatedAt: now },
      now: now + 1500
    });
    const cutRes = await ctrl.evaluateAutoFailover('antigravity', {
      liveMetrics: { plan: 'PRO', gemini: '4%', claudeGpt: '90%', argon: '--', updatedAt: now + 2000 },
      now: now + 2000
    });
    assert.equal(cutRes.triggered, true);
    assert.equal(cutRes.skippedReason, undefined, 'no-healthy-successor must NEVER lock out a real recovery cut');
    assert.deepEqual(switchedTo, ['p-full'], 'Gemini depletion must skip #1 (G 0%/C 100%) and cut immediately to #2 (Full Pro)');

    // Step 5: Fallback pruneProfileFromFailoverRailSafe disarms enabled=false when last queued profile becomes active
    railState.antigravity = { enabled: true, queue: ['p-full'] };
    ctrl.onProfileBecameActiveInIde('antigravity', 'p-full');
    assert.deepEqual(
      railState.antigravity,
      { enabled: false, queue: [] },
      'fallback pruneProfileFromFailoverRailSafe must disarm enabled=false when queue hits []'
    );

    // Step 6 (LOW blast-radius catch): handleTestAutoFailover hydrates null cachedSummary before pool check
    liveSummary = null;
    let coldFetchCount = 0;
    quotaMock.getQuotaSummary = async () => {
      coldFetchCount++;
      liveSummary = { email: 'act@charlier.dev', planTier: 'PRO', groups: [], activeModelPool: 'gemini', fetchedAt: now };
      return liveSummary;
    };
    railState.antigravity = { enabled: true, queue: ['p-conly'] };
    warnings.length = 0;
    switchedTo.length = 0;
    await ctrl.handleTestAutoFailover('antigravity');
    assert.equal(coldFetchCount, 1, 'cold/invalidated cachedSummary must hydrate before checking activeModelPool');
    assert.deepEqual(switchedTo, [], 'hydrated Gemini pool must reject G 0%/C 100% standby in handleTestAutoFailover');

    // Step 7: Persistent state stream pushes real-time activeModelPool repaints into BOTH Cockpit and Hover Matrix,
    //         and honors intentional pool-neutral null (parallel Gemini+Claude tabs) over stale lastBurnedAntigravityPool!
    let streamCb = null;
    quotaMock.startStateStream = (cb) => {
      streamCb = cb;
    };
    const sidebarPools = [];
    const hoverPools = [];
    quotaMock.buildAccountsHoverTooltip = (_p, _a, _e, _q, _c, _r, _t, poolOverride) => {
      hoverPools.push(poolOverride);
      return `agy-hover:${poolOverride}`;
    };
    ctrl.attachSidebar({ render: (st) => sidebarPools.push(st.antigravity.activeModelPool) });
    ctrl.lastFrame = {
      showStatusBarQuota: true,
      agy: {
        profiles,
        activeProfile: profiles[0],
        live: { email: 'act@charlier.dev', hasOAuthCreds: true },
        authenticated: true,
        isUnsaved: false,
        metrics: profiles[0].cachedQuota,
        cliProfileId: null,
        quota: { email: 'act@charlier.dev', planTier: 'PRO', groups: [], activeModelPool: 'gemini', fetchedAt: now }
      },
      codex: {
        profiles: [],
        activeProfile: null,
        live: { hasOAuthCreds: false },
        authenticated: false,
        isUnsaved: false,
        metrics: null,
        cliProfileId: null
      }
    };
    // Seed a stale lastBurnedAntigravityPool='gemini' to prove intentional null does NOT fall through!
    ctrl.lastBurnedAntigravityPool = { identityKey: 'p-act', pool: 'gemini', at: now };
    ctrl.startAntigravityStateStream();
    assert.ok(typeof streamCb === 'function', 'startAntigravityStateStream must register listener');
    streamCb('claude');
    streamCb('gemini');
    streamCb(null);
    assert.deepEqual(sidebarPools, ['claude', 'gemini', null], 'Cockpit must receive instant real-time pool updates including intentional null');
    assert.deepEqual(hoverPools, ['claude', 'gemini', null], 'Hover Matrix must receive matching instant real-time pool updates');
  } finally {
    ctrl.dispose();
    vscode.window.showInformationMessage = origShowInfo;
    vscode.window.showWarningMessage = origShowWarn;
    vscode.window.setStatusBarMessage = origSetSb;
  }
});

test('v0.4.1 Paranoid Audit UI Guards: Alt+Tab auth-gate throttle, unsaved revoked Codex first-render RE-AUTH, transient-null Later preservation, QuickPick safety, and empty refreshQuota', async () => {
  const origSetSb = vscode.window.setStatusBarMessage;
  const sbMsgs = [];
  vscode.window.setStatusBarMessage = (m) => { sbMsgs.push(String(m)); };

  let agyLive = { email: 'unv@charlier.dev', hasOAuthCreds: true, authStatus: 'unverified' };
  let agyProbeCalls = 0;
  let codexLive = { email: 'rev@charlier.dev', accountId: 'acc-rev', authMode: 'chatgpt', hasOAuthCreds: true };
  let codexActiveHealth = null;
  let agyProfiles = [];
  let codexProfiles = [];

  const vaultMock = {
    getState: () => ({ selectedProvider: 'antigravity', activeProfileId: null, activeCodexProfileId: null }),
    listProfiles: () => agyProfiles,
    getLiveSessionInfo: () => agyLive,
    getLiveSessionInfoAsync: async () => agyLive,
    invalidateLiveSessionCache: () => {},
    setSelectedProvider: () => {},
    getFailoverRail: () => ({ enabled: false, queue: [] })
  };
  const quotaMock = {
    getCachedSummary: () => ({ email: 'unv@charlier.dev', planTier: 'UNKNOWN', authStatus: 'unverified', groups: [], fetchedAt: Date.now() }),
    getQuotaSummary: async () => ({ email: 'unv@charlier.dev', planTier: 'UNKNOWN', authStatus: 'unverified', groups: [], fetchedAt: Date.now() }),
    invalidate: () => {},
    probeActiveAccountHealth: async () => { agyProbeCalls++; return 'unverified'; },
    getActiveAuthHealth: () => ({ authStatus: 'unverified' }),
    buildAccountsHoverTooltip: () => 'agy-hover',
    refreshAllInactiveProfiles: async () => {}
  };
  const codexVaultMock = {
    listProfiles: () => codexProfiles,
    getLiveSessionInfo: () => codexLive,
    findMatchingProfile: () => null,
    invalidateLiveSessionCache: () => {}
  };
  const codexQuotaMock = {
    getCachedMetric: () => null,
    getActiveQuotaSummary: async () => {
      codexActiveHealth = { authStatus: 'revoked', authErrorCode: 'token_revoked', authErrorMessage: 'Revoked' };
      return { summary: null, metric: null };
    },
    getActiveAuthHealth: () => codexActiveHealth,
    invalidateCache: () => {},
    getPendingExternalAuthSync: () => null,
    getActiveWorkSummary: () => ({ activeTurnCount: 0, totalBlockingCount: 0, activeThreadIds: [], waitingThreadIds: [], waitingApprovalCount: 0, waitingInputCount: 0, activeSubagentCount: 0, activeProcessCount: 0 }),
    buildCodexHoverTooltip: () => 'cx-hover',
    refreshAllProfiles: async () => 0
  };

  const ctrl = new UIController(vaultMock, quotaMock, codexVaultMock, codexQuotaMock);
  try {
    // 1. First render of unsaved revoked Codex session must surface RE-AUTH on render #1
    await ctrl.update(false);
    assert.equal(ctrl.lastFrame?.codex.live.authStatus, 'revoked', 'unsaved revoked Codex session must re-read authStatus after failed initial probe');

    // 2. Transient live.email === null frame must NOT wipe persisted "Later" dismissal
    ctrl.promptedEmails.add('unv@charlier.dev');
    ctrl.activeUnsavedAgyEmail = 'unv@charlier.dev';
    agyLive = { email: undefined, hasOAuthCreds: false };
    await ctrl.update(true);
    assert.equal(ctrl.activeUnsavedAgyEmail, 'unv@charlier.dev', 'transient null frame must preserve activeUnsavedAgyEmail');
    agyLive = { email: 'unv@charlier.dev', hasOAuthCreds: true, authStatus: 'unverified' };
    await ctrl.update(true);
    assert.equal(ctrl.promptedEmails.has('unv@charlier.dev'), true, 'persisted Later dismissal must survive transient null frame');

    // 3. Alt+Tab focus recovery throttles unrecovered auth-gate bursts (>=5s cooldown, zero 450ms duplicate!)
    await ctrl.probeFocusedAuthRecoveryNow(true);
    assert.equal(agyProbeCalls, 1, 'first focus return probes immediately at 0ms');
    await ctrl.probeFocusedAuthRecoveryNow(true);
    assert.equal(agyProbeCalls, 1, 'second Alt+Tab within 5s must be throttled');

    // 4. Antigravity QuickPick gates unsaved Save row on Boolean(live.email) and hides Refresh All when empty & signed out
    const qpNoEmail = ctrl.buildAntigravityQuickPickItems([], null, { hasOAuthCreds: true }, true, { email: 'other@charlier.dev', planTier: 'UNKNOWN', groups: [] });
    assert.equal(qpNoEmail.some((i) => i.action === 'save'), false, 'unidentified session without live.email must NOT offer broken Save row');
    const qpSignedOut = ctrl.buildAntigravityQuickPickItems([], null, { hasOAuthCreds: false }, false, null);
    assert.equal(qpSignedOut.some((i) => i.action === 'refresh'), false, '0-profile signed-out QuickPick must hide Refresh All');
    assert.equal(qpSignedOut.some((i) => i.label.includes('Add Antigravity Account')), true, '0-profile QuickPick must say Add Antigravity Account');

    // 5. refreshQuota with 0 profiles & signed out reports clean empty notice
    agyLive = { hasOAuthCreds: false };
    codexLive = { hasOAuthCreds: false };
    await ctrl.refreshQuota();
    assert.ok(sbMsgs.some((m) => m.includes('No saved or active accounts to refresh.')), 'empty refreshQuota must say No saved or active accounts to refresh');
  } finally {
    ctrl.dispose();
    vscode.window.setStatusBarMessage = origSetSb;
  }
});
