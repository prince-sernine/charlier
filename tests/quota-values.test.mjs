import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import * as esbuild from 'esbuild';

const nodeRequire = createRequire(import.meta.url);

const vscodeMock = {
  commands: { executeCommand: async () => {} },
  workspace: { workspaceFolders: undefined },
  env: { appName: 'Visual Studio Code' },
  extensions: { getExtension: () => undefined },
  MarkdownString: class {
    value = '';
    appendMarkdown(value) { this.value += value; }
  }
};

async function loadSource(entry, extraModules = {}) {
  const result = await esbuild.build({
    entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs',
    external: ['vscode'], write: false, logLevel: 'silent'
  });
  const module = { exports: {} };
  const requireModule = (name) => {
    if (name === 'vscode') {
      return vscodeMock;
    }
    if (extraModules[name]) return extraModules[name];
    return nodeRequire(name);
  };
  new Function('require', 'module', 'exports', result.outputFiles[0].text)(
    requireModule, module, module.exports
  );
  return module.exports;
}

const values = await loadSource('src/quota-values.ts');
const codex = await loadSource('src/codex.ts');
const quota = await loadSource('src/quota.ts');

const decoded = {
  authMode: 'chatgpt', email: 'reader@example.test', accountId: 'account-1',
  planTier: 'PLUS'
};

test('finite fractions keep zero and genuine full while rejecting missing values', () => {
  assert.equal(values.percentFromFraction(0), 0);
  assert.equal(values.percentFromFraction(1), 100);
  assert.equal(values.percentFromFraction(1.4), 100);
  assert.equal(values.percentFromFraction(-0.4), 0);
  assert.equal(values.percentFromFraction(undefined), null);
  assert.equal(values.percentFromFraction(NaN), null);
  assert.equal(values.remainingFromUsedPercent(0), 100);
  assert.equal(values.remainingFromUsedPercent(100), 0);
  assert.equal(values.remainingFromUsedPercent(Infinity), null);
  assert.equal(values.percentFromText('100%'), 100);
  assert.equal(values.percentFromText('--'), null);
  assert.equal(values.percentFromText('100%junk'), null);
});

test('Codex sparse and malformed payloads stay unknown', () => {
  const service = new codex.CodexQuotaService();
  const missing = service.parseWhamUsagePayload({ rate_limit: {} }, decoded);
  assert.equal(missing.metric.codex5h, '--');
  assert.equal(missing.metric.codex7d, '--');
  assert.equal(missing.summary.groups[0].buckets[0].disabled, true);
  const malformed = service.parseWhamUsagePayload({
    rate_limit: { primary_window: { used_percent: NaN }, secondary_window: { used_percent: 100 } }
  }, decoded);
  assert.equal(malformed.metric.codex5h, '--');
  assert.equal(malformed.metric.codex7d, '0%');
  const full = service.parseWhamUsagePayload({
    rate_limit: { primary_window: { used_percent: 0 }, secondary_window: { used_percent: 0 } }
  }, decoded);
  assert.equal(full.metric.codex5h, '100%');
  assert.equal(full.metric.codex7d, '100%');
});

test('legacy Codex defaults and API key quota stay unavailable', () => {
  const synthetic = {
    plan: 'PLUS', gemini: '--', claudeGpt: '--', argon: '--',
    codex5h: '100%', codex7d: '100%', updatedAt: Date.now()
  };
  assert.equal(values.isSyntheticCodexQuota(synthetic), true);
  assert.equal(values.codexMetricForDisplay(synthetic).codex5h, '--');
  assert.equal(values.codexMetricForDisplay({ ...synthetic, codex5hWindowMins: 300 }).codex5h, '100%');
  assert.equal(values.isSyntheticCodexQuota({ ...synthetic, codexResetCredits: 2 }), false);
  assert.equal(values.codexMetricForDisplay(synthetic, 'apikey').codex7d, '--');
});

test('Antigravity quota requires the active identity before display or caching', () => {
  assert.equal(values.quotaMatchesIdentity('reader@example.test', 'Reader@Example.Test'), true);
  assert.equal(values.quotaMatchesIdentity('other@example.test', 'reader@example.test'), false);
  assert.equal(values.quotaMatchesIdentity(undefined, 'reader@example.test'), false);
  assert.equal(values.quotaMatchesIdentity('reader@example.test', null), false);
});

test('expired Codex reset heals a known window without creating a missing one', () => {
  const metric = {
    plan: 'PLUS', gemini: '--', claudeGpt: '--', argon: '--',
    codex5h: '0%', codex5hResetAtMs: Date.now() - 1000,
    codex7d: '--', updatedAt: Date.now() - 5000
  };
  const healed = codex.healExpiredCodexMetric(metric);
  assert.equal(healed.codex5h, '100%');
  assert.equal(healed.codex7d, '--');
});

test('Antigravity ignores absent and disabled buckets but keeps true depletion', () => {
  const service = new quota.QuotaService();
  const summary = {
    planTier: 'PRO', groups: [
      { displayName: 'Gemini', buckets: [
        { window: '5h', remainingFraction: undefined },
        { window: 'weekly', remainingFraction: 0.42 }
      ] },
      { displayName: 'Claude', buckets: [
        { window: 'weekly', remainingFraction: undefined }
      ] },
      { displayName: 'Argon', buckets: [
        { window: 'weekly', remainingFraction: 0 }
      ] }
    ]
  };
  const parsed = service.parseMetrics(summary);
  assert.equal(parsed.gemini5h, undefined);
  assert.equal(parsed.gemini7d, '42%');
  assert.equal(parsed.gemini, '42%');
  assert.equal(parsed.claudeGpt, '--');
  assert.equal(parsed.argon, '--');
  assert.equal(values.lowestRemainingPercent(summary.groups, false), 0);
  assert.equal(values.lowestRemainingPercent(summary.groups, true), 42);
  assert.equal(values.lowestRemainingPercent([
    { displayName: 'Gemini', buckets: [{ disabled: true, remainingFraction: 1 }] }
  ], true), null);

  const withCarbon = service.parseMetrics({
    planTier: 'PRO',
    groups: [
      { displayName: 'Gemini Models', buckets: [{ window: 'weekly', remainingFraction: 0.85 }] },
      { displayName: 'Gemini 4 Argon', buckets: [{ window: 'weekly', remainingFraction: 0.12 }] },
      { displayName: 'Gemini 4 Carbon', buckets: [{ window: 'weekly', remainingFraction: 0.25 }] },
      {
        displayName: 'Claude & GPT',
        buckets: [
          { window: '5h', disabled: true, remainingFraction: 0 },
          { window: 'weekly', remainingFraction: 0.72 }
        ]
      }
    ]
  });
  assert.equal(withCarbon.gemini, '85%');
  assert.equal(withCarbon.carbon, '25%');
  assert.equal(withCarbon.claude5h, '--');
  assert.equal(withCarbon.claude7d, '72%');
  const carbonGroups = [
    { displayName: 'Gemini Models', buckets: [{ window: 'weekly', remainingFraction: 0.85 }] },
    { displayName: 'Gemini 4 Argon', buckets: [{ window: 'weekly', remainingFraction: 0.12 }] },
    { displayName: 'Gemini 4 Carbon', buckets: [{ window: 'weekly', remainingFraction: 0.25 }] }
  ];
  assert.equal(values.lowestRemainingPercent(carbonGroups, true), 85);
  assert.equal(values.lowestRemainingPercent(carbonGroups, false), 12);

  const dangerDark = values.renderHoverPill('RE-AUTH', 'danger', false);
  assert.match(dangerDark, /#F08C8C/);
  assert.match(dangerDark, /#351B1E/);
  assert.match(dangerDark, /RE-AUTH/);
  const dangerLight = values.renderHoverPill('RE-AUTH', 'danger', true);
  assert.match(dangerLight, /#AD3D3D/);
  assert.match(dangerLight, /#F7E2E2/);
});

test('Codex hover keeps unknown usage empty and only trusts its own actions', () => {
  const service = new codex.CodexQuotaService();
  const unknown = { plan: 'PLUS', gemini: '--', claudeGpt: '--', argon: '--', codex5h: '--', codex7d: '--', updatedAt: 0 };
  const tooltip = service.buildCodexHoverTooltip([
    { id: 'p1', name: 'Reader', email: 'reader@example.test', cachedQuota: unknown }
  ], 'p1', unknown, { email: 'reader@example.test' });
  assert.doesNotMatch(tooltip.value, /100%/);
  assert.match(tooltip.value, /\*\*--\*\*/);
  assert.equal(Array.isArray(tooltip.isTrusted.enabledCommands), true);
  assert.equal(tooltip.isTrusted.enabledCommands.includes('charlier.switchProvider'), true);
});

test('Antigravity status bar summary uses unified 2-pool layout, ignores retired Argon, surfaces standalone extra pool dynamically, and blocks mismatched email', () => {
  const proProfile = {
    id: 'p1',
    name: 'Sernine',
    email: 'sernine@example.test',
    cachedQuota: {
      plan: 'PRO',
      gemini: '60%',
      claudeGpt: '30%',
      argon: '6%',
      updatedAt: Date.now()
    }
  };
  const liveSummary = {
    email: 'sernine@example.test',
    tier: 'Pro Plan',
    planTier: 'PRO',
    hasArgonGroup: false,
    fetchedAt: Date.now(),
    groups: [
      { displayName: 'Gemini Models', buckets: [{ bucketId: 'g5h', displayName: '5h', window: '5h', remainingFraction: 0.6 }] },
      { displayName: 'Claude and GPT models', buckets: [{ bucketId: 'c7d', displayName: '7d', window: 'weekly', remainingFraction: 0.3 }] }
    ]
  };
  const res = values.formatAntigravityStatusBarSummary({
    activeProfile: proProfile,
    liveEmail: 'sernine@example.test',
    quota: liveSummary,
    liveMetrics: null
  });
  assert.equal(res.quotaText, 'G 60% · C 30%');
  assert.equal(res.minPct, 30);
  assert.equal(res.allPoolsDepleted, false);
  assert.equal(values.resolveQuotaTone(res.minPct, 'antigravity', false, false, res.allPoolsDepleted).colorId, 'charlier.quotaWarn');

  const proWithCarbon = values.formatAntigravityStatusBarSummary({
    activeProfile: {
      ...proProfile,
      cachedQuota: { ...proProfile.cachedQuota, carbon: '9%', updatedAt: Date.now() }
    },
    liveEmail: 'sernine@example.test',
    quota: null,
    liveMetrics: null
  });
  assert.equal(proWithCarbon.quotaText, 'G 60% · C 30% · Cb 9%');
  assert.equal(proWithCarbon.minPct, 9);
  assert.equal(proWithCarbon.allPoolsDepleted, false);
  assert.equal(values.resolveQuotaTone(proWithCarbon.minPct, 'antigravity', false, false, proWithCarbon.allPoolsDepleted).colorId, 'charlier.quotaCritical');

  // Partial 0% (G 0% / C 100%) uses critical red text without a solid errorBackground block;
  // full depletion (G 0% / C 0%) triggers solid statusBarItem.errorBackground.
  const partialZero = values.formatAntigravityStatusBarSummary({
    activeProfile: {
      ...proProfile,
      cachedQuota: { plan: 'PRO', gemini: '0%', claudeGpt: '100%', argon: '--', updatedAt: Date.now() }
    },
    liveEmail: 'sernine@example.test',
    quota: null,
    liveMetrics: null
  });
  assert.equal(partialZero.minPct, 0);
  assert.equal(partialZero.allPoolsDepleted, false);
  assert.deepEqual(
    values.resolveQuotaTone(partialZero.minPct, 'antigravity', false, false, partialZero.allPoolsDepleted),
    { colorId: 'charlier.quotaCritical' }
  );
  const fullZero = values.formatAntigravityStatusBarSummary({
    activeProfile: {
      ...proProfile,
      cachedQuota: { plan: 'PRO', gemini: '0%', claudeGpt: '0%', argon: '--', updatedAt: Date.now() }
    },
    liveEmail: 'sernine@example.test',
    quota: null,
    liveMetrics: null
  });
  assert.equal(fullZero.minPct, 0);
  assert.equal(fullZero.allPoolsDepleted, true);
  assert.deepEqual(
    values.resolveQuotaTone(fullZero.minPct, 'antigravity', false, false, fullZero.allPoolsDepleted),
    { bgId: 'statusBarItem.errorBackground' }
  );

  const mismatch = values.formatAntigravityStatusBarSummary({
    activeProfile: {
      id: 'hortense',
      name: 'Hortense',
      email: 'hortense@example.test',
      planOverride: 'ULTRA',
      cachedQuota: { plan: 'ULTRA', gemini: '92%', claudeGpt: '88%', argon: 'incl.', updatedAt: Date.now() }
    },
    liveEmail: 'hortense@example.test',
    quota: liveSummary,
    liveMetrics: null
  });
  assert.equal(mismatch.quotaText, 'G 92% · C 88%');
  assert.equal(mismatch.minPct, 88);
  assert.equal(values.resolveQuotaTone(mismatch.minPct, 'antigravity', false, false, mismatch.allPoolsDepleted).colorId, 'charlier.antigravityAccent');
});

test('unified status bar text, tier sorting, Hover Matrix Carbon column, Codex live probe gating, and terminal command parsing handle edge cases', () => {
  assert.equal(
    values.formatUnifiedStatusBarText({
      provider: 'codex',
      label: 'Sernine',
      needsReauth: false,
      showStatusBarQuota: true,
      quotaText: '5h 82% · 7d 68%'
    }),
    '$(charlier-codex-prompt) Sernine · 5h 82% · 7d 68%'
  );
  assert.equal(
    values.formatUnifiedStatusBarText({
      provider: 'antigravity',
      label: 'Sernine',
      needsReauth: true,
      showStatusBarQuota: true,
      quotaText: 'G 90%'
    }),
    '$(charlier-antigravity-star) Sernine · $(warning) RE-AUTH (stale)'
  );
  assert.equal(
    values.formatUnifiedStatusBarText({
      provider: 'codex',
      label: 'Sernine',
      needsReauth: false,
      showStatusBarQuota: true,
      quotaText: '5h 82%',
      includeHoverCue: true
    }),
    '$(charlier-codex-prompt) Sernine · 5h 82% $(chevron-up)'
  );

  const tierList = [
    { id: 'free-1', cachedQuota: { plan: 'FREE' }, updatedAt: 500 },
    { id: 'pro-old', cachedQuota: { plan: 'PRO' }, updatedAt: 100 },
    { id: 'ultra-1', planOverride: 'ULTRA', cachedQuota: { plan: 'PRO' }, updatedAt: 50 },
    { id: 'pro-new', cachedQuota: { plan: 'PRO' }, updatedAt: 300 },
    { id: 'team-1', cachedQuota: { plan: 'TEAM' }, updatedAt: 400 }
  ];
  tierList.sort(values.compareProfilesByTier);
  assert.deepEqual(
    tierList.map((p) => p.id),
    ['ultra-1', 'pro-new', 'pro-old', 'team-1', 'free-1']
  );

  const agyService = new quota.QuotaService();
  const agyHover = agyService.buildAccountsHoverTooltip(
    [
      {
        id: 'hortense',
        name: 'Hortense ♛',
        email: 'hortense@charlier.dev',
        planOverride: 'ULTRA',
        cachedQuota: { plan: 'ULTRA', gemini: '96%', claudeGpt: '88%', argon: 'incl.', carbon: 'incl.', updatedAt: 100 },
        updatedAt: 100
      },
      {
        id: 'labs',
        name: 'Charlier Labs',
        email: 'labs@charlier.dev',
        cachedQuota: { plan: 'FREE', gemini: '91%', claudeGpt: '--', argon: '--', updatedAt: 400 },
        updatedAt: 400
      },
      {
        id: 'renine',
        name: 'Rénine',
        email: 'renine@charlier.dev',
        cachedQuota: { plan: 'PRO', gemini: '84%', claudeGpt: '79%', argon: '71%', updatedAt: 200 },
        updatedAt: 200
      }
    ],
    'hortense',
    'hortense@charlier.dev',
    null
  );
  assert.doesNotMatch(agyHover.value, /Argon/);
  assert.doesNotMatch(agyHover.value, /\|\s*&nbsp;Carbon&nbsp;\s*\|/);
  assert.match(agyHover.value, /Hydrogen, Neon, Carbon/);
  assert.ok(agyHover.value.indexOf('Rénine') < agyHover.value.indexOf('Charlier&nbsp;Labs'));

  const now = 500_000;
  assert.equal(values.needsCodexLiveProbe({ updatedAt: now - 5_000 }, 'ok', undefined, now, 120_000), false);
  assert.equal(values.needsCodexLiveProbe({ updatedAt: now - 5_000 }, 'revoked', undefined, now, 120_000), true);
  assert.equal(values.needsCodexLiveProbe({ updatedAt: now - 5_000 }, 'ok', 'expired', now, 120_000), true);

  assert.equal(values.detectProviderFromTerminalCommand('FOO=1 codex --model gpt-5'), 'codex');
  assert.equal(values.detectProviderFromTerminalCommand("$env:CODEX_HOME='C:\\tmp'; codex.ps1"), 'codex');
  assert.equal(values.detectProviderFromTerminalCommand('cd s:\\Projects\\Charlier && agy'), 'antigravity');
  assert.equal(values.detectProviderFromTerminalCommand('npx -y @openai/codex'), 'codex');
  assert.equal(values.detectProviderFromTerminalCommand('wsl -d Ubuntu codex'), 'codex');
  assert.equal(values.detectProviderFromTerminalCommand('git commit -m "switch codex and agy"'), null);
});

test('RE-AUTH and expired hover tooltips show STALE pill, muted gauges, crimson stale age, and freeze expired Codex heal', () => {
  const pastUpdatedAt = Date.now() - 2 * 3600_000;
  const expiredMetric = {
    plan: 'PRO',
    gemini: '--',
    claudeGpt: '--',
    argon: '--',
    codex5h: '40%',
    codex5hReset: '1s',
    codex5hWindowMins: 300,
    codex7d: '55%',
    codex7dReset: '3d',
    updatedAt: pastUpdatedAt
  };
  const revokedCodex = {
    id: 'codex-revoked',
    name: 'Revoked Codex',
    email: 'revoked@codex.test',
    authStatus: 'revoked',
    authErrorCode: 'refresh_token_reused',
    cachedQuota: expiredMetric
  };
  const codexService = new codex.CodexQuotaService();
  const codexHover = codexService.buildCodexHoverTooltip(
    [revokedCodex],
    'codex-revoked',
    expiredMetric,
    { email: 'revoked@codex.test' }
  );
  assert.match(codexHover.value, /RE-AUTH/);
  assert.match(codexHover.value, /STALE/);
  assert.match(codexHover.value, /#7E909B/);
  assert.match(codexHover.value, /stale(?:&nbsp;| )·(?:&nbsp;| )/);
  assert.match(codexHover.value, /\*\*40%\*\*/);
  assert.doesNotMatch(codexHover.value, /5-Hour Fast Pool[\s\S]*\*\*100%\*\*/);

  const agyService = new quota.QuotaService();
  const revokedAgy = {
    id: 'agy-revoked',
    name: 'Revoked Agy',
    email: 'revoked@agy.test',
    authStatus: 'expired',
    authErrorCode: 'invalid_grant',
    cachedQuota: {
      plan: 'PRO',
      gemini: '35%',
      claudeGpt: '48%',
      argon: '22%',
      updatedAt: pastUpdatedAt
    }
  };
  const agyHover = agyService.buildAccountsHoverTooltip([revokedAgy], 'agy-revoked', 'revoked@agy.test', null);
  assert.match(agyHover.value, /RE-AUTH/);
  assert.match(agyHover.value, /STALE/);
  assert.match(agyHover.value, /#7E909B/);
  assert.match(agyHover.value, /stale(?:&nbsp;| )·(?:&nbsp;| )/);
});

test('hotSwapCodexAppServer(null) and logoutCodexAppServer reset local UI without sending account/logout RPC', async () => {
  const { EventEmitter } = nodeRequire('events');
  const { PassThrough } = nodeRequire('stream');
  const stdinLines = [];
  const parserWrites = [];
  const mockCp = {
    spawn: () => {
      const child = new EventEmitter();
      child.pid = 99999;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = new PassThrough();
      child.stdin.on('data', (chunk) => {
        const text = chunk.toString('utf8');
        stdinLines.push(text);
        if (text.includes('"init-graft"')) {
          setImmediate(() => child.stdout.write(`${JSON.stringify({ id: 'init-graft', result: {} })}\n`));
        }
      });
      child.kill = () => true;
      return child;
    }
  };
  const parser = new PassThrough();
  parser.on('data', (chunk) => parserWrites.push(chunk.toString('utf8')));
  const codexMocked = await loadSource('src/codex.ts', { child_process: mockCp });
  const service = new codexMocked.CodexQuotaService();
  service.graftedRootProc = { spawnfile: 'codex', spawnargs: ['codex', 'app-server'], kill: () => true };
  service.graftedCurrentChild = { removeAllListeners: () => {} };
  service.graftedParser = parser;

  const status = await service.hotSwapCodexAppServer(null);
  assert.equal(status, 'swapped');
  assert.equal(stdinLines.some((l) => l.includes('account/logout')), false);
  assert.equal(parserWrites.some((l) => l.includes('"authMode":null')), true);
  assert.equal(parserWrites.some((l) => l.includes('account/login/completed')), false);

  stdinLines.length = 0;
  parserWrites.length = 0;
  const logoutRes = await service.logoutCodexAppServer();
  assert.equal(logoutRes, 'logged-out');
  assert.equal(stdinLines.some((l) => l.includes('account/logout')), false);
});

test('Codex syncActiveCredentialsToProfile preserves revoked on identical tokens, recovers on rotation, autoSave preserves liveMetric, and refresh guards claimed/unlinked disk', async () => {
  const fs = nodeRequire('fs');
  const os = nodeRequire('os');
  const path = nodeRequire('path');
  const { EventEmitter } = nodeRequire('events');

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'charlier-codex-test-'));
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const prevCodexHome = process.env.CODEX_HOME;
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;
  delete process.env.CODEX_HOME;

  const makeJwt = (email, accountId, expSec) => {
    const h = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const p = Buffer.from(JSON.stringify({
      email,
      exp: expSec,
      'https://api.openai.com/auth': { chatgpt_account_id: accountId, chatgpt_plan_type: 'pro' }
    })).toString('base64url');
    return `${h}.${p}.sig`;
  };

  let oauthRefreshCalls = 0;
  const mockHttps = {
    request: (opts, cb) => {
      const req = new EventEmitter();
      req.write = () => {};
      req.destroy = () => {};
      req.end = () => {
        const res = new EventEmitter();
        if (String(opts.hostname).includes('auth.openai.com')) {
          oauthRefreshCalls++;
          res.statusCode = 200;
          cb(res);
          res.emit('data', JSON.stringify({
            access_token: makeJwt('vault@example.test', 'acc-vault', Math.floor(Date.now() / 1000) + 3600),
            refresh_token: 'rt-rotated-new'
          }));
          res.emit('end');
        } else {
          res.statusCode = 200;
          cb(res);
          res.emit('data', JSON.stringify({
            plan_type: 'pro',
            rate_limit: {
              primary_window: { used_percent: 15, reset_after_seconds: 1200, limit_window_seconds: 18000 },
              secondary_window: { used_percent: 25, reset_after_seconds: 86400, limit_window_seconds: 604800 }
            }
          }));
          res.emit('end');
        }
      };
      return req;
    }
  };

  try {
    const codexMod = await loadSource('src/codex.ts', { https: mockHttps });
    const codexDir = path.join(tmpHome, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    const expiringJwt = makeJwt('vault@example.test', 'acc-vault', Math.floor(Date.now() / 1000) + 60);
    const oldAuth = {
      tokens: {
        access_token: expiringJwt,
        refresh_token: 'rt-old-broken',
        id_token: expiringJwt,
        account_id: 'acc-vault'
      }
    };
    fs.writeFileSync(path.join(codexDir, 'auth.json'), JSON.stringify(oldAuth, null, 2));

    const vault = new codexMod.CodexVault();
    const liveMetric = {
      plan: 'PRO', gemini: '--', claudeGpt: '--', argon: '--',
      codex5h: '88%', codex7d: '79%', updatedAt: Date.now()
    };
    const autoSaved = vault.autoSaveUnsavedActiveSession(liveMetric);
    assert.ok(autoSaved);
    assert.equal(autoSaved.cachedQuota.codex5h, '88%');
    assert.equal(vault.autoSaveUnsavedActiveSession(liveMetric), null);

    vault.updateProfileAuthHealth(autoSaved.id, {
      authStatus: 'revoked',
      authErrorCode: 'token_revoked'
    });
    const sameDecoded = vault.readDecodedActiveAuth();
    assert.equal(vault.syncActiveCredentialsToProfile(autoSaved.id, oldAuth, sameDecoded), false);
    assert.equal(vault.listProfiles().find((p) => p.id === autoSaved.id).authStatus, 'revoked');

    const freshJwt = makeJwt('vault@example.test', 'acc-vault', Math.floor(Date.now() / 1000) + 7200);
    const freshAuth = {
      tokens: {
        access_token: freshJwt,
        refresh_token: 'rt-fresh-1',
        id_token: freshJwt,
        account_id: 'acc-vault'
      }
    };
    assert.equal(vault.syncActiveCredentialsToProfile(autoSaved.id, freshAuth, { ...sameDecoded, rawAuthJson: freshAuth }), true);
    assert.equal(vault.listProfiles().find((p) => p.id === autoSaved.id).authStatus, 'ok');

    // Expiring token with claimed profile skips OAuth refresh to avoid RTR collision with live CLI process
    const claimedDir = path.join(tmpHome, '.gemini', 'charlier', 'providers', 'codex', 'profiles', autoSaved.id);
    fs.writeFileSync(path.join(claimedDir, 'auth.json'), JSON.stringify(oldAuth, null, 2));
    const service = new codexMod.CodexQuotaService();
    service.setClaimedProfileIdsProvider(() => new Set([autoSaved.id]));
    await service.refreshProfileQuota(autoSaved.id, vault, true);
    assert.equal(oauthRefreshCalls, 0);

    // Unclaimed profile refreshes standby vault file when active auth.json is absent without recreating auth.json
    fs.unlinkSync(path.join(codexDir, 'auth.json'));
    service.setClaimedProfileIdsProvider(() => new Set());
    await service.refreshProfileQuota(autoSaved.id, vault, true);
    assert.equal(oauthRefreshCalls, 1);
    assert.equal(fs.existsSync(path.join(codexDir, 'auth.json')), false);
    const savedProfileAuth = JSON.parse(fs.readFileSync(path.join(claimedDir, 'auth.json'), 'utf8'));
    assert.equal(savedProfileAuth.tokens.refresh_token, 'rt-rotated-new');
  } finally {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = prevCodexHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('extractGoogleValidationInfo parses loadCodeAssist ineligibleTiers, 403 ErrorInfo, and gRPC-web trailers while hover and status bar surface VERIFY NEEDED', () => {
  const fromLoadCodeAssist = quota.extractGoogleValidationInfo({
    ineligibleTiers: [
      {
        reasonCode: 'VALIDATION_REQUIRED',
        reasonMessage: 'Verify your account to continue.',
        validationUrl: 'https://accounts.google.com/signin/continue?Email=verify.user%40example.test&flowName=GlifWebSignIn'
      }
    ]
  });
  assert.equal(fromLoadCodeAssist.isValidationRequired, true);
  assert.equal(fromLoadCodeAssist.message, 'Verify your account to continue.');
  assert.equal(fromLoadCodeAssist.emailFromUrl, 'verify.user@example.test');
  assert.match(fromLoadCodeAssist.validationUrl, /^https:\/\/accounts\.google\.com\/signin\/continue/);

  const from403ErrorInfo = quota.extractGoogleValidationInfo(JSON.stringify({
    error: {
      code: 403,
      message: 'Verify your account to continue.',
      status: 'PERMISSION_DENIED',
      details: [
        {
          '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
          reason: 'VALIDATION_REQUIRED',
          domain: 'cloudcode-pa.googleapis.com',
          metadata: {
            validation_url: 'https://accounts.google.com/AccountChooser?Email=gate%40example.test&continue=https%3A%2F%2Fmyaccount.google.com',
            validation_error_message: 'Complete phone verification to unlock Antigravity.'
          }
        }
      ]
    }
  }));
  assert.equal(from403ErrorInfo.isValidationRequired, true);
  assert.equal(from403ErrorInfo.message, 'Verify your account to continue.');
  assert.equal(from403ErrorInfo.emailFromUrl, 'gate@example.test');

  const fromGrpcTrailer = quota.extractGoogleValidationInfo(
    'grpc-status: 7\r\ngrpc-message: PERMISSION_DENIED: VALIDATION_REQUIRED Verify your account at https://accounts.google.com/signin/v2/challenge'
  );
  assert.equal(fromGrpcTrailer.isValidationRequired, true);
  assert.equal(fromGrpcTrailer.validationUrl, 'https://accounts.google.com/signin/v2/challenge');

  const clean = quota.extractGoogleValidationInfo({ currentTier: { id: 'g1-pro-tier' } });
  assert.equal(clean.isValidationRequired, false);

  const tone = values.resolveQuotaTone(null, 'antigravity', false, true);
  assert.equal(tone.bgId, 'statusBarItem.warningBackground');
  assert.equal(
    values.formatUnifiedStatusBarText({
      provider: 'antigravity',
      label: 'Verify User',
      needsReauth: false,
      needsVerification: true,
      showStatusBarQuota: true,
      quotaText: ''
    }),
    '$(charlier-antigravity-star) Verify User · $(shield) VERIFY NEEDED'
  );

  const agyService = new quota.QuotaService();
  const unverifiedProfile = {
    id: 'unverified-1',
    name: 'Verify User',
    email: 'verify.user@example.test',
    authStatus: 'unverified',
    authErrorCode: 'VALIDATION_REQUIRED',
    authErrorMessage: 'Verify your account to continue.',
    validationUrl: 'https://accounts.google.com/signin/continue?Email=verify.user%40example.test'
  };
  const hover = agyService.buildAccountsHoverTooltip(
    [unverifiedProfile],
    'unverified-1',
    'verify.user@example.test',
    {
      email: 'verify.user@example.test',
      planTier: 'FREE',
      groups: [],
      fetchedAt: Date.now(),
      source: 'daemon',
      authStatus: 'unverified',
      authErrorCode: 'VALIDATION_REQUIRED',
      authErrorMessage: 'Verify your account to continue.',
      validationUrl: unverifiedProfile.validationUrl
    }
  );
  assert.match(hover.value, /VERIFY(?:&nbsp;| )NEEDED/);
  assert.match(hover.value, /command:charlier\.verifyAccount/);
  assert.match(hover.value, /\*verify needed\*/);
});

test('Vault and CodexVault prune broken Unknown stubs, unlink empty google_accounts.json on prepareNewLogin, and deduplicate repeated saves across custom names', async () => {
  const fs = nodeRequire('fs');
  const os = nodeRequire('os');
  const path = nodeRequire('path');

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'charlier-vault-dedupe-'));
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const prevCodexHome = process.env.CODEX_HOME;
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;
  delete process.env.CODEX_HOME;

  try {
    const vaultMod = await loadSource('src/vault.ts');
    const codexMod = await loadSource('src/codex.ts');
    const mockKeyring = {
      read: () => null,
      readAsync: async () => null,
      write: () => false,
      writeAsync: async () => false,
      delete: () => true,
      deleteAsync: async () => true
    };

    const geminiDir = path.join(tmpHome, '.gemini');
    const profilesDir = path.join(geminiDir, 'charlier', 'profiles');
    fs.mkdirSync(profilesDir, { recursive: true });

    // Create 3 broken "Unknown" stub folders without tokens (reproducing the old bug)
    for (const stubId of ['broken-stub-1', 'broken-stub-2', 'broken-stub-3']) {
      const dir = path.join(profilesDir, stubId);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'metadata.json'),
        JSON.stringify({
          id: stubId,
          name: stubId,
          email: 'Unknown',
          createdAt: 1000,
          lastSwitchedAt: 1000
        })
      );
      fs.writeFileSync(path.join(dir, 'google_accounts.json'), JSON.stringify({ active: '', old: [] }));
    }

    const v = new vaultMod.Vault(mockKeyring);
    // Broken tokenless "Unknown" stubs are self-healed and removed on listProfiles()
    assert.deepEqual(v.listProfiles(), []);
    assert.equal(fs.existsSync(path.join(profilesDir, 'broken-stub-1')), false);

    // Saving a daemon-only unverified session via sessionHint stores real email + unverified status
    const saved1 = await v.saveCurrentAsProfileAsync('Gate Initial', null, {
      email: 'gate.user@example.test',
      authStatus: 'unverified',
      authErrorCode: 'VALIDATION_REQUIRED',
      authErrorMessage: 'Verify your account to continue.',
      validationUrl: 'https://accounts.google.com/signin/continue?Email=gate.user%40example.test'
    });
    assert.equal(saved1.email, 'gate.user@example.test');
    assert.equal(saved1.authStatus, 'unverified');
    assert.equal(v.listProfiles().length, 1);

    // Re-saving the same active account under a DIFFERENT name updates in-place with zero duplicates
    const saved2 = await v.saveCurrentAsProfileAsync('Gate Renamed', null, {
      email: 'gate.user@example.test',
      authStatus: 'unverified',
      validationUrl: 'https://accounts.google.com/signin/continue?Email=gate.user%40example.test'
    });
    assert.equal(saved2.id, saved1.id);
    assert.equal(saved2.name, 'Gate Renamed');
    assert.equal(v.listProfiles().length, 1);

    // prepareNewLoginAsync unlinks google_accounts.json instead of writing a 31-byte {"active":""} stub
    await v.prepareNewLoginAsync({
      sessionHint: {
        email: 'gate.user@example.test',
        authStatus: 'unverified'
      }
    });
    assert.equal(fs.existsSync(path.join(geminiDir, 'google_accounts.json')), false);
    assert.equal(v.getState().activeProfileId, null);

    // Rejects saving when both disk and sessionHint have no real email (even if a 31-byte {"active":""} stub exists)
    fs.writeFileSync(path.join(geminiDir, 'google_accounts.json'), JSON.stringify({ active: '', old: [] }));
    await assert.rejects(
      () => v.saveCurrentAsProfileAsync('Broken Stub'),
      /No active Antigravity credentials found to save|Could not detect the signed-in Google account email/
    );

    // CodexVault also prunes broken Unknown stubs and deduplicates API_KEY / OAuth saves across renames
    const codexVault = new codexMod.CodexVault();
    const codexDir = path.join(tmpHome, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(
      path.join(codexDir, 'auth.json'),
      JSON.stringify({ OPENAI_API_KEY: 'sk-test-key-1234567890' })
    );
    const c1 = codexVault.saveCurrentAsProfile('Key One');
    const c2 = codexVault.saveCurrentAsProfile('Key Two');
    assert.equal(c1.id, c2.id);
    assert.equal(c2.name, 'Key Two');
    assert.equal(codexVault.listProfiles().length, 1);
  } finally {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = prevCodexHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('CLI CLAIMED priority sorting, Status Bar terminal badge, scalloped Codex theme icons, and Hover 4-row overflow', () => {
  assert.equal(
    values.formatUnifiedStatusBarText({
      provider: 'codex',
      label: 'Sernine',
      needsReauth: false,
      showStatusBarQuota: true,
      quotaText: '5h 82% · 7d 68%',
      claimedCount: 1
    }),
    '$(charlier-codex-prompt) Sernine · 5h 82% · 7d 68% · $(terminal)'
  );
  assert.equal(
    values.formatUnifiedStatusBarText({
      provider: 'antigravity',
      label: 'Hortense',
      needsReauth: false,
      showStatusBarQuota: true,
      quotaText: 'G 86% · C 91%',
      claimedCount: 2
    }),
    '$(charlier-antigravity-star) Hortense · G 86% · C 91% · $(terminal) 2'
  );

  // Scalloped Codex header icon adapts to theme (`white` on dark, `ink` on light)
  const darkCodexIcon = values.getHoverProviderIconHtml('codex', false);
  const lightCodexIcon = values.getHoverProviderIconHtml('codex', true);
  assert.match(darkCodexIcon, /^<img src="data:image\/svg\+xml;base64,/);
  const darkSvg = Buffer.from(darkCodexIcon.match(/base64,([^"]+)/)[1], 'base64').toString('utf8');
  const lightSvg = Buffer.from(lightCodexIcon.match(/base64,([^"]+)/)[1], 'base64').toString('utf8');
  assert.match(darkSvg, /fill="#F2F0E8"/);
  assert.match(lightSvg, /fill="#17312D"/);

  // Active -> CLI CLAIMED (tier-sorted) -> Standby (tier-sorted)
  const mixedCodex = [
    { id: 'c-active', name: 'Main', email: 'm@example.test', planOverride: 'PRO', updatedAt: 500, cachedQuota: { plan: 'PRO', codex5h: '80%', codex7d: '70%', updatedAt: Date.now() } },
    { id: 'c-ultra', name: 'Standby Ultra', email: 'u@example.test', planOverride: 'ULTRA', updatedAt: 400, cachedQuota: { plan: 'ULTRA', codex5h: '90%', codex7d: '90%', updatedAt: Date.now() } },
    { id: 'c-free-cli', name: 'Claimed Free', email: 'f@example.test', planOverride: 'FREE', updatedAt: 100, cachedQuota: { plan: 'FREE', codex5h: '100%', updatedAt: Date.now() } },
    { id: 'c-plus-cli', name: 'Claimed Plus', email: 'p@example.test', planOverride: 'PLUS', updatedAt: 200, cachedQuota: { plan: 'PLUS', codex5h: '60%', codex7d: '80%', updatedAt: Date.now() } },
    { id: 'c-team-cli', name: 'Claimed Team', email: 't@example.test', planOverride: 'TEAM', updatedAt: 300, cachedQuota: { plan: 'TEAM', codex5h: '75%', codex7d: '85%', updatedAt: Date.now() } },
    { id: 'c-extra-cli', name: 'Overflow Claimed', email: 'o@example.test', planOverride: 'API_KEY', updatedAt: 50, authMode: 'apikey', cachedQuota: { plan: 'API_KEY', updatedAt: Date.now() } }
  ];
  const sorted = values.sortProfilesForDisplay(
    mixedCodex,
    'c-active',
    ['c-free-cli', 'c-plus-cli', 'c-team-cli', 'c-extra-cli']
  );
  assert.deepEqual(
    sorted.map((p) => p.id),
    ['c-active', 'c-team-cli', 'c-plus-cli', 'c-extra-cli', 'c-free-cli', 'c-ultra']
  );

  // Codex hover shows Claimed Free/Plus/Team inside the 4-row cap ahead of unclaimed Standby Ultra,
  // emits *live* on active row, and flags hidden CLI claimed count in overflow note
  const codexSvc = new codex.CodexQuotaService();
  const codexHover = codexSvc.buildCodexHoverTooltip(
    mixedCodex,
    'c-active',
    mixedCodex[0].cachedQuota,
    { email: 'm@example.test', hasOAuthCreds: true, tokenExpiryDate: null, isExpired: false },
    new Set(['c-free-cli', 'c-plus-cli', 'c-team-cli', 'c-extra-cli'])
  );
  assert.match(codexHover.value, /### <img src="data:image\/svg\+xml;base64,/);
  assert.match(codexHover.value, /\*\*CLI\*\*/);
  assert.match(codexHover.value, /\$\(terminal\)/);
  assert.match(codexHover.value, /\*live\*/);
  assert.doesNotMatch(codexHover.value, /Standby&nbsp;Ultra/);
  assert.match(codexHover.value, /\+ 2 more accounts \(1 CLI claimed\) in Cockpit/);
  assert.match(codexHover.value, /\[Open Cockpit\]\(command:charlier\.openCockpit\)/);
  assert.match(codexHover.value, /\$\(charlier-antigravity-star\)&nbsp;Antigravity/);
  assert.match(codexHover.value, /\$\(charlier-codex-prompt\)&nbsp;\*\*Codex\*\*/);

  // Antigravity hover trusts charlier.verifyAccount and surfaces CLI Claimed sorting + pill
  const agySvc = new quota.QuotaService();
  const agyHover = agySvc.buildAccountsHoverTooltip(
    [
      { id: 'a-main', name: 'Hortense', email: 'h@example.test', planOverride: 'ULTRA', updatedAt: 500, cachedQuota: { plan: 'ULTRA', gemini: '90%', claudeGpt: '85%', argon: 'incl.', carbon: 'incl.', updatedAt: Date.now() } },
      { id: 'a-pro', name: 'Standby Pro', email: 'sp@example.test', planOverride: 'PRO', updatedAt: 400, cachedQuota: { plan: 'PRO', gemini: '80%', claudeGpt: '70%', argon: '60%', updatedAt: Date.now() } },
      { id: 'a-cli', name: 'Rénine CLI', email: 'r@example.test', planOverride: 'FREE', updatedAt: 100, cachedQuota: { plan: 'FREE', gemini: '95%', claudeGpt: '--', argon: '--', updatedAt: Date.now() } }
    ],
    'a-main',
    'h@example.test',
    null,
    new Set(['a-cli'])
  );
  assert.equal(agyHover.isTrusted.enabledCommands.includes('charlier.verifyAccount'), true);
  assert.match(agyHover.value, /Rénine&nbsp;CLI/);
  assert.ok(agyHover.value.indexOf('Rénine&nbsp;CLI') < agyHover.value.indexOf('Standby&nbsp;Pro'));
  assert.match(agyHover.value, /\*\*CLI\*\*/);
});

test('Codex refreshProfileQuota preserves active RTR token without rollback and Vault preserves tokenless revoked status', async () => {
  const fs = nodeRequire('fs');
  const os = nodeRequire('os');
  const path = nodeRequire('path');
  const { EventEmitter } = nodeRequire('events');

  const encodeJwt = (email, accountId, expSec) => {
    const h = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const p = Buffer.from(JSON.stringify({
      email,
      sub: accountId,
      exp: expSec,
      'https://api.openai.com/auth': { chatgpt_account_id: accountId, chatgpt_plan_type: 'pro' }
    })).toString('base64url');
    return `${h}.${p}.sig`;
  };

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'charlier-rtr-preserve-'));
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const prevCodexHome = process.env.CODEX_HOME;
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;
  delete process.env.CODEX_HOME;

  try {
    const codexDir = path.join(tmpHome, '.codex');
    const geminiDir = path.join(tmpHome, '.gemini');
    fs.mkdirSync(codexDir, { recursive: true });
    fs.mkdirSync(geminiDir, { recursive: true });

    const nowSec = Math.floor(Date.now() / 1000);
    const expiredJwt = encodeJwt('rtr-active@example.test', 'acc-rtr', nowSec - 300);
    const rotatedJwt = encodeJwt('rtr-active@example.test', 'acc-rtr', nowSec + 7200);
    fs.writeFileSync(
      path.join(codexDir, 'auth.json'),
      JSON.stringify({
        auth_mode: 'chatgpt',
        tokens: {
          access_token: expiredJwt,
          refresh_token: 'rt-old-active',
          id_token: expiredJwt,
          account_id: 'acc-rtr'
        }
      }, null, 2),
      'utf8'
    );

    const mockHttps = {
      request: (opts, cb) => {
        const req = new EventEmitter();
        req.write = () => {};
        req.destroy = () => {};
        req.end = () => {
          const res = new EventEmitter();
          res.statusCode = 200;
          cb(res);
          if (String(opts.hostname).includes('auth.openai.com')) {
            res.emit('data', JSON.stringify({
              access_token: rotatedJwt,
              refresh_token: 'rt-new-active',
              id_token: rotatedJwt
            }));
          } else {
            res.emit('data', JSON.stringify({
              plan_type: 'pro',
              rate_limit: {
                primary_window: { used_percent: 25, limit_window_seconds: 18000, reset_after_seconds: 7200 },
                secondary_window: { used_percent: 40, limit_window_seconds: 604800, reset_after_seconds: 400000 }
              }
            }));
          }
          res.emit('end');
        };
        return req;
      }
    };

    const codexMod = await loadSource('src/codex.ts', { https: mockHttps });
    const vaultMod = await loadSource('src/vault.ts');
    const codexVault = new codexMod.CodexVault();
    const saved = codexVault.saveCurrentAsProfile('RTR Active');

    const codexSvc = new codexMod.CodexQuotaService();
    const metric = await codexSvc.refreshProfileQuota(saved.id, codexVault, true);
    assert.equal(metric.codex5h, '75%');

    const activeAfter = JSON.parse(fs.readFileSync(path.join(codexDir, 'auth.json'), 'utf8'));
    const vaultAfter = JSON.parse(
      fs.readFileSync(path.join(tmpHome, '.gemini', 'charlier', 'providers', 'codex', 'profiles', saved.id, 'auth.json'), 'utf8')
    );
    assert.equal(activeAfter.tokens.refresh_token, 'rt-new-active');
    assert.equal(vaultAfter.tokens.refresh_token, 'rt-new-active');

    // Tokenless Antigravity profile preserves revoked status across identical sync
    const mockKeyring = {
      read: () => null,
      readAsync: async () => null,
      write: () => false,
      writeAsync: async () => false,
      delete: () => true,
      deleteAsync: async () => true
    };
    const agyVault = new vaultMod.Vault(mockKeyring);
    fs.writeFileSync(path.join(geminiDir, 'google_accounts.json'), JSON.stringify({ active: 'tokless@example.test', old: [] }));
    fs.writeFileSync(path.join(geminiDir, 'oauth_creds.json'), JSON.stringify({ access_token: 'at-only', token_type: 'Bearer' }));
    const agySaved = await agyVault.saveCurrentAsProfileAsync('Tokless');
    agyVault.updateProfileAuthHealth(agySaved.id, { authStatus: 'revoked', authErrorCode: 'token_revoked' });
    await agyVault.syncActiveCredentialsToProfileAsync(agySaved.id);
    assert.equal(agyVault.listProfiles().find((p) => p.id === agySaved.id).authStatus, 'revoked');
  } finally {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = prevCodexHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('QuotaService.respawnActiveDaemon isolates local window PIDs, guards cooldown, and stops at 2 respawns in 10m across OSes', async () => {
  const fs = nodeRequire('fs');
  const path = nodeRequire('path');
  const os = nodeRequire('os');
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'charlier-daemon-guard-'));
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;

  const origKill = process.kill;
  const origGetHandles = process._getActiveHandles;

  try {
    const qvMod = await loadSource('src/quota-values.ts');
    assert.equal(
      qvMod.isAntigravityHubProcess({
        pid: 101,
        exitCode: null,
        signalCode: null,
        killed: false,
        spawnfile: 'C:\\Users\\dev\\.gemini\\bin\\agy.exe',
        spawnargs: ['agy.exe', '--hub', '--hub-port=5001', '--app_data_dir=antigravity-ide']
      }),
      101
    );
    assert.equal(
      qvMod.isAntigravityHubProcess({
        pid: 202,
        exitCode: null,
        signalCode: null,
        killed: false,
        spawnfile: '/bin/sh',
        spawnargs: ['/bin/sh', '-c', '/Users/dev/.gemini/bin/agy --hub --hub-port=5002']
      }),
      202
    );
    assert.equal(
      qvMod.isAntigravityHubProcess({
        pid: 303,
        exitCode: null,
        signalCode: null,
        killed: false,
        spawnfile: '/usr/local/bin/codex',
        spawnargs: ['codex', 'app-server']
      }),
      null
    );

    let appName = 'Visual Studio Code';
    const quotaMod = await loadSource('src/quota.ts', {
      vscode: {
        env: { get appName() { return appName; } },
        workspace: { getConfiguration: () => ({ get: (_k, d) => d }) }
      }
    });
    const svc = new quotaMod.QuotaService();

    const agyIdeDaemonDir = path.join(tmpHome, '.gemini', 'antigravity-ide', 'daemon');
    const vscDaemonDir = path.join(tmpHome, '.gemini', 'antigravity', 'daemon');
    fs.mkdirSync(agyIdeDaemonDir, { recursive: true });
    fs.mkdirSync(vscDaemonDir, { recursive: true });

    // Without local handles, VS Code (default config) must NOT kill Antigravity IDE daemon
    fs.writeFileSync(
      path.join(agyIdeDaemonDir, 'hub_14987.json'),
      JSON.stringify({ pid: 4001, httpPort: 14987, csrfToken: 'tok-ide' })
    );
    const killedPids = [];
    process.kill = (pid, sig) => {
      if (sig === 0 || sig === undefined) return true;
      killedPids.push(pid);
      return true;
    };
    process._getActiveHandles = () => [];

    assert.equal(await svc.respawnActiveDaemon(), 'not-running');
    assert.deepEqual(killedPids, [], 'VS Code default host must never kill Antigravity IDE daemon');

    // When both share antigravity-ide/daemon, localHandle matching kills ONLY this window's PID (4002)
    const writeLocalHub = (pid, port) => {
      fs.writeFileSync(
        path.join(agyIdeDaemonDir, `hub_${port}.json`),
        JSON.stringify({ pid, httpPort: port, csrfToken: `tok-${port}` })
      );
      process._getActiveHandles = () => [
        {
          pid,
          exitCode: null,
          signalCode: null,
          killed: false,
          spawnfile: 'agy.exe',
          spawnargs: ['agy.exe', '--hub', `--hub-port=${port}`, '--app_data_dir=antigravity-ide']
        }
      ];
    };

    writeLocalHub(4002, 5002);
    assert.equal(await svc.respawnActiveDaemon(), 'respawned');
    assert.deepEqual(killedPids, [4002], 'kills only local window PID, leaving 4001 alive');

    // Rapid follow-up within cooldown/inflight returns budget-exhausted with zero kill
    writeLocalHub(4003, 5003);
    assert.equal(await svc.respawnActiveDaemon(), 'budget-exhausted');
    assert.deepEqual(killedPids, [4002]);

    // Wait out cooldown & force clear inflight guard for simulation of 2nd kill, then verify 3rd hits budget cap
    svc.respawnInFlight = false;
    svc.lastRespawnAt = Date.now() - 5000;
    assert.equal(await svc.respawnActiveDaemon(), 'respawned');
    assert.deepEqual(killedPids, [4002, 4003]);

    writeLocalHub(4004, 5004);
    svc.respawnInFlight = false;
    svc.lastRespawnAt = Date.now() - 5000;
    assert.equal(await svc.respawnActiveDaemon(), 'budget-exhausted', '3rd respawn in 10m must block SIGTERM to prevent process_exit_nonzero');
    assert.deepEqual(killedPids, [4002, 4003]);
  } finally {
    process.kill = origKill;
    process._getActiveHandles = origGetHandles;
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('resolveBestStandbyProfile recommends highest-headroom unclaimed healthy standby across Hero degradation and surfaces NEXT pills in Hover Matrix', () => {
  const now = Date.now();
  const codexProfiles = [
    {
      id: 'c-active',
      name: 'Active Low',
      email: 'a@example.test',
      cachedQuota: { plan: 'PRO', codex5h: '8%', codex7d: '80%', updatedAt: now }
    },
    {
      id: 'c-revoked',
      name: 'Dead Vault',
      email: 'd@example.test',
      authStatus: 'revoked',
      cachedQuota: { plan: 'PRO', codex5h: '99%', codex7d: '99%', updatedAt: now }
    },
    {
      id: 'c-claimed',
      name: 'Claimed CLI',
      email: 'c@example.test',
      cachedQuota: { plan: 'PRO', codex5h: '96%', codex7d: '94%', updatedAt: now }
    },
    {
      id: 'c-best',
      name: 'Ready Standby',
      email: 'b@example.test',
      cachedQuota: { plan: 'PLUS', codex5h: '88%', codex7d: '84%', updatedAt: now }
    }
  ];

  // Healthy active profile (>=15% and auth ok) returns null
  assert.equal(
    values.resolveBestStandbyProfile({
      provider: 'codex',
      profiles: codexProfiles,
      activeProfileId: 'c-active',
      activeMinPct: 55,
      activeNeedsAction: false
    }),
    null
  );

  // Degraded (<15%) prefers unclaimed healthy Ready Standby (84%) over Claimed CLI (94%) and skips revoked
  const pickedCodex = values.resolveBestStandbyProfile({
    provider: 'codex',
    profiles: codexProfiles,
    activeProfileId: 'c-active',
    activeMinPct: 8,
    activeNeedsAction: false,
    claimedProfileIds: new Set(['c-claimed'])
  });
  assert.ok(pickedCodex);
  assert.equal(pickedCodex.profile.id, 'c-best');
  assert.equal(pickedCodex.scorePct, 84);

  const codexSvc = new codex.CodexQuotaService();
  const codexHover = codexSvc.buildCodexHoverTooltip(
    codexProfiles,
    'c-active',
    { plan: 'PRO', codex5h: '8%', codex7d: '80%', updatedAt: now },
    { email: 'a@example.test' },
    new Set(['c-claimed'])
  );
  assert.match(codexHover.value, /\*\*Best Standby:\*\* \[Ready&nbsp;Standby\]/);
  assert.match(codexHover.value, /\*\*NEXT\*\*/);
  assert.match(codexHover.value, /\*\*incl\.\*\*/, 'paid standby Codex rows show incl. Review parity');

  const agyProfiles = [
    {
      id: 'a-rev',
      name: 'Active Verified Issue',
      email: 'ar@example.test',
      authStatus: 'unverified',
      cachedQuota: { plan: 'PRO', gemini: '90%', claudeGpt: '90%', argon: '90%', updatedAt: now }
    },
    {
      id: 'a-unv',
      name: 'Other Unverified',
      email: 'au@example.test',
      authStatus: 'unverified',
      cachedQuota: { plan: 'ULTRA', gemini: '100%', claudeGpt: '100%', argon: 'incl.', updatedAt: now }
    },
    {
      id: 'a-ok',
      name: 'Healthy Pro',
      email: 'ao@example.test',
      cachedQuota: { plan: 'PRO', gemini: '92%', claudeGpt: '86%', argon: '80%', updatedAt: now }
    }
  ];
  const pickedAgy = values.resolveBestStandbyProfile({
    provider: 'antigravity',
    profiles: agyProfiles,
    activeProfileId: 'a-rev',
    activeMinPct: 90,
    activeNeedsAction: true
  });
  assert.ok(pickedAgy);
  assert.equal(pickedAgy.profile.id, 'a-ok');
  assert.equal(pickedAgy.scorePct, 86);

  const agySvc = new quota.QuotaService();
  const agyHover = agySvc.buildAccountsHoverTooltip(agyProfiles, 'a-rev', 'ar@example.test', null);
  assert.match(agyHover.value, /\*\*Best Standby:\*\* \[Healthy&nbsp;Pro\]/);
  assert.match(agyHover.value, /\*\*NEXT\*\*/);
});

test('resolveBestStandbyProfile applies Healthy-Tier Bands and primary-pool bottlenecks accurately across tiers', () => {
  const now = Date.now();
  const activeHero = {
    id: 'active',
    name: 'Active Ultra',
    email: 'act@example.test',
    planOverride: 'ULTRA',
    cachedQuota: { plan: 'ULTRA', gemini: '85%', claudeGpt: '0%', argon: 'incl.', updatedAt: now }
  };
  const ultraHealthy = {
    id: 'u-50',
    name: 'Ultra 50',
    email: 'u50@example.test',
    planOverride: 'ULTRA',
    cachedQuota: { plan: 'ULTRA', gemini: '55%', claudeGpt: '30%', argon: 'incl.', updatedAt: now }
  };
  const ultraThin = {
    id: 'u-20',
    name: 'Ultra 20',
    email: 'u20@example.test',
    planOverride: 'ULTRA',
    cachedQuota: { plan: 'ULTRA', gemini: '20%', claudeGpt: '20%', argon: 'incl.', updatedAt: now }
  };
  const proFull = {
    id: 'p-100',
    name: 'Pro 100',
    email: 'p100@example.test',
    planOverride: 'PRO',
    cachedQuota: { plan: 'PRO', gemini: '100%', claudeGpt: '100%', argon: '100%', updatedAt: now }
  };
  const proNoClaude = {
    id: 'p-nocl',
    name: 'Pro No Claude',
    email: 'pnocl@example.test',
    planOverride: 'PRO',
    cachedQuota: { plan: 'PRO', gemini: '100%', claudeGpt: '0%', argon: '100%', updatedAt: now }
  };
  const freeFull = {
    id: 'f-100',
    name: 'Free 100',
    email: 'f100@example.test',
    planOverride: 'FREE',
    cachedQuota: { plan: 'FREE', gemini: '100%', claudeGpt: '--', argon: '--', updatedAt: now }
  };
  const freeMid = {
    id: 'f-60',
    name: 'Free 60',
    email: 'f60@example.test',
    planOverride: 'FREE',
    cachedQuota: { plan: 'FREE', gemini: '60%', claudeGpt: '--', argon: '--', updatedAt: now }
  };

  // 1. Active Ultra has Claude 0% (avg 43%) -> bottleneck triggers; Healthy Ultra (G 55%, C 30%) beats Pro 100% and ignores 0%-Claude Pro
  const pickUltraOverPro = values.resolveBestStandbyProfile({
    provider: 'antigravity',
    profiles: [activeHero, proNoClaude, proFull, ultraHealthy, freeFull],
    activeProfileId: 'active',
    activeMinPct: 43,
    activeNeedsAction: false,
    activePrimaryPools: { gemini: 85, claude: 0 }
  });
  assert.ok(pickUltraOverPro);
  assert.equal(pickUltraOverPro.profile.id, 'u-50');
  assert.equal(pickUltraOverPro.band, 'healthy-paid');

  // 2. When Ultra is thin (20%), Healthy Pro 100% beats thin Ultra 20%
  const pickProOverThinUltra = values.resolveBestStandbyProfile({
    provider: 'antigravity',
    profiles: [activeHero, ultraThin, proFull, freeFull],
    activeProfileId: 'active',
    activeMinPct: 5,
    activeNeedsAction: false
  });
  assert.ok(pickProOverThinUltra);
  assert.equal(pickProOverThinUltra.profile.id, 'p-100');
  assert.equal(pickProOverThinUltra.band, 'healthy-paid');

  // 3. When only Thin Ultra (20%) vs Free 100% remain, Paid Ultra 20% still beats Free 100%
  const pickThinUltraOverFree = values.resolveBestStandbyProfile({
    provider: 'antigravity',
    profiles: [activeHero, ultraThin, freeFull],
    activeProfileId: 'active',
    activeMinPct: 0,
    activeNeedsAction: false
  });
  assert.ok(pickThinUltraOverFree);
  assert.equal(pickThinUltraOverFree.profile.id, 'u-20');
  assert.equal(pickThinUltraOverFree.band, 'thin-paid');

  // 4. When only Free accounts remain, Free picks max % headroom (100% > 60%)
  const pickBestFree = values.resolveBestStandbyProfile({
    provider: 'antigravity',
    profiles: [activeHero, freeMid, freeFull],
    activeProfileId: 'active',
    activeMinPct: 0,
    activeNeedsAction: false
  });
  assert.ok(pickBestFree);
  assert.equal(pickBestFree.profile.id, 'f-100');
  assert.equal(pickBestFree.band, 'free');

  // 5. Same Healthy-Tier Bands apply on Codex (Healthy PRO 55% > Healthy PLUS 100%; Healthy PLUS 100% > Thin PRO 20%; Thin PRO 20% > FREE 100%)
  const cAct = { id: 'ca', name: 'Act', email: 'ca@example.test', cachedQuota: { plan: 'PRO', codex5h: '5%', codex7d: '80%', updatedAt: now } };
  const cPro55 = { id: 'cp55', name: 'Pro 55', email: 'cp55@example.test', planOverride: 'PRO', cachedQuota: { plan: 'PRO', codex5h: '55%', codex7d: '90%', updatedAt: now } };
  const cPro20 = { id: 'cp20', name: 'Pro 20', email: 'cp20@example.test', planOverride: 'PRO', cachedQuota: { plan: 'PRO', codex5h: '20%', codex7d: '80%', updatedAt: now } };
  const cPlus100 = { id: 'cpl100', name: 'Plus 100', email: 'cpl@example.test', planOverride: 'PLUS', cachedQuota: { plan: 'PLUS', codex5h: '100%', codex7d: '100%', updatedAt: now } };
  const cFree100 = { id: 'cf100', name: 'Free 100', email: 'cf@example.test', planOverride: 'FREE', cachedQuota: { plan: 'FREE', codex5h: '100%', updatedAt: now } };

  assert.equal(values.resolveBestStandbyProfile({
    provider: 'codex', profiles: [cAct, cPro55, cPlus100, cFree100], activeProfileId: 'ca', activeMinPct: 5, activeNeedsAction: false
  })?.profile.id, 'cp55');
  assert.equal(values.resolveBestStandbyProfile({
    provider: 'codex', profiles: [cAct, cPro20, cPlus100, cFree100], activeProfileId: 'ca', activeMinPct: 5, activeNeedsAction: false
  })?.profile.id, 'cpl100');
  assert.equal(values.resolveBestStandbyProfile({
    provider: 'codex', profiles: [cAct, cPro20, cFree100], activeProfileId: 'ca', activeMinPct: 5, activeNeedsAction: false
  })?.profile.id, 'cp20');
});

test('Codex attachStdoutObserver parses live account/rateLimits/updated, emits turn/completed, dedupes partial chunks & exit+close, and serializes concurrent RTR refreshes + CLI CLAIMED read-only reads', async () => {
  const fs = nodeRequire('fs');
  const os = nodeRequire('os');
  const path = nodeRequire('path');
  const { EventEmitter } = nodeRequire('events');

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'charlier-codex-live-'));
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const prevCodexHome = process.env.CODEX_HOME;
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;
  delete process.env.CODEX_HOME;

  const makeJwt = (email, accountId, expSec) => {
    const h = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const p = Buffer.from(JSON.stringify({
      email,
      exp: expSec,
      'https://api.openai.com/auth': { chatgpt_account_id: accountId, chatgpt_plan_type: 'pro' }
    })).toString('base64url');
    return `${h}.${p}.sig`;
  };

  let oauthCalls = 0;
  let whamTokensSeen = [];
  let force401 = false;
  const mockHttps = {
    request: (opts, cb) => {
      const req = new EventEmitter();
      req.write = () => {};
      req.destroy = () => {};
      req.end = () => {
        const res = new EventEmitter();
        if (String(opts.hostname).includes('auth.openai.com')) {
          oauthCalls++;
          setTimeout(() => {
            res.statusCode = 200;
            cb(res);
            res.emit('data', JSON.stringify({
              access_token: makeJwt('rtr@example.test', 'acc-rtr', Math.floor(Date.now() / 1000) + 3600),
              refresh_token: 'rt-rotated-once'
            }));
            res.emit('end');
          }, 25);
        } else {
          whamTokensSeen.push(opts.headers?.Authorization || '');
          res.statusCode = force401 ? 401 : 200;
          cb(res);
          res.emit('data', force401
            ? JSON.stringify({ error: { code: 'token_expired', message: 'Access token expired' } })
            : JSON.stringify({
                plan_type: 'pro',
                rate_limit: {
                  primary_window: { used_percent: 30, reset_after_seconds: 1800, limit_window_seconds: 18000 },
                  secondary_window: { used_percent: 12, reset_after_seconds: 86400, limit_window_seconds: 604800 }
                }
              }));
          res.emit('end');
        }
      };
      return req;
    }
  };

  try {
    const codexMod = await loadSource('src/codex.ts', { https: mockHttps });
    const codexDir = path.join(tmpHome, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    const expJwt = makeJwt('rtr@example.test', 'acc-rtr', Math.floor(Date.now() / 1000) + 30);
    const activeAuth = {
      last_refresh: '2026-11-20T00:00:00.000Z',
      tokens: { access_token: expJwt, refresh_token: 'rt-initial', id_token: expJwt, account_id: 'acc-rtr' }
    };
    fs.writeFileSync(path.join(codexDir, 'auth.json'), JSON.stringify(activeAuth, null, 2));

    const vault = new codexMod.CodexVault();
    const prof = vault.autoSaveUnsavedActiveSession();
    assert.ok(prof);

    const svc = new codexMod.CodexQuotaService();
    const events = [];
    const rlPushes = [];
    let exitCount = 0;
    svc.onActivity((e) => events.push(e));
    svc.onRateLimitsUpdated((rl) => rlPushes.push(rl));
    svc.onProcessExited(() => exitCount++);

    // 1. Partial chunks do not duplicate turn/started; rateLimits/updated & turn/completed parse cleanly; exit+close fires once
    const fakeProc = new EventEmitter();
    fakeProc.stdout = new EventEmitter();
    fakeProc.stdin = { write: () => true };
    fakeProc.exitCode = null;
    fakeProc.signalCode = null;
    fakeProc.killed = false;
    svc.attachStdoutObserver(fakeProc);

    fakeProc.stdout.emit('data', '{"method":"turn/started","params":{');
    fakeProc.stdout.emit('data', '"id":"1"}}\n');
    fakeProc.stdout.emit('data', JSON.stringify({
      method: 'account/rateLimits/updated',
      params: {
        rateLimits: {
          planType: 'pro',
          primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 3600 },
          secondary: { usedPercent: 20, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 86400 }
        }
      }
    }) + '\n');
    fakeProc.stdout.emit('data', '{"method":"turn/completed","params":{"threadId":"t1"}}\n');
    fakeProc.emit('exit', 0);
    fakeProc.emit('close', 0);

    assert.equal(events.filter((e) => e === 'turn/started').length, 1);
    assert.equal(events.filter((e) => e === 'turn/completed').length, 1);
    assert.equal(events.filter((e) => e === 'rateLimits/updated').length, 1);
    assert.equal(rlPushes.length, 1);
    assert.equal(exitCount, 1, 'exit + close must notify processExitListeners only once');

    const pushedMetric = svc.applyLiveRateLimitsPush(vault, rlPushes[0]);
    assert.ok(pushedMetric);
    assert.equal(pushedMetric.codex5h, '58%');
    assert.equal(pushedMetric.codex7d, '80%');
    assert.equal(vault.listProfiles().find((p) => p.id === prof.id)?.cachedQuota?.codex5h, '58%');

    // 2. Concurrent getActiveQuotaSummary + refreshProfileQuota serialize OAuth RTR into ONE /oauth/token call
    oauthCalls = 0;
    svc.invalidateCache();
    await Promise.all([
      svc.getActiveQuotaSummary(vault, true),
      svc.refreshProfileQuota(prof.id, vault, true)
    ]);
    assert.equal(oauthCalls, 1, 'concurrent active + profile refresh must serialize single-use RTR token rotation');

    // 3. CLI CLAIMED profile reads fresher CLI home auth read-only & plain 401 never falsely marks revoked
    const cliHomeDir = path.join(tmpHome, '.gemini', 'charlier', 'cli-homes', 'codex', prof.id);
    fs.mkdirSync(cliHomeDir, { recursive: true });
    const cliFreshJwt = makeJwt('rtr@example.test', 'acc-rtr', Math.floor(Date.now() / 1000) + 7200);
    fs.writeFileSync(path.join(cliHomeDir, 'auth.json'), JSON.stringify({
      last_refresh: new Date(Date.now() + 86_400_000).toISOString(),
      tokens: { access_token: cliFreshJwt, refresh_token: 'rt-cli-live', id_token: cliFreshJwt, account_id: 'acc-rtr' }
    }));
    fs.unlinkSync(path.join(codexDir, 'auth.json'));
    whamTokensSeen = [];
    svc.setClaimedProfileIdsProvider(() => new Set([prof.id]));
    const claimedMetric = await svc.refreshProfileQuota(prof.id, vault, false);
    assert.ok(claimedMetric);
    assert.equal(claimedMetric.codex5h, '70%');
    assert.ok(whamTokensSeen.some((h) => h.includes(cliFreshJwt)), 'must use fresher CLI home access_token read-only');

    force401 = true;
    await svc.refreshProfileQuota(prof.id, vault, false);
    assert.notEqual(
      vault.listProfiles().find((p) => p.id === prof.id)?.authStatus,
      'revoked',
      'plain 401 while refresh skipped for CLI CLAIMED must never falsely mark profile revoked'
    );
  } finally {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = prevCodexHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('QuotaService preserves cached summary on transient empty daemon response and reuses unexpired access token in refreshInactiveProfile', async () => {
  const svc = new quota.QuotaService();
  const validSummary = {
    email: 'hero@example.test',
    tier: 'Pro Plan',
    planTier: 'PRO',
    groups: [{ displayName: 'Gemini', description: '', buckets: [{ bucketId: 'g', displayName: '5h', description: '', window: '5h', remainingFraction: 0.72 }] }],
    hasArgonGroup: false,
    fetchedAt: Date.now() - 20_000
  };
  svc.cachedSummary = validSummary;
  svc.fetchFromDaemon = async () => ({
    email: 'hero@example.test',
    tier: 'Pro Plan',
    planTier: 'PRO',
    groups: [],
    hasArgonGroup: false,
    fetchedAt: Date.now()
  });
  const res = await svc.getQuotaSummary(true);
  assert.equal(res?.groups?.length, 1, 'transient empty groups response must not poison cached quota summary');

  // Unexpired access token reuse in refreshInactiveProfile avoids redundant OAuth minting
  let mintCalls = 0;
  let savedQuota = null;
  svc.mintAccessTokenFromRefresh = async () => {
    mintCalls++;
    return { ok: true, access_token: 'minted-at', expires_in: 3600 };
  };
  svc.postCloudCodeJson = async (_at, ep) => {
    if (ep.includes('loadCodeAssist')) return { status: 200, data: { paidTier: { id: 'g1-pro-tier' } } };
    if (ep.includes('fetchAvailableModels')) return { status: 200, data: { models: { 'gemini-2.5-pro': { quotaInfo: { remainingFraction: 0.9 } } } } };
    return { status: 200, data: { groups: [] } };
  };
  svc.getAICodeJson = async () => ({ status: 200, data: {} });
  const fakeVault = {
    getProfileAccessToken: () => ({ accessToken: 'cached-valid-at', expiryMs: Date.now() + 600_000 }),
    getProfileRefreshToken: () => 'rt-unused',
    updateInactiveProfileToken: () => {},
    updateProfileAuthHealth: () => true,
    updateProfileCachedQuota: (_id, m) => { savedQuota = m; }
  };
  const metric = await svc.refreshInactiveProfile(
    {
      id: 'standby-1',
      name: 'Standby',
      email: 's@example.test',
      createdAt: 1,
      updatedAt: 1,
      cachedQuota: { plan: 'PRO', gemini: '10%', gemini7d: '10%', claudeGpt: '80%', argon: '80%', updatedAt: 1 }
    },
    fakeVault,
    true
  );
  assert.equal(mintCalls, 0, 'unexpired cached access_token must skip redundant OAuth token mint');
  assert.equal(metric?.gemini, '90%', 'un-resettable stale gemini7d without reset timestamp must not cap fresh gemini5h');
  assert.equal(metric?.argon, '--', 'retired Argon must be wiped to -- on refreshInactiveProfile');
  assert.equal(savedQuota?.gemini, '90%');
});

test('Cloud Code proto payloads omit metadata on models/quota, prioritize gemini-4-hydrogen, hydrateActiveDaemonInPlace runs zero-kill HasAuthToken, and Codex Hover Matrix surfaces reset credits on Active + Standby rows', async () => {
  const svc = new quota.QuotaService();
  const postedPayloads = [];
  let forceFirstModels401 = true;
  let mintCount = 0;
  svc.mintAccessTokenFromRefresh = async () => {
    mintCount++;
    return { ok: true, access_token: 'fresh-minted-token', expires_in: 3600 };
  };
  svc.postCloudCodeJson = async (at, ep, body) => {
    postedPayloads.push({ at, ep, body });
    if (ep.includes('loadCodeAssist')) {
      return { status: 200, data: { cloudaicompanionProject: 'proj-1' } };
    }
    if (forceFirstModels401) {
      forceFirstModels401 = false;
      return { status: 401, data: null };
    }
    if (ep.includes('fetchAvailableModels')) {
      return {
        status: 200,
        data: {
          models: {
            'tab_flash_lite_preview': { quotaInfo: { remainingFraction: 1 } },
            'gemini-4-hydrogen-sonar': { quotaInfo: { remainingFraction: 0.77, resetTime: new Date(Date.now() + 3600_000).toISOString() } },
            'gemini-3.8-flash-tiered': { quotaInfo: { remainingFraction: 0.11 } }
          }
        }
      };
    }
    return {
      status: 200,
      data: {
        groups: [
          {
            displayName: 'Claude and GPT models',
            buckets: [
              { window: '5h', remainingFraction: 0.64 },
              { window: 'weekly', remainingFraction: 0.82 }
            ]
          }
        ]
      }
    };
  };
  svc.getAICodeJson = async () => ({ status: 200, data: {} });

  const refreshed = await svc.refreshInactiveProfile(
    {
      id: 'pro-standby',
      name: 'Standby Pro',
      email: 'pro@charlier.dev',
      createdAt: 1,
      updatedAt: 1,
      cachedQuota: { plan: 'FREE', gemini: '--', claudeGpt: '--', argon: '100%', updatedAt: 1 }
    },
    {
      getProfileAccessToken: () => ({ accessToken: 'expired-cached-token', expiryMs: Date.now() + 500_000 }),
      getProfileRefreshToken: () => 'valid-rt',
      updateInactiveProfileToken: () => {},
      updateProfileAuthHealth: () => true,
      updateProfileCachedQuota: () => {}
    },
    true
  );
  const modelsReq = postedPayloads.find((p) => p.ep.includes('fetchAvailableModels'));
  const quotaReq = postedPayloads.find((p) => p.ep.includes('retrieveUserQuotaSummary'));
  assert.equal('metadata' in (modelsReq?.body || {}), false, 'fetchAvailableModels must NOT send metadata field');
  assert.equal('metadata' in (quotaReq?.body || {}), false, 'retrieveUserQuotaSummary must NOT send metadata field');
  assert.equal(mintCount, 1, '401 on cached token must remint and retry cleanly');
  assert.equal(refreshed?.plan, 'PRO', '3p-5h bucket presence must resolve PRO even when paidTier is omitted');
  assert.equal(refreshed?.gemini, '77%', 'must prioritize gemini-4-hydrogen-sonar over retiring 3.8-flash and tab_*');
  assert.equal(refreshed?.claudeGpt, '64%');
  assert.equal(refreshed?.argon, '--');

  // Zero-kill in-place HasAuthToken hydration: returns immediately after HasAuthToken 200 OK
  // without stalling behind slow outbound GetUserStatus, fans out HasAuthToken to sibling daemons,
  // skips antigravity.reconnect on default Ghost Cut, and runs sequence-guarded GetUserStatus in background.
  const waitTick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
  const rpcCalls = [];
  const timeline = [];
  const siblingRpcPaths = [];
  let reconnectCalled = 0;
  let userStatusDelayMs = 80;
  vscodeMock.commands.executeCommand = async (cmd) => {
    if (cmd === 'antigravity.reconnect') {
      reconnectCalled++;
      timeline.push('reconnect');
    }
  };
  svc.findActiveDaemon = () => ({ pid: 99999, httpPort: 41234, csrfToken: 'csrf' });
  svc.findAllLiveDaemons = () => [
    { pid: 99999, httpPort: 41234, csrfToken: 'csrf', mtime: 2 },
    { pid: 88888, httpPort: 41235, csrfToken: 'csrf-sib', mtime: 1 }
  ];
  svc.queryDaemonRpcWithMeta = async (d, rpcPath) => {
    if (d.httpPort === 41235) {
      siblingRpcPaths.push(rpcPath);
      return { status: 200, data: { hasToken: true } };
    }
    rpcCalls.push(rpcPath);
    if (rpcPath.endsWith('/HasAuthToken')) {
      timeline.push('HasAuthToken');
      return { status: 200, data: { hasToken: true } };
    }
    if (rpcPath.endsWith('/GetUserStatus')) {
      if (userStatusDelayMs > 0) await waitTick(userStatusDelayMs);
      timeline.push('GetUserStatus');
      return { status: 200, data: { userStatus: { email: 'hortense@charlier.dev' } } };
    }
    return { status: 0, data: null };
  };
  let hydratedCallback = 0;
  const ghostStartedAt = Date.now();
  const ghostStatus = await svc.hydrateActiveDaemonInPlace('hortense@charlier.dev', () => {
    hydratedCallback++;
  });
  const ghostElapsedMs = Date.now() - ghostStartedAt;
  assert.equal(ghostStatus, 'hydrated');
  assert.ok(
    ghostElapsedMs < 60,
    `Ghost Cut must return right after HasAuthToken without blocking on slow GetUserStatus (took ${ghostElapsedMs}ms)`
  );
  assert.equal(reconnectCalled, 0, 'default Ghost Cut must NOT call antigravity.reconnect');
  assert.deepEqual(
    siblingRpcPaths,
    [],
    'strict N-window isolation must NOT fan out HasAuthToken to sibling live daemons by default (siblings sync independently)'
  );
  await waitTick(110);
  assert.equal(hydratedCallback, 1, 'background GetUserStatus must invoke onHydrated once Google responds');
  assert.deepEqual(timeline, ['HasAuthToken', 'GetUserStatus']);

  userStatusDelayMs = 0;
  timeline.length = 0;
  rpcCalls.length = 0;
  hydratedCallback = 0;
  const hStatus = await svc.hydrateActiveDaemonInPlace(
    'hortense@charlier.dev',
    () => {
      hydratedCallback++;
    },
    { reconnect: true }
  );
  await waitTick(20);
  assert.equal(hStatus, 'hydrated');
  assert.equal(hydratedCallback, 1);
  assert.equal(reconnectCalled, 1);
  assert.equal(
    rpcCalls.some((p) => p.endsWith('/GetAuthStatus')),
    false,
    'hydrateActiveDaemonInPlace must NOT call blocking ~4s GetAuthStatus RPC'
  );
  assert.deepEqual(
    timeline,
    ['HasAuthToken', 'reconnect', 'GetUserStatus'],
    'antigravity.reconnect must fire immediately after HasAuthToken before waiting on GetUserStatus when requested'
  );

  // Pure Smart Ghost Cut tier-routing & auth-gate escape matrix
  assert.equal(values.resolveAntigravityReconnectNeeded('smart', 'PRO', 'PRO', 'ok'), false);
  assert.equal(values.resolveAntigravityReconnectNeeded('smart', 'PRO', 'ULTRA', 'ok'), false);
  assert.equal(values.resolveAntigravityReconnectNeeded('smart', 'FREE', 'FREE', 'ok'), false);
  assert.equal(values.resolveAntigravityReconnectNeeded('smart', null, 'PRO', 'ok'), false);
  assert.equal(values.resolveAntigravityReconnectNeeded('smart', 'PRO', undefined, 'ok'), false);
  assert.equal(values.resolveAntigravityReconnectNeeded('smart', 'FREE', 'PRO', 'ok'), true);
  assert.equal(values.resolveAntigravityReconnectNeeded('smart', 'ULTRA', 'FREE', 'ok'), true);
  assert.equal(values.resolveAntigravityReconnectNeeded('smart', 'PRO', 'PRO', 'unverified'), true);
  assert.equal(values.resolveAntigravityReconnectNeeded('smart', 'PRO', 'PRO', 'revoked', 'ok'), true);
  assert.equal(values.resolveAntigravityReconnectNeeded('smart', 'PRO', 'PRO', 'expired', 'ok'), true);
  assert.equal(values.resolveAntigravityReconnectNeeded('smart', 'PRO', 'PRO', 'ok', 'unverified'), true);
  assert.equal(values.resolveAntigravityReconnectNeeded('smart', 'PRO', 'PRO', 'ok', 'revoked'), true);
  assert.equal(values.resolveAntigravityReconnectNeeded('smart', 'PRO', 'PRO', 'ok', 'expired'), true);
  assert.equal(values.resolveAntigravityReconnectNeeded('smart', 'PRO', 'PRO', 'ok', 'ok', true), true);
  assert.equal(values.resolveAntigravityReconnectNeeded('ghost', 'FREE', 'ULTRA', 'ok', 'ok'), false);
  assert.equal(values.resolveAntigravityReconnectNeeded('ghost', 'FREE', 'ULTRA', 'unverified'), true);
  assert.equal(values.resolveAntigravityReconnectNeeded('ghost', 'PRO', 'PRO', 'ok', 'unverified'), true);
  assert.equal(values.resolveAntigravityReconnectNeeded('ghost', 'PRO', 'PRO', 'ok', 'revoked'), true);
  assert.equal(values.resolveAntigravityReconnectNeeded('ghost', 'PRO', 'PRO', 'ok', 'ok', true), true);
  assert.equal(values.resolveAntigravityReconnectNeeded('reconnect', 'PRO', 'PRO', 'ok'), true);

  // Extra dynamic upstream pool consistency between parseMetrics and Status Bar / Hover
  const extraParsed = svc.parseMetrics({
    planTier: 'PRO',
    groups: [
      { displayName: 'Gemini Models', buckets: [{ window: '5h', remainingFraction: 0.9 }] },
      { displayName: 'Claude and GPT models', buckets: [{ window: '5h', remainingFraction: 0.8 }] },
      { displayName: 'Experimental Pool', buckets: [{ window: 'weekly', remainingFraction: 0.55 }] }
    ]
  });
  assert.equal(extraParsed.carbon, '55%', 'parseMetrics must surface unexpected extra paid pools consistently');

  // gRPC-Web HTTP 200 error (grpcStatus !== '0' / data: null) must NOT fire reconnect or pass HasAuthToken
  let errReconnectCalled = 0;
  let errUserStatusCalled = 0;
  vscodeMock.commands.executeCommand = async (cmd) => {
    if (cmd === 'antigravity.reconnect') errReconnectCalled++;
  };
  svc.queryDaemonRpcWithMeta = async (_d, rpcPath) => {
    if (rpcPath.endsWith('/HasAuthToken')) return { status: 200, data: null, grpcStatus: '12' };
    if (rpcPath.endsWith('/GetUserStatus')) {
      errUserStatusCalled++;
      return { status: 200, data: { userStatus: { email: 'hortense@charlier.dev' } } };
    }
    return { status: 0, data: null };
  };
  const errHStatus = await svc.hydrateActiveDaemonInPlace('hortense@charlier.dev');
  assert.equal(errHStatus, 'needs-respawn', 'gRPC-Web UNIMPLEMENTED (status 200, grpcStatus 12, data null) must immediately fall back to needs-respawn');
  assert.equal(errReconnectCalled, 0, 'failed HasAuthToken must not fire antigravity.reconnect');
  assert.equal(errUserStatusCalled, 0, 'failed HasAuthToken must not burn time polling GetUserStatus');

  // Slow/timed-out GetUserStatus after a 200 OK HasAuthToken must stay zero-kill ('hydrated')
  // instead of unnecessarily respawning agy and burning the 3-restarts-in-10m crash budget.
  let timeoutReconnectCalled = 0;
  let timeoutHydratedCb = 0;
  let timeoutUserStatusCalls = 0;
  vscodeMock.commands.executeCommand = async (cmd) => {
    if (cmd === 'antigravity.reconnect') timeoutReconnectCalled++;
  };
  svc.queryDaemonRpcWithMeta = async (_d, rpcPath) => {
    if (rpcPath.endsWith('/HasAuthToken')) return { status: 200, data: { hasToken: true } };
    if (rpcPath.endsWith('/GetUserStatus')) {
      timeoutUserStatusCalls++;
      return { status: 0, data: null };
    }
    return { status: 0, data: null };
  };
  const timeoutHStatus = await svc.hydrateActiveDaemonInPlace(
    'hortense@charlier.dev',
    () => {
      timeoutHydratedCb++;
    },
    { reconnect: false }
  );
  assert.equal(timeoutHStatus, 'hydrated', 'timed-out GetUserStatus without explicit email mismatch must stay zero-kill hydrated');
  await waitTick(320);
  assert.equal(timeoutReconnectCalled, 0);
  assert.equal(timeoutHydratedCb, 1);
  assert.ok(timeoutUserStatusCalls >= 1);

  // Explicit wrong-email mismatch on background GetUserStatus must fire onMismatch fallback (never onHydrated)
  let mismatchHydratedCb = 0;
  let mismatchFallbackCb = 0;
  svc.queryDaemonRpcWithMeta = async (_d, rpcPath) => {
    if (rpcPath.endsWith('/HasAuthToken')) return { status: 200, data: { hasToken: true } };
    if (rpcPath.endsWith('/GetUserStatus')) {
      return { status: 200, data: { userStatus: { email: 'stale-old@charlier.dev' } } };
    }
    return { status: 0, data: null };
  };
  const mismatchHStatus = await svc.hydrateActiveDaemonInPlace(
    'hortense@charlier.dev',
    () => {
      mismatchHydratedCb++;
    },
    {
      onMismatch: () => {
        mismatchFallbackCb++;
      }
    }
  );
  assert.equal(mismatchHStatus, 'hydrated');
  await waitTick(320);
  assert.equal(mismatchFallbackCb, 1, 'explicit wrong-account GetUserStatus must trigger onMismatch fallback');
  assert.equal(mismatchHydratedCb, 0);

  // Sequence guard: a rapid second switch must cancel a stale in-flight mismatch from the first switch
  let staleMismatchCb = 0;
  let newerHydratedCb = 0;
  let seqCall = 0;
  svc.queryDaemonRpcWithMeta = async (_d, rpcPath) => {
    if (rpcPath.endsWith('/HasAuthToken')) return { status: 200, data: { hasToken: true } };
    if (rpcPath.endsWith('/GetUserStatus')) {
      const idx = ++seqCall;
      if (idx === 1) {
        await waitTick(100);
        return { status: 200, data: { userStatus: { email: 'stale-old@charlier.dev' } } };
      }
      return { status: 200, data: { userStatus: { email: 'renine@charlier.dev' } } };
    }
    return { status: 0, data: null };
  };
  await svc.hydrateActiveDaemonInPlace('hortense@charlier.dev', () => {}, {
    onMismatch: () => {
      staleMismatchCb++;
    }
  });
  await svc.hydrateActiveDaemonInPlace('renine@charlier.dev', () => {
    newerHydratedCb++;
  });
  await waitTick(150);
  assert.equal(staleMismatchCb, 0, 'superseded switch must never fire stale onMismatch');
  assert.equal(newerHydratedCb, 1, 'latest switch must complete background verification cleanly');

  // Transient mismatch on attempt 1 that settles to target email on attempt 2 must invoke onHydrated
  let settleAttempt = 0;
  let settleHydratedCb = 0;
  let settleMismatchCb = 0;
  svc.queryDaemonRpcWithMeta = async (_d, rpcPath) => {
    if (rpcPath.endsWith('/HasAuthToken')) return { status: 200, data: { hasToken: true } };
    if (rpcPath.endsWith('/GetUserStatus')) {
      settleAttempt++;
      return {
        status: 200,
        data: { userStatus: { email: settleAttempt === 1 ? 'stale-old@charlier.dev' : 'hortense@charlier.dev' } }
      };
    }
    return { status: 0, data: null };
  };
  const settleHStatus = await svc.hydrateActiveDaemonInPlace(
    'hortense@charlier.dev',
    () => {
      settleHydratedCb++;
    },
    {
      onMismatch: () => {
        settleMismatchCb++;
      }
    }
  );
  assert.equal(settleHStatus, 'hydrated');
  await waitTick(320);
  assert.equal(settleAttempt, 2);
  assert.equal(settleHydratedCb, 1);
  assert.equal(settleMismatchCb, 0);

  // Offline / timeout across all Cloud Code endpoints must preserve existing PRO cachedQuota and authStatus
  const offlineSvc = new quota.QuotaService();
  offlineSvc.mintAccessTokenFromRefresh = async () => ({ ok: false, revoked: false });
  offlineSvc.postCloudCodeJson = async () => ({ status: 0, data: null });
  offlineSvc.getAICodeJson = async () => ({ status: 0, data: null });
  let offlineSavedQuota = null;
  let offlineSavedHealth = null;
  const preservedPro = {
    plan: 'PRO',
    gemini: '82%',
    claudeGpt: '74%',
    argon: '--',
    updatedAt: 1000
  };
  const offlineResult = await offlineSvc.refreshInactiveProfile(
    {
      id: 'offline-pro',
      name: 'Offline Pro',
      email: 'offline@charlier.dev',
      createdAt: 1,
      updatedAt: 1,
      authStatus: 'expired',
      cachedQuota: preservedPro
    },
    {
      getProfileAccessToken: () => ({ accessToken: 'cached-valid-token', expiryMs: Date.now() + 600_000 }),
      getProfileRefreshToken: () => 'rt-offline',
      updateInactiveProfileToken: () => {},
      updateProfileAuthHealth: (_id, h) => { offlineSavedHealth = h; return true; },
      updateProfileCachedQuota: (_id, q) => { offlineSavedQuota = q; }
    },
    true
  );
  assert.equal(offlineResult?.plan, 'PRO', 'all-endpoint offline failure must keep cached PRO plan');
  assert.equal(offlineResult?.claudeGpt, '74%', 'all-endpoint offline failure must not wipe cached claudeGpt to --');
  assert.equal(offlineSavedQuota, null, 'all-endpoint offline failure must not overwrite disk cachedQuota');
  assert.equal(offlineSavedHealth, null, 'all-endpoint offline failure must not falsely stamp authStatus ok');

  // Codex Hover Matrix: reset credits inline badge on BOTH Active and Standby rows (when > 0)
  const codexSvc = new codex.CodexQuotaService();
  const codexHover = codexSvc.buildCodexHoverTooltip(
    [
      {
        id: 'c-active',
        name: 'Hortense',
        email: 'hortense@charlier.dev',
        cachedQuota: { plan: 'PLUS', gemini: '80%', claudeGpt: '90%', argon: '--', codex5h: '80%', codex7d: '90%', codexResetCredits: 2, updatedAt: Date.now() },
        updatedAt: Date.now()
      },
      {
        id: 'c-standby',
        name: 'Renine',
        email: 'renine@charlier.dev',
        cachedQuota: { plan: 'PLUS', gemini: '70%', claudeGpt: '85%', argon: '--', codex5h: '70%', codex7d: '85%', codexResetCredits: 3, updatedAt: Date.now() },
        updatedAt: Date.now() - 1000
      },
      {
        id: 'c-zero',
        name: 'Victoire',
        email: 'victoire@charlier.dev',
        cachedQuota: { plan: 'PLUS', gemini: '95%', claudeGpt: '95%', argon: '--', codex5h: '95%', codex7d: '95%', codexResetCredits: 0, updatedAt: Date.now() },
        updatedAt: Date.now() - 2000
      }
    ],
    'c-active',
    null,
    { email: 'hortense@charlier.dev' }
  );
  assert.match(codexHover.value, /\*\*Hortense\*\*[\s\S]*?\$\(zap\)&nbsp;2/, 'Active row in Hover Matrix must include $(zap) 2 badge');
  assert.match(codexHover.value, /\[Renine\][\s\S]*?\$\(zap\)&nbsp;3/, 'Standby row in Hover Matrix must include $(zap) 3 badge');
  assert.doesNotMatch(codexHover.value, /\[Victoire\][^\n]*\$\(zap\)/, 'Zero reset credits must not render noisy badge');

  // applyLiveRateLimitsPush clears stale balance when hasCredits becomes false & flags reset jump
  codexSvc.cachedMetric = {
    plan: 'PLUS',
    gemini: '10%',
    claudeGpt: '80%',
    argon: '--',
    codex5h: '10%',
    codex7d: '80%',
    codexResetCredits: 2,
    codexCreditsBalance: '$14.00',
    updatedAt: Date.now()
  };
  const fakeCodexVault = {
    readDecodedActiveAuth: () => ({ email: 'hortense@charlier.dev', accountId: 'acc-h', authMode: 'chatgpt', planTier: 'PLUS' }),
    findMatchingProfile: () => null,
    updateProfileCachedQuota: () => {},
    updateProfileAuthHealth: () => {}
  };
  const pushed = codexSvc.applyLiveRateLimitsPush(fakeCodexVault, {
    primary: { usedPercent: 0, resetsAt: Math.floor(Date.now() / 1000) + 18000 },
    secondary: { usedPercent: 20, resetsAt: Math.floor(Date.now() / 1000) + 86400 },
    credits: { hasCredits: false, balance: null }
  });
  assert.equal(pushed?.codex5h, '100%');
  assert.equal(pushed?.codexCreditsBalance, undefined, 'hasCredits:false must clear stale codexCreditsBalance');
  assert.equal(codexSvc.getLastFetchTime(), 0, 'mid-session 5h jump from 10% -> 100% with credits > 0 must arm immediate wham/usage sync');

  // Codex hotSwapCodexAppServer: immediate visual remount pulse (< 80ms even when initialize takes 140ms)
  // and FIFO buffering of rootProc.stdin writes until replacement app-server completes initialize
  const { PassThrough, Writable } = nodeRequire('stream');
  const parserWrites = [];
  const parserMock = new Writable({
    write(chunk, _enc, cb) {
      for (const line of chunk.toString('utf8').split('\n')) {
        if (line.trim()) parserWrites.push({ at: Date.now(), line });
      }
      cb();
    }
  });
  const mockServerScript = [
    "setTimeout(() => process.exit(0), 4000).unref();",
    "let buf='';",
    "process.stdin.on('data', d => {",
    "  buf += d.toString('utf8');",
    "  const lines = buf.split('\\n'); buf = lines.pop() ?? '';",
    "  for (const l of lines) {",
    "    if (!l.trim()) continue;",
    "    const msg = JSON.parse(l);",
    "    if (msg.method === 'initialize') {",
    "      setTimeout(() => process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + '\\n'), 180);",
    "    } else if (msg.method === 'thread/loaded/list') {",
    "      process.stdout.write(JSON.stringify({ id: msg.id, result: { data: [], nextCursor: null } }) + '\\n');",
    "    } else if (msg.method === 'account/read') {",
    "      process.stdout.write(JSON.stringify({ id: msg.id, result: { account: { email: 'buffered@charlier.dev' } } }) + '\\n');",
    "    }",
    "  }",
    "});"
  ].join('');
  const oldStdout = new PassThrough();
  oldStdout._readableState = { pipes: parserMock };
  const fakeRootProc = {
    pid: -1,
    spawnfile: process.execPath,
    spawnargs: [process.execPath, '-e', mockServerScript],
    stdout: oldStdout,
    stdin: new PassThrough(),
    stderr: new PassThrough(),
    removeAllListeners() {},
    kill() { return true; }
  };
  const swapSvc = new codex.CodexQuotaService();
  swapSvc.graftedRootProc = fakeRootProc;
  swapSvc.graftedCurrentChild = fakeRootProc;
  swapSvc.graftedParser = parserMock;
  swapSvc.ensureGraftedHandles = () => true;

  try {
    // 1. Default zero-remount Codex Ghost Cut: emits ONE non-null account/updated immediately
    //    (zero authMode: null and zero account/login/completed) so openai.chatgpt stays inside
    //    the currently open chat while buffered stdin requests flush FIFO to the replacement child.
    const swapStart = Date.now();
    const swapPromise = swapSvc.hotSwapCodexAppServer('chatgpt');
    await new Promise((r) => setTimeout(r, 45));
    const preInitMsgs = parserWrites.map((w) => JSON.parse(w.line));
    const preInitMethods = preInitMsgs.map((m) => m.method);
    assert.ok(
      preInitMsgs.some((m) => m.method === 'account/updated' && m.params?.authMode === 'chatgpt'),
      `Ghost Cut must emit non-null account/updated immediately before initialize completes (got: ${preInitMethods.join(',')})`
    );
    assert.ok(
      !preInitMsgs.some((m) => m.method === 'account/updated' && m.params?.authMode === null),
      'Default zero-remount Ghost Cut must NOT emit authMode: null (which triggers useUpdateAuthNonce and boots user to Chats list)'
    );
    assert.ok(
      !preInitMethods.includes('account/login/completed'),
      'Default zero-remount Ghost Cut must NOT emit account/login/completed'
    );
    let bufferedWriteAcked = false;
    fakeRootProc.stdin.write(
      JSON.stringify({ id: 'buf-req-1', method: 'account/read', params: { refreshToken: false } }) + '\n',
      (err) => {
        if (!err) bufferedWriteAcked = true;
      }
    );
    const swapRes = await swapPromise;
    assert.equal(swapRes, 'swapped');
    assert.ok(Date.now() - swapStart >= 130, 'mock initialize must have actually completed');
    // Wait briefly for buffered account/read echo to arrive on parserMock
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(bufferedWriteAcked, true, 'buffered stdin write callback must settle after flush');
    assert.ok(
      parserWrites.some((w) => w.line.includes('"buf-req-1"') && w.line.includes('buffered@charlier.dev')),
      'buffered JSON-RPC request written during respawn must flush FIFO to replacement app-server'
    );

    // 2. Explicit remountUi: true (Paid <-> Free, ChatGPT <-> API Key, RE-AUTH, or /login escape):
    //    must emit the full 3-stage prime -> null -> account/login/completed + target pulse
    //    concurrently BEFORE the 180ms mock initialize completes!
    parserWrites.length = 0;
    const remountPromise = swapSvc.hotSwapCodexAppServer('chatgpt', { remountUi: true });
    assert.equal(await remountPromise, 'swapped');
    const remountDoneAt = Date.now();
    const remountEntries = parserWrites.map((w) => ({ at: w.at, msg: JSON.parse(w.line) }));
    const remountMethods = remountEntries.map((e) => e.msg.method);
    const nullIdx = remountEntries.findIndex(
      (e) => e.msg.method === 'account/updated' && e.msg.params?.authMode === null
    );
    const loginCompletedIdx = remountEntries.findIndex(
      (e) => e.msg.method === 'account/login/completed' && e.msg.params?.success === true
    );
    const finalUpdatedIdx = remountEntries.findIndex(
      (e, idx) =>
        idx > loginCompletedIdx &&
        e.msg.method === 'account/updated' &&
        e.msg.params?.authMode === 'chatgpt'
    );
    assert.ok(
      nullIdx >= 0 && loginCompletedIdx > nullIdx && finalUpdatedIdx > loginCompletedIdx,
      `remountUi: true must emit full prime -> null -> account/login/completed -> target pulse in order (got: ${remountMethods.join(',')})`
    );
    assert.ok(
      remountDoneAt - remountEntries[loginCompletedIdx].at >= 40,
      `remountUi: true pulse must finish concurrently before 180ms initialize completes (delta=${remountDoneAt - remountEntries[loginCompletedIdx].at}ms)`
    );
  } finally {
    try {
      fakeRootProc.kill('SIGKILL');
    } catch {}
    try {
      swapSvc.graftedCurrentChild?.kill?.('SIGKILL');
    } catch {}
  }

  // Regression guard: synchronous spawn failure inside hotSwapCodexAppServer must restore rootProc.stdin
  // and settle buffered callbacks with error instead of leaving rootProc.stdin wedged on bufferedStdin
  const brokenOrigStdin = new PassThrough();
  const brokenRootProc = {
    pid: -1,
    spawnfile: nodeRequire('path').join(nodeRequire('os').tmpdir(), 'charlier-nonexistent-codex-binary-xyz-99999'),
    spawnargs: ['nonexistent'],
    stdout: new PassThrough(),
    stdin: brokenOrigStdin,
    stderr: new PassThrough(),
    removeAllListeners() {},
    kill() { return true; }
  };
  const brokenSwapSvc = new codex.CodexQuotaService();
  brokenSwapSvc.graftedRootProc = brokenRootProc;
  brokenSwapSvc.graftedCurrentChild = brokenRootProc;
  brokenSwapSvc.graftedParser = parserMock;
  brokenSwapSvc.ensureGraftedHandles = () => true;
  const brokenRes = await brokenSwapSvc.hotSwapCodexAppServer('chatgpt');
  assert.equal(brokenRes, 'failed');
  assert.equal(brokenRootProc.stdin, brokenOrigStdin, 'failed hotSwapCodexAppServer must restore previous rootProc.stdin cleanly');
});

test('healExpiredAntigravityMetric, inactive >6h weekly horizon classification, force_refresh=true daemon RPC, and Hover Claude 5h/7d parity', async () => {
  const pastIso = new Date(Date.now() - 600_000).toISOString();
  const future3h = new Date(Date.now() + 3 * 3600_000).toISOString();
  const future6d = new Date(Date.now() + 6 * 86400_000).toISOString();

  // 1. healExpiredAntigravityMetric promotes expired 5h & claude5h, strips bogus >6h gemini5hReset, and recomputes summary min
  const healed = quota.healExpiredAntigravityMetric({
    plan: 'PRO',
    gemini: '32%',
    claudeGpt: '0%',
    argon: '--',
    gemini5h: '32%',
    gemini5hReset: pastIso,
    gemini7d: '73%',
    gemini7dReset: future6d,
    claude5h: '0%',
    claude5hReset: pastIso,
    claude7d: '34%',
    claude7dReset: future6d,
    updatedAt: Date.now() - 1000
  });
  assert.equal(healed.gemini5h, '100%');
  assert.equal(healed.gemini5hReset, undefined);
  assert.equal(healed.gemini7d, '73%');
  assert.equal(healed.gemini, '73%', 'summary gemini recomputes to min(100%, 73%)');
  assert.equal(healed.claude5h, '100%');
  assert.equal(healed.claudeGpt, '34%', 'summary claudeGpt recomputes to min(100%, 34%)');

  // Legacy corrupted snapshot where a 7d reset timestamp leaked into gemini5hReset gets sanitized
  const sanitized = quota.healExpiredAntigravityMetric({
    plan: 'FREE',
    gemini: '100%',
    claudeGpt: '--',
    argon: '--',
    gemini5h: '100%',
    gemini5hReset: future6d,
    gemini7d: '100%',
    updatedAt: Date.now()
  });
  assert.equal(sanitized.gemini5hReset, undefined, '7-day timestamp must never remain on gemini5hReset');
  assert.equal(sanitized.gemini7dReset, future6d, '7-day timestamp migrates cleanly to gemini7dReset');

  // 2. refreshInactiveProfile classifies fetchAvailableModels resetTime > 6h as gemini7d (NEVER overwriting gemini5h or stamping 6d onto 5h)
  const svc = new quota.QuotaService();
  svc.postCloudCodeJson = async (_at, ep) => {
    if (ep.includes('loadCodeAssist')) return { status: 200, data: { paidTier: { id: 'g1-pro-tier' } } };
    if (ep.includes('fetchAvailableModels')) {
      return {
        status: 200,
        data: {
          models: {
            'gemini-4-hydrogen-sonar': {
              quotaInfo: { remainingFraction: 0.72, resetTime: future6d }
            }
          }
        }
      };
    }
    return { status: 200, data: { groups: [] } };
  };
  svc.getAICodeJson = async () => ({ status: 200, data: {} });
  const fakeVault = {
    getProfileAccessToken: () => ({ accessToken: 'valid-at', expiryMs: Date.now() + 600_000 }),
    getProfileRefreshToken: () => 'rt',
    updateInactiveProfileToken: () => {},
    updateProfileAuthHealth: () => true,
    updateProfileCachedQuota: () => {}
  };
  const weeklyTightMetric = await svc.refreshInactiveProfile(
    {
      id: 'weekly-tight',
      name: 'WeeklyTight',
      email: 'wt@charlier.dev',
      createdAt: 1,
      updatedAt: 1,
      cachedQuota: {
        plan: 'PRO',
        gemini: '73%',
        claudeGpt: '34%',
        argon: '--',
        gemini5h: '90%',
        gemini5hReset: future3h,
        gemini7d: '73%',
        gemini7dReset: future6d,
        updatedAt: Date.now() - 60_000
      }
    },
    fakeVault,
    true
  );
  assert.equal(weeklyTightMetric?.gemini7d, '72%', '>6h resetTime must update gemini7d');
  assert.equal(weeklyTightMetric?.gemini7dReset, future6d);
  assert.equal(weeklyTightMetric?.gemini5h, '90%', '>6h weekly bucket must NOT clobber higher valid gemini5h');
  assert.equal(weeklyTightMetric?.gemini5hReset, future3h, '5h reset timestamp must remain intact');
  assert.equal(weeklyTightMetric?.gemini, '72%', 'summary gemini reflects tighter 72% weekly limit');

  // 3. fetchFromDaemon always passes force_refresh: true to RetrieveUserQuotaSummary so agy never returns stale internal cache
  const daemonSvc = new quota.QuotaService();
  let capturedPayload = null;
  daemonSvc.findActiveDaemon = () => ({ pid: 123, httpPort: 9999, csrfToken: 'tok' });
  daemonSvc.queryDaemonRpcWithMeta = async (_d, pathStr, payload) => {
    if (pathStr.includes('RetrieveUserQuotaSummary')) {
      capturedPayload = payload;
      return {
        status: 200,
        data: {
          response: {
            groups: [
              { displayName: 'Gemini Models', buckets: [{ window: '5h', remainingFraction: 0.9 }, { window: 'weekly', remainingFraction: 0.72 }] }
            ]
          }
        }
      };
    }
    return { status: 200, data: { userStatus: { email: 'live@charlier.dev', userTier: { id: 'g1-pro-tier' } } } };
  };
  await daemonSvc.getQuotaSummary(false);
  assert.deepEqual(capturedPayload, { force_refresh: true }, 'RetrieveUserQuotaSummary must pass force_refresh: true on cache miss');

  // 4. Hover tooltip shows both 5h and 7d on Claude & GPT in both live (even when 5h === 100%) and cached fallback modes
  const hoverSvc = new quota.QuotaService();
  const liveHover = hoverSvc.buildAccountsHoverTooltip(
    [{ id: 'p1', name: 'Pro', email: 'p@charlier.dev', updatedAt: Date.now() }],
    'p1',
    'p@charlier.dev',
    {
      email: 'p@charlier.dev',
      planTier: 'PRO',
      tier: 'Pro Plan',
      fetchedAt: Date.now(),
      groups: [
        { displayName: 'Gemini Models', buckets: [{ window: '5h', remainingFraction: 0.9, resetTime: future3h }, { window: 'weekly', remainingFraction: 0.72, resetTime: future6d }] },
        { displayName: 'Claude and GPT models', buckets: [{ window: '5h', remainingFraction: 1, resetTime: future3h }, { window: 'weekly', remainingFraction: 0.34, resetTime: future6d }] }
      ]
    }
  );
  assert.ok(liveHover.value.includes('5h:') && liveHover.value.includes('100%') && liveHover.value.includes('34%'), 'live Claude row must show both 5h and 7d even when 5h is 100%');

  const cachedHover = hoverSvc.buildAccountsHoverTooltip(
    [{
      id: 'p1',
      name: 'Pro',
      email: 'p@charlier.dev',
      updatedAt: Date.now(),
      cachedQuota: {
        plan: 'PRO',
        gemini: '72%',
        claudeGpt: '0%',
        argon: '--',
        gemini5h: '90%',
        gemini5hReset: future3h,
        gemini7d: '72%',
        gemini7dReset: future6d,
        claude5h: '0%',
        claude5hReset: future3h,
        claude7d: '34%',
        claude7dReset: future6d,
        updatedAt: Date.now()
      }
    }],
    'p1',
    'p@charlier.dev',
    null
  );
  assert.ok(cachedHover.value.includes('5h:') && cachedHover.value.includes('0%') && cachedHover.value.includes('34%'), 'cached Claude row must render both 5h and 7d with accurate 5h reset');

  // 5. healExpiredCodexMetric suppresses bogus future countdowns on 100% Codex bars
  const fullCodex = codex.healExpiredCodexMetric({
    plan: 'FREE',
    gemini: '100%',
    claudeGpt: '--',
    argon: '--',
    codex5h: '100%',
    codex5hResetAtMs: Date.now() + 25 * 86400_000,
    updatedAt: Date.now()
  });
  assert.equal(fullCodex.codex5hReset, undefined, '100% Codex pool must not display a countdown string');
});

test('hotSwapCodexAppServer replays thread/loaded/list via thread/resume (with lock retry, noise filter, dynamic init, and passive/queued fallback)', async () => {
  const { spawn } = nodeRequire('child_process');
  const { PassThrough, Writable } = nodeRequire('stream');

  // 1. Live outgoing child answers paginated thread/loaded/list; replacement child requires
  //    thread/resume before turn/start and thread/goal/set continuation, and simulates one
  //    transient thread-writer-lock error on the goal thread.
  const oldServerScript = [
    "setTimeout(() => process.exit(0), 6000).unref();",
    "let buf='';",
    "process.stdin.on('data', d => {",
    "  buf += d.toString('utf8');",
    "  const lines = buf.split('\\n'); buf = lines.pop() ?? '';",
    "  for (const l of lines) {",
    "    if (!l.trim()) continue;",
    "    const msg = JSON.parse(l);",
    "    if (msg.method === 'thread/loaded/list') {",
    "      const cursor = msg.params && msg.params.cursor;",
    "      if (!cursor) {",
    "        process.stdout.write(JSON.stringify({ id: msg.id, result: { data: ['thread-chat-1'], nextCursor: 'page-2' } }) + '\\n');",
    "      } else {",
    "        process.stdout.write(JSON.stringify({ id: msg.id, result: { data: ['thread-goal-1'], nextCursor: null } }) + '\\n');",
    "      }",
    "    }",
    "  }",
    "});"
  ].join('');

  const newServerScript = [
    "setTimeout(() => process.exit(0), 6000).unref();",
    "let buf='';",
    "const loaded = new Set();",
    "let goalAttempts = 0;",
    "let initVersion = null;",
    "process.stdin.on('data', d => {",
    "  buf += d.toString('utf8');",
    "  const lines = buf.split('\\n'); buf = lines.pop() ?? '';",
    "  for (const l of lines) {",
    "    if (!l.trim()) continue;",
    "    const msg = JSON.parse(l);",
    "    if (msg.method === 'initialize') {",
    "      initVersion = msg.params?.clientInfo?.version || null;",
    "      process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: 'mock' } }) + '\\n');",
    "      process.stdout.write(JSON.stringify({ method: 'remoteControl/status/changed', params: { status: 'disabled', initVersion } }) + '\\n');",
    "    } else if (msg.method === 'thread/resume') {",
    "      const tid = msg.params?.threadId;",
    "      if (tid === 'thread-goal-1' && goalAttempts === 0) {",
    "        goalAttempts++;",
    "        process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32600, message: 'failed to acquire thread writer lock: thread thread-goal-1 already has an active writer' } }) + '\\n');",
    "        continue;",
    "      }",
    "      loaded.add(tid);",
    "      process.stdout.write(JSON.stringify({ method: 'thread/status/changed', params: { threadId: tid, status: { type: 'idle' } } }) + '\\n');",
    "      process.stdout.write(JSON.stringify({ method: 'thread/goal/updated', params: { threadId: tid, goal: { status: 'paused' } } }) + '\\n');",
    "      process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: tid }, excludeTurns: msg.params?.excludeTurns === true } }) + '\\n');",
    "    } else if (msg.method === 'turn/start') {",
    "      const tid = msg.params?.threadId;",
    "      if (!loaded.has(tid)) {",
    "        process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32600, message: 'thread not found: ' + tid } }) + '\\n');",
    "      } else {",
    "        process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true, threadId: tid, initVersion } }) + '\\n');",
    "      }",
    "    } else if (msg.method === 'thread/goal/set') {",
    "      const tid = msg.params?.threadId;",
    "      process.stdout.write(JSON.stringify({ id: msg.id, result: { goal: { threadId: tid, status: msg.params?.status } } }) + '\\n');",
    "      if (msg.params?.status === 'active' && loaded.has(tid)) {",
    "        process.stdout.write(JSON.stringify({ method: 'turn/started', params: { threadId: tid, turn: { id: 'goal-turn-1' } } }) + '\\n');",
    "      }",
    "    }",
    "  }",
    "});"
  ].join('');

  const oldChild = spawn(process.execPath, ['-e', oldServerScript], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  });
  const parserLines = [];
  const parser = new Writable({
    write(chunk, _enc, cb) {
      for (const l of chunk.toString('utf8').split('\n')) {
        if (l.trim()) parserLines.push(l.trim());
      }
      cb();
    }
  });
  oldChild.stdout.pipe(parser, { end: false });
  // Override spawnargs so hotSwapCodexAppServer respawns newServerScript cleanly
  Object.defineProperty(oldChild, 'spawnargs', {
    value: [process.execPath, '-e', newServerScript],
    configurable: true
  });

  const svc = new codex.CodexQuotaService();
  svc.graftedRootProc = oldChild;
  svc.graftedCurrentChild = oldChild;
  svc.graftedParser = parser;
  svc.ensureGraftedHandles = () => true;
  svc.attachStdoutObserver(oldChild);

  // Feed an initialize request through wrapped stdin to test dynamic initialize capture
  oldChild.stdin.write(
    JSON.stringify({
      id: 'ext-init-1',
      method: 'initialize',
      params: {
        clientInfo: { name: 'codex_vscode', title: 'Codex Extension', version: '26.1199.99999' },
        capabilities: { experimentalApi: true }
      }
    }) + '\n'
  );

  try {
    const swapPromise = svc.hotSwapCodexAppServer('chatgpt');
    // Queue a regular chat follow-up AND a Resume Goal RPC during the swap window
    oldChild.stdin.write(
      JSON.stringify({ id: 'chat-turn-1', method: 'turn/start', params: { threadId: 'thread-chat-1', input: [] } }) + '\n'
    );
    oldChild.stdin.write(
      JSON.stringify({ id: 'goal-resume-1', method: 'thread/goal/set', params: { threadId: 'thread-goal-1', origin: 'user', status: 'active' } }) + '\n'
    );

    const swapRes = await swapPromise;
    assert.equal(swapRes, 'swapped');
    await new Promise((r) => setTimeout(r, 120));

    assert.ok(
      parserLines.some((l) => l.includes('"chat-turn-1"') && l.includes('"ok":true') && l.includes('26.1199.99999')),
      `turn/start on regular chat must succeed after replay with captured initialize version (got: ${parserLines.join(' | ')})`
    );
    assert.ok(
      !parserLines.some((l) => l.includes('thread not found')),
      'must never return thread not found for previously loaded chat thread'
    );
    assert.ok(
      parserLines.some((l) => l.includes('"method":"turn/started"') && l.includes('thread-goal-1')),
      'Resume Goal (thread/goal/set active) must trigger turn/started after writer-lock retry + replay'
    );
    assert.ok(
      parserLines.some((l) => l.includes('"method":"remoteControl/status/changed"')),
      'genuine non-thread server notifications emitted during replay must still reach parser'
    );
    assert.equal(
      parserLines.some((l) => l.includes('charlier-resume-') || l.includes('"method":"thread/goal/updated"')),
      false,
      'synthetic charlier-resume responses and pre-pipe thread replay noise must not leak into parser'
    );

    // 2. Fallback path: unreachable old child (pid=-1) falls back to passive observedThreadIds
    //    (excluding closed threads) + threads referenced in queuedWrites, and authMode=null skips replay.
    const parser2Lines = [];
    const parser2 = new Writable({
      write(chunk, _enc, cb) {
        for (const l of chunk.toString('utf8').split('\n')) {
          if (l.trim()) parser2Lines.push(l.trim());
        }
        cb();
      }
    });
    const fakeDeadProc = {
      pid: -1,
      spawnfile: process.execPath,
      spawnargs: [process.execPath, '-e', newServerScript],
      stdout: new PassThrough(),
      stdin: new PassThrough(),
      stderr: new PassThrough(),
      removeAllListeners() {},
      kill() { return true; }
    };
    const svc2 = new codex.CodexQuotaService();
    svc2.graftedRootProc = fakeDeadProc;
    svc2.graftedCurrentChild = fakeDeadProc;
    svc2.graftedParser = parser2;
    svc2.ensureGraftedHandles = () => true;
    svc2.attachStdoutObserver(fakeDeadProc);
    fakeDeadProc.stdout.write(JSON.stringify({ method: 'thread/started', params: { thread: { id: 'thread-passive-1' } } }) + '\n');
    fakeDeadProc.stdout.write(JSON.stringify({ method: 'thread/started', params: { thread: { id: 'thread-closed-1' } } }) + '\n');
    fakeDeadProc.stdout.write(JSON.stringify({ method: 'thread/closed', params: { threadId: 'thread-closed-1' } }) + '\n');
    await new Promise((r) => setTimeout(r, 20));

    const swap2 = svc2.hotSwapCodexAppServer('chatgpt');
    fakeDeadProc.stdin.write(
      JSON.stringify({ id: 'queued-only-1', method: 'turn/start', params: { threadId: 'thread-queued-1', input: [] } }) + '\n'
    );
    fakeDeadProc.stdin.write(
      JSON.stringify({ id: 'passive-1', method: 'turn/start', params: { threadId: 'thread-passive-1', input: [] } }) + '\n'
    );
    assert.equal(await swap2, 'swapped');
    await new Promise((r) => setTimeout(r, 120));
    assert.ok(
      parser2Lines.some((l) => l.includes('"passive-1"') && l.includes('"ok":true')),
      'passive observedThreadIds fallback must replay surviving threads when old child is unreachable'
    );
    assert.ok(
      parser2Lines.some((l) => l.includes('"queued-only-1"') && l.includes('"ok":true')),
      'queuedWrites threadId discovery must resume threads targeted mid-swap'
    );
    assert.equal(
      svc2.observedThreadIds.has('thread-closed-1'),
      false,
      'closed threads must be pruned from observedThreadIds'
    );

    // authMode === null (+ Add Account) must clear observedThreadIds and skip thread/resume
    assert.equal(await svc2.hotSwapCodexAppServer(null), 'swapped');
    assert.equal(svc2.observedThreadIds.size, 0, 'sign-out hot-swap must clear observedThreadIds');
    try { svc2.graftedCurrentChild?.kill?.('SIGKILL'); } catch {}

    // 3. Hardening invariants: raw UTF-8 Buffer splitting (no \uFFFD), Uint8Array + trailing-no-LF
    //    queuedWrites extraction, and default buildInitializeParams version fallback
    const utf8Emoji = 'charlier-utf8-\u{1F680}-ok';
    const rawLine = Buffer.from(utf8Emoji + '\n', 'utf8');
    const splitA = svc2.splitBufferLines(rawLine.subarray(0, 16));
    assert.equal(splitA.lines.length, 0);
    const splitB = svc2.splitBufferLines(Buffer.concat([splitA.rest, rawLine.subarray(16)]));
    assert.deepEqual(splitB.lines, [utf8Emoji], 'raw Buffer 0x0a splitting must never corrupt split multi-byte UTF-8');

    const extractedQueued = svc2.extractThreadIdsFromQueuedWrites([
      { chunk: new Uint8Array(Buffer.from(JSON.stringify({ id: 'q1', method: 'thread/read', params: { threadId: 'tid-uint8' } }) + '\n')) },
      { chunk: JSON.stringify({ id: 'q2', method: 'turn/interrupt', params: { threadId: 'tid-no-lf' } }) }
    ]);
    assert.deepEqual(extractedQueued, ['tid-uint8', 'tid-no-lf'], 'extractThreadIdsFromQueuedWrites must parse Uint8Array chunks and trailing lines without newline');

    const fallbackInit = svc2.buildInitializeParams();
    assert.equal(fallbackInit.clientInfo.version, '26.1209.41427', 'buildInitializeParams must default to current openai.chatgpt fallback when uncaptured');
  } finally {
    try { oldChild.kill('SIGKILL'); } catch {}
    try { svc.graftedCurrentChild?.kill?.('SIGKILL'); } catch {}
  }
});

test('hotSwapCodexAppServer interrupts mid-turn chats cleanly to idle, auto-continues active mid-turn Goals, and never auto-resumes paused Goals', async () => {
  const { spawn } = nodeRequire('child_process');
  const { PassThrough, Writable } = nodeRequire('stream');

  const oldServerScript = [
    "setTimeout(() => process.exit(0), 6000).unref();",
    "let buf='';",
    "process.stdin.on('data', d => {",
    "  buf += d.toString('utf8');",
    "  const lines = buf.split('\\n'); buf = lines.pop() ?? '';",
    "  for (const l of lines) {",
    "    if (!l.trim()) continue;",
    "    const msg = JSON.parse(l);",
    "    if (msg.method === 'thread/loaded/list') {",
    "      process.stdout.write(JSON.stringify({ id: msg.id, result: { data: ['thread-chat-active', 'thread-goal-active', 'thread-goal-paused'], nextCursor: null } }) + '\\n');",
    "    } else if (msg.method === 'thread/read') {",
    "      const tid = msg.params?.threadId;",
    "      const isActive = tid === 'thread-chat-active' || tid === 'thread-goal-active';",
    "      const turns = msg.params?.includeTurns && isActive ? [{ id: tid === 'thread-chat-active' ? 'turn-chat-1' : 'turn-goal-1', rootTurnId: null, status: 'inProgress', startedAt: 1700000000 }] : [];",
    "      process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: tid, status: isActive ? { type: 'active', activeFlags: [] } : { type: 'idle' }, turns } } }) + '\\n');",
    "    } else if (msg.method === 'thread/goal/get') {",
    "      const tid = msg.params?.threadId;",
    "      const goal = tid === 'thread-goal-active' ? { threadId: tid, status: 'active' } : tid === 'thread-goal-paused' ? { threadId: tid, status: 'paused' } : null;",
    "      process.stdout.write(JSON.stringify({ id: msg.id, result: { goal } }) + '\\n');",
    "    } else if (msg.method === 'turn/interrupt') {",
    "      const tid = msg.params?.threadId; const turnId = msg.params?.turnId;",
    "      process.stdout.write(JSON.stringify({ method: 'thread/status/changed', params: { threadId: tid, status: { type: 'idle' } } }) + '\\n');",
    "      process.stdout.write(JSON.stringify({ method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, rootTurnId: null, items: [], itemsView: 'notLoaded', status: 'interrupted', error: null, startedAt: null, completedAt: 1700000005, durationMs: null } } }) + '\\n');",
    "      process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n');",
    "    }",
    "  }",
    "});"
  ].join('');

  const newServerScript = [
    "setTimeout(() => process.exit(0), 6000).unref();",
    "let buf='';",
    "const loaded = new Set();",
    "process.stdin.on('data', d => {",
    "  buf += d.toString('utf8');",
    "  const lines = buf.split('\\n'); buf = lines.pop() ?? '';",
    "  for (const l of lines) {",
    "    if (!l.trim()) continue;",
    "    const msg = JSON.parse(l);",
    "    if (msg.method === 'initialize') {",
    "      process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + '\\n');",
    "    } else if (msg.method === 'thread/resume') {",
    "      loaded.add(msg.params?.threadId);",
    "      process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: msg.params?.threadId } } }) + '\\n');",
    "    } else if (msg.method === 'thread/goal/set') {",
    "      const tid = msg.params?.threadId;",
    "      process.stdout.write(JSON.stringify({ id: msg.id, result: { goal: { threadId: tid, status: msg.params?.status } } }) + '\\n');",
    "      if (msg.params?.status === 'active' && loaded.has(tid)) {",
    "        setTimeout(() => {",
    "          process.stdout.write(JSON.stringify({ method: 'thread/status/changed', params: { threadId: tid, status: { type: 'active', activeFlags: [] } } }) + '\\n');",
    "          process.stdout.write(JSON.stringify({ method: 'turn/started', params: { threadId: tid, turn: { id: 'turn-goal-continued-2', rootTurnId: 'turn-goal-continued-2', status: 'inProgress', startedAt: 1700000010 } } }) + '\\n');",
    "        }, 40);",
    "      }",
    "    } else if (msg.method === 'turn/start') {",
    "      const tid = msg.params?.threadId;",
    "      if (!loaded.has(tid)) {",
    "        process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32600, message: 'thread not found: ' + tid } }) + '\\n');",
    "      } else {",
    "        process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true, threadId: tid } }) + '\\n');",
    "      }",
    "    }",
    "  }",
    "});"
  ].join('');

  const oldChild = spawn(process.execPath, ['-e', oldServerScript], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  });
  const parserLines = [];
  const parser = new Writable({
    write(chunk, _enc, cb) {
      for (const l of chunk.toString('utf8').split('\n')) {
        if (l.trim()) parserLines.push(l.trim());
      }
      cb();
    }
  });
  oldChild.stdout.pipe(parser, { end: false });
  Object.defineProperty(oldChild, 'spawnargs', {
    value: [process.execPath, '-e', newServerScript],
    configurable: true
  });

  const svc = new codex.CodexQuotaService();
  svc.graftedRootProc = oldChild;
  svc.graftedCurrentChild = oldChild;
  svc.graftedParser = parser;
  svc.ensureGraftedHandles = () => true;
  svc.attachStdoutObserver(oldChild);
  // Seed only thread-goal-active passively; thread-chat-active must be discovered via thread/read!
  svc.observeStdoutStateLine(
    JSON.stringify({
      method: 'turn/started',
      params: { threadId: 'thread-goal-active', turn: { id: 'turn-goal-1', rootTurnId: 'turn-goal-1', startedAt: 1700000000 } }
    })
  );

  try {
    const res = await svc.hotSwapCodexAppServer('chatgpt');
    assert.equal(res, 'swapped');
    await new Promise((r) => setTimeout(r, 100));

    const parsed = parserLines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);

    // 1. Both regular chat and active Goal settle honestly (`interrupted` + `idle`, never faking
    //    `completed` over a truncated half-sentence), while active mid-turn Goal still auto-continues
    //    natively on Profile B (even when `turn/started` arrives async after `thread/goal/set` reply).
    assert.ok(
      parsed.some((m) => m.method === 'turn/completed' && m.params?.threadId === 'thread-chat-active' && m.params?.turn?.id === 'turn-chat-1' && m.params?.turn?.status === 'interrupted'),
      'pre-attach active regular chat must be discovered via thread/read and interrupted cleanly'
    );
    assert.ok(
      parsed.some((m) => m.method === 'thread/status/changed' && m.params?.threadId === 'thread-chat-active' && m.params?.status?.type === 'idle'),
      'interrupted regular chat must transition to idle so follow-up messages never wedge on turn/steer'
    );
    const goalNewStartIdx = parsed.findIndex(
      (m) => m.method === 'turn/started' && m.params?.threadId === 'thread-goal-active' && m.params?.turn?.id === 'turn-goal-continued-2'
    );
    const goalOldCompIdx = parsed.findIndex(
      (m) => m.method === 'turn/completed' && m.params?.threadId === 'thread-goal-active' && m.params?.turn?.id === 'turn-goal-1'
    );
    assert.ok(goalNewStartIdx >= 0, 'active mid-turn Goal must auto-continue natively on Profile B (even when turn/started arrives async after thread/goal/set reply)');
    assert.ok(goalOldCompIdx >= 0 && goalOldCompIdx < goalNewStartIdx, 'honest pre-kill settlement must settle oldTurn before newProc starts the continued turn');
    assert.equal(
      parsed[goalOldCompIdx].params?.turn?.status,
      'interrupted',
      'forced mid-turn interrupt must preserve honest interrupted status (never faking completed)'
    );

    // 2. Active mid-turn Goal seeded activeTurnByThread; paused Goal & regular chat did NOT continue
    assert.equal(
      svc.activeTurnByThread.get('thread-goal-active')?.turnId,
      'turn-goal-continued-2',
      'trailingLines flush must seed activeTurnByThread with the continued Goal turnId'
    );
    assert.equal(
      parsed.some((m) => m.method === 'turn/started' && m.params?.threadId === 'thread-goal-paused'),
      false,
      'already-paused Goal must never auto-continue on switch'
    );
    assert.equal(
      parsed.some((m) => m.method === 'turn/started' && m.params?.threadId === 'thread-chat-active'),
      false,
      'regular mid-turn chat must stay idle without injecting fake continuation user turns'
    );

    // 3. Synthetic charlier RPC IDs never leak into parser
    assert.equal(
      parserLines.some((l) => l.includes('charlier-prekill-') || l.includes('charlier-resume-') || l.includes('charlier-goal-continue-')),
      false,
      'synthetic Charlier prekill/resume/goal-continue RPC IDs must never leak into parser'
    );

    // 4. Follow-up turn/start on the unstuck regular chat works immediately
    oldChild.stdin.write(
      JSON.stringify({ id: 'followup-chat-2', method: 'turn/start', params: { threadId: 'thread-chat-active', input: [] } }) + '\n'
    );
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(
      parserLines.some((l) => l.includes('"followup-chat-2"') && l.includes('"ok":true')),
      'regular chat must accept fresh turn/start immediately after mid-turn switch'
    );

    // 5. Dead/unreachable old child fallback still synthesizes interrupted + idle settlement lines
    const parserDeadLines = [];
    const parserDead = new Writable({
      write(chunk, _enc, cb) {
        for (const l of chunk.toString('utf8').split('\n')) {
          if (l.trim()) parserDeadLines.push(l.trim());
        }
        cb();
      }
    });
    const fakeDead = {
      pid: -1,
      spawnfile: process.execPath,
      spawnargs: [process.execPath, '-e', newServerScript],
      stdout: new PassThrough(),
      stdin: new PassThrough(),
      stderr: new PassThrough(),
      removeAllListeners() {},
      kill() { return true; }
    };
    const svcDead = new codex.CodexQuotaService();
    svcDead.graftedRootProc = fakeDead;
    svcDead.graftedCurrentChild = fakeDead;
    svcDead.graftedParser = parserDead;
    svcDead.ensureGraftedHandles = () => true;
    svcDead.observeStdoutStateLine(
      JSON.stringify({
        method: 'turn/started',
        params: { threadId: 'thread-dead-1', turn: { id: 'turn-dead-1', rootTurnId: null, startedAt: 1700000000 } }
      })
    );
    assert.equal(await svcDead.hotSwapCodexAppServer('chatgpt'), 'swapped');
    assert.ok(
      parserDeadLines.some((l) => l.includes('"method":"turn/completed"') && l.includes('turn-dead-1') && l.includes('"status":"interrupted"')),
      'dead old child fallback must synthesize turn/completed(interrupted) so UI never stays wedged'
    );
    assert.equal(svcDead.activeTurnByThread.size, 0, 'dead old child activeTurnByThread must clear after synthetic settlement');
    try { svcDead.graftedCurrentChild?.kill?.('SIGKILL'); } catch {}
  } finally {
    try { oldChild.kill('SIGKILL'); } catch {}
    try { svc.graftedCurrentChild?.kill?.('SIGKILL'); } catch {}
  }
});

test('Tier-Smart Codex mid-turn regular chat auto-continue uses hidden developer inject_items + empty-input turn/start, skips paused Goals, and falls back to idle on error', async () => {
  const { spawn } = nodeRequire('child_process');
  const { Writable } = nodeRequire('stream');

  // 1. Tier-Smart mid-turn & Smart Codex Ghost Cut remount matrices
  assert.equal(values.resolveCodexMidTurnAutoContinue('smart', 'PRO', 'PLUS'), true);
  assert.equal(values.resolveCodexMidTurnAutoContinue('smart', 'PLUS', 'PRO'), true);
  assert.equal(values.resolveCodexMidTurnAutoContinue('smart', 'PRO', 'PRO'), true);
  assert.equal(values.resolveCodexMidTurnAutoContinue('smart', 'FREE', 'PLUS'), true);
  assert.equal(values.resolveCodexMidTurnAutoContinue('smart', 'FREE', 'FREE'), true);
  assert.equal(values.resolveCodexMidTurnAutoContinue('smart', null, 'FREE'), true);
  assert.equal(values.resolveCodexMidTurnAutoContinue('smart', 'PRO', undefined), true);
  assert.equal(values.resolveCodexMidTurnAutoContinue('smart', 'PRO', 'FREE'), false);
  assert.equal(values.resolveCodexMidTurnAutoContinue('smart', 'PLUS', 'FREE'), false);
  assert.equal(values.resolveCodexMidTurnAutoContinue('smart', 'TEAM', 'FREE'), false);
  assert.equal(values.resolveCodexMidTurnAutoContinue('continue', 'PRO', 'FREE'), true);
  assert.equal(values.resolveCodexMidTurnAutoContinue('pause', 'PRO', 'PRO'), false);

  // Phase-Smart forced-cut vs hard-0% recovery matrix:
  // - Manual Cut Now while working/running tools (`isStreamingAgentProse: false`): `smart` auto-continues on compatible tiers (pausing on Paid -> Free).
  // - Manual Cut Now mid-sentence streaming prose (`isStreamingAgentProse: true`): `smart` settles honestly to stopped to prevent duplicate replies.
  // - Hard 0% `usageLimitExceeded` (`isUsageLimitRecovery: true`): `smart` auto-recovers on compatible tiers (pausing on Paid -> Free).
  assert.equal(values.resolveCodexForcedCutAutoContinue('smart', 'PRO', 'PLUS', false, false), true);
  assert.equal(values.resolveCodexForcedCutAutoContinue('smart', 'PRO', 'FREE', false, false), false);
  assert.equal(values.resolveCodexForcedCutAutoContinue('smart', 'PRO', 'PLUS', false, true), false);
  assert.equal(values.resolveCodexForcedCutAutoContinue('smart', 'PRO', 'PLUS', true, false), true);
  assert.equal(values.resolveCodexForcedCutAutoContinue('smart', 'PRO', 'FREE', true, false), false);
  assert.equal(values.resolveCodexForcedCutAutoContinue('continue', 'PRO', 'FREE', false, true), true);
  assert.equal(values.resolveCodexForcedCutAutoContinue('pause', 'PRO', 'PLUS', true, false), false);

  // Smart Codex Ghost Cut remount matrix (stays zero-remount inside open chat on same-capability
  // swaps, auto-remounts on Paid <-> Free, ChatGPT <-> API Key, RE-AUTH, and signed-out escapes)
  assert.equal(values.isCodexAuthGateStatus('revoked'), true);
  assert.equal(values.isCodexAuthGateStatus('expired'), true);
  assert.equal(values.isCodexAuthGateStatus('ok'), false);
  assert.equal(values.isCodexAuthGateStatus(undefined), false);
  assert.equal(values.resolveCodexRemountNeeded('smart', 'PRO', 'PLUS', 'ok', 'ok', 'chatgpt', 'chatgpt', false), false);
  assert.equal(values.resolveCodexRemountNeeded('smart', 'PLUS', 'PRO', 'ok', 'ok', 'chatgpt', 'chatgpt', false), false);
  assert.equal(values.resolveCodexRemountNeeded('smart', 'FREE', 'FREE', 'ok', 'ok', 'chatgpt', 'chatgpt', false), false);
  assert.equal(values.resolveCodexRemountNeeded('smart', null, 'PLUS', 'ok', 'ok', 'chatgpt', 'chatgpt', false), false);
  assert.equal(values.resolveCodexRemountNeeded('smart', 'PRO', 'FREE', 'ok', 'ok', 'chatgpt', 'chatgpt', false), true);
  assert.equal(values.resolveCodexRemountNeeded('smart', 'FREE', 'PLUS', 'ok', 'ok', 'chatgpt', 'chatgpt', false), true);
  assert.equal(values.resolveCodexRemountNeeded('smart', 'PRO', 'API_KEY', 'ok', 'ok', 'chatgpt', 'apikey', false), true);
  assert.equal(values.resolveCodexRemountNeeded('ghost', 'PRO', 'FREE', 'ok', 'ok', 'chatgpt', 'chatgpt', false), false);
  assert.equal(values.resolveCodexRemountNeeded('ghost', 'PRO', 'API_KEY', 'ok', 'ok', 'chatgpt', 'apikey', false), true);
  assert.equal(values.resolveCodexRemountNeeded('ghost', 'PRO', 'PLUS', 'revoked', 'ok', 'chatgpt', 'chatgpt', false), true);
  assert.equal(values.resolveCodexRemountNeeded('ghost', 'PRO', 'PLUS', 'ok', 'expired', 'chatgpt', 'chatgpt', false), true);
  assert.equal(values.resolveCodexRemountNeeded('ghost', 'PRO', 'PLUS', 'ok', 'ok', 'chatgpt', 'chatgpt', true), true);
  assert.equal(values.resolveCodexRemountNeeded('remount', 'PRO', 'PRO', 'ok', 'ok', 'chatgpt', 'chatgpt', false), true);

  // 2. Real-child test: regular mid-turn chat continues via thread/inject_items + turn/start(input: []),
  //    mid-turn paused Goal is excluded, and inject_items failure degrades cleanly to idle.
  const oldScript = [
    "setTimeout(() => process.exit(0), 6000).unref();",
    "let buf='';",
    "process.stdin.on('data', d => {",
    "  buf += d.toString('utf8');",
    "  const lines = buf.split('\\n'); buf = lines.pop() ?? '';",
    "  for (const l of lines) {",
    "    if (!l.trim()) continue;",
    "    const msg = JSON.parse(l);",
    "    if (msg.method === 'thread/loaded/list') {",
    "      process.stdout.write(JSON.stringify({ id: msg.id, result: { data: ['chat-continue-ok', 'chat-streaming-prose', 'chat-inject-fail', 'goal-paused-midturn', 'goal-probe-error'], nextCursor: null } }) + '\\n');",
    "    } else if (msg.method === 'thread/read') {",
    "      const tid = msg.params?.threadId;",
    "      const turns = msg.params?.includeTurns ? [{ id: 'turn-' + tid, rootTurnId: null, status: 'inProgress', startedAt: 1700000000 }] : [];",
    "      process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: tid, status: { type: 'active', activeFlags: [] }, turns } } }) + '\\n');",
    "    } else if (msg.method === 'thread/goal/get') {",
    "      const tid = msg.params?.threadId;",
    "      if (tid === 'goal-probe-error') {",
    "        process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32000, message: 'db busy' } }) + '\\n');",
    "      } else {",
    "        const goal = tid === 'goal-paused-midturn' ? { threadId: tid, status: 'paused' } : null;",
    "        process.stdout.write(JSON.stringify({ id: msg.id, result: { goal } }) + '\\n');",
    "      }",
    "    } else if (msg.method === 'turn/interrupt') {",
    "      const tid = msg.params?.threadId; const turnId = msg.params?.turnId;",
    "      process.stdout.write(JSON.stringify({ method: 'thread/status/changed', params: { threadId: tid, status: { type: 'idle' } } }) + '\\n');",
    "      process.stdout.write(JSON.stringify({ method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, rootTurnId: null, items: [], itemsView: 'notLoaded', status: 'interrupted', error: null, startedAt: null, completedAt: 1700000005, durationMs: null } } }) + '\\n');",
    "      process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n');",
    "    }",
    "  }",
    "});",
    "process.stderr.write('READY\\n');"
  ].join('');

  const newScript = [
    "setTimeout(() => process.exit(0), 6000).unref();",
    "let buf='';",
    "const injected = new Set();",
    "process.stdin.on('data', d => {",
    "  buf += d.toString('utf8');",
    "  const lines = buf.split('\\n'); buf = lines.pop() ?? '';",
    "  for (const l of lines) {",
    "    if (!l.trim()) continue;",
    "    const msg = JSON.parse(l);",
    "    if (msg.method === 'initialize') {",
    "      process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + '\\n');",
    "    } else if (msg.method === 'thread/resume') {",
    "      process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: msg.params?.threadId } } }) + '\\n');",
    "    } else if (msg.method === 'thread/inject_items') {",
    "      const tid = msg.params?.threadId;",
    "      const role = msg.params?.items?.[0]?.role;",
    "      if (tid === 'chat-inject-fail') {",
    "        process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32601, message: 'Method not found' } }) + '\\n');",
    "      } else if (role === 'developer') {",
    "        injected.add(tid);",
    "        process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n');",
    "      }",
    "    } else if (msg.method === 'turn/start') {",
    "      const tid = msg.params?.threadId;",
    "      const emptyInput = Array.isArray(msg.params?.input) && msg.params.input.length === 0;",
    "      process.stdout.write(JSON.stringify({ method: 'thread/status/changed', params: { threadId: tid, status: { type: 'active', activeFlags: [] } } }) + '\\n');",
    "      process.stdout.write(JSON.stringify({ method: 'turn/started', params: { threadId: tid, turn: { id: 'continued-' + tid, rootTurnId: 'continued-' + tid, items: [], status: 'inProgress', injectedBefore: injected.has(tid), emptyInput } } }) + '\\n');",
    "      process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: 'continued-' + tid, status: 'inProgress' } } }) + '\\n');",
    "    }",
    "  }",
    "});"
  ].join('');

  const oldChild = spawn(process.execPath, ['-e', oldScript], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  });
  await new Promise((resolve) => {
    const t = setTimeout(resolve, 2000);
    oldChild.stderr.once('data', () => { clearTimeout(t); resolve(); });
  });
  const parserLines = [];
  const parser = new Writable({
    write(chunk, _enc, cb) {
      for (const l of chunk.toString('utf8').split('\n')) {
        if (l.trim()) parserLines.push(l.trim());
      }
      cb();
    }
  });
  oldChild.stdout.pipe(parser, { end: false });
  Object.defineProperty(oldChild, 'spawnargs', {
    value: [process.execPath, '-e', newScript],
    configurable: true
  });

  const svc = new codex.CodexQuotaService();
  svc.graftedRootProc = oldChild;
  svc.graftedCurrentChild = oldChild;
  svc.graftedParser = parser;
  svc.ensureGraftedHandles = () => true;
  svc.attachStdoutObserver(oldChild);
  // Seed Phase-Smart state:
  // - `chat-continue-ok` is actively streaming a `phase: "commentary"` progress update (NOT terminal final_answer) -> MUST continue!
  // - `chat-streaming-prose` is actively streaming a `phase: "final_answer"` agentMessage (`item/agentMessage/delta`) -> MUST pause honestly!
  svc.observeStdoutStateLine(JSON.stringify({ method: 'turn/started', params: { threadId: 'chat-continue-ok', turn: { id: 'turn-chat-continue-ok' } } }));
  svc.observeStdoutStateLine(JSON.stringify({ method: 'item/started', params: { threadId: 'chat-continue-ok', turnId: 'turn-chat-continue-ok', item: { type: 'agentMessage', id: 'msg-commentary-1', phase: 'commentary' } } }));
  svc.observeStdoutStateLine(JSON.stringify({ method: 'item/agentMessage/delta', params: { threadId: 'chat-continue-ok', turnId: 'turn-chat-continue-ok', itemId: 'msg-commentary-1', delta: 'Checking page 4 now...' } }));
  svc.observeStdoutStateLine(JSON.stringify({ method: 'turn/started', params: { threadId: 'chat-streaming-prose', turn: { id: 'turn-chat-streaming-prose' } } }));
  svc.observeStdoutStateLine(JSON.stringify({ method: 'item/started', params: { threadId: 'chat-streaming-prose', turnId: 'turn-chat-streaming-prose', item: { type: 'agentMessage', id: 'msg-final-1', phase: 'final_answer' } } }));
  svc.observeStdoutStateLine(JSON.stringify({ method: 'item/agentMessage/delta', params: { threadId: 'chat-streaming-prose', turnId: 'turn-chat-streaming-prose', itemId: 'msg-final-1', delta: 'borrowing Sh' } }));

  try {
    const res = await svc.hotSwapCodexAppServer('chatgpt', { continueActiveChats: true, skipStreamingProseChats: true });
    assert.equal(res, 'swapped');
    await new Promise((r) => setTimeout(r, 100));

    const parsed = parserLines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    const chatNewStartIdx = parsed.findIndex(
      (m) => m.method === 'turn/started' && m.params?.threadId === 'chat-continue-ok'
    );
    const chatOldCompIdx = parsed.findIndex(
      (m) => m.method === 'turn/completed' && m.params?.threadId === 'chat-continue-ok' && m.params?.turn?.id === 'turn-chat-continue-ok'
    );
    const continuedChat = chatNewStartIdx >= 0 ? parsed[chatNewStartIdx] : null;
    assert.ok(continuedChat, 'eligible regular mid-turn chat must auto-continue when continueActiveChats is true');
    assert.equal(continuedChat.params.turn.injectedBefore, true, 'must inject hidden developer context before turn/start');
    assert.equal(continuedChat.params.turn.emptyInput, true, 'must call turn/start with empty input (zero fake user bubble)');
    assert.ok(chatOldCompIdx >= 0 && chatOldCompIdx < chatNewStartIdx, 'honest pre-kill settlement must settle oldTurn before newTurn starts');
    assert.equal(parsed[chatOldCompIdx].params?.turn?.status, 'interrupted', 'honest pre-kill settlement must never fake interrupted as completed');
    assert.equal(
      svc.activeTurnByThread.get('chat-continue-ok')?.turnId,
      'continued-chat-continue-ok',
      'activeTurnByThread must track the newly continued regular chat turnId'
    );
    assert.equal(
      parsed.some((m) => m.method === 'turn/started' && m.params?.threadId === 'chat-streaming-prose'),
      false,
      'Phase-Smart Cut Now must pause a regular chat mid-sentence streaming prose to prevent duplicate replies'
    );
    assert.ok(
      parsed.some((m) => m.method === 'turn/completed' && m.params?.threadId === 'chat-streaming-prose' && m.params?.turn?.status === 'interrupted'),
      'paused mid-prose chat must settle honestly as interrupted'
    );
    assert.equal(
      parsed.some((m) => m.method === 'turn/started' && m.params?.threadId === 'goal-paused-midturn'),
      false,
      'mid-turn paused Goal must NEVER be auto-continued as a regular chat'
    );
    assert.equal(
      parsed.some((m) => m.method === 'turn/started' && m.params?.threadId === 'goal-probe-error'),
      false,
      'errored thread/goal/get probe must fail closed to idle instead of hijacking as regular chat'
    );
    assert.equal(
      parsed.some((m) => m.method === 'turn/started' && m.params?.threadId === 'chat-inject-fail'),
      false,
      'when thread/inject_items fails, chat must stay cleanly at idle without blind turn/start'
    );
    assert.ok(
      parsed.some((m) => m.method === 'turn/completed' && m.params?.threadId === 'chat-inject-fail' && m.params?.turn?.status === 'interrupted') &&
      parsed.some((m) => m.method === 'thread/status/changed' && m.params?.threadId === 'chat-inject-fail' && m.params?.status?.type === 'idle'),
      'failed chat continuation must flush untouched interrupted + idle fail-safe settlement so UI never wedges'
    );
    assert.equal(
      parserLines.some((l) => l.includes('charlier-chat-inject-') || l.includes('charlier-chat-continue-')),
      false,
      'synthetic chat continuation RPC IDs must never leak into parser'
    );
    const queuedWithBufferEnc = svc.extractTurnStartThreadIdsFromQueuedWrites([
      { chunk: Buffer.from(JSON.stringify({ id: 'q-buf', method: 'turn/start', params: { threadId: 'tid-buf-enc' } }) + '\n'), encoding: 'buffer' }
    ]);
    assert.equal(queuedWithBufferEnc.has('tid-buf-enc'), true, 'extractTurnStartThreadIdsFromQueuedWrites must handle encoding: "buffer" without throwing');
    const queuedStopIds = svc.extractMethodThreadIdsFromQueuedWrites([
      { chunk: JSON.stringify({ id: 'q-stop', method: 'turn/interrupt', params: { threadId: 'tid-user-stop', turnId: 't1' } }) + '\n' }
    ], ['turn/interrupt']);
    assert.equal(queuedStopIds.has('tid-user-stop'), true, 'mid-swap user turn/interrupt must be detected so continuation respects user Stop');

    // 3. Turn lifecycle events: pre-attach delta detection, turn_settled, usage_limit, and goal_usage_limited
    const lifecycleEvents = [];
    const svcEvents = new codex.CodexQuotaService();
    const unsubLifecycle = svcEvents.onTurnLifecycleEvent((ev) => lifecycleEvents.push(ev));
    svcEvents.observeStdoutStateLine(
      JSON.stringify({ method: 'item/agentMessage/delta', params: { threadId: 't-preattach', turnId: 'turn-pre-1', delta: 'hello' } })
    );
    assert.deepEqual(svcEvents.getActiveTurnThreadIds(), ['t-preattach'], 'pre-attach streaming delta must populate activeTurnByThread immediately');
    svcEvents.observeStdoutStateLine(
      JSON.stringify({ method: 'turn/completed', params: { threadId: 't-preattach', turn: { id: 'turn-pre-1', status: 'completed' } } })
    );
    assert.equal(lifecycleEvents[lifecycleEvents.length - 1].type, 'turn_settled');
    assert.equal(lifecycleEvents[lifecycleEvents.length - 1].remainingActiveCount, 0);

    svcEvents.observeStdoutStateLine(
      JSON.stringify({ method: 'turn/started', params: { threadId: 't-limit', turn: { id: 'turn-lim-1' } } })
    );
    svcEvents.observeStdoutStateLine(
      JSON.stringify({ method: 'error', params: { threadId: 't-limit', willRetry: false, error: { codexErrorInfo: 'usageLimitExceeded' } } })
    );
    assert.equal(lifecycleEvents[lifecycleEvents.length - 1].type, 'usage_limit');
    assert.equal(lifecycleEvents[lifecycleEvents.length - 1].threadId, 't-limit');

    svcEvents.observeStdoutStateLine(
      JSON.stringify({ method: 'thread/goal/updated', params: { threadId: 't-goal-lim', goal: { status: 'usageLimited' } } })
    );
    assert.equal(lifecycleEvents[lifecycleEvents.length - 1].type, 'goal_usage_limited');
    assert.ok(svcEvents.getObservedGoalThreadIds().includes('t-goal-lim'));
    unsubLifecycle();
    svcEvents.dispose();
  } finally {
    try { oldChild.kill('SIGKILL'); } catch {}
    try { svc.graftedCurrentChild?.kill?.('SIGKILL'); } catch {}
  }
});

test('Autopilot Relay pure helpers: threshold clamp, tier/CLI/auth eligibility, edge-triggered active-pool burn, standby health, and Hover rank pills', () => {
  const qv = values;
  assert.equal(qv.clampFailoverThreshold(undefined), 5);
  assert.equal(qv.clampFailoverThreshold(0), 1);
  assert.equal(qv.clampFailoverThreshold(25), 15);
  assert.equal(qv.clampFailoverThreshold(7.4), 7);

  const now = Date.now();
  const agyProActive = {
    id: 'a-pro-1', name: 'Sernine Pro', email: 'pro1@charlier.dev',
    planOverride: 'PRO', updatedAt: now,
    cachedQuota: { plan: 'PRO', gemini: '80%', claudeGpt: '40%', argon: '--', updatedAt: now }
  };
  const agyUltra = {
    id: 'a-ultra', name: 'Hortense Ultra', email: 'ultra@charlier.dev',
    planOverride: 'ULTRA', updatedAt: now,
    cachedQuota: { plan: 'ULTRA', gemini: '95%', claudeGpt: '90%', argon: '--', updatedAt: now }
  };
  const agyFree = {
    id: 'a-free', name: 'Renine Free', email: 'free@charlier.dev',
    planOverride: 'FREE', updatedAt: now,
    cachedQuota: { plan: 'FREE', gemini: '100%', claudeGpt: '--', argon: '--', updatedAt: now }
  };
  const agyUnverified = {
    id: 'a-unv', name: 'Verify Me', email: 'unv@charlier.dev',
    authStatus: 'unverified', planOverride: 'PRO', updatedAt: now
  };
  const agyRevoked = {
    id: 'a-rev', name: 'Revoked', email: 'rev@charlier.dev',
    authStatus: 'revoked', planOverride: 'PRO', updatedAt: now
  };

  // Antigravity eligibility: Paid -> Paid ok, Paid -> Free blocked, Free -> Paid ok, busted blocked, CLI CLAIMED ok with sharedCliWarning
  assert.equal(
    qv.isProfileEligibleForFailoverRail({ provider: 'antigravity', activeProfile: agyProActive, candidate: agyUltra }).eligible,
    true
  );
  assert.equal(
    qv.isProfileEligibleForFailoverRail({ provider: 'antigravity', activeProfile: agyProActive, candidate: agyFree }).eligible,
    false,
    'Paid Antigravity must never fall back to Free'
  );
  assert.equal(
    qv.isProfileEligibleForFailoverRail({ provider: 'antigravity', activeProfile: agyFree, candidate: agyUltra }).eligible,
    true,
    'Free Antigravity may upgrade onto Paid'
  );
  assert.equal(
    qv.isProfileEligibleForFailoverRail({ provider: 'antigravity', activeProfile: agyProActive, candidate: agyUnverified }).eligible,
    false
  );
  assert.equal(
    qv.isProfileEligibleForFailoverRail({ provider: 'antigravity', activeProfile: agyProActive, candidate: agyRevoked }).eligible,
    false
  );
  const agyCliElig = qv.isProfileEligibleForFailoverRail({
    provider: 'antigravity',
    activeProfile: agyProActive,
    candidate: agyUltra,
    claimedProfileIds: ['a-ultra']
  });
  assert.equal(agyCliElig.eligible, true);
  assert.equal(agyCliElig.sharedCliWarning, true);

  // Codex eligibility: matching ChatGPT capability bands only, API Key excluded, CLI CLAIMED paused for RTR protection
  const cxPlusActive = {
    id: 'c-plus-1', name: 'Daspry Plus', email: 'plus1@daspry.dev', authMode: 'chatgpt',
    planOverride: 'PLUS', updatedAt: now,
    cachedQuota: { plan: 'PLUS', codex5h: '50%', codex7d: '80%', updatedAt: now }
  };
  const cxPro = {
    id: 'c-pro', name: 'Victoire Pro', email: 'pro@daspry.dev', authMode: 'chatgpt',
    planOverride: 'PRO', updatedAt: now,
    cachedQuota: { plan: 'PRO', codex5h: '90%', codex7d: '85%', updatedAt: now }
  };
  const cxFree = {
    id: 'c-free', name: 'Free Cx', email: 'free@daspry.dev', authMode: 'chatgpt',
    planOverride: 'FREE', updatedAt: now,
    cachedQuota: { plan: 'FREE', codex5h: '95%', codex7d: '95%', updatedAt: now }
  };
  const cxApi = {
    id: 'c-api', name: 'API Key', email: 'api@daspry.dev', authMode: 'apikey', updatedAt: now
  };
  assert.equal(
    qv.isProfileEligibleForFailoverRail({ provider: 'codex', activeProfile: cxPlusActive, candidate: cxPro }).eligible,
    true
  );
  assert.equal(
    qv.isProfileEligibleForFailoverRail({ provider: 'codex', activeProfile: cxPlusActive, candidate: cxFree }).eligible,
    false
  );
  assert.equal(
    qv.isProfileEligibleForFailoverRail({ provider: 'codex', activeProfile: cxFree, candidate: cxPro }).eligible,
    false,
    'Codex enforces strict matching capability bands (Free <-> Free, Paid <-> Paid)'
  );
  assert.equal(
    qv.isProfileEligibleForFailoverRail({ provider: 'codex', activeProfile: cxApi, candidate: cxPro }).eligible,
    false
  );
  assert.equal(
    qv.isProfileEligibleForFailoverRail({ provider: 'codex', activeProfile: cxPlusActive, candidate: cxApi }).eligible,
    false
  );
  const cxCliElig = qv.isProfileEligibleForFailoverRail({
    provider: 'codex',
    activeProfile: cxPlusActive,
    candidate: cxPro,
    claimedProfileIds: ['c-pro']
  });
  assert.equal(cxCliElig.eligible, false);
  assert.equal(cxCliElig.cliPaused, true);

  // Queue sanitization drops active, missing, and duplicates while preserving order
  assert.deepEqual(
    qv.sanitizeFailoverRailQueue({
      rawQueue: ['a-pro-1', 'a-ultra', 'missing-id', 'a-ultra', 'a-free'],
      profiles: [agyProActive, agyUltra, agyFree],
      activeProfileId: 'a-pro-1'
    }),
    ['a-ultra', 'a-free']
  );

  // Antigravity active-pool edge trigger: static Claude 0% NEVER triggers while Gemini drops 85 -> 40 -> 15;
  // triggers only when Gemini drops 15 -> 4!
  const snap1 = qv.resolveFailoverPoolSnapshot({
    provider: 'antigravity',
    activeProfile: agyProActive,
    liveMetrics: { plan: 'PRO', gemini: '85%', claudeGpt: '0%', argon: '--', updatedAt: now }
  });
  const snap2 = qv.resolveFailoverPoolSnapshot({
    provider: 'antigravity',
    activeProfile: agyProActive,
    liveMetrics: { plan: 'PRO', gemini: '40%', claudeGpt: '0%', argon: '--', updatedAt: now }
  });
  assert.equal(
    qv.detectFailoverDepletionTrigger({ thresholdPct: 5, previousPools: snap1.pools, currentSnapshot: snap2 }),
    null,
    'Static Claude 0% must NOT trigger while Gemini burns 85% -> 40%'
  );
  const snap3 = qv.resolveFailoverPoolSnapshot({
    provider: 'antigravity',
    activeProfile: agyProActive,
    liveMetrics: { plan: 'PRO', gemini: '4%', claudeGpt: '0%', argon: '--', updatedAt: now }
  });
  const gemTrigger = qv.detectFailoverDepletionTrigger({
    thresholdPct: 5,
    previousPools: snap2.pools,
    currentSnapshot: snap3
  });
  assert.equal(gemTrigger?.poolKey, 'gemini');
  assert.equal(gemTrigger?.currPct, 4);

  // Pool-matched standby health: when Claude triggered, empty-Claude standby is depleted; healthy-Claude is healthy
  const claudeEmptyStandby = {
    ...agyUltra,
    cachedQuota: { plan: 'ULTRA', gemini: '100%', claudeGpt: '0%', argon: '--', updatedAt: now }
  };
  assert.equal(
    qv.isStandbyHealthyForFailover({
      provider: 'antigravity',
      candidate: claudeEmptyStandby,
      thresholdPct: 5,
      triggeredPoolKey: 'claude'
    }),
    'depleted'
  );
  assert.equal(
    qv.isStandbyHealthyForFailover({
      provider: 'antigravity',
      candidate: agyUltra,
      thresholdPct: 5,
      triggeredPoolKey: 'claude'
    }),
    'healthy'
  );

  // Codex dual-window standby check: 5h 100% + 7d 4% is depleted at floor 5%
  const cx7dCapped = {
    ...cxPro,
    cachedQuota: { plan: 'PRO', codex5h: '100%', codex7d: '4%', updatedAt: now }
  };
  assert.equal(
    qv.isStandbyHealthyForFailover({
      provider: 'codex',
      candidate: cx7dCapped,
      thresholdPct: 5
    }),
    'depleted'
  );
  assert.equal(
    qv.isStandbyHealthyForFailover({
      provider: 'codex',
      candidate: cxPro,
      thresholdPct: 5
    }),
    'healthy'
  );

  // Hover tooltips surface read-only #1 / #2 rank pills ONLY when armed & eligible
  const agyHover = new quota.QuotaService().buildAccountsHoverTooltip(
    [agyProActive, agyUltra, agyFree],
    'a-pro-1',
    'pro1@charlier.dev',
    null,
    undefined,
    { enabled: true, queue: ['a-ultra', 'a-free'] }
  );
  assert.match(agyHover.value, /Hortense&nbsp;Ultra[\s\S]*?\*\*#1\*\*/);
  assert.doesNotMatch(agyHover.value, /Renine&nbsp;Free[\s\S]*?\*\*#2\*\*/, 'ineligible Paid -> Free standby must not display #2 pill in hover');

  const cxHover = new codex.CodexQuotaService().buildCodexHoverTooltip(
    [cxPlusActive, cxPro, cxFree],
    'c-plus-1',
    cxPlusActive.cachedQuota,
    { email: 'plus1@daspry.dev', authMode: 'chatgpt', hasOAuthCreds: true },
    undefined,
    { enabled: true, queue: ['c-pro', 'c-free'] }
  );
  assert.match(cxHover.value, /Victoire&nbsp;Pro[\s\S]*?\*\*#1\*\*/);
  assert.doesNotMatch(cxHover.value, /Free&nbsp;Cx[\s\S]*?\*\*#2\*\*/, 'ineligible Codex tier must not display #2 pill in hover');

  const cxHoverDisarmed = new codex.CodexQuotaService().buildCodexHoverTooltip(
    [cxPlusActive, cxPro],
    'c-plus-1',
    cxPlusActive.cachedQuota,
    { email: 'plus1@daspry.dev', authMode: 'chatgpt', hasOAuthCreds: true },
    undefined,
    { enabled: false, queue: ['c-pro'] }
  );
  assert.doesNotMatch(cxHoverDisarmed.value, /\*\*#1\*\*/, 'disarmed rail must not render #1 pill in hover');
});

test('Codex observer hardening: pre-first-swap exit clears turns, >64KB stdout lines stay intact, tokenUsage never fabricates ghost turns, and one-shot getAuthStatus mount guard works cleanly', () => {
  const { EventEmitter } = nodeRequire('node:events');
  const svc = new codex.CodexQuotaService();
  const lifecycle = [];
  const activities = [];
  svc.onTurnLifecycleEvent((ev) => lifecycle.push(ev));
  svc.onActivity((ev) => activities.push(ev));

  const fakeProc = new EventEmitter();
  fakeProc.stdout = new EventEmitter();
  fakeProc.stdin = { write: () => true };
  fakeProc.exitCode = null;
  fakeProc.signalCode = null;
  fakeProc.killed = false;

  // 1. Attach BEFORE any hot-swap (graftedRootProc === null && graftedCurrentChild === null)
  const realNow = Date.now;
  let fakeNow = realNow();
  Date.now = () => fakeNow;
  try {
    svc.attachStdoutObserver(fakeProc);

    // 2. Post-idle thread/tokenUsage/updated, turn/diff/updated, and turn/plan/updated MUST NOT create ghost active turns
    fakeProc.stdout.emit(
      'data',
      Buffer.from(
        JSON.stringify({ method: 'thread/tokenUsage/updated', params: { threadId: 't-idle', turnId: 'turn-0' } }) + '\n' +
        JSON.stringify({ method: 'turn/diff/updated', params: { threadId: 't-idle', turnId: 'turn-0' } }) + '\n' +
        JSON.stringify({ method: 'turn/plan/updated', params: { threadId: 't-idle', turnId: 'turn-0' } }) + '\n'
      )
    );
    assert.deepEqual(svc.getActiveTurnThreadIds(), [], 'tokenUsage/diff/plan outside active turn must not fabricate ghost active turns');

    // 3. Large >64KB JSON-RPC line split across chunks MUST NOT truncate or drop turn/completed
    fakeProc.stdout.emit(
      'data',
      Buffer.from(JSON.stringify({ method: 'turn/started', params: { threadId: 't-big', turn: { id: 'turn-big' } } }) + '\n')
    );
    assert.deepEqual(svc.getActiveTurnThreadIds(), ['t-big']);
    const bigPayload = JSON.stringify({
      method: 'item/completed',
      params: { threadId: 't-big', item: { id: 'i-big', type: 'agentMessage', text: 'x'.repeat(90000) } }
    }) + '\n' + JSON.stringify({
      method: 'turn/completed',
      params: { threadId: 't-big', turn: { id: 'turn-big', status: 'completed' } }
    }) + '\n';
    const bigBuf = Buffer.from(bigPayload, 'utf8');
    fakeProc.stdout.emit('data', bigBuf.subarray(0, 70000));
    fakeProc.stdout.emit('data', bigBuf.subarray(70000));
    assert.deepEqual(svc.getActiveTurnThreadIds(), [], '>64KB split stdout payload must preserve subsequent turn/completed');

    // 4. One-shot getAuthStatus mount guard: ignores includeToken:true (background refresh), fires ONCE after >4s warmup on includeToken:false
    activities.length = 0;
    fakeNow += 5000;
    fakeProc.stdin.write(JSON.stringify({ id: 'bg-1', method: 'getAuthStatus', params: { includeToken: true, refreshToken: false } }) + '\n');
    assert.equal(activities.length, 0, 'background getAuthStatus(includeToken:true) must never trigger focus flip');
    fakeProc.stdin.write(JSON.stringify({ id: 'ui-1', method: 'getAuthStatus', params: { includeToken: false, refreshToken: false } }) + '\n');
    assert.deepEqual(activities, ['turn/started'], 'first post-warmup webview mount getAuthStatus(includeToken:false) must trigger focus signal');
    activities.length = 0;
    fakeProc.stdin.write(JSON.stringify({ id: 'ui-2', method: 'getAuthStatus', params: { includeToken: false, refreshToken: false } }) + '\n');
    assert.equal(activities.length, 0, 'subsequent getAuthStatus(includeToken:false) calls must NOT re-trigger after first mount');

    // 5. Pre-first-swap process exit mid-turn MUST clear activeTurnByThread and emit remainingActiveCount: 0
    fakeProc.stdout.emit(
      'data',
      Buffer.from(JSON.stringify({ method: 'turn/started', params: { threadId: 't-crash', turn: { id: 'turn-crash' } } }) + '\n')
    );
    assert.deepEqual(svc.getActiveTurnThreadIds(), ['t-crash']);
    fakeProc.emit('exit', 1, null);
    const exitEv = lifecycle.findLast((ev) => ev.type === 'process_exited');
    assert.ok(exitEv, 'exit event must emit process_exited');
    assert.equal(exitEv.remainingActiveCount, 0, 'pre-first-swap process exit must clear activeTurnByThread');
    assert.deepEqual(svc.getActiveTurnThreadIds(), [], 'getActiveTurnThreadIds must return [] after pre-first-swap exit');
  } finally {
    Date.now = realNow;
    svc.dispose();
  }
});

test('Antigravity v1.5.30 cascade classifier, hydration hardening (proto3 {}, Gmail canonicalization, retry timeout safety, busy sibling guard), MCP ready-wait, and auto-resume fallback', async () => {
  // 1. Pure cascade classification across chat, /grill-me, /plan, /goal, subagent, daemon tasks, and killed trajectories
  const runningChat = values.classifyAntigravityCascadeEntry({
    status: 'CASCADE_RUN_STATUS_RUNNING',
    trajectoryMetadata: { rootConversationId: 'c1' }
  });
  assert.equal(runningChat.isBlockingDrain, true);
  assert.equal(runningChat.isResumeCandidate, true);

  const grillWaiting = values.classifyAntigravityCascadeEntry({
    status: 'CASCADE_RUN_STATUS_RUNNING',
    waitingSteps: [{ stepIndex: 4 }],
    trajectoryMetadata: { rootConversationId: 'c2' }
  });
  assert.equal(grillWaiting.isWaitingOnUser, true);
  assert.equal(grillWaiting.isBlockingDrain, true, '/grill-me waiting prompt must block deferred drain');
  assert.equal(grillWaiting.isResumeCandidate, false, '/grill-me waiting prompt must NEVER auto-resume without user answer');

  const subagentRunning = values.classifyAntigravityCascadeEntry({
    status: 'CASCADE_RUN_STATUS_RUNNING',
    trajectoryMetadata: { parentConversationId: 'root-1', subagentSpec: { role: 'auditor' }, nestingDepth: 1 }
  });
  assert.equal(subagentRunning.isSubagent, true);
  assert.equal(subagentRunning.isBlockingDrain, true, 'running subagent must block deferred drain');
  assert.equal(subagentRunning.isResumeCandidate, false, 'subagent child must not be resumed independently');

  const idleDaemonOnly = values.classifyAntigravityCascadeEntry({
    status: 'CASCADE_RUN_STATUS_IDLE',
    backgroundTaskCount: 2,
    trajectoryMetadata: { rootConversationId: 'c3' }
  });
  assert.equal(idleDaemonOnly.isBlockingDrain, false, 'idle daemon task alone must not hang deferred drain');
  assert.equal(idleDaemonOnly.hasDaemonTasks, true);

  const errorStopped = values.classifyAntigravityCascadeEntry({
    status: 'CASCADE_RUN_STATUS_IDLE',
    latestExecutorTerminationReason: 'EXECUTOR_TERMINATION_REASON_ERROR'
  });
  assert.equal(errorStopped.terminatedWithError, true);
  assert.equal(errorStopped.isBlockingDrain, false);

  const killedEntry = values.classifyAntigravityCascadeEntry({
    status: 'CASCADE_RUN_STATUS_RUNNING',
    killed: true
  });
  assert.equal(killedEntry.isBlockingDrain, false);
  assert.equal(killedEntry.isResumeCandidate, false);

  // 2. Plan-combo auto-resume matrix + Gmail canonicalization
  assert.equal(values.resolveAntigravityMidTurnAutoContinue('smart', 'PRO', 'PRO'), true);
  assert.equal(values.resolveAntigravityMidTurnAutoContinue('smart', 'PRO', 'ULTRA'), true);
  assert.equal(values.resolveAntigravityMidTurnAutoContinue('smart', 'FREE', 'PRO'), true);
  assert.equal(values.resolveAntigravityMidTurnAutoContinue('smart', 'FREE', 'FREE'), true);
  assert.equal(values.resolveAntigravityMidTurnAutoContinue('smart', 'UNKNOWN', 'PRO'), true);
  assert.equal(values.resolveAntigravityMidTurnAutoContinue('smart', 'PRO', 'FREE'), false);
  assert.equal(values.resolveAntigravityMidTurnAutoContinue('smart', 'ULTRA', 'FREE'), false);
  assert.equal(values.resolveAntigravityMidTurnAutoContinue('continue', 'PRO', 'FREE'), true);
  assert.equal(values.resolveAntigravityMidTurnAutoContinue('pause', 'PRO', 'PRO'), false);
  assert.equal(values.canonicalizeGoogleEmail('A.B.C@googlemail.com'), 'abc@gmail.com');
  assert.equal(values.canonicalizeGoogleEmail('a.b@charlier.dev'), 'a.b@charlier.dev');

  // 3. QuotaService hydration hardening: proto3 {} rejection, busy sibling skip, Gmail match, no delayed mismatch on retry timeout
  const svc = new quota.QuotaService();
  const primary = { pid: 1001, httpPort: 51001, csrfToken: 'csrf-1', mtime: 2 };
  const busySib = { pid: 1002, httpPort: 51002, csrfToken: 'csrf-2', mtime: 1 };
  const idleSib = { pid: 1003, httpPort: 51003, csrfToken: 'csrf-3', mtime: 1 };
  svc.findActiveDaemon = () => primary;
  svc.findAllLiveDaemons = () => [primary, busySib, idleSib];

  // Proto3 empty `{}` (hasToken omitted as default false) must return 'needs-respawn'
  svc.queryDaemonRpcWithMeta = async () => ({ status: 200, data: {} });
  assert.equal(await svc.hydrateActiveDaemonInPlace('hortense@gmail.com'), 'needs-respawn');

  // Strict per-window isolation skips siblings by default; explicit opt-in fanOutSiblings respects skipSiblingPids
  const fannedPorts = [];
  let verifiedMatched = 0;
  let mismatchCount = 0;
  svc.queryDaemonRpcWithMeta = async (d, rpcPath) => {
    if (rpcPath.endsWith('/HasAuthToken')) {
      if (d.httpPort !== primary.httpPort) fannedPorts.push(d.httpPort);
      return { status: 200, data: { hasToken: true } };
    }
    if (rpcPath.endsWith('/GetUserStatus')) {
      return { status: 200, data: { userStatus: { email: 'h.o.r.t.e.n.s.e@googlemail.com' } } };
    }
    return { status: 0, data: null };
  };
  const hDefaultRes = await svc.hydrateActiveDaemonInPlace('hortense@gmail.com', undefined, {
    skipSiblingPids: new Set([1002]),
    onVerifiedMatch: () => { verifiedMatched++; },
    onMismatch: () => { mismatchCount++; }
  });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(hDefaultRes, 'hydrated');
  assert.deepEqual(fannedPorts, [], 'default hydration must strictly isolate local daemon without fanning out to siblings');
  assert.equal(verifiedMatched, 1, 'canonical Gmail email match must trigger onVerifiedMatch');
  assert.equal(mismatchCount, 0);

  const hRes = await svc.hydrateActiveDaemonInPlace('hortense@gmail.com', undefined, {
    fanOutSiblings: true,
    skipSiblingPids: new Set([1002]),
    onVerifiedMatch: () => { verifiedMatched++; },
    onMismatch: () => { mismatchCount++; }
  });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(hRes, 'hydrated');
  assert.deepEqual(fannedPorts, [51003], 'explicit fanOutSiblings must fan out to idle sibling and skip busy sibling PID');
  assert.equal(verifiedMatched, 2, 'canonical Gmail email match must trigger onVerifiedMatch');
  assert.equal(mismatchCount, 0);

  // Stale email on attempt 1 + transient non-200/timeout on attempt 2 must NOT fire delayed SIGTERM onMismatch
  let attemptIdx = 0;
  svc.queryDaemonRpcWithMeta = async (_d, rpcPath) => {
    if (rpcPath.endsWith('/HasAuthToken')) return { status: 200, data: { hasToken: true } };
    if (rpcPath.endsWith('/GetUserStatus')) {
      attemptIdx++;
      if (attemptIdx === 1) return { status: 200, data: { userStatus: { email: 'old@charlier.dev' } } };
      return { status: 0, data: null };
    }
    return { status: 0, data: null };
  };
  await svc.hydrateActiveDaemonInPlace('new@charlier.dev', undefined, {
    onMismatch: () => { mismatchCount++; }
  });
  await new Promise((r) => setTimeout(r, 320));
  assert.equal(mismatchCount, 0, 'transient retry error after stale attempt 1 must never trigger delayed SIGTERM onMismatch');

  // 4. waitForMcpServersReady polls until isLoading=false and all MCPs READY
  let mcpPolls = 0;
  svc.queryDaemonRpcWithMeta = async (_d, rpcPath) => {
    if (rpcPath.endsWith('/GetMcpServerStates')) {
      mcpPolls++;
      if (mcpPolls === 1) return { status: 200, data: { isLoading: true, states: [{ status: 'MCP_SERVER_STATUS_STARTING' }] } };
      return { status: 200, data: { isLoading: false, states: [{ status: 'MCP_SERVER_STATUS_READY' }] } };
    }
    return { status: 0, data: null };
  };
  assert.equal(await svc.waitForMcpServersReady([primary], 2000), true);
  assert.equal(mcpPolls, 2);

  // 5. resumeAntigravityCascade prefers SendAgentMessage and falls back to SendUserCascadeMessage
  const resumePayloads = [];
  svc.queryDaemonRpcWithMeta = async (_d, rpcPath, payload) => {
    resumePayloads.push({ rpcPath, payload });
    if (rpcPath.endsWith('/SendAgentMessage')) return { status: 200, data: {} };
    return { status: 0, data: null };
  };
  assert.equal(await svc.resumeAntigravityCascade('cid-1', 'usage_limit', primary), 'agent-message');
  assert.equal(resumePayloads[0].payload.recipient, 'cid-1');
  assert.equal(resumePayloads[0].payload.senderId, 'system');

  svc.queryDaemonRpcWithMeta = async (_d, rpcPath) => {
    if (rpcPath.endsWith('/SendAgentMessage')) return { status: 200, data: null, grpcStatus: '12' };
    if (rpcPath.endsWith('/SendUserCascadeMessage')) return { status: 200, data: {} };
    return { status: 0, data: null };
  };
  assert.equal(await svc.resumeAntigravityCascade('cid-2', 'cut_now', primary), 'user-message');
});

test('Codex 26.1209.41427 36-tier plan normalization, API-key hashing, interactive /grill-me/approval pause + serverRequest/resolved, multi-thread 0% per-thread prose guard, and custom CLI matching', async () => {
  const { normalizeCodexPlanTier, parseCodexAuthObject } = codex;
  // 1. 26.1209.41427 expanded chatgpt_plan_type matrix
  assert.equal(normalizeCodexPlanTier('free_workspace'), 'FREE');
  assert.equal(normalizeCodexPlanTier('family_basic_free'), 'FREE');
  assert.equal(normalizeCodexPlanTier('sci_prolite'), 'PRO_LITE');
  assert.equal(normalizeCodexPlanTier('sci_promax'), 'PRO_MAX');
  assert.equal(normalizeCodexPlanTier('rosalind_academic_prolite'), 'PRO_LITE');
  assert.equal(normalizeCodexPlanTier('rosalind_academic'), 'EDU');
  assert.equal(normalizeCodexPlanTier('k12'), 'EDU');
  assert.equal(normalizeCodexPlanTier('deprecated_edu'), 'EDU');
  assert.equal(normalizeCodexPlanTier('finserv'), 'ENTERPRISE');
  assert.equal(normalizeCodexPlanTier('law'), 'ENTERPRISE');
  assert.equal(normalizeCodexPlanTier('hc_consumption'), 'ENTERPRISE');
  assert.equal(normalizeCodexPlanTier('quorum'), 'ENTERPRISE');
  assert.equal(normalizeCodexPlanTier('deprecated_enterprise'), 'ENTERPRISE');
  assert.equal(normalizeCodexPlanTier(''), 'UNKNOWN');
  assert.equal(normalizeCodexPlanTier(null), 'UNKNOWN');
  assert.equal(normalizeCodexPlanTier('future_mystery_plan'), 'UNKNOWN');

  // Missing chatgpt_plan_type in JWT stays UNKNOWN (never misclassified as PLUS)
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const unknownJwt = `${b64({ alg: 'none' })}.${b64({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acc-unk' }, 'https://api.openai.com/profile': { email: 'unk@charlier.dev' } })}.sig`;
  const parsedUnk = parseCodexAuthObject({ auth_mode: 'chatgpt', tokens: { access_token: unknownJwt, refresh_token: 'rt' } });
  assert.equal(parsedUnk?.planTier, 'UNKNOWN');

  // Distinct API keys sharing prefix/suffix or <=8 chars get unique SHA-256 accountIds
  const apiA = parseCodexAuthObject({ auth_mode: 'apikey', OPENAI_API_KEY: 'sk-1234567-aaa-9999' });
  const apiB = parseCodexAuthObject({ auth_mode: 'apikey', OPENAI_API_KEY: 'sk-1234567-bbb-9999' });
  const apiShortA = parseCodexAuthObject({ auth_mode: 'apikey', OPENAI_API_KEY: 'shortA' });
  const apiShortB = parseCodexAuthObject({ auth_mode: 'apikey', OPENAI_API_KEY: 'shortB' });
  assert.ok(apiA?.accountId && apiB?.accountId && apiA.accountId !== apiB.accountId);
  assert.ok(apiShortA?.accountId && apiShortB?.accountId && apiShortA.accountId !== apiShortB.accountId);
  assert.notEqual(apiShortA.email, apiShortB.email);

  // Custom binary basename matching in isCodexAppServerProcess
  assert.equal(
    values.isCodexAppServerProcess({ spawnfile: '/opt/bin/codex-nightly', spawnargs: ['codex-nightly', 'app-server'], exitCode: null, signalCode: null, killed: false }, false),
    true
  );
  assert.equal(
    values.isCodexAppServerProcess({ spawnfile: '/opt/bin/my-agent', spawnargs: ['my-agent', 'app-server'], exitCode: null, signalCode: null, killed: false }, false, '/opt/bin/my-agent'),
    true
  );

  // 2. Live interactive prompt (/grill-me + command approval) pause + serverRequest/resolved + multi-thread 0% per-thread prose guard
  const { spawn } = nodeRequire('child_process');
  const { PassThrough, Writable } = nodeRequire('stream');
  const script = `
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => {
      buf += d;
      const lines = buf.split('\\n');
      buf = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + '\\n');
        } else if (msg.method === 'thread/loaded/list') {
          process.stdout.write(JSON.stringify({ id: msg.id, result: { data: ['t-grill', 't-picker', 't-approval', 't-limit', 't-prose'] } }) + '\\n');
        } else if (msg.method === 'thread/goal/get') {
          process.stdout.write(JSON.stringify({ id: msg.id, result: { goal: null } }) + '\\n');
        } else if (msg.method === 'turn/interrupt') {
          const tid = msg.params.threadId;
          process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n');
          process.stdout.write(JSON.stringify({ method: 'turn/completed', params: { threadId: tid, turn: { id: msg.params.turnId, status: 'interrupted' } } }) + '\\n');
          process.stdout.write(JSON.stringify({ method: 'thread/status/changed', params: { threadId: tid, status: { type: 'idle' } } }) + '\\n');
        } else if (msg.method === 'thread/resume') {
          process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: msg.params.threadId } } }) + '\\n');
        } else if (msg.method === 'thread/inject_items' || msg.method === 'turn/start') {
          const injectText = msg.method === 'thread/inject_items' ? (msg.params?.items?.[0]?.content?.[0]?.text || '') : '';
          process.stdout.write(JSON.stringify({
            method: 'test/observed',
            params: {
              rpc: msg.method,
              threadId: msg.params.threadId,
              injectText,
              sandboxPolicy: msg.params?.sandboxPolicy || null,
              collaborationMode: msg.params?.collaborationMode || null
            }
          }) + '\\n');
          process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + '\\n');
        }
      }
    });
    process.stderr.write('READY\\n');
  `;
  const oldChild = spawn(process.execPath, ['-e', script], { stdio: ['pipe', 'pipe', 'pipe'] });
  await new Promise((resolve) => {
    const t = setTimeout(resolve, 1500);
    oldChild.stderr.on('data', (chunk) => {
      if (chunk.toString('utf8').includes('READY')) { clearTimeout(t); resolve(); }
    });
  });
  const parserLines = [];
  const parser = new Writable({
    write(chunk, _enc, cb) {
      for (const l of chunk.toString('utf8').split('\n')) {
        if (l.trim()) parserLines.push(l.trim());
      }
      cb();
    }
  });
  oldChild.stdout.pipe(parser, { end: false });
  const svc = new codex.CodexQuotaService();
  svc.graftedRootProc = oldChild;
  svc.graftedCurrentChild = oldChild;
  svc.graftedParser = parser;
  svc.attachStdoutObserver(oldChild);

  try {
    // Seed 5 concurrent active threads + captured runtime settings:
    // - t-grill: waiting on item/tool/requestUserInput (id: 77) with plan collaborationMode -> MUST re-ask cleanly!
    // - t-picker: waiting on item/tool/call request_option_picker (id: 78) -> MUST re-ask cleanly!
    // - t-approval: waiting on item/commandExecution/requestApproval (id: 79) -> MUST stay strictly paused!
    // - t-limit: hit 0% usageLimitExceeded with workspaceWrite sandboxPolicy -> MUST resume preserving sandboxPolicy!
    // - t-prose: actively streaming terminal final_answer prose -> MUST stay paused!
    oldChild.stdin.write(JSON.stringify({
      id: 'ext-1',
      method: 'turn/start',
      params: {
        threadId: 't-grill',
        input: [],
        collaborationMode: { mode: 'plan', settings: { model: 'gpt-5.4' } },
        sandboxPolicy: { type: 'workspaceWrite' }
      }
    }) + '\n');
    oldChild.stdin.write(JSON.stringify({
      id: 'ext-2',
      method: 'turn/start',
      params: {
        threadId: 't-limit',
        input: [],
        sandboxPolicy: { type: 'workspaceWrite' }
      }
    }) + '\n');
    for (const ev of [
      { method: 'turn/started', params: { threadId: 't-grill', turn: { id: 'turn-g' } } },
      { id: 77, method: 'item/tool/requestUserInput', params: { threadId: 't-grill', turnId: 'turn-g', questions: [] } },
      { method: 'turn/started', params: { threadId: 't-picker', turn: { id: 'turn-pk' } } },
      { id: 78, method: 'item/tool/call', params: { threadId: 't-picker', turnId: 'turn-pk', tool: 'request_option_picker', arguments: {} } },
      { method: 'turn/started', params: { threadId: 't-approval', turn: { id: 'turn-ap' } } },
      { id: 79, method: 'item/commandExecution/requestApproval', params: { threadId: 't-approval', turnId: 'turn-ap' } },
      { method: 'turn/started', params: { threadId: 't-limit', turn: { id: 'turn-l' } } },
      { method: 'item/started', params: { threadId: 't-limit', item: { id: 'm-l', type: 'agentMessage', phase: 'final_answer' } } },
      { method: 'turn/started', params: { threadId: 't-prose', turn: { id: 'turn-p' } } },
      { method: 'item/started', params: { threadId: 't-prose', item: { id: 'm-p', type: 'agentMessage', phase: 'final_answer' } } }
    ]) {
      oldChild.stdout.emit('data', Buffer.from(JSON.stringify(ev) + '\n'));
    }
    assert.deepEqual(svc.getWaitingForUserThreadIds().sort(), ['t-approval', 't-grill', 't-picker']);

    // Run forced 0% recovery swap with per-thread skipStreamingProseChats=true and retryUsageLimitChatThreadIds=['t-limit']
    const res = await svc.hotSwapCodexAppServer('chatgpt', {
      continueActiveChats: true,
      skipStreamingProseChats: true,
      remountUi: false,
      isUsageLimitRecovery: true,
      retryUsageLimitChatThreadIds: ['t-limit']
    });
    assert.equal(res, 'swapped');
    await new Promise((r) => setTimeout(r, 80));

    const parsed = parserLines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    const resolvedReqIdx = parsed.findIndex(
      (m) => m.method === 'serverRequest/resolved' && m.params?.threadId === 't-grill' && m.params?.requestId === 77
    );
    const grillCompletedIdx = parsed.findIndex(
      (m) => m.method === 'turn/completed' && m.params?.threadId === 't-grill'
    );
    const resolvedPickerIdx = parsed.findIndex(
      (m) => m.method === 'serverRequest/resolved' && m.params?.threadId === 't-picker' && m.params?.requestId === 78
    );
    const resolvedApprovalIdx = parsed.findIndex(
      (m) => m.method === 'serverRequest/resolved' && m.params?.threadId === 't-approval' && m.params?.requestId === 79
    );
    assert.ok(resolvedReqIdx >= 0, 'must emit serverRequest/resolved for pending interactive /grill-me request');
    assert.ok(grillCompletedIdx > resolvedReqIdx, 'serverRequest/resolved must precede turn/completed so threadStore clears stale prompt cards');
    assert.ok(resolvedPickerIdx >= 0, 'must emit serverRequest/resolved for item/tool/call request_option_picker');
    assert.ok(resolvedApprovalIdx >= 0, 'must emit serverRequest/resolved for pending commandApproval');

    const observedStarts = parsed.filter((m) => m.method === 'test/observed' && m.params?.rpc === 'turn/start');
    const continuedThreads = observedStarts.map((m) => m.params.threadId).sort();
    assert.deepEqual(
      continuedThreads,
      ['t-grill', 't-limit', 't-picker'],
      'must re-ask pure question cards (t-grill, t-picker) and resume t-limit, while strictly pausing t-approval (command approval) and t-prose'
    );
    const grillInject = parsed.find((m) => m.method === 'test/observed' && m.params?.rpc === 'thread/inject_items' && m.params?.threadId === 't-grill');
    assert.match(grillInject?.params?.injectText || '', /Do NOT guess or assume the user's answer/, 'question re-ask must inject strict non-answering developer instruction');
    const limitStart = observedStarts.find((m) => m.params.threadId === 't-limit');
    assert.equal(limitStart?.params?.sandboxPolicy?.type, 'workspaceWrite', 'auto-continued turn/start must preserve workspaceWrite sandboxPolicy (never drop to readOnly)');
    const grillStart = observedStarts.find((m) => m.params.threadId === 't-grill');
    assert.equal(grillStart?.params?.collaborationMode?.mode, 'plan', 'question re-ask turn/start must preserve plan collaborationMode');
  } finally {
    try { oldChild.kill('SIGKILL'); } catch {}
    try { svc.graftedCurrentChild?.kill?.('SIGKILL'); } catch {}
    svc.dispose();
  }
});

test('agy <=1.5.25 vs >=1.5.29 version detection, reconnect+openConversation restore, MCP empty-session & PENDING wait, SendAgentMessage wake verification, and Codex idle-after-limit detection', async () => {
  // 1. Semver boundary (1.5.25 safe vs 1.5.26/1.5.29 destructive) + reconnect routing
  assert.equal(values.isAgyVersionSessionEpochDestructive('1.5.25'), false);
  assert.equal(values.isAgyVersionSessionEpochDestructive('agy version 1.5.25'), false);
  assert.equal(values.isAgyVersionSessionEpochDestructive('1.5.26'), true);
  assert.equal(values.isAgyVersionSessionEpochDestructive('1.5.29'), true);
  assert.equal(values.isAgyVersionSessionEpochDestructive('2.0.0'), true);
  assert.equal(values.isAgyVersionSessionEpochDestructive('no-ver'), null);

  assert.equal(values.resolveAntigravityReconnectNeeded('smart', 'PRO', 'PRO', 'ok', 'ok', false, false), false);
  assert.equal(values.resolveAntigravityReconnectNeeded('smart', 'PRO', 'PRO', 'ok', 'ok', false, true), true);
  assert.equal(values.resolveAntigravityReconnectNeeded('smart', 'UNKNOWN', 'PRO', 'ok', 'ok', false, true), true);
  assert.equal(values.resolveAntigravityReconnectNeeded('ghost', 'PRO', 'PRO', 'ok', 'ok', false, true), false);
  assert.equal(values.resolveAntigravityReconnectNeeded('ghost', 'PRO', 'PRO', 'unverified', 'ok', false, true), true);

  // 2. waitForMcpServersReady handles non-200 error, premature empty newMcpSession(), and real MCP_SERVER_STATUS_PENDING
  const svc = new quota.QuotaService();
  const daemon = { pid: 5001, httpPort: 55001, csrfToken: 'csrf-mcp' };
  let mcpStep = 0;
  svc.queryDaemonRpcWithMeta = async (_d, rpcPath) => {
    if (rpcPath.endsWith('/GetMcpServerStates')) {
      mcpStep++;
      if (mcpStep === 1) return { status: 0, data: null }; // transient error must NOT be treated as ready
      if (mcpStep === 2) return { status: 200, data: { isLoading: false, states: [] } }; // premature empty newMcpSession
      if (mcpStep === 3) return { status: 200, data: { isLoading: false, states: [{ status: 'MCP_SERVER_STATUS_PENDING' }] } };
      return { status: 200, data: { isLoading: false, states: [{ status: 'MCP_SERVER_STATUS_READY' }] } };
    }
    return { status: 0, data: null };
  };
  assert.equal(await svc.waitForMcpServersReady([daemon], 4000, 1), true);
  assert.equal(mcpStep, 4, 'must wait past RPC error, premature empty session, and MCP_SERVER_STATUS_PENDING');

  // 3. resumeAntigravityCascade verifies wake-up after SendAgentMessage 200 OK and falls back if still IDLE
  svc.findAllLiveDaemons = () => [daemon];
  let userMsgCalled = 0;
  svc.queryDaemonRpcWithMeta = async (_d, rpcPath) => {
    if (rpcPath.endsWith('/SendAgentMessage')) return { status: 200, data: {} };
    if (rpcPath.endsWith('/GetAllCascadeTrajectories')) {
      return { status: 200, data: { trajectorySummaries: { 'cid-closed': { status: 'CASCADE_RUN_STATUS_IDLE' } } } };
    }
    if (rpcPath.endsWith('/SendUserCascadeMessage')) {
      userMsgCalled++;
      return { status: 200, data: {} };
    }
    return { status: 0, data: null };
  };
  assert.equal(await svc.resumeAntigravityCascade('cid-closed', 'usage_limit', daemon), 'user-message');
  assert.equal(userMsgCalled, 1, 'must fall back to SendUserCascadeMessage when SendAgentMessage silently fails to wake IDLE cascade');

  userMsgCalled = 0;
  svc.queryDaemonRpcWithMeta = async (_d, rpcPath) => {
    if (rpcPath.endsWith('/SendAgentMessage')) return { status: 200, data: {} };
    if (rpcPath.endsWith('/GetAllCascadeTrajectories')) {
      return { status: 200, data: { trajectorySummaries: { 'cid-woke': { status: 'CASCADE_RUN_STATUS_RUNNING' } } } };
    }
    if (rpcPath.endsWith('/SendUserCascadeMessage')) {
      userMsgCalled++;
      return { status: 200, data: {} };
    }
    return { status: 0, data: null };
  };
  assert.equal(await svc.resumeAntigravityCascade('cid-woke', 'usage_limit', daemon), 'agent-message');
  assert.equal(userMsgCalled, 0, 'must stay on agent-message when cascade transitions to RUNNING');

  // 4. hydrateActiveDaemonInPlace triggers immediate antigravity.reconnect + antigravity.openConversation(restoreCascadeId)
  const executedCommands = [];
  const origExec = vscodeMock.commands.executeCommand;
  vscodeMock.commands.executeCommand = async (cmd, ...args) => {
    executedCommands.push({ cmd, args });
  };
  try {
    svc.findActiveDaemon = () => daemon;
    svc.queryDaemonRpcWithMeta = async (_d, rpcPath) => {
      if (rpcPath.endsWith('/HasAuthToken')) return { status: 200, data: { hasToken: true } };
      if (rpcPath.endsWith('/GetUserStatus')) return { status: 200, data: { userStatus: { email: 'hortense@charlier.dev' } } };
      return { status: 0, data: null };
    };
    const hRes = await svc.hydrateActiveDaemonInPlace('hortense@charlier.dev', undefined, {
      reconnect: true,
      restoreCascadeId: 'chat-restore-42'
    });
    assert.equal(hRes, 'hydrated');
    assert.equal(executedCommands[0]?.cmd, 'antigravity.reconnect');
    await new Promise((r) => setTimeout(r, 350));
    const openCalls = executedCommands.filter(
      (c) => c.cmd === 'antigravity.openConversation' && c.args[0] === 'chat-restore-42'
    );
    assert.equal(
      openCalls.length,
      1,
      'must reopen captured active conversation via antigravity.openConversation exactly once (no blind double-yank)'
    );
  } finally {
    vscodeMock.commands.executeCommand = origExec;
  }

  // 5. Codex observeStdoutStateLine emits usage_limit (not turn_settled) when idle arrives right after retryable usageLimitExceeded
  const cxSvc = new codex.CodexQuotaService();
  const evs = [];
  const unsub = cxSvc.onTurnLifecycleEvent((e) => evs.push(e));
  try {
    cxSvc.observeStdoutStateLine(JSON.stringify({ method: 'turn/started', params: { threadId: 't-race', turn: { id: 'tr-1' } } }));
    cxSvc.observeStdoutStateLine(JSON.stringify({ method: 'error', params: { threadId: 't-race', willRetry: true, error: { codexErrorInfo: 'usageLimitExceeded' } } }));
    cxSvc.observeStdoutStateLine(JSON.stringify({ method: 'thread/status/changed', params: { threadId: 't-race', status: { type: 'idle' } } }));
    assert.equal(evs[evs.length - 1]?.type, 'usage_limit', 'idle after recent usageLimitExceeded must emit usage_limit instead of turn_settled');
  } finally {
    unsub();
    cxSvc.dispose();
  }
});

test('Antigravity busted inactive persistence, full Google auth classification, Free->Pro upgrades, proto3 0.0, and active probe', async () => {
  // 1. ineligibleTiers MUST NOT be masked by allowedTiers; camelCase AuthResult supported
  const valWithAllowed = quota.extractGoogleValidationInfo({
    allowedTiers: [{ id: 'free-tier', isDefault: true }],
    ineligibleTiers: [{ reasonCode: 'VALIDATION_REQUIRED', reasonMessage: 'Verify phone', validationUrl: 'https://accounts.google.com/verify?u=1' }]
  });
  assert.equal(valWithAllowed.isValidationRequired, true, 'allowedTiers must never mask ineligibleTiers VALIDATION_REQUIRED');
  assert.equal(valWithAllowed.validationUrl, 'https://accounts.google.com/verify?u=1');

  const valCamel = quota.extractGoogleValidationInfo({
    verificationRequired: true,
    ineligible: { verificationUrl: 'https://accounts.google.com/qr', message: 'Scan QR' }
  });
  assert.equal(valCamel.isValidationRequired, true);
  assert.equal(valCamel.validationUrl, 'https://accounts.google.com/qr');

  // 2. classifyGoogleAuthFailure catches non-validation agy auth/eligibility errors
  assert.equal(quota.classifyGoogleAuthFailure({ error: { message: 'ACCOUNT_RESTRICTED by policy' } })?.authStatus, 'revoked');
  assert.equal(quota.classifyGoogleAuthFailure({ error: { status: 'PERMISSION_DENIED', details: [{ reason: 'TOS_VIOLATION' }] } })?.errorCode, 'TOS_VIOLATION');
  assert.equal(quota.classifyGoogleAuthFailure({ grpcStatus: '16', grpcMessage: 'UNAUTHENTICATED' })?.authStatus, 'revoked');
  assert.equal(quota.classifyGoogleAuthFailure({ authResult: { headless_auth_required: {} } })?.authStatus, 'revoked');
  assert.equal(quota.classifyGoogleAuthFailure({}, 403), null, 'bare proxy/WAF HTTP 403 must stay transient, not sticky RE-AUTH');
  assert.equal(quota.classifyGoogleAuthFailure({ error: { message: 'Account access denied: re-auth required' } }, 403)?.authStatus, 'revoked');
  assert.equal(quota.classifyGoogleAuthFailure({ ok: true }, 200), null);

  // 3. Busted inactive profile NEVER resets to 'ok' when fetchLicenses returns 200 {} while models/quota are empty
  const svc = new quota.QuotaService();
  let mintCount = 0;
  svc.mintAccessTokenFromRefresh = async () => {
    mintCount++;
    return { ok: true, access_token: 'fresh-at', expires_in: 3600 };
  };
  svc.postCloudCodeJson = async (_at, ep) => {
    if (ep.includes('loadCodeAssist')) return { status: 200, data: { cloudaicompanionProject: 'p1' } };
    if (ep.includes('fetchAvailableModels')) return { status: 200, data: { models: {} } };
    return { status: 200, data: { groups: [] } };
  };
  svc.getAICodeJson = async () => ({ status: 200, data: {} });
  let healthUpdates = [];
  const fakeVault = {
    getProfileAccessToken: () => ({ accessToken: 'cached-at', expiryMs: Date.now() + 600_000 }),
    getProfileRefreshToken: () => 'rt-unverified',
    updateInactiveProfileToken: () => {},
    updateProfileAuthHealth: (_id, h) => { healthUpdates.push(h); return true; },
    updateProfileCachedQuota: () => {}
  };
  await svc.refreshInactiveProfile(
    {
      id: 'busted-1',
      name: 'Busted Standby',
      email: 'busted@charlier.dev',
      authStatus: 'unverified',
      authErrorCode: 'VALIDATION_REQUIRED',
      createdAt: 1,
      updatedAt: 1,
      cachedQuota: { plan: 'PRO', gemini: '50%', claudeGpt: '50%', argon: '--', updatedAt: 1 }
    },
    fakeVault,
    true
  );
  assert.equal(mintCount, 1, 'auth-gate profile must verify refresh_token instead of trusting cached access token');
  assert.equal(healthUpdates.some((h) => h.authStatus === 'ok'), false, 'empty models/quota with fetchLicenses 200 {} must NEVER clear busted authStatus to ok');

  // 4. Multi-license Free -> Pro upgrade while inactive + proto3 omitted 0.0 normalization
  const upgradeSvc = new quota.QuotaService();
  const future3h = new Date(Date.now() + 3 * 3600_000).toISOString();
  upgradeSvc.postCloudCodeJson = async (_at, ep) => {
    if (ep.includes('loadCodeAssist')) {
      return { status: 200, data: { currentTier: { id: 'free-tier' }, cloudaicompanionProject: 'p2' } };
    }
    if (ep.includes('fetchAvailableModels')) {
      return {
        status: 200,
        data: {
          models: {
            'gemini-4-hydrogen-sonar': {
              // Proto3 omits remainingFraction when 0.0!
              quotaInfo: { resetTime: future3h }
            }
          }
        }
      };
    }
    return {
      status: 200,
      data: {
        groups: [
          { displayName: 'Claude & GPT', buckets: [{ window: '5h', remainingFraction: 0.85 }, { window: 'weekly', remainingFraction: 0.9 }] }
        ]
      }
    };
  };
  upgradeSvc.getAICodeJson = async () => ({
    status: 200,
    data: {
      licenses: [
        { tier: { id: 'free-tier', name: 'Free' } },
        { tier: { id: 'g1-pro-tier', name: 'Google AI Pro' } }
      ]
    }
  });
  let upgradedMetric = null;
  const upRes = await upgradeSvc.refreshInactiveProfile(
    {
      id: 'free-to-pro',
      name: 'Upgraded',
      email: 'up@charlier.dev',
      createdAt: 1,
      updatedAt: 1,
      cachedQuota: { plan: 'FREE', gemini: '80%', claudeGpt: '--', argon: '--', updatedAt: 1 }
    },
    {
      getProfileAccessToken: () => ({ accessToken: 'valid-at', expiryMs: Date.now() + 600_000 }),
      getProfileRefreshToken: () => 'rt-up',
      updateInactiveProfileToken: () => {},
      updateProfileAuthHealth: () => true,
      updateProfileCachedQuota: (_id, m) => { upgradedMetric = m; }
    },
    true
  );
  assert.equal(upRes?.plan, 'PRO', 'multi-license g1-pro-tier must upgrade inactive FREE profile to PRO even when currentTier says free-tier');
  assert.equal(upRes?.gemini5h, '0%', 'proto3 omitted 0.0 remainingFraction with resetTime must normalize to 0%');
  assert.equal(upRes?.gemini, '0%');
  assert.equal(upgradedMetric?.plan, 'PRO');

  // 5. Transient loadCodeAssist failure + fetchLicenses 200 {} must NOT downgrade existing PRO -> FREE
  const transientSvc = new quota.QuotaService();
  transientSvc.postCloudCodeJson = async (_at, ep) => {
    if (ep.includes('loadCodeAssist')) return { status: 0, data: null };
    if (ep.includes('fetchAvailableModels')) {
      return { status: 200, data: { models: { 'gemini-4-hydrogen-sonar': { quotaInfo: { remainingFraction: 0.8, resetTime: future3h } } } } };
    }
    return { status: 200, data: { groups: [] } };
  };
  transientSvc.getAICodeJson = async () => ({ status: 200, data: {} });
  const keptPro = await transientSvc.refreshInactiveProfile(
    {
      id: 'keep-pro',
      name: 'Keep Pro',
      email: 'kp@charlier.dev',
      createdAt: 1,
      updatedAt: 1,
      cachedQuota: { plan: 'PRO', gemini: '90%', claudeGpt: '90%', argon: '--', updatedAt: 1 }
    },
    {
      getProfileAccessToken: () => ({ accessToken: 'valid-at', expiryMs: Date.now() + 600_000 }),
      getProfileRefreshToken: () => 'rt-kp',
      updateInactiveProfileToken: () => {},
      updateProfileAuthHealth: () => true,
      updateProfileCachedQuota: () => {}
    },
    true
  );
  assert.equal(keptPro?.plan, 'PRO', 'transient loadCodeAssist failure must preserve cached PRO tier');

  // 6. probeActiveAccountHealth catches invalid_grant and VALIDATION_REQUIRED on click #1 and persists to vault
  const probeSvc = new quota.QuotaService();
  probeSvc.mintAccessTokenFromRefresh = async () => ({ ok: false, revoked: true, errorCode: 'invalid_grant', errorMessage: 'Token has been expired or revoked.' });
  const activePersisted = [];
  const probeRes = await probeSvc.probeActiveAccountHealth(
    {
      getLiveSessionInfo: () => ({ email: 'hero@charlier.dev' }),
      getActiveSessionRefreshTokenAsync: async () => 'rt-dead',
      getProfileRefreshToken: () => 'rt-dead',
      listProfiles: () => [{ id: 'hero-1', email: 'hero@charlier.dev' }],
      updateProfileAuthHealth: (id, h) => { activePersisted.push({ id, ...h }); return true; }
    },
    'hero@charlier.dev',
    'hero-1'
  );
  assert.equal(probeRes, 'revoked');
  assert.equal(activePersisted[0]?.id, 'hero-1');
  assert.equal(activePersisted[0]?.authStatus, 'revoked');
  assert.equal(probeSvc.getActiveAuthHealth('hero@charlier.dev')?.authStatus, 'revoked');
});

test('Codex hardening: 403/deactivated_workspace, GO tier, single-window weekly-only layout, busted heal freeze, TOML section parser, and credits formatting', () => {
  // 1. 403 / deactivated_workspace / FastAPI detail auth classification
  const parsed403 = codex.parseCodexErrorBody(JSON.stringify({ detail: { code: 'deactivated_workspace', message: 'Workspace deactivated' } }));
  assert.equal(parsed403.code, 'deactivated_workspace');
  assert.equal(
    codex.classifyCodexAuthFailure({ statusCode: 403, code: parsed403.code, detailMessage: parsed403.message }, null)?.authStatus,
    'revoked'
  );
  const parsedSusp = codex.parseCodexErrorBody(JSON.stringify({ detail: 'account_suspended' }));
  assert.equal(
    codex.classifyCodexAuthFailure({ statusCode: 401, code: parsedSusp.code, detailMessage: parsedSusp.message }, null)?.authStatus,
    'revoked'
  );

  // 2. Full upstream Codex tier normalization including GO, PRO_LITE, PRO_MAX
  assert.equal(codex.normalizeCodexPlanTier('go'), 'GO');
  assert.equal(codex.normalizeCodexPlanTier('chatgpt_go'), 'GO');
  assert.equal(codex.normalizeCodexPlanTier('prolite'), 'PRO_LITE');
  assert.equal(codex.normalizeCodexPlanTier('promax'), 'PRO_MAX');
  assert.equal(codex.normalizeCodexPlanTier('team_pro'), 'PRO');
  assert.equal(codex.normalizeCodexPlanTier('promo_plus'), 'PLUS');
  assert.equal(values.getPlanTierRank('GO', 'codex') > values.getPlanTierRank('FREE', 'codex'), true, 'GO must outrank FREE');
  assert.equal(values.getPlanTierRank('PLUS', 'codex') > values.getPlanTierRank('GO', 'codex'), true, 'PLUS must outrank GO');

  // 3. Single-window weekly-only (no 5h cap) parsing + credits formatting (no $0.00 / no $$)
  const cxSvc = new codex.CodexQuotaService();
  const weeklyPayload = cxSvc.parseWhamUsagePayload(
    {
      plan_type: 'free',
      rate_limit: {
        primary_window: { used_percent: 22, limit_window_seconds: 604800, reset_after_seconds: 345600 },
        secondary_window: null
      },
      credits: { has_credits: true, balance: '$0.00' }
    },
    { email: 'weekly@charlier.dev', accountId: 'acc-w', planTier: 'FREE', authMode: 'chatgpt' }
  );
  assert.equal(weeklyPayload.metric.codex5h, '--', 'weekly-only plan must not fabricate a 5h cap');
  assert.equal(weeklyPayload.metric.codex7d, '78%');
  assert.equal(weeklyPayload.metric.codex7dWindowMins, 10080);
  assert.equal(weeklyPayload.metric.codexCreditsBalance, undefined, '$0.00 balance must not render as positive credit badge');

  const paidBalancePayload = cxSvc.parseWhamUsagePayload(
    {
      plan_type: 'unknown_future_code',
      rate_limit: {
        primary_window: { used_percent: 10, limit_window_seconds: 18000, reset_after_seconds: 7200 },
        secondary_window: { used_percent: 30, limit_window_seconds: 604800, reset_after_seconds: 200000 }
      },
      credits: { has_credits: true, balance: '$12.50' }
    },
    { email: 'plus@charlier.dev', accountId: 'acc-p', planTier: 'PLUS', authMode: 'chatgpt' }
  );
  assert.equal(paidBalancePayload.metric.plan, 'PLUS', 'UNKNOWN plan_type must fall back to JWT planTier');
  assert.equal(paidBalancePayload.metric.codexCreditsBalance, '$12.50', 'existing $ prefix must not double-prefix to $$12.50');

  // 4. resolveCodexWindowLayout handles both normalized AND legacy snapshots cleanly
  const normLayout = values.resolveCodexWindowLayout(weeklyPayload.metric, 'FREE');
  assert.equal(normLayout.has5h, false);
  assert.equal(normLayout.has7d, true);
  assert.equal(normLayout.singleWindowKind, 'weekly');
  assert.equal(normLayout.statusBarText, '7d 78%');
  const legacyLayout = values.resolveCodexWindowLayout(
    { plan: 'FREE', gemini: '--', claudeGpt: '--', argon: '--', codex5h: '65%', codex5hWindowMins: 10080, codex5hReset: '3d 2h', codex7d: '--', updatedAt: Date.now() },
    'FREE'
  );
  assert.equal(legacyLayout.has5h, false, 'legacy >=24h primary window in codex5h must promote to weekly layout');
  assert.equal(legacyLayout.has7d, true);
  assert.equal(legacyLayout.text7d, '65%');
  assert.equal(legacyLayout.statusBarText, '7d 65%');

  // 5. Section-aware TOML parser ignores nested [table] keys and strips inline comments
  assert.equal(
    codex.readTopLevelCodexCredentialsStore('model = "gpt-5.4"\n[profiles.work]\ncli_auth_credentials_store = "keyring"\n'),
    null,
    'nested table key must NOT be treated as top-level store'
  );
  assert.equal(
    codex.readTopLevelCodexCredentialsStore('# comment\ncli_auth_credentials_store = "keyring" # inline\n[projects]\n'),
    'keyring'
  );

  // 6. CodexVault.listProfiles preserves expired percentages on revoked profiles (DEC-045 freeze)
  const fs = nodeRequire('fs');
  const os = nodeRequire('os');
  const path = nodeRequire('path');
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'charlier-cx-list-'));
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;
  try {
    const profDir = path.join(tmpHome, '.gemini', 'charlier', 'providers', 'codex', 'profiles', 'rev-1');
    fs.mkdirSync(profDir, { recursive: true });
    fs.writeFileSync(
      path.join(profDir, 'metadata.json'),
      JSON.stringify({
        id: 'rev-1',
        provider: 'codex',
        name: 'Revoked Codex',
        email: 'rev@charlier.dev',
        authStatus: 'revoked',
        authErrorCode: 'token_revoked',
        createdAt: 1,
        updatedAt: 1,
        cachedQuota: {
          plan: 'PRO',
          gemini: '12%',
          claudeGpt: '40%',
          argon: '--',
          codex5h: '12%',
          codex5hResetAtMs: Date.now() - 60_000,
          codex7d: '40%',
          codex7dResetAtMs: Date.now() - 60_000,
          updatedAt: Date.now() - 120_000
        }
      }),
      'utf8'
    );
    const cv = new codex.CodexVault();
    const listed = cv.listProfiles();
    assert.equal(listed[0]?.cachedQuota?.codex5h, '12%', 'listProfiles must NOT heal expired windows on revoked Codex profiles');
    assert.equal(listed[0]?.cachedQuota?.codex7d, '40%');
  } finally {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('Best Standby screenshot scenario: Paid-to-Free guard, bottleneck min(5h, 7d) scoring, +5% margin, and last-resort Free fallback', () => {
  const now = Date.now();
  const activePro14 = {
    id: 'act-pro',
    name: 'Sernine Pro',
    email: 'sernine@charlier.dev',
    planOverride: 'PRO',
    cachedQuota: { plan: 'PRO', gemini: '14%', gemini5h: '100%', gemini7d: '14%', claudeGpt: '100%', claude5h: '100%', claude7d: '100%', argon: '--', updatedAt: now }
  };
  const standbyPro15 = {
    id: 'pro-15',
    name: 'Renine Pro',
    email: 'renine@charlier.dev',
    planOverride: 'PRO',
    cachedQuota: { plan: 'PRO', gemini: '15%', gemini5h: '100%', gemini7d: '15%', claudeGpt: '100%', argon: '--', updatedAt: now }
  };
  const standbyPro25 = {
    id: 'pro-25',
    name: 'Hortense Pro',
    email: 'hortense@charlier.dev',
    planOverride: 'PRO',
    cachedQuota: { plan: 'PRO', gemini: '25%', gemini5h: '100%', gemini7d: '25%', claudeGpt: '100%', argon: '--', updatedAt: now }
  };
  const standbyFree97 = {
    id: 'free-97',
    name: 'Charlier Free',
    email: 'free@charlier.dev',
    planOverride: 'FREE',
    cachedQuota: { plan: 'FREE', gemini: '97%', gemini7d: '97%', claudeGpt: '--', argon: '--', updatedAt: now }
  };

  // 1. Exact screenshot: Active PRO 14% + Standby PRO 15% + Free 97% -> hide banner (no Free downgrade, no sideways 15%-vs-14% nag)
  assert.equal(
    values.resolveBestStandbyProfile({
      provider: 'antigravity',
      profiles: [activePro14, standbyPro15, standbyFree97],
      activeProfileId: 'act-pro',
      activeMinPct: 14,
      activeNeedsAction: false,
      activePlan: 'PRO',
      activePrimaryPools: { gemini: 14, claude: 100 }
    }),
    null,
    'must not recommend Free 97% or sideways Pro 15% when active Pro still has 14%'
  );

  // 2. With Pro 25% + Free 97% -> recommends Pro 25% (never Free 97%)
  const pickPro25 = values.resolveBestStandbyProfile({
    provider: 'antigravity',
    profiles: [activePro14, standbyPro15, standbyPro25, standbyFree97],
    activeProfileId: 'act-pro',
    activeMinPct: 14,
    activeNeedsAction: false,
    activePlan: 'PRO',
    activePrimaryPools: { gemini: 14, claude: 100 }
  });
  assert.equal(pickPro25?.profile.id, 'pro-25');
  assert.equal(pickPro25?.scorePct, 25);
  assert.equal(pickPro25?.isFreeFallback, false);

  // 3. Hard 0% on active Pro Gemini with ONLY Free 97% available -> labeled last-resort Free fallback
  const pickFreeEmergency = values.resolveBestStandbyProfile({
    provider: 'antigravity',
    profiles: [activePro14, standbyFree97],
    activeProfileId: 'act-pro',
    activeMinPct: 0,
    activeNeedsAction: false,
    activePlan: 'PRO',
    activePrimaryPools: { gemini: 0, claude: 100 }
  });
  assert.equal(pickFreeEmergency?.profile.id, 'free-97');
  assert.equal(pickFreeEmergency?.isFreeFallback, true);

  // 4. Hard 0% on active Pro Claude with ONLY Free 97% -> null (Free has no Claude pool!)
  assert.equal(
    values.resolveBestStandbyProfile({
      provider: 'antigravity',
      profiles: [activePro14, standbyFree97],
      activeProfileId: 'act-pro',
      activeMinPct: 0,
      activeNeedsAction: false,
      activePlan: 'PRO',
      activePrimaryPools: { gemini: 100, claude: 0 }
    }),
    null,
    'must NEVER fall back to Free when Claude is the depleted pool'
  );

  // 5. Effective min(5h, 7d) beats raw 5h: Pro (5h 65% / 7d 40% = 40%) beats Pro (5h 100% / 7d 2% = 2%) AND beats Ultra 2%
  const proReal40 = {
    id: 'pro-real-40',
    name: 'Pro Real 40',
    email: 'p40@charlier.dev',
    planOverride: 'PRO',
    cachedQuota: { plan: 'PRO', gemini: '40%', gemini5h: '65%', gemini7d: '40%', claudeGpt: '80%', argon: '--', updatedAt: now }
  };
  const proTrap2 = {
    id: 'pro-trap-2',
    name: 'Pro Trap 2',
    email: 'p2@charlier.dev',
    planOverride: 'PRO',
    cachedQuota: { plan: 'PRO', gemini: '2%', gemini5h: '100%', gemini7d: '2%', claudeGpt: '100%', argon: '--', updatedAt: now }
  };
  const ultraTrap2 = {
    id: 'ultra-trap-2',
    name: 'Ultra Trap 2',
    email: 'u2@charlier.dev',
    planOverride: 'ULTRA',
    cachedQuota: { plan: 'ULTRA', gemini: '2%', gemini5h: '100%', gemini7d: '2%', claudeGpt: '100%', argon: '--', updatedAt: now }
  };
  const pickReal40 = values.resolveBestStandbyProfile({
    provider: 'antigravity',
    profiles: [activePro14, proTrap2, ultraTrap2, proReal40],
    activeProfileId: 'act-pro',
    activeMinPct: 0,
    activeNeedsAction: false,
    activePlan: 'PRO',
    activePrimaryPools: { gemini: 0, claude: 100 }
  });
  assert.equal(pickReal40?.profile.id, 'pro-real-40', '40% effective headroom must beat 2% effective headroom even on Ultra');
  assert.equal(pickReal40?.scorePct, 40);

  // 6. Antigravity general / RE-AUTH failover: Pro (5h=65%/7d=40%, C=40%) MUST beat Pro (5h=100%/7d=2%, C=100%)!
  const proReauthReal40 = {
    id: 'pro-reauth-40',
    name: 'Pro Reauth 40',
    email: 'pr40@charlier.dev',
    planOverride: 'PRO',
    cachedQuota: { plan: 'PRO', gemini: '40%', gemini5h: '65%', gemini7d: '40%', claudeGpt: '40%', claude5h: '65%', claude7d: '40%', argon: '--', updatedAt: now }
  };
  const pickOnReauth = values.resolveBestStandbyProfile({
    provider: 'antigravity',
    profiles: [activePro14, proTrap2, proReauthReal40],
    activeProfileId: 'act-pro',
    activeMinPct: 14,
    activeNeedsAction: true,
    activePlan: 'PRO'
  });
  assert.equal(pickOnReauth?.profile.id, 'pro-reauth-40', 'RE-AUTH general failover must not let C=100% average mask a 2% Gemini 7d cliff');
  assert.equal(pickOnReauth?.scorePct, 40);

  // 7. Codex 5h=65% / 7d=40% beats 5h=100% / 7d=2%, and weekly-only (no 5h cap) Codex Hover hides dead 5h Pool column
  const cxAct = { id: 'cx-a', name: 'Act', email: 'cxa@charlier.dev', planOverride: 'PRO', cachedQuota: { plan: 'PRO', codex5h: '0%', codex7d: '10%', updatedAt: now } };
  const cxTrap2 = { id: 'cx-t2', name: 'Trap2', email: 'cxt2@charlier.dev', planOverride: 'PRO', cachedQuota: { plan: 'PRO', codex5h: '100%', codex7d: '2%', updatedAt: now } };
  const cxReal40 = { id: 'cx-r40', name: 'Real40', email: 'cxr40@charlier.dev', planOverride: 'PRO', cachedQuota: { plan: 'PRO', codex5h: '65%', codex7d: '40%', updatedAt: now } };
  const pickCx40 = values.resolveBestStandbyProfile({
    provider: 'codex',
    profiles: [cxAct, cxTrap2, cxReal40],
    activeProfileId: 'cx-a',
    activeMinPct: 0,
    activeNeedsAction: false,
    activePlan: 'PRO'
  });
  assert.equal(pickCx40?.profile.id, 'cx-r40', 'Codex 5h=65%/7d=40% must beat 5h=100%/7d=2%');
  assert.equal(pickCx40?.scorePct, 40);

  const cxSvc = new codex.CodexQuotaService();
  const wkOnly1 = { id: 'wk1', name: 'Weekly One', email: 'w1@charlier.dev', planOverride: 'FREE', cachedQuota: { plan: 'FREE', codex5h: '--', codex7d: '72%', codex7dReset: '4d 12h', codex7dWindowMins: 10080, updatedAt: now } };
  const wkOnly2 = { id: 'wk2', name: 'Weekly Two', email: 'w2@charlier.dev', planOverride: 'FREE', cachedQuota: { plan: 'FREE', codex5h: '--', codex7d: '91%', codex7dReset: '6d 1h', codex7dWindowMins: 10080, updatedAt: now } };
  const wkHover = cxSvc.buildCodexHoverTooltip([wkOnly1, wkOnly2], 'wk1', wkOnly1.cachedQuota, { email: 'w1@charlier.dev', planTier: 'FREE', hasOAuthCreds: true, tokenExpiryDate: null, isExpired: false });
  assert.doesNotMatch(wkHover.value, /5h Pool/, 'weekly-only Codex Hover Matrix must omit dead 5h Pool column');
  assert.match(wkHover.value, /7d Pool/);
  assert.match(wkHover.value, /Weekly allowance \(no 5h cap\)/);
});

test('Wave 3: exhaustive agy/codex tier ladders, capacity-weighted Best Standby, expired-license & single-window inactive fixes, and final wake-up recheck', async () => {
  const svc = new quota.QuotaService();
  const now = Date.now();

  // 1. Exhaustive live agy.exe tier strings
  assert.equal(svc.resolvePlanTier({ id: 'g1-ultra-lite-tier', name: 'Google AI Ultra Lite' }, undefined, false), 'ULTRA_LITE');
  assert.equal(svc.resolvePlanTier({ id: 'gcp-ge-ultra-tier' }, undefined, false), 'ULTRA');
  assert.equal(svc.resolvePlanTier(undefined, { teamsTier: 'TEAMS_TIER_PRO_ULTIMATE' }, false), 'ULTRA');
  assert.equal(svc.resolvePlanTier(undefined, { teamsTier: 'TEAMS_TIER_TEAMS_ULTIMATE' }, false), 'ULTRA');
  assert.equal(svc.resolvePlanTier({ id: 'business_agent_platform_paygo' }, undefined, false), 'ENTERPRISE');
  assert.equal(svc.resolvePlanTier({ id: 'agy-business-paygo-tier' }, undefined, false), 'ENTERPRISE');
  assert.equal(svc.resolvePlanTier({ id: 'gcp-enterprise-tier' }, undefined, false), 'ENTERPRISE');
  assert.equal(svc.resolvePlanTier({ id: 'gdp-premium-tier' }, undefined, false), 'PRO');
  assert.equal(svc.resolvePlanTier({ id: 'consumer-premium' }, undefined, false), 'PRO');
  assert.equal(svc.resolvePlanTier({ id: 'ws-gemini-teams-premium-tier' }, undefined, false), 'PRO');
  assert.equal(svc.resolvePlanTier({ id: 'ws-gemini-teams-standard-tier' }, undefined, false), 'TEAM');
  assert.equal(svc.resolvePlanTier({ id: 'gcp-ge-standard-tier' }, undefined, false), 'TEAM');
  assert.equal(svc.resolvePlanTier({ id: 'ge-workspace-business-standard-tier' }, undefined, false), 'TEAM');
  assert.equal(svc.resolvePlanTier({ id: 'gcp-standard-tier' }, undefined, false), 'TEAM');
  assert.equal(svc.resolvePlanTier({ id: 'standard-tier' }, undefined, false), 'TEAM');
  assert.equal(svc.resolvePlanTier(undefined, { teamsTier: 'TEAMS_TIER_HYBRID' }, false), 'TEAM');
  assert.equal(svc.resolvePlanTier(undefined, { teamsTier: 'TEAMS_TIER_TRIAL' }, false), 'TEAM');
  assert.equal(svc.resolvePlanTier({ id: 'gcp-ge-plus-tier' }, undefined, false), 'PLUS');
  assert.equal(svc.resolvePlanTier({ id: 'free-tier' }, { teamsTier: 'TEAMS_TIER_PRO', planName: 'Pro' }, true), 'FREE');

  // 2. Provider-specific display sorting + formatPlanBadgeLabel
  assert.equal(values.formatPlanBadgeLabel('ULTRA_LITE'), 'ULTRA LITE');
  assert.equal(values.formatPlanBadgeLabel('PRO_MAX'), 'PRO MAX');
  assert.equal(values.formatPlanBadgeLabel('PRO_LITE'), 'PRO LITE');
  assert.equal(values.formatPlanBadgeLabel('API_KEY'), 'API_KEY');

  const agySorted = values.sortProfilesForDisplay(
    [
      { id: 'f', name: 'F', email: 'f@charlier.dev', planOverride: 'FREE', updatedAt: now },
      { id: 'pl', name: 'Pl', email: 'pl@charlier.dev', planOverride: 'PLUS', updatedAt: now },
      { id: 'tm', name: 'Tm', email: 'tm@charlier.dev', planOverride: 'TEAM', updatedAt: now },
      { id: 'pr', name: 'Pr', email: 'pr@charlier.dev', planOverride: 'PRO', updatedAt: now },
      { id: 'en', name: 'En', email: 'en@charlier.dev', planOverride: 'ENTERPRISE', updatedAt: now },
      { id: 'ul', name: 'Ul', email: 'ul@charlier.dev', planOverride: 'ULTRA_LITE', updatedAt: now },
      { id: 'u', name: 'U', email: 'u@charlier.dev', planOverride: 'ULTRA', updatedAt: now }
    ],
    null,
    null,
    null,
    'antigravity'
  );
  assert.deepEqual(agySorted.map((p) => p.id), ['u', 'ul', 'en', 'pr', 'tm', 'pl', 'f']);

  const cxSorted = values.sortProfilesForDisplay(
    [
      { id: 'f', name: 'F', email: 'f@charlier.dev', planOverride: 'FREE', updatedAt: now },
      { id: 'go', name: 'Go', email: 'go@charlier.dev', planOverride: 'GO', updatedAt: now },
      { id: 'pl', name: 'Pl', email: 'pl@charlier.dev', planOverride: 'PLUS', updatedAt: now },
      { id: 'ed', name: 'Ed', email: 'ed@charlier.dev', planOverride: 'EDU', updatedAt: now },
      { id: 'tm', name: 'Tm', email: 'tm@charlier.dev', planOverride: 'TEAM', updatedAt: now },
      { id: 'en', name: 'En', email: 'en@charlier.dev', planOverride: 'ENTERPRISE', updatedAt: now },
      { id: 'prl', name: 'PrL', email: 'prl@charlier.dev', planOverride: 'PRO_LITE', updatedAt: now },
      { id: 'pr', name: 'Pr', email: 'pr@charlier.dev', planOverride: 'PRO', updatedAt: now },
      { id: 'pmx', name: 'PrM', email: 'pmx@charlier.dev', planOverride: 'PRO_MAX', updatedAt: now }
    ],
    null,
    null,
    null,
    'codex'
  );
  assert.deepEqual(cxSorted.map((p) => p.id), ['pmx', 'pr', 'prl', 'en', 'tm', 'ed', 'pl', 'go', 'f']);

  // 3. Capacity-weighted Best Standby across Antigravity & Codex
  const agyAct0 = { id: 'a0', name: 'Act', email: 'a0@charlier.dev', planOverride: 'PRO', cachedQuota: { plan: 'PRO', gemini: '0%', claudeGpt: '0%', updatedAt: now } };
  const agyUltra30 = { id: 'u30', name: 'Ultra 30', email: 'u30@charlier.dev', planOverride: 'ULTRA', cachedQuota: { plan: 'ULTRA', gemini: '30%', claudeGpt: '30%', updatedAt: now } };
  const agyUltra20 = { id: 'u20', name: 'Ultra 20', email: 'u20@charlier.dev', planOverride: 'ULTRA', cachedQuota: { plan: 'ULTRA', gemini: '20%', claudeGpt: '20%', updatedAt: now } };
  const agyUltraLite60 = { id: 'ul60', name: 'Ultra Lite 60', email: 'ul60@charlier.dev', planOverride: 'ULTRA_LITE', cachedQuota: { plan: 'ULTRA_LITE', gemini: '60%', claudeGpt: '60%', updatedAt: now } };
  const agyPro100 = { id: 'p100', name: 'Pro 100', email: 'p100@charlier.dev', planOverride: 'PRO', cachedQuota: { plan: 'PRO', gemini: '100%', claudeGpt: '100%', updatedAt: now } };

  assert.equal(
    values.resolveBestStandbyProfile({
      provider: 'antigravity',
      profiles: [agyAct0, agyPro100, agyUltra30],
      activeProfileId: 'a0',
      activeMinPct: 0,
      activeNeedsAction: false
    })?.profile.id,
    'u30',
    'Ultra 30% (120) must beat Pro 100% (100)'
  );
  assert.equal(
    values.resolveBestStandbyProfile({
      provider: 'antigravity',
      profiles: [agyAct0, agyPro100, agyUltra20],
      activeProfileId: 'a0',
      activeMinPct: 0,
      activeNeedsAction: false
    })?.profile.id,
    'p100',
    'Pro 100% (100) must beat Ultra 20% (80)'
  );
  assert.equal(
    values.resolveBestStandbyProfile({
      provider: 'antigravity',
      profiles: [agyAct0, agyPro100, agyUltraLite60],
      activeProfileId: 'a0',
      activeMinPct: 0,
      activeNeedsAction: false
    })?.profile.id,
    'ul60',
    'Ultra Lite 60% (132) must beat Pro 100% (100)'
  );

  const cxAct0 = { id: 'c0', name: 'Act', email: 'c0@charlier.dev', planOverride: 'PLUS', cachedQuota: { plan: 'PLUS', codex5h: '0%', codex7d: '0%', updatedAt: now } };
  const cxProMax70 = { id: 'pm70', name: 'Pro Max 70', email: 'pm70@charlier.dev', planOverride: 'PRO_MAX', cachedQuota: { plan: 'PRO_MAX', codex5h: '70%', codex7d: '70%', updatedAt: now } };
  const cxPro100 = { id: 'p100', name: 'Pro 100', email: 'p100@charlier.dev', planOverride: 'PRO', cachedQuota: { plan: 'PRO', codex5h: '100%', codex7d: '100%', updatedAt: now } };
  const cxPro16 = { id: 'p16', name: 'Pro 16', email: 'p16@charlier.dev', planOverride: 'PRO', cachedQuota: { plan: 'PRO', codex5h: '16%', codex7d: '16%', updatedAt: now } };
  const cxProLite48 = { id: 'pl48', name: 'Pro Lite 48', email: 'pl48@charlier.dev', planOverride: 'PRO_LITE', cachedQuota: { plan: 'PRO_LITE', codex5h: '48%', codex7d: '48%', updatedAt: now } };
  const cxGo100 = { id: 'go100', name: 'Go 100', email: 'go100@charlier.dev', planOverride: 'GO', cachedQuota: { plan: 'GO', codex5h: '100%', codex7d: '100%', updatedAt: now } };
  const cxFree100 = { id: 'fr100', name: 'Free 100', email: 'fr100@charlier.dev', planOverride: 'FREE', cachedQuota: { plan: 'FREE', codex5h: '100%', codex7d: '100%', updatedAt: now } };

  assert.equal(
    values.resolveBestStandbyProfile({
      provider: 'codex',
      profiles: [cxAct0, cxPro100, cxProMax70],
      activeProfileId: 'c0',
      activeMinPct: 0,
      activeNeedsAction: false
    })?.profile.id,
    'pm70',
    'Codex Pro Max 70% (315) must beat Pro 100% (300)'
  );
  assert.equal(
    values.resolveBestStandbyProfile({
      provider: 'codex',
      profiles: [cxAct0, cxPro16, cxProLite48],
      activeProfileId: 'c0',
      activeMinPct: 0,
      activeNeedsAction: false
    })?.profile.id,
    'pl48',
    'Codex Pro Lite 48% (86.4) must beat Pro 16% (48)'
  );
  assert.equal(
    values.resolveBestStandbyProfile({
      provider: 'codex',
      profiles: [cxAct0, cxFree100, cxGo100],
      activeProfileId: 'c0',
      activeMinPct: 0,
      activeNeedsAction: false
    })?.profile.id,
    'go100',
    'Codex Go 100% (paid-lite) must beat Free 100%'
  );
  assert.equal(
    values.isProfileEligibleForFailoverRail({
      provider: 'codex',
      activeProfile: cxAct0,
      activePlan: 'PLUS',
      candidate: cxGo100
    }).eligible,
    true,
    'Codex GO is a paid tier and eligible on Paid Relay Rail'
  );

  // 4. refreshInactiveProfile: skip expired licenses, preserve weekly-only paid Claude without fabricating gemini5h, and clear stale 5h on FREE
  const future7d = new Date(now + 4 * 86_400_000).toISOString();
  const pastIso = new Date(now - 60_000).toISOString();
  let updatedQuota = null;
  const mockVault = {
    getProfileAccessToken: () => ({ accessToken: 'at-ok', expiryMs: now + 3_600_000 }),
    getProfileRefreshToken: () => 'rt-ok',
    updateInactiveProfileToken: () => {},
    updateProfileCachedQuota: (_id, q) => { updatedQuota = q; },
    updateProfileAuthHealth: () => true
  };
  svc.postCloudCodeJson = async (_tok, endpoint) => {
    if (endpoint.includes('loadCodeAssist')) return { status: 500, data: null };
    if (endpoint.includes('fetchAvailableModels')) {
      return { status: 200, data: { models: { 'gemini-4-hydrogen': { quotaInfo: { remainingFraction: 1, resetTime: future7d } } } } };
    }
    if (endpoint.includes('retrieveUserQuotaSummary')) {
      return {
        status: 200,
        data: {
          groups: [
            { displayName: 'Claude & GPT', buckets: [{ window: 'weekly', remainingFraction: 0.85, resetTime: future7d }] }
          ]
        }
      };
    }
    return { status: 200, data: {} };
  };
  svc.getAICodeJson = async () => ({
    status: 200,
    data: {
      licenses: [
        { userTier: 'g1-ultra-tier', status: 'EXPIRED', expirationTime: pastIso },
        { userTier: 'free-tier', active: true }
      ]
    }
  });
  const weeklyPaidRes = await svc.refreshInactiveProfile(
    { id: 'wk-paid', name: 'Weekly Paid', email: 'wp@charlier.dev', updatedAt: now },
    mockVault,
    true
  );
  assert.equal(weeklyPaidRes?.plan, 'PRO', 'weekly-only Claude pool must keep paid tier even when loadCodeAssist fails and Ultra license is expired');
  assert.equal(weeklyPaidRes?.gemini5h, undefined, 'weekly-only paid account at 100% must NOT fabricate a 5h bar');
  assert.equal(weeklyPaidRes?.gemini7d, '100%');
  assert.equal(updatedQuota?.claude7d, '85%');

  // Pro -> Free downgrade under weekly horizon must drop stale gemini5h='100%'
  svc.postCloudCodeJson = async (_tok, endpoint) => {
    if (endpoint.includes('loadCodeAssist')) return { status: 200, data: { currentTier: { id: 'free-tier' } } };
    if (endpoint.includes('fetchAvailableModels')) {
      return { status: 200, data: { models: { 'gemini-4-hydrogen': { quotaInfo: { remainingFraction: 0.72, resetTime: future7d } } } } };
    }
    return { status: 200, data: { groups: [] } };
  };
  svc.getAICodeJson = async () => ({ status: 200, data: { licenses: [] } });
  const downgradedRes = await svc.refreshInactiveProfile(
    {
      id: 'down-free',
      name: 'Down Free',
      email: 'df@charlier.dev',
      updatedAt: now,
      cachedQuota: { plan: 'PRO', gemini: '100%', gemini5h: '100%', gemini5hReset: future7d, claudeGpt: '100%', argon: '--', updatedAt: now - 60_000 }
    },
    mockVault,
    true
  );
  assert.equal(downgradedRes?.plan, 'FREE');
  assert.equal(downgradedRes?.gemini5h, undefined, 'FREE weekly-only profile must clear stale gemini5h after Pro -> Free downgrade');
  assert.equal(downgradedRes?.gemini5hReset, undefined);

  // 5. resumeAntigravityCascade re-checks after the final 450ms sleep before falling back to SendUserCascadeMessage
  let trajChecks = 0;
  let userFallbackCalls = 0;
  svc.queryDaemonRpcWithMeta = async (_d, rpcPath) => {
    if (rpcPath.includes('SendAgentMessage')) return { status: 200, grpcStatus: '0', data: {} };
    if (rpcPath.includes('SendUserCascadeMessage')) {
      userFallbackCalls++;
      return { status: 200, grpcStatus: '0', data: {} };
    }
    return { status: 200, data: {} };
  };
  svc.fetchCascadeTrajectoriesForDaemon = async () => {
    trajChecks++;
    return {
      'cid-late-wake': {
        status: trajChecks >= 3 ? 'CASCADE_RUN_STATUS_RUNNING' : 'CASCADE_RUN_STATUS_IDLE'
      }
    };
  };
  const wakeOutcome = await svc.resumeAntigravityCascade('cid-late-wake', 'usage_limit', { httpPort: 9999, csrfToken: 'tok' });
  assert.equal(wakeOutcome, 'agent-message', 'cascade waking up during final 450ms sleep must NOT trigger duplicate SendUserCascadeMessage');
  assert.equal(trajChecks, 3);
  assert.equal(userFallbackCalls, 0);

  // 6. formatAntigravityStatusBarSummary heals expired stale snapshots for healthy profiles and freezes heal for busted ones
  const expiredReset = new Date(now - 60_000).toISOString();
  const healedSb = values.formatAntigravityStatusBarSummary({
    activeProfile: {
      id: 's1',
      name: 'Healed',
      email: 'h@charlier.dev',
      planOverride: 'PRO',
      authStatus: 'ok',
      cachedQuota: { plan: 'PRO', gemini: '0%', gemini5h: '0%', gemini5hReset: expiredReset, gemini7d: '100%', claudeGpt: '100%', argon: '--', updatedAt: now - 300_000 }
    },
    liveEmail: 'h@charlier.dev',
    quota: null,
    liveMetrics: null
  });
  assert.equal(healedSb.quotaText, 'G 100% · C 100%', 'healthy expired stale cache must heal on Status Bar');

  const bustedSb = values.formatAntigravityStatusBarSummary({
    activeProfile: {
      id: 's2',
      name: 'Busted',
      email: 'b@charlier.dev',
      planOverride: 'PRO',
      authStatus: 'revoked',
      cachedQuota: { plan: 'PRO', gemini: '0%', gemini5h: '0%', gemini5hReset: expiredReset, gemini7d: '100%', claudeGpt: '100%', argon: '--', updatedAt: now - 300_000 }
    },
    liveEmail: 'b@charlier.dev',
    quota: null,
    liveMetrics: null
  });
  assert.equal(bustedSb.quotaText, 'G 0% · C 100%', 'busted stale cache must stay frozen on Status Bar');
});

test('5h pool 7d-cap preservation, <=6h weekly-reset protection, <=5% cliff Free fallback, and weekly-first/single-window tie-breaking across Antigravity & Codex', async () => {
  const svc = new quota.QuotaService();
  const now = Date.now();
  const in21m = new Date(now + 21 * 60_000).toISOString();
  const past2m = new Date(now - 2 * 60_000).toISOString();

  // 1. Live parseMetrics on dual-window PRO when Gemini 7d=0% and Google omits gemini-5h while Claude has 5h
  const liveDualDepleted = svc.parseMetrics({
    email: 'pro@charlier.dev',
    tier: 'Pro Plan',
    planTier: 'PRO',
    hasArgonGroup: false,
    fetchedAt: now,
    groups: [
      {
        displayName: 'Gemini Models',
        description: '',
        buckets: [{ bucketId: 'gemini-weekly', displayName: 'Weekly', description: '', window: 'weekly', remainingFraction: 0, resetTime: in21m }]
      },
      {
        displayName: 'Claude and GPT models',
        description: '',
        buckets: [
          { bucketId: '3p-5h', displayName: '5h', description: '', window: '5h', remainingFraction: 1 },
          { bucketId: '3p-weekly', displayName: 'Weekly', description: '', window: 'weekly', remainingFraction: 1 }
        ]
      }
    ]
  });
  assert.equal(liveDualDepleted.gemini7d, '0%');
  assert.equal(liveDualDepleted.gemini5h, '0%', 'dual-window PRO must keep gemini5h pinned when 7d=0%');
  assert.equal(liveDualDepleted.gemini5hCappedBy7d, true);
  assert.equal(liveDualDepleted.gemini5hReset, undefined);
  const gWinDual = values.resolveAntigravityPoolWindows(liveDualDepleted, 'gemini');
  assert.equal(gWinDual.has5h, true);
  assert.equal(gWinDual.has7d, true);
  assert.equal(gWinDual.is5hCappedBy7d, true);
  assert.equal(gWinDual.capWindow, '7d', 'dial subtitle must report 7d cap instead of 5h + 7d or bare 7d');

  // Genuine single-window weekly-only account (NO 5h buckets on Gemini OR Claude) at 7d=0% must NOT fabricate 5h
  const liveSingleDepleted = svc.parseMetrics({
    email: 'wk@charlier.dev',
    tier: 'Pro Plan',
    planTier: 'PRO',
    hasArgonGroup: false,
    fetchedAt: now,
    groups: [
      {
        displayName: 'Gemini Models',
        description: '',
        buckets: [{ bucketId: 'gemini-weekly', displayName: 'Weekly', description: '', window: 'weekly', remainingFraction: 0, resetTime: in21m }]
      },
      {
        displayName: 'Claude and GPT models',
        description: '',
        buckets: [{ bucketId: '3p-weekly', displayName: 'Weekly', description: '', window: 'weekly', remainingFraction: 0.8 }]
      }
    ]
  });
  assert.equal(liveSingleDepleted.gemini5h, undefined, 'true single-window account at 7d=0% must NOT fabricate gemini5h');
  assert.equal(liveSingleDepleted.gemini5hCappedBy7d, undefined);

  // 2. refreshInactiveProfile keeps <=6h weekly reset classified as 7d (never stamps 7d reset onto gemini5hReset)
  svc.postCloudCodeJson = async (_tok, ep) => {
    if (ep.includes('loadCodeAssist')) return { status: 200, data: { paidTier: { id: 'g1-pro-tier' } } };
    if (ep.includes('fetchAvailableModels')) {
      return { status: 200, data: { models: { 'gemini-4-hydrogen': { quotaInfo: { resetTime: in21m } } } } };
    }
    if (ep.includes('retrieveUserQuotaSummary')) {
      return {
        status: 200,
        data: {
          groups: [
            {
              displayName: 'Claude and GPT models',
              buckets: [
                { window: '5h', remainingFraction: 1 },
                { window: 'weekly', remainingFraction: 0.5 }
              ]
            }
          ]
        }
      };
    }
    return { status: 200, data: {} };
  };
  svc.getAICodeJson = async () => ({ status: 200, data: { licenses: [] } });
  const mockVault = {
    getProfileAccessToken: () => ({ accessToken: 'at-ok', expiryMs: now + 3_600_000 }),
    getProfileRefreshToken: () => 'rt-ok',
    updateInactiveProfileToken: () => {},
    updateProfileCachedQuota: () => {},
    updateProfileAuthHealth: () => true
  };
  const inactiveDepleted = await svc.refreshInactiveProfile(
    {
      id: 'dep-pro',
      name: 'Depleted Pro',
      email: 'dep@charlier.dev',
      updatedAt: now,
      cachedQuota: {
        plan: 'PRO',
        gemini: '0%',
        gemini5h: '0%',
        gemini5hCappedBy7d: true,
        gemini7d: '0%',
        gemini7dReset: in21m,
        claudeGpt: '50%',
        claude5h: '100%',
        claude7d: '50%',
        argon: '--',
        updatedAt: now - 60_000
      }
    },
    mockVault,
    true
  );
  assert.equal(inactiveDepleted?.gemini7d, '0%');
  assert.equal(inactiveDepleted?.gemini7dReset, in21m);
  assert.equal(inactiveDepleted?.gemini5h, '0%');
  assert.equal(inactiveDepleted?.gemini5hCappedBy7d, true);
  assert.equal(inactiveDepleted?.gemini5hReset, undefined, '<=6h weekly reset matching gemini7dReset must NEVER be stamped onto gemini5hReset');

  // 3. healExpiredAntigravityMetricCore self-heals corrupted duplicate-timestamp snapshots AND unlocks 5h when 7d expires
  const selfHealed = values.healExpiredAntigravityMetricCore(
    {
      plan: 'PRO',
      gemini: '0%',
      gemini5h: '0%',
      gemini5hReset: in21m,
      gemini7d: '0%',
      gemini7dReset: in21m,
      claudeGpt: '49%',
      argon: '--',
      updatedAt: now - 60_000
    },
    'PRO'
  );
  assert.equal(selfHealed?.gemini5hReset, undefined, 'corrupted duplicate 7d timestamp on gemini5hReset must self-heal');
  assert.equal(selfHealed?.gemini5hCappedBy7d, true);

  const unlockedAfter7d = values.healExpiredAntigravityMetricCore(
    {
      plan: 'PRO',
      gemini: '0%',
      gemini5h: '0%',
      gemini5hCappedBy7d: true,
      gemini7d: '0%',
      gemini7dReset: past2m,
      claudeGpt: '100%',
      argon: '--',
      updatedAt: now - 300_000
    },
    'PRO'
  );
  assert.equal(unlockedAfter7d?.gemini7d, '100%');
  assert.equal(unlockedAfter7d?.gemini5h, '100%', 'expiring 7d lock must unlock capped 5h back to 100%');
  assert.equal(unlockedAfter7d?.gemini5hCappedBy7d, undefined);

  // 4. Image 2 scenario: Active PRO at 1% weekly / 43% 5h + exhausted Pro + Free 96% -> recommends Free 96%!
  const activePro1 = {
    id: 'act-1',
    name: 'Active Pro 1%',
    email: 'a1@charlier.dev',
    planOverride: 'PRO',
    cachedQuota: { plan: 'PRO', gemini: '1%', gemini5h: '43%', gemini7d: '1%', claudeGpt: '71%', claude5h: '71%', claude7d: '85%', argon: '--', updatedAt: now }
  };
  const proZero = {
    id: 'pro-0',
    name: 'Pro Zero',
    email: 'p0@charlier.dev',
    planOverride: 'PRO',
    cachedQuota: { plan: 'PRO', gemini: '0%', gemini5h: '0%', gemini5hCappedBy7d: true, gemini7d: '0%', claudeGpt: '100%', argon: '--', updatedAt: now }
  };
  const proCliff2 = {
    id: 'pro-2',
    name: 'Pro Cliff 2%',
    email: 'p2@charlier.dev',
    planOverride: 'PRO',
    cachedQuota: { plan: 'PRO', gemini: '2%', gemini5h: '100%', gemini7d: '2%', claudeGpt: '100%', argon: '--', updatedAt: now }
  };
  const proPaid8 = {
    id: 'pro-8',
    name: 'Pro Paid 8%',
    email: 'p8@charlier.dev',
    planOverride: 'PRO',
    cachedQuota: { plan: 'PRO', gemini: '8%', gemini5h: '100%', gemini7d: '8%', claudeGpt: '100%', argon: '--', updatedAt: now }
  };
  const free96 = {
    id: 'free-96',
    name: 'Free 96',
    email: 'f96@charlier.dev',
    planOverride: 'FREE',
    cachedQuota: { plan: 'FREE', gemini: '96%', gemini7d: '96%', claudeGpt: '--', argon: '--', updatedAt: now }
  };

  const pickFreeAt1 = values.resolveBestStandbyProfile({
    provider: 'antigravity',
    profiles: [activePro1, proZero, free96],
    activeProfileId: 'act-1',
    activeMinPct: 1,
    activeNeedsAction: false,
    activePlan: 'PRO',
    activePrimaryPools: { gemini: 1, claude: 71 }
  });
  assert.equal(pickFreeAt1?.profile.id, 'free-96', '1% weekly blowout cliff with exhausted Paid must surface Free 96% fallback');
  assert.equal(pickFreeAt1?.isFreeFallback, true);

  // Cliff-vs-cliff: 2% Paid cliff must NOT block a 96% Free rescue when active is 1%
  const pickFreeOverCliff = values.resolveBestStandbyProfile({
    provider: 'antigravity',
    profiles: [activePro1, proCliff2, free96],
    activeProfileId: 'act-1',
    activeMinPct: 1,
    activeNeedsAction: false,
    activePlan: 'PRO',
    activePrimaryPools: { gemini: 1, claude: 71 }
  });
  assert.equal(pickFreeOverCliff?.profile.id, 'free-96', 'healthy Free 96% must beat a <=5% Paid blowout cliff');
  assert.equal(pickFreeOverCliff?.isFreeFallback, true);

  // Paid > 5% (8%) STILL beats Free 96%
  const pickPaid8OverFree = values.resolveBestStandbyProfile({
    provider: 'antigravity',
    profiles: [activePro1, proPaid8, free96],
    activeProfileId: 'act-1',
    activeMinPct: 1,
    activeNeedsAction: false,
    activePlan: 'PRO',
    activePrimaryPools: { gemini: 1, claude: 71 }
  });
  assert.equal(pickPaid8OverFree?.profile.id, 'pro-8', 'Paid standby above >5% cliff must still beat Free 96%');
  assert.equal(pickPaid8OverFree?.isFreeFallback, false);

  // Claude 1% cliff NEVER suggests Free (uses Paid 2% instead)
  const pickClaudePaid = values.resolveBestStandbyProfile({
    provider: 'antigravity',
    profiles: [
      { ...activePro1, cachedQuota: { ...activePro1.cachedQuota, gemini: '80%', claudeGpt: '1%', claude7d: '1%' } },
      { ...proCliff2, cachedQuota: { ...proCliff2.cachedQuota, claudeGpt: '3%', claude7d: '3%' } },
      free96
    ],
    activeProfileId: 'act-1',
    activeMinPct: 1,
    activeNeedsAction: false,
    activePlan: 'PRO',
    activePrimaryPools: { gemini: 80, claude: 1 }
  });
  assert.equal(pickClaudePaid?.profile.id, 'pro-2', 'Claude cliff must never fall back to Free');

  // 5. Codex 1% weekly + 43% 5h AND single-window 3% active -> recommends Free 96% when no Paid > 5% exists
  const cxAct1 = { id: 'c1', name: 'Cx1', email: 'c1@charlier.dev', planOverride: 'PRO', cachedQuota: { plan: 'PRO', codex5h: '43%', codex7d: '1%', updatedAt: now } };
  const cxZero = { id: 'c0', name: 'Cx0', email: 'c0@charlier.dev', planOverride: 'PRO', cachedQuota: { plan: 'PRO', codex5h: '100%', codex7d: '0%', updatedAt: now } };
  const cxFree96 = { id: 'cf96', name: 'CxFree', email: 'cf@charlier.dev', planOverride: 'FREE', cachedQuota: { plan: 'FREE', codex5h: '--', codex7d: '96%', codex7dWindowMins: 10080, updatedAt: now } };
  const pickCxFree = values.resolveBestStandbyProfile({
    provider: 'codex',
    profiles: [cxAct1, cxZero, cxFree96],
    activeProfileId: 'c1',
    activeMinPct: 1,
    activeNeedsAction: false,
    activePlan: 'PRO'
  });
  assert.equal(pickCxFree?.profile.id, 'cf96', 'Codex 1% weekly cliff must surface labeled Free 96% fallback when no Paid >5% exists');
  assert.equal(pickCxFree?.isFreeFallback, true);

  // 6. Weekly-first tie-breaker & unthrottled single-window tie-breaker (Antigravity + Codex)
  const agy5h30Wk80 = { id: 'wk-80', name: 'Wk80', email: 'w80@charlier.dev', planOverride: 'PRO', cachedQuota: { plan: 'PRO', gemini: '30%', gemini5h: '30%', gemini7d: '80%', claudeGpt: '100%', argon: '--', updatedAt: now } };
  const agy5h100Wk30 = { id: 'wk-30', name: 'Wk30', email: 'w30@charlier.dev', planOverride: 'PRO', cachedQuota: { plan: 'PRO', gemini: '30%', gemini5h: '100%', gemini7d: '30%', claudeGpt: '100%', argon: '--', updatedAt: now } };
  assert.equal(
    values.resolveBestStandbyProfile({
      provider: 'antigravity',
      profiles: [activePro1, agy5h100Wk30, agy5h30Wk80],
      activeProfileId: 'act-1',
      activeMinPct: 1,
      activeNeedsAction: false,
      activePlan: 'PRO',
      activePrimaryPools: { gemini: 1, claude: 71 }
    })?.profile.id,
    'wk-80',
    'Antigravity tie-break must prefer 5h=30%/7d=80% over 5h=100%/7d=30%'
  );

  const cx5h30Wk80 = { id: 'cx-wk80', name: 'CxWk80', email: 'cw80@charlier.dev', planOverride: 'PRO', cachedQuota: { plan: 'PRO', codex5h: '30%', codex7d: '80%', updatedAt: now } };
  const cx5h100Wk30 = { id: 'cx-wk30', name: 'CxWk30', email: 'cw30@charlier.dev', planOverride: 'PRO', cachedQuota: { plan: 'PRO', codex5h: '100%', codex7d: '30%', updatedAt: now } };
  assert.equal(
    values.resolveBestStandbyProfile({
      provider: 'codex',
      profiles: [cxAct1, cx5h100Wk30, cx5h30Wk80],
      activeProfileId: 'c1',
      activeMinPct: 1,
      activeNeedsAction: false,
      activePlan: 'PRO'
    })?.profile.id,
    'cx-wk80',
    'Codex tie-break must prefer 5h=30%/7d=80% over 5h=100%/7d=30%'
  );

  // Unthrottled single-window (7d=70%, no 5h cap) beats 5h=100%/7d=70%, while 5h=70%/7d=100% beats 7d=70%
  const cxSingle70 = { id: 'cx-sw70', name: 'Single70', email: 'sw70@charlier.dev', planOverride: 'FREE', cachedQuota: { plan: 'FREE', codex5h: '--', codex7d: '70%', codex7dWindowMins: 10080, updatedAt: now } };
  const cxDual100_70 = { id: 'cx-d10070', name: 'Dual100_70', email: 'd1@charlier.dev', planOverride: 'FREE', cachedQuota: { plan: 'FREE', codex5h: '100%', codex7d: '70%', updatedAt: now } };
  const cxDual70_100 = { id: 'cx-d70100', name: 'Dual70_100', email: 'd2@charlier.dev', planOverride: 'FREE', cachedQuota: { plan: 'FREE', codex5h: '70%', codex7d: '100%', updatedAt: now } };
  assert.equal(
    values.resolveBestStandbyProfile({
      provider: 'codex',
      profiles: [cxAct1, cxDual100_70, cxSingle70],
      activeProfileId: 'c1',
      activeMinPct: 1,
      activeNeedsAction: false,
      activePlan: 'PRO'
    })?.profile.id,
    'cx-sw70',
    'unthrottled single-window 7d=70% must beat 5h=100%/7d=70% on tie'
  );
  assert.equal(
    values.resolveBestStandbyProfile({
      provider: 'codex',
      profiles: [cxAct1, cxSingle70, cxDual70_100],
      activeProfileId: 'c1',
      activeMinPct: 1,
      activeNeedsAction: false,
      activePlan: 'PRO'
    })?.profile.id,
    'cx-d70100',
    'higher 7d reserve (5h=70%/7d=100%) must beat single-window 7d=70% on tie'
  );
});

test('Codex Cut Now prioritizes active multi-MB/MCP chat on thread/resume (>2.5s), handles >200ms goal/get, and clears prose on webSearch item/started', async () => {
  const { spawn } = nodeRequire('child_process');
  const { Writable } = nodeRequire('stream');

  const oldScript = [
    "setTimeout(() => process.exit(0), 12000).unref();",
    "let buf='';",
    "process.stdin.on('data', d => {",
    "  buf += d.toString('utf8');",
    "  const lines = buf.split('\\n'); buf = lines.pop() ?? '';",
    "  for (const l of lines) {",
    "    if (!l.trim()) continue;",
    "    const msg = JSON.parse(l);",
    "    if (msg.method === 'thread/loaded/list') {",
    "      process.stdout.write(JSON.stringify({ id: msg.id, result: { data: ['bg-1', 'bg-2', 'bg-3', 'bg-4', 'chat-websearch-heavy'], nextCursor: null } }) + '\\n');",
    "    } else if (msg.method === 'thread/read') {",
    "      const tid = msg.params?.threadId;",
    "      const isActive = tid === 'chat-websearch-heavy';",
    "      process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: tid, status: { type: isActive ? 'active' : 'idle', activeFlags: [] }, turns: isActive ? [{ id: 'turn-ws-1', status: 'inProgress' }] : [] } } }) + '\\n');",
    "    } else if (msg.method === 'thread/goal/get') {",
    "      setTimeout(() => {",
    "        process.stdout.write(JSON.stringify({ id: msg.id, result: { goal: null } }) + '\\n');",
    "      }, 280);",
    "    } else if (msg.method === 'turn/interrupt') {",
    "      const tid = msg.params?.threadId; const turnId = msg.params?.turnId;",
    "      process.stdout.write(JSON.stringify({ method: 'thread/status/changed', params: { threadId: tid, status: { type: 'idle' } } }) + '\\n');",
    "      process.stdout.write(JSON.stringify({ method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, items: [], status: 'interrupted', error: null } } }) + '\\n');",
    "      process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n');",
    "    }",
    "  }",
    "});",
    "process.stderr.write('READY\\n');"
  ].join('');

  const newScript = [
    "setTimeout(() => process.exit(0), 12000).unref();",
    "let buf='';",
    "const resumeOrder = [];",
    "const injected = new Set();",
    "process.stdin.on('data', d => {",
    "  buf += d.toString('utf8');",
    "  const lines = buf.split('\\n'); buf = lines.pop() ?? '';",
    "  for (const l of lines) {",
    "    if (!l.trim()) continue;",
    "    const msg = JSON.parse(l);",
    "    if (msg.method === 'initialize') {",
    "      process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + '\\n');",
    "    } else if (msg.method === 'thread/resume') {",
    "      const tid = msg.params?.threadId;",
    "      resumeOrder.push(tid);",
    "      const delay = tid === 'chat-websearch-heavy' ? 2750 : 10;",
    "      setTimeout(() => {",
    "        process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: tid } } }) + '\\n');",
    "      }, delay);",
    "    } else if (msg.method === 'thread/inject_items') {",
    "      injected.add(msg.params?.threadId);",
    "      process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n');",
    "    } else if (msg.method === 'turn/start') {",
    "      const tid = msg.params?.threadId;",
    "      process.stdout.write(JSON.stringify({ method: 'turn/started', params: { threadId: tid, turn: { id: 'resumed-ws-turn', status: 'inProgress', injectedBefore: injected.has(tid), firstResumed: resumeOrder[0] } } }) + '\\n');",
    "      process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: 'resumed-ws-turn', status: 'inProgress' } } }) + '\\n');",
    "    }",
    "  }",
    "});"
  ].join('');

  const oldChild = spawn(process.execPath, ['-e', oldScript], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  });
  await new Promise((resolve) => {
    const t = setTimeout(resolve, 2000);
    oldChild.stderr.once('data', () => { clearTimeout(t); resolve(); });
  });
  const parserLines = [];
  const parser = new Writable({
    write(chunk, _enc, cb) {
      for (const l of chunk.toString('utf8').split('\n')) {
        if (l.trim()) parserLines.push(l.trim());
      }
      cb();
    }
  });
  oldChild.stdout.pipe(parser, { end: false });
  Object.defineProperty(oldChild, 'spawnargs', {
    value: [process.execPath, '-e', newScript],
    configurable: true
  });

  const svc = new codex.CodexQuotaService();
  svc.graftedRootProc = oldChild;
  svc.graftedCurrentChild = oldChild;
  svc.graftedParser = parser;
  svc.ensureGraftedHandles = () => true;
  svc.attachStdoutObserver(oldChild);
  // Seed an active chat that saw an uncompleted agentMessage followed by a webSearch tool call
  svc.observeStdoutStateLine(JSON.stringify({ method: 'turn/started', params: { threadId: 'chat-websearch-heavy', turn: { id: 'turn-ws-1' } } }));
  svc.observeStdoutStateLine(JSON.stringify({ method: 'item/started', params: { threadId: 'chat-websearch-heavy', turnId: 'turn-ws-1', item: { type: 'agentMessage', id: 'm1' } } }));
  svc.observeStdoutStateLine(JSON.stringify({ method: 'item/started', params: { threadId: 'chat-websearch-heavy', turnId: 'turn-ws-1', item: { type: 'webSearch', id: 'ws1' } } }));

  try {
    const res = await svc.hotSwapCodexAppServer('chatgpt', { continueActiveChats: true, skipStreamingProseChats: true });
    assert.equal(res, 'swapped');
    await new Promise((r) => setTimeout(r, 80));

    const parsed = parserLines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    const leakedCharlierResp = parsed.find((m) => typeof m.id === 'string' && m.id.startsWith('charlier-'));
    assert.equal(leakedCharlierResp, undefined, 'slow 2.75s thread/resume must finish cleanly without leaking charlier-resume-* into parser');

    const started = parsed.find((m) => m.method === 'turn/started' && m.params?.threadId === 'chat-websearch-heavy');
    assert.ok(started, 'active webSearch chat with 2.75s thread/resume and 280ms goal/get must auto-continue cleanly');
    assert.equal(started.params.turn.injectedBefore, true, 'must inject developer context before turn/start');
    assert.equal(started.params.turn.firstResumed, 'chat-websearch-heavy', 'active chat must be prioritized ahead of idle background loaded tabs');
  } finally {
    try { svc.graftedCurrentChild?.kill('SIGKILL'); } catch {}
    try { oldChild.kill('SIGKILL'); } catch {}
    svc.dispose();
  }
});

test('Codex end-to-end hardening: deferred dual-window sync, markExited prompt cleanup, double usage_limit dedupe, revoked live-push guard, and stale queuedWrites drop', async () => {
  const { EventEmitter } = nodeRequire('events');
  const { PassThrough } = nodeRequire('stream');

  // 1. markExited clears pendingUserInputByThread so crashed prompts never permanently wedge drain
  const svc1 = new codex.CodexQuotaService();
  const fakeProc = new EventEmitter();
  fakeProc.stdout = new PassThrough();
  fakeProc.stdin = { write: () => true };
  fakeProc.exitCode = null;
  fakeProc.signalCode = null;
  fakeProc.killed = false;
  svc1.attachStdoutObserver(fakeProc);
  svc1.observeStdoutStateLine(JSON.stringify({ id: 55, method: 'item/tool/requestUserInput', params: { threadId: 't-crash', turnId: 'tr-c' } }));
  assert.deepEqual(svc1.getWaitingForUserThreadIds(), ['t-crash']);
  fakeProc.emit('exit', 1, null);
  assert.deepEqual(svc1.getWaitingForUserThreadIds(), [], 'markExited must clear pendingUserInputByThread');
  assert.deepEqual(svc1.getActiveTurnThreadIds(), [], 'markExited must clear active turns cleanly');

  // 2. Non-retryable usageLimitExceeded error followed by failed turn/completed emits usage_limit ONCE
  const lifecycleEvents = [];
  svc1.onTurnLifecycleEvent((ev) => lifecycleEvents.push(ev));
  svc1.observeStdoutStateLine(JSON.stringify({ method: 'turn/started', params: { threadId: 't-dedupe', turn: { id: 'tr-d' } } }));
  svc1.observeStdoutStateLine(JSON.stringify({ method: 'error', params: { threadId: 't-dedupe', willRetry: false, error: { codexErrorInfo: 'usageLimitExceeded' } } }));
  svc1.observeStdoutStateLine(JSON.stringify({ method: 'turn/completed', params: { threadId: 't-dedupe', turn: { id: 'tr-d', status: 'failed', error: { codexErrorInfo: 'usageLimitExceeded' } } } }));
  assert.equal(lifecycleEvents.filter((e) => e.type === 'usage_limit').length, 1, 'error(willRetry:false) + turn/completed(failed) must emit usage_limit once');

  // 3. applyLiveRateLimitsPush must NOT clear authStatus === 'revoked'
  let authHealthWriteCount = 0;
  const fakeVault = {
    readDecodedActiveAuth: () => ({ authMode: 'chatgpt', accountId: 'acc-rev', email: 'rev@charlier.dev', planTier: 'PLUS', accessToken: 'tok-abc' }),
    findMatchingProfile: () => ({ id: 'p-rev', name: 'Rev', email: 'rev@charlier.dev', accountId: 'acc-rev', authStatus: 'revoked' }),
    updateProfileCachedQuota: () => {},
    updateProfileAuthHealth: () => { authHealthWriteCount++; }
  };
  const pushedMetric = svc1.applyLiveRateLimitsPush(fakeVault, { primary: { used_percent: 20, window_minutes: 300 } });
  assert.ok(pushedMetric, 'applyLiveRateLimitsPush should parse valid primary rate limit');
  assert.equal(authHealthWriteCount, 0, 'live stdout rateLimits push must never clear revoked authStatus');
  svc1.dispose();

  // 4. Dual-window deferred syncExternalAuthChange: defers while active turn runs, flushes on turn_settled(0)
  const svc2 = new codex.CodexQuotaService();
  const fakeAlive = new EventEmitter();
  fakeAlive.stdout = new PassThrough();
  fakeAlive.stdin = { write: () => true };
  fakeAlive.exitCode = null;
  fakeAlive.signalCode = null;
  fakeAlive.killed = false;
  svc2.attachStdoutObserver(fakeAlive);
  svc2.lastSyncedAccountKey = 'chatgpt:acc-a:tokA';
  svc2.lastSyncedAuthMode = 'chatgpt';
  svc2.observeStdoutStateLine(JSON.stringify({ method: 'turn/started', params: { threadId: 't-winB', turn: { id: 'tr-B' } } }));
  const swapCalls = [];
  svc2.hotSwapCodexAppServer = async (mode, opts) => {
    swapCalls.push({ mode, opts });
    return 'swapped';
  };
  const vaultB = {
    readDecodedActiveAuth: () => ({ authMode: 'chatgpt', accountId: 'acc-b', email: 'b@charlier.dev', planTier: 'PLUS', accessToken: 'tok-BBBBBBBBBBBB' }),
    findMatchingProfile: () => ({ id: 'p-b', name: 'Account B', email: 'b@charlier.dev', accountId: 'acc-b', planOverride: 'PLUS', authStatus: 'ok' })
  };
  let onWillSyncMode = null;
  const syncRes = await svc2.syncExternalAuthChange(vaultB, { onWillSync: (m) => { onWillSyncMode = m; } });
  assert.equal(syncRes, 'deferred', 'active Window B must defer external auth swap until turn finishes');
  assert.equal(onWillSyncMode, 'deferred');
  assert.equal(swapCalls.length, 0, 'must not kill active Window B turn while deferring');
  assert.equal(svc2.getPendingExternalAuthSync()?.targetName, 'Account B');
  // Turn finishes -> auto-flushes cleanly onto Account B (fail-soft when non-RPC mock omits probe replies)
  svc2.observeStdoutStateLine(JSON.stringify({ method: 'turn/completed', params: { threadId: 't-winB', turn: { id: 'tr-B', status: 'completed' } } }));
  await new Promise((r) => setTimeout(r, 280));
  assert.equal(swapCalls.length, 1, 'deferred external sync must flush automatically after turn_settled(0)');
  assert.equal(swapCalls[0].mode, 'chatgpt');
  assert.equal(swapCalls[0].opts?.continueActiveChats, false, 'clean boundary external sync must never auto-resume finished regular chats');
  assert.equal(swapCalls[0].opts?.skipRegularChatInterrupt, true, 'clean boundary external sync must skip regular chat interrupt');
  assert.equal(svc2.getPendingExternalAuthSync(), null);
  svc2.dispose();
});

test('Codex deferred external sync blocks Account A quota corruption & B->C double-failover, clears on A->B->A RTR, correlates thread/start sandbox; Antigravity parseMetrics uses fetchedAt and localOnly skips sibling fan-out', async () => {
  const { EventEmitter } = nodeRequire('events');
  const { PassThrough } = nodeRequire('stream');
  const codex = await loadSource('src/codex.ts');
  const quotaMod = await loadSource('src/quota.ts');

  // 1. Codex deferred external sync: suppress Account A rateLimits pushes & usage_limit listener forwarding, flush invalidates cache
  const svc = new codex.CodexQuotaService();
  const fakeProc = new EventEmitter();
  fakeProc.stdout = new PassThrough();
  fakeProc.stdin = { write: () => true };
  fakeProc.exitCode = null;
  fakeProc.signalCode = null;
  fakeProc.killed = false;
  svc.attachStdoutObserver(fakeProc);
  svc.lastSyncedAccountKey = 'chatgpt:acc-a:tokA';
  svc.lastSyncedAuthMode = 'chatgpt';
  svc.lastSyncedPlanTier = 'PRO';
  svc.observeStdoutStateLine(JSON.stringify({ method: 'turn/started', params: { threadId: 't-ext', turn: { id: 'tr-1' } } }));

  let vaultBWrites = 0;
  let activeAuth = { authMode: 'chatgpt', accountId: 'acc-b', email: 'b@charlier.dev', planTier: 'PLUS', accessToken: 'tok-BBBBBBBBBBBB' };
  const vaultMock = {
    readDecodedActiveAuth: () => activeAuth,
    findMatchingProfile: (q) =>
      q.accountId === 'acc-b'
        ? { id: 'p-b', name: 'Plus B', email: 'b@charlier.dev', accountId: 'acc-b', planOverride: 'PLUS', authStatus: 'ok' }
        : { id: 'p-a', name: 'Pro A', email: 'a@charlier.dev', accountId: 'acc-a', planOverride: 'PRO', authStatus: 'ok' },
    updateProfileCachedQuota: () => { vaultBWrites++; }
  };
  let swapCalls = [];
  let invalidateCount = 0;
  let extSyncEvents = 0;
  const forwardedLifecycle = [];
  svc.onTurnLifecycleEvent((ev) => forwardedLifecycle.push(ev));
  svc.onExternalAuthSyncStateChange(() => { extSyncEvents++; });
  const origInvalidate = svc.invalidateCache.bind(svc);
  svc.invalidateCache = () => { invalidateCount++; origInvalidate(); };
  svc.hotSwapCodexAppServer = async (mode, opts) => { swapCalls.push({ mode, opts }); return 'swapped'; };

  assert.equal(await svc.syncExternalAuthChange(vaultMock), 'deferred');
  // Account A stdout rateLimits push must be ignored while deferred so Account B isn't stamped with 0%
  const blockedPush = svc.applyLiveRateLimitsPush(vaultMock, { primary: { used_percent: 100, window_minutes: 300 } });
  assert.equal(blockedPush, null, 'applyLiveRateLimitsPush must ignore old Account A pushes while pendingExternalAuthSync is active');
  assert.equal(vaultBWrites, 0, 'deferred Window B must not write Account A quota onto Account B');

  // Account A -> B -> A revert with rotated RTR token must clear pendingExternalAuthSync cleanly
  activeAuth = { authMode: 'chatgpt', accountId: 'acc-a', email: 'a@charlier.dev', planTier: 'PRO', accessToken: 'tok-A-rotated-999' };
  assert.equal(await svc.syncExternalAuthChange(vaultMock), false);
  assert.equal(svc.getPendingExternalAuthSync(), null, 'A -> B -> A revert after RTR must clear stale deferred sync banner');

  // Re-arm A -> B and fire Account A usage_limit: must flush locally AND NOT forward usage_limit to UIController
  activeAuth = { authMode: 'chatgpt', accountId: 'acc-b', email: 'b@charlier.dev', planTier: 'PLUS', accessToken: 'tok-BBBBBBBBBBBB' };
  assert.equal(await svc.syncExternalAuthChange(vaultMock), 'deferred');
  const eventsBeforeFlush = extSyncEvents;
  svc.observeStdoutStateLine(JSON.stringify({ method: 'error', params: { threadId: 't-ext', willRetry: false, error: { codexErrorInfo: 'usageLimitExceeded' } } }));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(swapCalls.length, 1, 'usage_limit during deferred sync must flush locally onto Account B');
  assert.equal(swapCalls[0].opts.isUsageLimitRecovery, true);
  assert.deepEqual(swapCalls[0].opts.retryUsageLimitChatThreadIds, ['t-ext']);
  assert.equal(
    forwardedLifecycle.filter((e) => e.type === 'usage_limit').length,
    0,
    'usage_limit handled by pendingExternalAuthSync must NOT forward to UIController (prevents B -> C double-failover)'
  );
  assert.ok(invalidateCount >= 1, 'flushPendingExternalAuthSync must invalidate cache after hotSwap completes');
  assert.equal(
    extSyncEvents,
    eventsBeforeFlush + 1,
    'flushPendingExternalAuthSync must emit exactly ONE post-swap UI notification to prevent intermediate flicker'
  );

  // 2. thread/start stdin + stdout correlation captures workspaceWrite sandboxPolicy (and caps map at 40)
  fakeProc.stdin.write(JSON.stringify({ id: 'req-ts-1', method: 'thread/start', params: { cwd: '/repo', sandbox: 'workspace-write', approvalPolicy: 'on-request' } }) + '\n');
  svc.observeStdoutStateLine(JSON.stringify({ id: 'req-ts-1', result: { thread: { id: 'thr-correlated' }, approvalPolicy: 'on-request' } }));
  const capturedRt = svc.threadRuntimeSettings.get('thr-correlated');
  assert.deepEqual(capturedRt?.sandboxPolicy, { type: 'workspaceWrite' });
  assert.equal(capturedRt?.cwd, '/repo');
  for (let i = 0; i < 45; i++) {
    svc.setThreadRuntimeSettings(`thr-cap-${i}`, { cwd: `/r${i}` });
  }
  assert.equal(svc.threadRuntimeSettings.size, 40, 'threadRuntimeSettings must stay capped at 40 entries');
  svc.dispose();

  // 3. Antigravity parseMetrics preserves summary.fetchedAt and hydrateActiveDaemonInPlace({ localOnly: true }) skips sibling fan-out
  const qSvc = new quotaMod.QuotaService();
  const stamped = qSvc.parseMetrics({
    email: 'sernine@charlier.dev',
    planTier: 'PRO',
    groups: [{ displayName: 'Gemini Models', buckets: [{ window: '5h', remainingFraction: 0.7 }] }],
    fetchedAt: 1234567890
  });
  assert.equal(stamped.updatedAt, 1234567890, 'parseMetrics must preserve quota.fetchedAt instead of stamping Date.now()');

  const rpcPorts = [];
  const dLocal = { httpPort: 5001, pid: 1001, csrfToken: 't1' };
  const dSibling = { httpPort: 5002, pid: 1002, csrfToken: 't2' };
  qSvc.findAllLiveDaemons = () => [dLocal, dSibling];
  qSvc.queryDaemonRpcWithMeta = async (d, rpcPath) => {
    rpcPorts.push({ port: d.httpPort, rpcPath });
    if (rpcPath.endsWith('/HasAuthToken')) return { status: 200, grpcStatus: '0', data: { hasToken: true } };
    return { status: 200, grpcStatus: '0', data: { userStatus: { email: 'sernine@charlier.dev' } } };
  };
  const hLocal = await qSvc.hydrateActiveDaemonInPlace('sernine@charlier.dev', undefined, {
    localOnly: true,
    daemonHint: dLocal,
    reconnect: false
  });
  assert.equal(hLocal, 'hydrated');
  assert.ok(rpcPorts.some((r) => r.port === 5001 && r.rpcPath.endsWith('/HasAuthToken')));
  assert.equal(
    rpcPorts.some((r) => r.port === 5002),
    false,
    'hydrateActiveDaemonInPlace({ localOnly: true }) must NEVER fan out HasAuthToken to sibling daemons'
  );
});

test('Codex 0.177.4 webSearch resume, cross-tier fallback, late-attach items, activeFlags, completed goal, ephemeral/unsubscribe turn cleanup, Antigravity non-project chat landing, and keyring-only Codex detection', async () => {
  const { spawn } = nodeRequire('child_process');
  const { Writable, PassThrough } = nodeRequire('stream');
  const { EventEmitter } = nodeRequire('events');
  const fs = nodeRequire('fs');
  const os = nodeRequire('os');
  const path = nodeRequire('path');

  // 1. Ephemeral/subagent threads never count as active turns; thread/unsubscribe & fatal error emit turn_settled(0)
  const svcObs = new codex.CodexQuotaService();
  const fakeProc = new EventEmitter();
  fakeProc.stdout = new PassThrough();
  fakeProc.stdin = { write: () => true };
  fakeProc.exitCode = null;
  fakeProc.signalCode = null;
  fakeProc.killed = false;
  const obsEvents = [];
  svcObs.onTurnLifecycleEvent((e) => obsEvents.push(e));
  svcObs.attachStdoutObserver(fakeProc);

  // Start ephemeral prediction fork via stdin + stdout correlation -> must be ignored even if turn/started arrives
  // and even if trailing stdout arrives after thread/unsubscribe!
  fakeProc.stdin.write(JSON.stringify({ id: 'eph-1', method: 'thread/fork', params: { threadId: 'real-1', ephemeral: true, experimentalPredictionMode: true } }) + '\n');
  svcObs.observeStdoutStateLine(JSON.stringify({ id: 'eph-1', result: { thread: { id: 'thr-ephemeral', ephemeral: true } } }));
  svcObs.observeStdoutStateLine(JSON.stringify({ method: 'turn/started', params: { threadId: 'thr-ephemeral', turn: { id: 't-eph' } } }));
  fakeProc.stdin.write(JSON.stringify({ id: 'unsub-eph', method: 'thread/unsubscribe', params: { threadId: 'thr-ephemeral' } }) + '\n');
  svcObs.observeStdoutStateLine(JSON.stringify({ method: 'thread/status/changed', params: { threadId: 'thr-ephemeral', status: { type: 'active' } } }));
  assert.deepEqual(svcObs.getActiveTurnThreadIds(), [], 'ephemeral prediction fork and trailing post-unsubscribe stdout must never inflate active turn count');

  // Disposable compact/non-subagent internal threads stay strictly ignored
  fakeProc.stdin.write(JSON.stringify({ id: 'cmp-1', method: 'thread/start', params: { cwd: '/repo' } }) + '\n');
  svcObs.observeStdoutStateLine(JSON.stringify({ id: 'cmp-1', result: { thread: { id: 'thr-compact', source: { subAgent: 'compact' }, canAcceptDirectInput: false } } }));
  svcObs.observeStdoutStateLine(JSON.stringify({ method: 'turn/started', params: { threadId: 'thr-compact', turn: { id: 't-cmp' } } }));
  assert.deepEqual(svcObs.getActiveTurnThreadIds(), [], 'compact utility thread must stay ignored');

  // Real multi-agent subagent via parentThreadId (ephemeral !== true) MUST block drains as background work
  // (never treated as a root user chat) and clear cleanly when its turn finishes.
  fakeProc.stdin.write(JSON.stringify({ id: 'sub-1', method: 'thread/start', params: { cwd: '/repo' } }) + '\n');
  svcObs.observeStdoutStateLine(JSON.stringify({ id: 'sub-1', result: { thread: { id: 'thr-sub', parentThreadId: 'real-1', ephemeral: false, canAcceptDirectInput: false } } }));
  svcObs.observeStdoutStateLine(JSON.stringify({ method: 'turn/started', params: { threadId: 'thr-sub', turn: { id: 't-sub' } } }));
  const subSummary = svcObs.getActiveWorkSummary();
  assert.deepEqual(subSummary.activeSubagentThreadIds, ['thr-sub'], 'real subagent must be tracked as active background subagent');
  assert.deepEqual(subSummary.activeRootThreadIds, [], 'real subagent must not be misclassified as root chat');
  assert.equal(subSummary.hasBackgroundOnly, true);
  svcObs.observeStdoutStateLine(JSON.stringify({ method: 'turn/completed', params: { threadId: 'thr-sub', turn: { id: 't-sub', status: 'completed' } } }));
  assert.equal(svcObs.getActiveWorkSummary().totalBlockingCount, 0, 'completed subagent must clear cleanly');

  // Real thread + second tab unsubscribed mid-turn -> must emit turn_settled and reach 0 (no stuck "waiting on 1 turn")
  svcObs.observeStdoutStateLine(JSON.stringify({ method: 'turn/started', params: { threadId: 'real-1', turn: { id: 'tr-1' } } }));
  svcObs.observeStdoutStateLine(JSON.stringify({ method: 'turn/started', params: { threadId: 'real-2', turn: { id: 'tr-2' } } }));
  assert.equal(svcObs.getActiveTurnThreadIds().length, 2);
  svcObs.observeStdoutStateLine(JSON.stringify({ method: 'turn/completed', params: { threadId: 'real-1', turn: { id: 'tr-1', status: 'completed' } } }));
  assert.equal(svcObs.getActiveTurnThreadIds().length, 1);
  fakeProc.stdin.write(JSON.stringify({ id: 'unsub-2', method: 'thread/unsubscribe', params: { threadId: 'real-2' } }) + '\n');
  assert.equal(svcObs.getActiveTurnThreadIds().length, 0, 'thread/unsubscribe must clear active turn cleanly');
  const settledAfterUnsub = obsEvents.filter((e) => e.type === 'turn_settled' && e.threadId === 'real-2');
  assert.equal(settledAfterUnsub.length, 1);
  assert.equal(settledAfterUnsub[0].remainingActiveCount, 0);

  // Fatal non-retryable error on an active thread must also emit turn_settled(0)
  svcObs.observeStdoutStateLine(JSON.stringify({ method: 'turn/started', params: { threadId: 'real-3', turn: { id: 'tr-3' } } }));
  svcObs.observeStdoutStateLine(JSON.stringify({ method: 'error', params: { threadId: 'real-3', willRetry: false, error: { message: 'stream crashed' } } }));
  assert.equal(svcObs.getActiveTurnThreadIds().length, 0);
  assert.ok(obsEvents.some((e) => e.type === 'turn_settled' && e.threadId === 'real-3' && e.remainingActiveCount === 0));
  svcObs.dispose();

  // 2. End-to-end hotSwapCodexAppServer with:
  //    - webSearch thread whose turn/interrupt settles as status:'failed' + late-attach thread/read
  //      with prior agentMessage (no status field) + trailing webSearch + completed historical goal
  //    - thread/resume carries config.web_search & useSearchMcp and falls back cleanly on cross-tier rejection
  //    - turn/start retries once stripping rejected tier-sensitive model/serviceTier while keeping sandboxPolicy/cwd
  //    - Free -> Paid remount (remountUi: true) drops buffered thread/unsubscribe for auto-continued thread
  //    - /grill-me activeFlags:['waitingOnUserInput'] re-asks question card while waitingOnApproval stays paused
  const oldScript = [
    "setTimeout(() => process.exit(0), 12000).unref();",
    "process.stderr.write('READY\\n');",
    "let buf='';",
    "process.stdin.on('data', d => {",
    "  buf += d.toString('utf8');",
    "  const lines = buf.split('\\n'); buf = lines.pop() ?? '';",
    "  for (const l of lines) {",
    "    if (!l.trim()) continue;",
    "    const msg = JSON.parse(l);",
    "    if (msg.method === 'thread/loaded/list') {",
    "      process.stdout.write(JSON.stringify({ id: msg.id, result: { data: ['ws-late', 'grill-flag', 'approval-flag'] } }) + '\\n');",
    "    } else if (msg.method === 'thread/read') {",
    "      const tid = msg.params?.threadId;",
    "      if (tid === 'ws-late') {",
    "        const turns = msg.params?.includeTurns ? [{ id: 'turn-ws', status: 'inProgress', items: [{ type: 'agentMessage', id: 'm-prev', text: 'Checking docs' }, { type: 'webSearch', id: 'ws-1', query: 'node 22' }] }] : [];",
    "        process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: tid, status: { type: 'active', activeFlags: [] }, turns } } }) + '\\n');",
    "      } else if (tid === 'grill-flag') {",
    "        const turns = msg.params?.includeTurns ? [{ id: 'turn-grill', status: 'inProgress', items: [{ type: 'agentMessage', id: 'm-q', text: 'Pick one', questions: [{ id: 'q1' }] }] }] : [];",
    "        process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: tid, status: { type: 'active', activeFlags: ['waitingOnUserInput'] }, turns } } }) + '\\n');",
    "      } else if (tid === 'approval-flag') {",
    "        const turns = msg.params?.includeTurns ? [{ id: 'turn-app', status: 'inProgress', items: [{ type: 'commandExecution', id: 'cmd-1', status: 'pendingApproval' }] }] : [];",
    "        process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: tid, status: { type: 'active', activeFlags: ['waitingOnApproval'] }, turns } } }) + '\\n');",
    "      }",
    "    } else if (msg.method === 'thread/goal/get') {",
    "      const tid = msg.params?.threadId;",
    "      if (tid === 'ws-late') {",
    "        process.stdout.write(JSON.stringify({ id: msg.id, result: { goal: { status: 'complete' } } }) + '\\n');",
    "      } else {",
    "        process.stdout.write(JSON.stringify({ id: msg.id, result: { goal: null } }) + '\\n');",
    "      }",
    "    } else if (msg.method === 'turn/interrupt') {",
    "      const tid = msg.params?.threadId;",
    "      const st = tid === 'ws-late' ? 'failed' : 'interrupted';",
    "      process.stdout.write(JSON.stringify({ method: 'turn/completed', params: { threadId: tid, turn: { id: msg.params?.turnId, status: st } } }) + '\\n');",
    "      process.stdout.write(JSON.stringify({ method: 'thread/status/changed', params: { threadId: tid, status: { type: 'idle' } } }) + '\\n');",
    "      process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n');",
    "    }",
    "  }",
    "});"
  ].join('');

  const newScript = [
    "setTimeout(() => process.exit(0), 12000).unref();",
    "let buf='';",
    "const resumeCalls = [];",
    "const turnStartAttempts = {};",
    "const unsubs = [];",
    "process.stdin.on('data', d => {",
    "  buf += d.toString('utf8');",
    "  const lines = buf.split('\\n'); buf = lines.pop() ?? '';",
    "  for (const l of lines) {",
    "    if (!l.trim()) continue;",
    "    const msg = JSON.parse(l);",
    "    if (msg.method === 'initialize') {",
    "      process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + '\\n');",
    "    } else if (msg.method === 'thread/resume') {",
    "      const tid = msg.params?.threadId;",
    "      resumeCalls.push(msg.params);",
    "      if (tid === 'ws-late' && msg.params?.model === 'gpt-tier-only') {",
    "        process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32602, message: 'model not available on target tier' } }) + '\\n');",
    "      } else {",
    "        process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: tid }, sandbox: 'workspace-write', approvalPolicy: 'on-request' } }) + '\\n');",
    "      }",
    "    } else if (msg.method === 'thread/inject_items') {",
    "      process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n');",
    "    } else if (msg.method === 'turn/start') {",
    "      const tid = msg.params?.threadId;",
    "      turnStartAttempts[tid] = (turnStartAttempts[tid] || 0) + 1;",
    "      if (tid === 'ws-late' && msg.params?.model === 'gpt-tier-only') {",
    "        process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32602, message: 'unsupported tier model' } }) + '\\n');",
    "      } else {",
    "        process.stdout.write(JSON.stringify({ method: 'turn/started', params: { threadId: tid, turn: { id: 'res-' + tid, status: 'inProgress', attempts: turnStartAttempts[tid], paramsSeen: msg.params, resumeSawWebSearch: resumeCalls.some(r => r.threadId === 'ws-late' && r.config && r.config.web_search === 'live') } } }) + '\\n');",
    "        process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: 'res-' + tid, status: 'inProgress' } } }) + '\\n');",
    "      }",
    "    } else if (msg.method === 'thread/unsubscribe') {",
    "      unsubs.push(msg.params?.threadId);",
    "      process.stdout.write(JSON.stringify({ method: 'debug/unsub', params: { threadId: msg.params?.threadId } }) + '\\n');",
    "    }",
    "  }",
    "});"
  ].join('');

  const oldChild = spawn(process.execPath, ['-e', oldScript], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  await new Promise((resolve) => {
    const t = setTimeout(resolve, 2000);
    oldChild.stderr.once('data', () => { clearTimeout(t); resolve(); });
  });
  const parserLines = [];
  const parser = new Writable({
    write(chunk, _enc, cb) {
      for (const l of chunk.toString('utf8').split('\n')) {
        if (l.trim()) parserLines.push(l.trim());
      }
      cb();
    }
  });
  oldChild.stdout.pipe(parser, { end: false });
  Object.defineProperty(oldChild, 'spawnargs', { value: [process.execPath, '-e', newScript], configurable: true });

  const svc = new codex.CodexQuotaService();
  svc.graftedRootProc = oldChild;
  svc.graftedCurrentChild = oldChild;
  svc.graftedParser = parser;
  svc.ensureGraftedHandles = () => true;
  svc.attachStdoutObserver(oldChild);
  // Seed captured thread/start config (`web_search: 'live'`, `useSearchMcp: true`, `model: 'gpt-tier-only'`)
  oldChild.stdin.write(JSON.stringify({ id: 'ts-ws', method: 'thread/start', params: { cwd: '/repo', sandbox: 'workspace-write', approvalPolicy: 'on-request', model: 'gpt-tier-only', useSearchMcp: true, config: { web_search: 'live' } } }) + '\n');
  svc.observeStdoutStateLine(JSON.stringify({ id: 'ts-ws', result: { thread: { id: 'ws-late' } } }));

  try {
    const swapPromise = svc.hotSwapCodexAppServer('chatgpt', {
      continueActiveChats: true,
      skipStreamingProseChats: true,
      remountUi: true
    });
    // Simulate React unmount sending thread/unsubscribe during Free -> Paid remount window
    await new Promise((r) => setTimeout(r, 40));
    oldChild.stdin.write(JSON.stringify({ id: 'unmount-1', method: 'thread/unsubscribe', params: { threadId: 'ws-late' } }) + '\n');
    const res = await swapPromise;
    assert.equal(res, 'swapped');
    await new Promise((r) => setTimeout(r, 80));

    const parsed = parserLines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    const wsStarted = parsed.find((m) => m.method === 'turn/started' && m.params?.threadId === 'ws-late');
    assert.ok(wsStarted, 'late-attach webSearch thread with completed historical goal and failed interrupt status must resume');
    assert.equal(wsStarted.params.turn.resumeSawWebSearch, true, 'thread/resume must forward config.web_search=live');
    assert.equal(wsStarted.params.turn.attempts, 2, 'turn/start must retry once stripping rejected cross-tier model');
    assert.equal(wsStarted.params.turn.paramsSeen.model, undefined, 'retry must strip rejected tier model');
    assert.deepEqual(wsStarted.params.turn.paramsSeen.sandboxPolicy, { type: 'workspaceWrite' }, 'retry must preserve sandboxPolicy');
    assert.equal(wsStarted.params.turn.paramsSeen.cwd, '/repo', 'retry must preserve cwd');

    const grillStarted = parsed.find((m) => m.method === 'turn/started' && m.params?.threadId === 'grill-flag');
    assert.ok(grillStarted, 'waitingOnUserInput /grill-me thread must re-ask its question card on Account B');

    const approvalStarted = parsed.find((m) => m.method === 'turn/started' && m.params?.threadId === 'approval-flag');
    assert.equal(approvalStarted, undefined, 'waitingOnApproval thread must stay strictly paused');

    const leakedUnsub = parsed.find((m) => m.method === 'debug/unsub' && m.params?.threadId === 'ws-late');
    assert.equal(leakedUnsub, undefined, 'remountUi must drop buffered thread/unsubscribe targeting auto-continued thread');
  } finally {
    try { svc.graftedCurrentChild?.kill('SIGKILL'); } catch {}
    try { oldChild.kill('SIGKILL'); } catch {}
    svc.dispose();
  }

  // 3. Antigravity getMostRecentWorkspaceCascadeId ranks non-project chats (workspaces:[]) by recency while excluding foreign project chats
  const qSvc = new quota.QuotaService();
  const prevWsFolders = vscodeMock.workspace.workspaceFolders;
  const alphaDir = path.resolve('/proj-alpha');
  const betaDir = path.resolve('/proj-beta');
  const toFileUri = (p) => {
    const norm = p.replace(/\\/g, '/');
    return norm.startsWith('/') ? `file://${norm}` : `file:///${norm}`;
  };
  vscodeMock.workspace.workspaceFolders = [{ uri: { fsPath: alphaDir } }];
  try {
    const localDaemon = { httpPort: 6101, pid: 7101, csrfToken: 'tok-local' };
    const foreignDaemon = { httpPort: 6102, pid: 7102, csrfToken: 'tok-foreign' };
    const unclaimedDaemon = { httpPort: 6103, pid: 7103, csrfToken: 'tok-empty' };
    qSvc.findLocalHubPids = () => new Set([7101]);
    qSvc.findAllLiveDaemons = () => [localDaemon];
    qSvc.fetchCascadeTrajectoriesForDaemon = async () => ({
      'cid-project-old': {
        status: 'CASCADE_RUN_STATUS_IDLE',
        lastModifiedTime: '2026-12-14T10:00:00Z',
        workspaces: [{ workspaceFolderAbsoluteUri: toFileUri(alphaDir) }]
      },
      'cid-scratch-newer': {
        status: 'CASCADE_RUN_STATUS_IDLE',
        lastModifiedTime: '2026-12-14T11:00:00Z',
        workspaces: []
      },
      'cid-foreign-newest': {
        status: 'CASCADE_RUN_STATUS_IDLE',
        lastModifiedTime: '2026-12-14T12:00:00Z',
        workspaces: [{ workspaceFolderAbsoluteUri: toFileUri(betaDir) }]
      }
    });
    const pickedCid = await qSvc.getMostRecentWorkspaceCascadeId();
    assert.equal(
      pickedCid,
      'cid-scratch-newer',
      'non-project scratch chat (workspaces:[]) newer than project chat must win while excluding foreign-project chats'
    );

    // resolveLocalWindowDaemonAsync:
    // (a) On VS Code host with 0 local hub PIDs, returns null (Codex-only window never latches onto sibling Antigravity)
    const prevHostAppName = vscodeMock.env.appName;
    const daemonDir = path.resolve('/mock-daemon-dir');
    const foreignWithPath = { ...foreignDaemon, filePath: path.join(daemonDir, 'hub_7102.json'), mtime: 200 };
    const unclaimedWithPath = { ...unclaimedDaemon, filePath: path.join(daemonDir, 'hub_7103.json'), mtime: 100 };
    qSvc.findLocalHubPids = () => new Set();
    qSvc.resolveHostScopedDaemonDirs = () => [daemonDir];
    qSvc.findAllLiveDaemons = () => [foreignWithPath, unclaimedWithPath];
    qSvc.fetchCascadeTrajectoriesForDaemon = async (d) => {
      if (d.pid === 7102) {
        return {
          'cid-beta': {
            status: 'CASCADE_RUN_STATUS_IDLE',
            lastModifiedTime: '2026-12-14T12:00:00Z',
            workspaces: [{ workspaceFolderAbsoluteUri: toFileUri(betaDir) }]
          }
        };
      }
      return {};
    };
    try {
      vscodeMock.env.appName = 'Visual Studio Code';
      assert.equal(
        await qSvc.resolveLocalWindowDaemonAsync(),
        null,
        'Codex-only VS Code window with 0 local hub PIDs must return null'
      );
      // (b) On Antigravity IDE host, prefers unclaimed/empty daemon over foreign-workspace daemon when current workspace has 0 chats yet
      vscodeMock.env.appName = 'Antigravity';
      const resolvedDaemon = await qSvc.resolveLocalWindowDaemonAsync();
      assert.equal(
        resolvedDaemon?.pid,
        7103,
        'resolveLocalWindowDaemonAsync must prefer unclaimed/empty daemon over foreign-workspace daemon on Antigravity IDE'
      );
    } finally {
      vscodeMock.env.appName = prevHostAppName;
    }
  } finally {
    vscodeMock.workspace.workspaceFolders = prevWsFolders;
  }

  // 4. Blank-canvas Codex Hover copy + detectDefaultProvider keyring-only Codex detection
  const hoverSvc = new codex.CodexQuotaService();
  const hoverMd = hoverSvc.buildCodexHoverTooltip([], null, null, null, null);
  assert.ok(
    hoverMd.value.includes('*No active Codex session.*'),
    'blank-canvas Codex Hover must use platform-neutral copy without ~/.codex/auth.json'
  );
  assert.equal(hoverMd.value.includes('~/.codex/auth.json'), false);

  const tmpCodexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'charlier-keyring-codex-'));
  const prevCodexHome = process.env.CODEX_HOME;
  try {
    fs.writeFileSync(path.join(tmpCodexHome, 'config.toml'), 'cli_auth_credentials_store = "keyring"\n', 'utf8');
    process.env.CODEX_HOME = tmpCodexHome;
    const providersMod = await loadSource('src/providers.ts');
    const prevAppName = vscodeMock.env.appName;
    const prevGetExt = vscodeMock.extensions.getExtension;
    vscodeMock.env.appName = 'Visual Studio Code';
    vscodeMock.extensions.getExtension = (id) => (id === 'openai.chatgpt' ? { id } : undefined);
    try {
      const detected = providersMod.detectDefaultProvider(
        { getLiveSessionInfo: () => ({ hasOAuthCreds: false }), listProfiles: () => [] },
        { getLiveSessionInfo: () => ({ hasOAuthCreds: false }), listProfiles: () => [] }
      );
      assert.equal(detected, 'codex', 'detectDefaultProvider must recognize keyring-only Codex config.toml without auth.json');
    } finally {
      vscodeMock.env.appName = prevAppName;
      vscodeMock.extensions.getExtension = prevGetExt;
    }
  } finally {
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    fs.rmSync(tmpCodexHome, { recursive: true, force: true });
  }
});

test('Multi-window background subagents & scripts, Codex live charlier-probe reconciliation, phantom-turn immunity, and post-reconnect thread/read vanishing-reply ordering', async () => {
  const { spawn } = nodeRequire('child_process');
  const { Writable, PassThrough } = nodeRequire('stream');
  const { EventEmitter } = nodeRequire('events');
  const quotaMod = await loadSource('src/quota.ts');

  // 1. Antigravity: parentReferences subagents, idle parent with running subagent (blocks, no auto-resume),
  //    and ListBackgroundTasks finite scripts (isDaemon:false blocks) vs indefinite daemons (isDaemon:true non-blocking)
  const subCls = values.classifyAntigravityCascadeEntry({
    status: 'CASCADE_RUN_STATUS_RUNNING',
    parentReferences: [{ cascadeId: 'cid-parent' }]
  });
  assert.equal(subCls.isSubagent, true, 'parentReferences must classify cascade as subagent');
  assert.equal(subCls.isBlockingDrain, true);
  assert.equal(subCls.isResumeCandidate, false, 'subagent must never be a direct resume candidate');

  const idleParentWithSub = values.classifyAntigravityCascadeEntry({
    status: 'CASCADE_RUN_STATUS_IDLE',
    hasRunningSubagents: true
  });
  assert.equal(idleParentWithSub.isBlockingDrain, true, 'idle parent with running subagents must block drain');
  assert.equal(idleParentWithSub.isResumeCandidate, false, 'idle parent with only running subagents must NOT auto-resume on Cut Now');

  const qSvc = new quotaMod.QuotaService();
  const localDaemon = { httpPort: 7301, pid: 7301, csrfToken: 'tok-7301' };
  let trajectoriesPayload = {
    'cid-idle': { status: 'CASCADE_RUN_STATUS_IDLE' }
  };
  let bgTasksPayload = [
    { conversationId: 'cid-script-1', task: { taskId: 'bg-1', toolName: 'run_command', isDaemon: false } },
    { conversationId: 'cid-devsrv', task: { taskId: 'bg-2', toolName: 'run_command', isDaemon: true } }
  ];
  qSvc.fetchCascadeTrajectoriesForDaemon = async () => trajectoriesPayload;
  qSvc.fetchBackgroundTasksForDaemon = async () => bgTasksPayload;

  const insp1 = await qSvc.inspectLocalAntigravityCascades(localDaemon);
  assert.equal(insp1.blockingCascades.length, 1, 'finite isDaemon:false task must block drain while isDaemon:true stays non-blocking');
  assert.equal(insp1.blockingCascades[0].cascadeId, 'cid-script-1');
  assert.equal(insp1.blockingCascades[0].isBackgroundTask, true);
  assert.equal(insp1.resumeCandidates.length, 0, 'finite background script alone must NOT become a root resume candidate');
  assert.equal(insp1.idleDaemonTaskCount, 1, 'isDaemon:true task must increment idleDaemonTaskCount');
  assert.equal(insp1.busyDaemonPids.has(7301), true);

  // Deduplication: active running root chat with a finite bg task on the same conversationId is counted once
  trajectoriesPayload = {
    'cid-script-1': { status: 'CASCADE_RUN_STATUS_RUNNING' }
  };
  const inspDedup = await qSvc.inspectLocalAntigravityCascades(localDaemon);
  assert.equal(inspDedup.blockingCascades.length, 1, 'same conversationId in trajectories + ListBackgroundTasks must not double-count');
  assert.equal(inspDedup.resumeCandidates.length, 1);

  // Fallback when ListBackgroundTasks is unavailable (null): legacy backgroundTaskCount -> idleDaemonTaskCount
  trajectoriesPayload = {
    'cid-idle': { status: 'CASCADE_RUN_STATUS_IDLE', backgroundTaskCount: 2 }
  };
  qSvc.fetchBackgroundTasksForDaemon = async () => null;
  const inspLegacy = await qSvc.inspectLocalAntigravityCascades(localDaemon);
  assert.equal(inspLegacy.blockingCascades.length, 0);
  assert.equal(inspLegacy.idleDaemonTaskCount, 2, 'fallback must preserve legacy backgroundTaskCount when ListBackgroundTasks unavailable');

  // 1b. resumeAntigravityCascade({ skipIfAlreadyRunning: true }) skips duplicate prompt when
  //     freshly respawned agy already woke the cascade via server.go restart recovery, while
  //     still waiting out CANCELING -> IDLE and waking IDLE parents cleanly.
  const preCheckRpcs = [];
  qSvc.findAllLiveDaemons = () => [localDaemon];
  qSvc.queryDaemonRpcWithMeta = async (_d, rpcPath) => {
    preCheckRpcs.push(rpcPath);
    if (rpcPath.endsWith('/SendAgentMessage')) return { status: 200, grpcStatus: '0', data: {} };
    return { status: 200, data: {} };
  };
  qSvc.fetchCascadeTrajectoriesForDaemon = async () => ({
    'cid-already-awake': { status: 'CASCADE_RUN_STATUS_RUNNING' }
  });
  assert.equal(
    await qSvc.resumeAntigravityCascade('cid-already-awake', 'cut_now', localDaemon, { skipIfAlreadyRunning: true }),
    'already-running',
    'must skip duplicate SendAgentMessage when respawned daemon already resumed the cascade'
  );
  assert.equal(preCheckRpcs.length, 0, 'already-running cascade must trigger zero SendAgentMessage RPCs');

  let cancelPoll = 0;
  qSvc.fetchCascadeTrajectoriesForDaemon = async () => {
    cancelPoll++;
    if (cancelPoll === 1) return { 'cid-canceling': { status: 'CASCADE_RUN_STATUS_CANCELING' } };
    if (cancelPoll === 2) return { 'cid-canceling': { status: 'CASCADE_RUN_STATUS_IDLE' } };
    return { 'cid-canceling': { status: 'CASCADE_RUN_STATUS_RUNNING' } };
  };
  assert.equal(
    await qSvc.resumeAntigravityCascade('cid-canceling', 'cut_now', localDaemon, { skipIfAlreadyRunning: true }),
    'agent-message',
    'must wait out CANCELING -> IDLE and still send SendAgentMessage cleanly'
  );
  assert.equal(preCheckRpcs.length, 1);

  // 2. Codex: process/spawn + command/exec tracking & phantom-turn immunity
  const svcBg = new codex.CodexQuotaService();
  const fakeBg = new EventEmitter();
  fakeBg.stdout = new PassThrough();
  fakeBg.stdin = { write: () => true };
  fakeBg.exitCode = null;
  fakeBg.signalCode = null;
  fakeBg.killed = false;
  const bgEvents = [];
  svcBg.onTurnLifecycleEvent((e) => bgEvents.push(e));
  svcBg.attachStdoutObserver(fakeBg);

  // process/spawn -> activeBackgroundProcessCount = 1, hasBackgroundOnly = true -> process/exited clears to 0
  fakeBg.stdin.write(JSON.stringify({ id: 'ps-1', method: 'process/spawn', params: { processHandle: 'h-build-1' } }) + '\n');
  let bgWork = svcBg.getActiveWorkSummary();
  assert.equal(bgWork.activeBackgroundProcessCount, 1);
  assert.equal(bgWork.hasBackgroundOnly, true);
  assert.equal(bgWork.totalBlockingCount, 1);
  svcBg.observeStdoutStateLine(JSON.stringify({ method: 'process/exited', params: { processHandle: 'h-build-1', exitCode: 0 } }));
  assert.equal(svcBg.getActiveWorkSummary().totalBlockingCount, 0);
  assert.ok(bgEvents.some((e) => e.type === 'turn_settled' && e.remainingActiveCount === 0));

  // process/spawn WITHOUT client processHandle -> server returns result.processHandle -> process/exited clears cleanly (zero leak!)
  fakeBg.stdin.write(JSON.stringify({ id: 'ps-srv', method: 'process/spawn', params: { command: ['node', 'build.js'] } }) + '\n');
  assert.equal(svcBg.getActiveWorkSummary().activeBackgroundProcessCount, 1);
  svcBg.observeStdoutStateLine(JSON.stringify({ id: 'ps-srv', result: { processHandle: 'srv-handle-99' } }));
  assert.equal(svcBg.getActiveWorkSummary().activeBackgroundProcessCount, 1);
  svcBg.observeStdoutStateLine(JSON.stringify({ method: 'process/exited', params: { processHandle: 'srv-handle-99', exitCode: 0 } }));
  assert.equal(svcBg.getActiveWorkSummary().totalBlockingCount, 0, 'server-assigned processHandle must clear provisional key without leaking');

  // process/spawn RPC error clears provisional key cleanly
  fakeBg.stdin.write(JSON.stringify({ id: 'ps-err', method: 'process/spawn', params: { command: ['bad'] } }) + '\n');
  assert.equal(svcBg.getActiveWorkSummary().activeBackgroundProcessCount, 1);
  svcBg.observeStdoutStateLine(JSON.stringify({ id: 'ps-err', error: { code: -32000, message: 'spawn failed' } }));
  assert.equal(svcBg.getActiveWorkSummary().totalBlockingCount, 0, 'failed process/spawn RPC must clear provisional entry');

  // command/exec WITHOUT client processId + server outputDelta processId -> RPC response clears single remapped key cleanly
  fakeBg.stdin.write(JSON.stringify({ id: 'ce-anon', method: 'command/exec', params: { command: ['npm', 'test'] } }) + '\n');
  assert.equal(svcBg.getActiveWorkSummary().activeBackgroundProcessCount, 1);
  svcBg.observeStdoutStateLine(JSON.stringify({ method: 'command/exec/outputDelta', params: { processId: 'srv-cmd-77', delta: 'running' } }));
  assert.equal(svcBg.getActiveWorkSummary().activeBackgroundProcessCount, 1, 'outputDelta must re-key anonymous command/exec without creating a duplicate entry');
  svcBg.observeStdoutStateLine(JSON.stringify({ id: 'ce-anon', result: { exitCode: 0, stdout: 'ok' } }));
  assert.equal(svcBg.getActiveWorkSummary().totalBlockingCount, 0, 'command/exec RPC response must clear remapped server processId key cleanly');

  // command/exec -> activeBackgroundProcessCount = 1 -> JSON-RPC response clears to 0
  fakeBg.stdin.write(JSON.stringify({ id: 'ce-1', method: 'command/exec', params: { processId: 'cmd-1', command: ['npm', 'test'] } }) + '\n');
  assert.equal(svcBg.getActiveWorkSummary().activeBackgroundProcessCount, 1);
  svcBg.observeStdoutStateLine(JSON.stringify({ id: 'ce-1', result: { exitCode: 0, stdout: 'ok' } }));
  assert.equal(svcBg.getActiveWorkSummary().totalBlockingCount, 0);

  // Phantom-turn immunity: completion/trailing events & late deltas right after turn/completed NEVER fabricate turns
  for (const ghostLine of [
    { method: 'item/completed', params: { threadId: 'thr-ghost', turnId: 't-g1', item: { type: 'agentMessage' } } },
    { method: 'hook/completed', params: { threadId: 'thr-ghost', turnId: 't-g1' } },
    { method: 'item/autoApprovalReview/completed', params: { threadId: 'thr-ghost', turnId: 't-g1' } },
    { method: 'thread/search/partial', params: { threadId: 'thr-ghost' } },
    { method: 'item/commandExecution/terminalInteraction', params: { threadId: 'thr-ghost', turnId: 't-g1' } }
  ]) {
    svcBg.observeStdoutStateLine(JSON.stringify(ghostLine));
  }
  assert.equal(svcBg.getActiveWorkSummary().totalBlockingCount, 0, 'trailing completion/search/interaction events must never fabricate phantom active turns');

  svcBg.observeStdoutStateLine(JSON.stringify({ method: 'turn/started', params: { threadId: 'thr-late', turn: { id: 't-late-1' } } }));
  svcBg.observeStdoutStateLine(JSON.stringify({ method: 'turn/completed', params: { threadId: 'thr-late', turn: { id: 't-late-1', status: 'completed' } } }));
  svcBg.observeStdoutStateLine(JSON.stringify({ method: 'item/agentMessage/delta', params: { threadId: 'thr-late', turnId: 't-late-1', delta: 'late chunk' } }));
  assert.equal(svcBg.getActiveWorkSummary().totalBlockingCount, 0, 'late delta for just-settled turnId must never resurrect a phantom active turn');
  svcBg.dispose();

  // 3. Codex live `charlier-probe:*` reconciliation: prunes ghost/idle/unloaded threads,
  //    discovers active root + real subagent, and re-defers boundary sync if new work started
  const svcRec = new codex.CodexQuotaService();
  const probeProc = new EventEmitter();
  probeProc.stdout = new PassThrough();
  probeProc.exitCode = null;
  probeProc.signalCode = null;
  probeProc.killed = false;
  let loadedList = ['thr-idle', 'thr-live-sub'];
  const threadReadMap = {
    'thr-idle': { id: 'thr-idle', ephemeral: false, status: { type: 'idle' } },
    'thr-live-sub': {
      id: 'thr-live-sub',
      ephemeral: false,
      source: { subAgent: { thread_spawn: { parent_thread_id: 'thr-idle' } } },
      status: { type: 'active', activeFlags: [] }
    }
  };
  probeProc.stdin = {
    write(chunk) {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      for (const line of text.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const msg = JSON.parse(trimmed);
          if (typeof msg.id === 'string' && msg.id.startsWith('charlier-probe:')) {
            if (msg.method === 'thread/loaded/list') {
              setImmediate(() => {
                probeProc.stdout.write(JSON.stringify({ id: msg.id, result: { data: loadedList } }) + '\n');
              });
            } else if (msg.method === 'thread/read') {
              const tObj = threadReadMap[msg.params?.threadId];
              setImmediate(() => {
                if (tObj) {
                  probeProc.stdout.write(JSON.stringify({ id: msg.id, result: { thread: tObj } }) + '\n');
                } else {
                  probeProc.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32600, message: 'not found' } }) + '\n');
                }
              });
            }
          }
        } catch {}
      }
      return true;
    }
  };
  svcRec.attachStdoutObserver(probeProc);
  // Seed two stale phantom turns (one unloaded, one already idle)
  svcRec.observeStdoutStateLine(JSON.stringify({ method: 'turn/started', params: { threadId: 'thr-unloaded', turn: { id: 't-u' } } }));
  svcRec.observeStdoutStateLine(JSON.stringify({ method: 'turn/started', params: { threadId: 'thr-idle', turn: { id: 't-i' } } }));
  const recRes = await svcRec.reconcileActiveCodexWorkAsync(400);
  assert.equal(recRes.verified, true, 'live charlier-probe RPC must verify against responsive child');
  assert.ok(recRes.prunedThreadIds.includes('thr-unloaded'), 'unloaded ghost turn must be pruned');
  assert.ok(recRes.prunedThreadIds.includes('thr-idle'), 'idle ghost turn must be pruned');
  assert.ok(recRes.discoveredThreadIds.includes('thr-live-sub'), 'missed active real subagent must be discovered');
  const recSummary = svcRec.getActiveWorkSummary();
  assert.deepEqual(recSummary.activeRootThreadIds, []);
  assert.deepEqual(recSummary.activeSubagentThreadIds, ['thr-live-sub']);
  assert.equal(recSummary.hasBackgroundOnly, true);

  // Boundary flush re-defer: arm deferred sync while subagent is active, mark it idle locally,
  // then simulate a brand-new root turn appearing on live ground truth before boundary flush runs!
  svcRec.lastSyncedAccountKey = 'chatgpt:acc-a:tokA';
  svcRec.lastSyncedAuthMode = 'chatgpt';
  const recSwaps = [];
  svcRec.hotSwapCodexAppServer = async (mode, opts) => {
    recSwaps.push({ mode, opts });
    return 'swapped';
  };
  const recVault = {
    readDecodedActiveAuth: () => ({ authMode: 'chatgpt', accountId: 'acc-b', email: 'b@charlier.dev', planTier: 'PLUS', accessToken: 'tok-B' }),
    findMatchingProfile: () => ({ id: 'p-b', name: 'Account B', email: 'b@charlier.dev', accountId: 'acc-b', planOverride: 'PLUS', authStatus: 'ok' })
  };
  assert.equal(await svcRec.syncExternalAuthChange(recVault), 'deferred');
  // Now suppose subagent finished, but a brand-new turn started on thr-idle on the live server
  threadReadMap['thr-live-sub'].status = { type: 'idle' };
  threadReadMap['thr-idle'].status = { type: 'active', activeFlags: [] };
  const reDeferred = await svcRec.flushPendingExternalAuthSync('boundary');
  assert.equal(reDeferred, false, 'boundary flush must re-defer cleanly when live probe discovers brand-new active turn');
  assert.equal(recSwaps.length, 0);
  assert.ok(svcRec.getPendingExternalAuthSync(), 'pendingExternalAuthSync must remain armed after re-defer');

  // Once truly idle on live server, boundary flush executes with continueActiveChats:false & skipRegularChatInterrupt:true
  threadReadMap['thr-idle'].status = { type: 'idle' };
  const flushed = await svcRec.flushPendingExternalAuthSync('boundary');
  assert.equal(flushed, true);
  assert.equal(recSwaps.length, 1);
  assert.equal(recSwaps[0].opts.continueActiveChats, false);
  assert.equal(recSwaps[0].opts.skipRegularChatInterrupt, true);
  svcRec.dispose();

  // 4. End-to-end hotSwapCodexAppServer:
  //    (a) queued post-reconnect `thread/read` is answered & delivered to parser BEFORE `turn/start` + deltas
  //        (eliminates vanishing-reply race!)
  //    (b) active real subagent thread is NEVER injected with `turn/start` on Cut Now
  const mockCodexOrderingScript = `
const rl = require('readline').createInterface({ input: process.stdin });
const role = process.env.CHARLIER_MOCK_ROLE || 'new';
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  const { id, method, params } = msg;
  if (method === 'initialize') {
    process.stdout.write(JSON.stringify({ id, result: { userAgent: 'codex-mock/0.177.4' } }) + '\\n');
    return;
  }
  if (method === 'thread/loaded/list') {
    process.stdout.write(JSON.stringify({ id, result: { data: ['thr-root', 'thr-sub-live'] } }) + '\\n');
    return;
  }
  if (method === 'thread/read') {
    const tid = params && params.threadId;
    if (role === 'old') {
      if (tid === 'thr-root') {
        process.stdout.write(JSON.stringify({
          id,
          result: {
            thread: {
              id: 'thr-root',
              ephemeral: false,
              status: { type: 'active', activeFlags: [] },
              turns: [{ id: 'turn-old-1', status: 'inProgress', items: [{ id: 'ws-1', type: 'webSearch' }] }]
            }
          }
        }) + '\\n');
        return;
      }
      if (tid === 'thr-sub-live') {
        process.stdout.write(JSON.stringify({
          id,
          result: {
            thread: {
              id: 'thr-sub-live',
              ephemeral: false,
              parentThreadId: 'thr-root',
              status: { type: 'active', activeFlags: [] },
              turns: [{ id: 'turn-sub-1', status: 'inProgress', items: [] }]
            }
          }
        }) + '\\n');
        return;
      }
    }
    // New child: return historical rollout snapshot
    process.stdout.write(JSON.stringify({
      id,
      result: { thread: { id: tid, status: { type: 'idle' }, turns: [{ id: 'turn-hist', status: 'completed', items: [] }] } }
    }) + '\\n');
    return;
  }
  if (method === 'thread/goal/get') {
    process.stdout.write(JSON.stringify({ id, result: { goal: null } }) + '\\n');
    return;
  }
  if (method === 'turn/interrupt') {
    const tid = params && params.threadId;
    process.stdout.write(JSON.stringify({ id, result: {} }) + '\\n');
    process.stdout.write(JSON.stringify({ method: 'turn/completed', params: { threadId: tid, turn: { id: params.turnId || 't', status: 'interrupted' } } }) + '\\n');
    process.stdout.write(JSON.stringify({ method: 'thread/status/changed', params: { threadId: tid, status: { type: 'idle' } } }) + '\\n');
    return;
  }
  if (method === 'thread/resume') {
    process.stdout.write(JSON.stringify({ id, result: { thread: { id: params.threadId } } }) + '\\n');
    return;
  }
  if (method === 'thread/inject_items') {
    process.stdout.write(JSON.stringify({ id, result: {} }) + '\\n');
    return;
  }
  if (method === 'turn/start') {
    const tid = params && params.threadId;
    process.stdout.write(JSON.stringify({ id, result: { turn: { id: 'turn-new-' + tid } } }) + '\\n');
    process.stdout.write(JSON.stringify({ method: 'turn/started', params: { threadId: tid, turn: { id: 'turn-new-' + tid, status: 'inProgress' } } }) + '\\n');
    process.stdout.write(JSON.stringify({ method: 'item/agentMessage/delta', params: { threadId: tid, turnId: 'turn-new-' + tid, itemId: 'am-1', delta: 'Resumed cleanly!' } }) + '\\n');
    return;
  }
});
`;
  const oldChild = spawn(process.execPath, ['-e', mockCodexOrderingScript], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, CHARLIER_MOCK_ROLE: 'old' }
  });
  const parserLines = [];
  const parser = new Writable({
    write(chunk, _enc, cb) {
      const text = chunk.toString('utf8');
      for (const l of text.split('\n')) {
        const trimmed = l.trim();
        if (!trimmed) continue;
        parserLines.push(trimmed);
        // Simulate openai.chatgpt's threadStore.resetAfterReconnect(): immediately upon
        // receiving account/updated, queue a SPLIT-CHUNK `thread/read` into rootProc.stdin!
        if (trimmed.includes('"account/updated"')) {
          try {
            const fullRead =
              JSON.stringify({ id: 'ext:read-after-reconnect', method: 'thread/read', params: { threadId: 'thr-root', includeTurns: true } }) + '\n';
            const mid = Math.floor(fullRead.length / 2);
            oldChild.stdin.write(fullRead.slice(0, mid));
            oldChild.stdin.write(fullRead.slice(mid));
          } catch {}
        }
      }
      cb();
    }
  });
  oldChild.stdout.pipe(parser, { end: false });

  const svcSwap = new codex.CodexQuotaService();
  svcSwap.graftedRootProc = oldChild;
  svcSwap.graftedCurrentChild = oldChild;
  svcSwap.graftedParser = parser;
  svcSwap.attachStdoutObserver(oldChild);
  Object.defineProperty(oldChild, 'exitCode', { get: () => null, set: () => {}, configurable: true });
  Object.defineProperty(oldChild, 'signalCode', { get: () => null, set: () => {}, configurable: true });
  Object.defineProperty(oldChild, 'killed', { get: () => false, set: () => {}, configurable: true });

  // Observe both root chat and active subagent before Cut Now
  svcSwap.observeStdoutStateLine(JSON.stringify({ method: 'thread/started', params: { thread: { id: 'thr-sub-live', parentThreadId: 'thr-root', ephemeral: false } } }));
  svcSwap.observeStdoutStateLine(JSON.stringify({ method: 'turn/started', params: { threadId: 'thr-root', turn: { id: 'turn-old-1' } } }));
  svcSwap.observeStdoutStateLine(JSON.stringify({ method: 'turn/started', params: { threadId: 'thr-sub-live', turn: { id: 'turn-sub-1' } } }));

  try {
    const res = await svcSwap.hotSwapCodexAppServer('chatgpt', {
      continueActiveChats: true,
      skipStreamingProseChats: true,
      remountUi: false
    });
    assert.equal(res, 'swapped');
    await new Promise((r) => setTimeout(r, 120));

    const readRespIdx = parserLines.findIndex((l) => l.includes('"ext:read-after-reconnect"'));
    const turnStartedRootIdx = parserLines.findIndex(
      (l) => l.includes('"method":"turn/started"') && l.includes('"thr-root"')
    );
    const turnStartedSubIdx = parserLines.findIndex(
      (l) => l.includes('"method":"turn/started"') && l.includes('"thr-sub-live"')
    );
    assert.ok(readRespIdx >= 0, 'queued post-reconnect thread/read response must be delivered to parser');
    assert.ok(turnStartedRootIdx >= 0, 'root active chat must auto-continue on new child');
    assert.ok(
      readRespIdx < turnStartedRootIdx,
      `post-reconnect thread/read response (idx=${readRespIdx}) MUST arrive BEFORE resumed turn/started (idx=${turnStartedRootIdx}) so reply never vanishes`
    );
    assert.equal(
      turnStartedSubIdx,
      -1,
      'real subagent thread must NEVER receive direct turn/start injection on Cut Now'
    );
  } finally {
    try { svcSwap.graftedCurrentChild?.kill?.('SIGKILL'); } catch {}
    try { oldChild.kill('SIGKILL'); } catch {}
    svcSwap.dispose();
  }
});

test('Antigravity JetboxSubscribeToSummaries live merge, 17s subagent handoff detection, daemon-only immunity, deterministic multi-hub ordering, and subagent_cut resume', async () => {
  const http = await import('http');
  const zlib = await import('zlib');

  const encodeConnectFrame = (obj, compress = false, flagsOverride = null) => {
    let payload = Buffer.from(JSON.stringify(obj), 'utf8');
    let flags = flagsOverride !== null ? flagsOverride : 0;
    if (compress) {
      payload = zlib.gzipSync(payload);
      flags |= 0x01;
    }
    const buf = Buffer.alloc(5 + payload.length);
    buf[0] = flags;
    buf.writeUInt32BE(payload.length, 1);
    payload.copy(buf, 5);
    return buf;
  };

  // Start two real local HTTP mock hubs:
  // - localHub (port A): has idle parent `cid-local-handoff` with `notFullyIdle: true` in JetboxSubscribeToSummaries
  //   (simulating the 17s send_message -> subagent wake gap where GetAllCascadeTrajectories omits notFullyIdle),
  //   plus an unloaded foreign error chat in JetboxSubscribeToSummaries that must NOT leak into errorTerminatedRoots.
  // - siblingHub (port B): responds faster with IDLE for `cid-shared`, plus has a running browser subagent
  //   `cid-sib-sub` whose parent is `cid-sib-parent`, plus an indefinite daemon-only cascade `cid-sib-daemon`!
  const localServer = http.createServer((req, res) => {
    if (req.url.endsWith('/GetAllCascadeTrajectories')) {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          trajectorySummaries: {
            'cid-local-handoff': {
              status: 'CASCADE_RUN_STATUS_IDLE',
              lastModifiedTime: new Date().toISOString()
            },
            'cid-shared': {
              status: 'CASCADE_RUN_STATUS_RUNNING',
              lastModifiedTime: new Date().toISOString()
            }
          }
        }));
      }, 25);
      return;
    }
    if (req.url.endsWith('/JetboxSubscribeToSummaries')) {
      res.writeHead(200, { 'Content-Type': 'application/connect+json' });
      const frame = encodeConnectFrame({
        updates: {
          'cid-local-handoff': {
            status: 'CASCADE_RUN_STATUS_IDLE',
            notFullyIdle: true,
            hasRunningSubagents: true,
            lastModifiedTime: new Date().toISOString()
          },
          'cid-unloaded-foreign-err': {
            status: 'CASCADE_RUN_STATUS_IDLE',
            latestExecutorTerminationReason: 'EXECUTOR_TERMINATION_REASON_ERROR',
            lastModifiedTime: new Date().toISOString()
          }
        }
      });
      // Split frame across two TCP chunks to verify streaming frame reassembly
      res.write(frame.subarray(0, 17));
      setTimeout(() => {
        try { res.write(frame.subarray(17)); } catch {}
      }, 8);
      return;
    }
    if (req.url.endsWith('/ListBackgroundTasks')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ tasks: [] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const siblingServer = http.createServer((req, res) => {
    if (req.url.endsWith('/GetAllCascadeTrajectories')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        trajectorySummaries: {
          'cid-shared': {
            status: 'CASCADE_RUN_STATUS_IDLE',
            lastModifiedTime: new Date().toISOString()
          },
          'cid-sib-parent': {
            status: 'CASCADE_RUN_STATUS_IDLE',
            lastModifiedTime: new Date().toISOString()
          },
          'cid-sib-sub': {
            status: 'CASCADE_RUN_STATUS_RUNNING',
            lastModifiedTime: new Date().toISOString(),
            trajectoryMetadata: {
              parentConversationId: 'cid-sib-parent',
              rootConversationId: 'cid-sib-parent',
              subagentSpec: { typeName: 'browser', role: 'Researcher' },
              nestingDepth: 1
            }
          },
          'cid-sib-daemon': {
            status: 'CASCADE_RUN_STATUS_IDLE',
            backgroundTaskCount: 1,
            lastModifiedTime: new Date().toISOString()
          }
        }
      }));
      return;
    }
    if (req.url.endsWith('/JetboxSubscribeToSummaries')) {
      res.writeHead(200, { 'Content-Type': 'application/connect+json' });
      // Gzip-compressed Connect frame + daemon-only notFullyIdle guard check
      const frame = encodeConnectFrame(
        {
          updates: {
            'cid-sib-daemon': {
              status: 'CASCADE_RUN_STATUS_IDLE',
              notFullyIdle: true,
              backgroundTaskCount: 1
            }
          }
        },
        true
      );
      res.write(frame);
      return;
    }
    if (req.url.endsWith('/ListBackgroundTasks')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        tasks: [{ conversationId: 'cid-sib-daemon', task: { taskId: 'srv-1', isDaemon: true, toolName: 'run_command' } }]
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => localServer.listen(0, '127.0.0.1', r));
  await new Promise((r) => siblingServer.listen(0, '127.0.0.1', r));
  const localPort = localServer.address().port;
  const siblingPort = siblingServer.address().port;
  const localDaemon = { pid: 6101, httpPort: localPort, csrfToken: 'tok-local' };
  const siblingDaemon = { pid: 6102, httpPort: siblingPort, csrfToken: 'tok-sib' };

  const qSvc = new quota.QuotaService();
  qSvc.findAllLiveDaemons = () => [siblingDaemon, localDaemon];
  qSvc.findLocalHubPids = () => new Set([6101]);

  try {
    const insp = await qSvc.inspectAllActiveAntigravityCascades();
    assert.equal(insp.daemonsQueried, 2);
    assert.equal(insp.localBlockingCount, 2, 'local hub must detect cid-shared (RUNNING) and cid-local-handoff (notFullyIdle handoff gap)');
    assert.equal(insp.siblingBlockingCount, 1, 'sibling hub must detect running subagent cid-sib-sub while ignoring daemon-only cid-sib-daemon');
    assert.equal(insp.siblingWindowCount, 1);
    assert.equal(insp.idleDaemonTaskCount, 1, 'indefinite daemon server must be counted as non-blocking idleDaemonTaskCount');
    assert.ok(
      insp.blockingCascades.some((c) => c.cascadeId === 'cid-shared' && !c.isSiblingDaemon),
      'faster sibling IDLE response for cid-shared must NEVER shadow local RUNNING cid-shared'
    );
    assert.ok(
      insp.blockingCascades.some((c) => c.cascadeId === 'cid-local-handoff' && !c.isSiblingDaemon),
      'JetboxSubscribeToSummaries notFullyIdle must catch 17s subagent handoff gap'
    );
    assert.ok(
      !insp.blockingCascades.some((c) => c.cascadeId === 'cid-sib-daemon'),
      'indefinite daemon-only cascade must never block drain even if notFullyIdle is set'
    );
    assert.equal(
      insp.errorTerminatedRoots.length,
      0,
      'unloaded foreign error summary from JetboxSubscribeToSummaries must NEVER pollute errorTerminatedRoots'
    );
    assert.ok(
      insp.subagentParentCandidates.some((p) => p.cascadeId === 'cid-local-handoff' && !p.isSiblingDaemon),
      'local handoff parent must appear in subagentParentCandidates'
    );
    assert.ok(
      insp.subagentParentCandidates.some((p) => p.cascadeId === 'cid-sib-parent' && p.isSiblingDaemon === true),
      'sibling running subagent must register its parent root in subagentParentCandidates tagged isSiblingDaemon=true'
    );

    // Verify Connect end-of-stream error trailer (flags=0x02) falls back cleanly to null
    const errServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/connect+json' });
      res.end(encodeConnectFrame({ error: { code: 'unimplemented' } }, false, 0x02));
    });
    await new Promise((r) => errServer.listen(0, '127.0.0.1', r));
    try {
      const fallbackRes = await qSvc.fetchLiveSummariesForDaemon({
        pid: 6199,
        httpPort: errServer.address().port,
        csrfToken: 't'
      });
      assert.equal(fallbackRes, null, 'Connect error trailer frame must resolve cleanly to null fallback');
    } finally {
      await new Promise((r) => errServer.close(r));
    }

    // Verify subagent_cut sends subagent-aware SendAgentMessage prompt
    const sentBodies = [];
    qSvc.findAllLiveDaemons = () => [localDaemon];
    qSvc.queryDaemonRpcWithMeta = async (_d, rpcPath, body) => {
      if (rpcPath.endsWith('/SendAgentMessage')) {
        sentBodies.push(body);
        return { status: 200, grpcStatus: '0', data: {} };
      }
      return { status: 200, data: {} };
    };
    qSvc.fetchCascadeTrajectoriesForDaemon = async () => ({
      'cid-local-handoff': { status: 'CASCADE_RUN_STATUS_RUNNING' }
    });
    const resumeStatus = await qSvc.resumeAntigravityCascade('cid-local-handoff', 'subagent_cut', localDaemon);
    assert.equal(resumeStatus, 'agent-message');
    assert.equal(sentBodies.length, 1);
    assert.match(sentBodies[0].content, /subagent or background task/i);

    // Verify Codex-only / non-owner window (`localKeys` empty) still marks sibling hubs as `isSiblingDaemon: true`
    const nonOwnerSvc = new quota.QuotaService();
    nonOwnerSvc.findAllLiveDaemons = () => [siblingDaemon];
    nonOwnerSvc.findLocalHubPids = () => new Set();
    nonOwnerSvc.resolveLocalWindowDaemonAsync = async () => null;
    const nonOwnerInsp = await nonOwnerSvc.inspectAllActiveAntigravityCascades();
    assert.equal(nonOwnerInsp.localBlockingCount, 0, 'window with no local hub must report 0 local blocking work');
    assert.equal(nonOwnerInsp.siblingBlockingCount, 1);
    assert.equal(nonOwnerInsp.siblingWindowCount, 1);
    assert.ok(nonOwnerInsp.blockingCascades.every((c) => c.isSiblingDaemon === true));
  } finally {
    await new Promise((r) => localServer.close(r));
    await new Promise((r) => siblingServer.close(r));
  }
});

test('VERIFY NEEDED / PRO root causes, targeted self-heal, inactive refresh guards, and Codex monotonic quota + revoked protection', async () => {
  const fs = nodeRequire('fs');
  const os = nodeRequire('os');
  const path = nodeRequire('path');

  // 1. Targeted placeholder PRO self-heal vs preserving genuine prior paid snapshots
  const placeholderFree = {
    plan: 'PRO',
    gemini: '100%',
    claudeGpt: '100%',
    argon: '--',
    gemini7d: '100%',
    gemini7dReset: new Date(Date.now() + 6 * 86400_000).toISOString(),
    claude5h: '100%',
    claude7d: '100%',
    updatedAt: 1000
  };
  assert.equal(values.isUnverifiedPlaceholderProQuota(placeholderFree, 'unverified', null), true);
  const healedFree = values.sanitizeUnverifiedAntigravityQuota(placeholderFree, 'unverified', null);
  assert.equal(healedFree?.plan, 'FREE');
  assert.equal(healedFree?.gemini, '--');
  assert.equal(healedFree?.claudeGpt, '--');

  // Genuine previously-verified PRO account (has gemini5h or Claude reset or used Claude) must be preserved
  assert.equal(
    values.isUnverifiedPlaceholderProQuota({ ...placeholderFree, gemini5h: '82%' }, 'unverified', null),
    false
  );
  assert.equal(
    values.isUnverifiedPlaceholderProQuota(
      { ...placeholderFree, claude7dReset: new Date(Date.now() + 86400_000).toISOString() },
      'unverified',
      null
    ),
    false
  );
  assert.equal(
    values.isUnverifiedPlaceholderProQuota(placeholderFree, 'unverified', 'PRO'),
    false,
    'explicit planOverride must never be cleared'
  );
  assert.equal(
    values.isUnverifiedPlaceholderProQuota(placeholderFree, 'ok', null),
    false
  );

  // 2. Word-boundary pro matching in resolvePlanTier (never match provision/unprovisioned/program/project/promo)
  const svc = new quota.QuotaService();
  assert.equal(svc.resolvePlanTier({ id: 'unprovisioned-tier', name: 'Unprovisioned' }, undefined, false), 'FREE');
  assert.equal(svc.resolvePlanTier({ id: 'promo-starter', name: 'Project Program' }, undefined, false), 'FREE');
  assert.equal(svc.resolvePlanTier({ id: 'g1-pro-tier', name: 'Google AI Pro' }, undefined, false), 'PRO');

  // 3. Empty currentTier: {} must NOT mask ineligibleTiers VALIDATION_REQUIRED
  const emptyTierVal = quota.extractGoogleValidationInfo({
    currentTier: {},
    ineligibleTiers: [
      {
        reasonCode: 'VALIDATION_REQUIRED',
        validationUrl: 'https://accounts.google.com/verify?email=free%40charlier.dev'
      }
    ]
  });
  assert.equal(emptyTierVal.isValidationRequired, true);
  assert.match(emptyTierVal.validationUrl || '', /accounts\.google\.com\/verify/);

  // 4. fetchFromDaemon: direct VALIDATION_REQUIRED with placeholder groups marks unverified & never infers PRO;
  //    absent userTier + weekly-only Gemini + untimed 100% Claude also never infers PRO
  const daemonSvc = new quota.QuotaService();
  daemonSvc.findActiveDaemon = () => ({ pid: 501, httpPort: 45123, csrfToken: 'tok' });
  daemonSvc.queryDaemonRpcWithMeta = async (_d, rpc) => {
    if (rpc.includes('GetUserStatus')) {
      return {
        status: 200,
        data: {
          userStatus: {
            email: 'verify@charlier.dev',
            planStatus: { planInfo: { teamsTier: 'TEAMS_TIER_PRO', planName: 'Pro' } },
            ineligibleTiers: [{ reasonCode: 'VALIDATION_REQUIRED', validationUrl: 'https://accounts.google.com/v' }]
          }
        }
      };
    }
    return {
      status: 200,
      data: {
        response: {
          groups: [
            { displayName: 'Gemini', buckets: [{ window: 'weekly', remainingFraction: 1, resetTime: '2026-12-23T00:00:00Z' }] },
            { displayName: 'Claude & GPT', buckets: [{ window: '5h', remainingFraction: 1 }, { window: 'weekly', remainingFraction: 1 }] }
          ]
        }
      }
    };
  };
  const unverifiedSummary = await daemonSvc.getQuotaSummary(true);
  assert.equal(unverifiedSummary?.authStatus, 'unverified');
  assert.equal(unverifiedSummary?.planTier, 'UNKNOWN');
  assert.equal(unverifiedSummary?.groups?.length, 0);

  // Absent userTier + weekly-only Gemini + untimed 100% placeholder Claude without VALIDATION_REQUIRED
  daemonSvc.invalidate();
  daemonSvc.queryDaemonRpcWithMeta = async (_d, rpc) => {
    if (rpc.includes('GetUserStatus')) {
      return {
        status: 200,
        data: {
          userStatus: {
            email: 'free-stub@charlier.dev',
            planStatus: { planInfo: { teamsTier: 'TEAMS_TIER_PRO', planName: 'Pro' } }
          }
        }
      };
    }
    return {
      status: 200,
      data: {
        response: {
          groups: [
            { displayName: 'Gemini', buckets: [{ window: 'weekly', remainingFraction: 1, resetTime: '2026-12-23T00:00:00Z' }] },
            { displayName: 'Claude & GPT', buckets: [{ window: '5h', remainingFraction: 1 }, { window: 'weekly', remainingFraction: 1 }] }
          ]
        }
      }
    };
  };
  const stubFreeSummary = await daemonSvc.getQuotaSummary(true);
  assert.equal(stubFreeSummary?.planTier, 'FREE', 'untimed 100% Claude on weekly-only account without userTier must not infer PRO');

  // 5. refreshInactiveProfile: resetless 100% Gemini never fabricates gemini5h; tokenless unverified never clears authStatus
  const inactiveSvc = new quota.QuotaService();
  let healthUpdates = [];
  inactiveSvc.postCloudCodeJson = async (_at, ep) => {
    if (ep.includes('loadCodeAssist')) return { status: 200, data: { currentTier: { id: 'free-tier' } } };
    if (ep.includes('fetchAvailableModels')) {
      return { status: 200, data: { models: { 'gemini-4-hydrogen-sonar': { quotaInfo: { remainingFraction: 1 } } } } };
    }
    return {
      status: 200,
      data: {
        groups: [
          { displayName: 'Claude & GPT', buckets: [{ window: '5h', remainingFraction: 1 }, { window: 'weekly', remainingFraction: 1 }] }
        ]
      }
    };
  };
  inactiveSvc.getAICodeJson = async () => ({ status: 200, data: {} });
  const freeRefreshed = await inactiveSvc.refreshInactiveProfile(
    {
      id: 'free-no-5h',
      name: 'Free Single',
      email: 'fs@charlier.dev',
      createdAt: 1,
      updatedAt: 1
    },
    {
      getProfileAccessToken: () => ({ accessToken: 'valid-at', expiryMs: Date.now() + 600_000 }),
      getProfileRefreshToken: () => 'rt-ok',
      updateInactiveProfileToken: () => {},
      updateProfileAuthHealth: (_id, h) => { healthUpdates.push(h); return true; },
      updateProfileCachedQuota: () => {}
    },
    false
  );
  assert.equal(freeRefreshed?.plan, 'FREE', 'untimed 100% Claude stub must not override free-tier');
  assert.equal(freeRefreshed?.gemini5h, undefined, 'resetless 100% Gemini must not fabricate gemini5h on single-window profile');
  assert.equal(freeRefreshed?.gemini7d, '100%');

  // Tokenless unverified profile with unexpired cached accessToken must NOT hit Cloud Code and flip to ok
  healthUpdates = [];
  await inactiveSvc.refreshInactiveProfile(
    {
      id: 'unv-tokenless',
      name: 'Unverified NoRT',
      email: 'unv@charlier.dev',
      authStatus: 'unverified',
      createdAt: 1,
      updatedAt: 1
    },
    {
      getProfileAccessToken: () => ({ accessToken: 'leftover-at', expiryMs: Date.now() + 600_000 }),
      getProfileRefreshToken: () => null,
      updateInactiveProfileToken: () => {},
      updateProfileAuthHealth: (_id, h) => { healthUpdates.push(h); return true; },
      updateProfileCachedQuota: () => {}
    },
    true
  );
  assert.equal(healthUpdates.length, 0, 'tokenless unverified profile must never clear authStatus to ok');

  // 6. CodexVault.updateProfileCachedQuota monotonic updatedAt + planOverride preservation
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'charlier-codex-mono-'));
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;
  try {
    const cxVault = new codex.CodexVault();
    const profDir = path.join(tmpHome, '.gemini', 'charlier', 'providers', 'codex', 'profiles', 'cx-mono');
    fs.mkdirSync(profDir, { recursive: true });
    fs.writeFileSync(
      path.join(profDir, 'metadata.json'),
      JSON.stringify({
        id: 'cx-mono',
        name: 'Sernine',
        email: 'sernine@charlier.dev',
        provider: 'codex',
        planOverride: 'PRO',
        createdAt: 1,
        updatedAt: 2,
        cachedQuota: { plan: 'PRO', gemini: '60%', claudeGpt: '80%', argon: '--', codex5h: '60%', codex7d: '80%', updatedAt: 5000 }
      })
    );
    cxVault.updateProfileCachedQuota('cx-mono', {
      plan: 'PLUS',
      gemini: '90%',
      claudeGpt: '90%',
      argon: '--',
      codex5h: '90%',
      codex7d: '90%',
      updatedAt: 3000
    });
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(profDir, 'metadata.json'), 'utf8')).cachedQuota.codex5h,
      '60%',
      'older updatedAt must never overwrite fresher Codex metadata.json snapshot'
    );
    cxVault.updateProfileCachedQuota('cx-mono', {
      plan: 'PLUS',
      gemini: '45%',
      claudeGpt: '75%',
      argon: '--',
      codex5h: '45%',
      codex7d: '75%',
      updatedAt: 6000
    });
    const afterMono = JSON.parse(fs.readFileSync(path.join(profDir, 'metadata.json'), 'utf8'));
    assert.equal(afterMono.cachedQuota.codex5h, '45%');
    assert.equal(afterMono.cachedQuota.plan, 'PRO', 'CodexVault.updateProfileCachedQuota must preserve planOverride');
  } finally {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile;
    try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch {}
  }
});

test('Upgraded Antigravity 5h+7d Hover Matrix, Codex accountId-only unsaved & escaping parity, and Status Bar auth-gate guard', () => {
  const agySvc = new quota.QuotaService();
  const now = Date.now();
  const future4h = new Date(now + 4 * 3600_000).toISOString();
  const future5d = new Date(now + 5 * 86400_000).toISOString();

  // Dual-window deck renders `Gemini (5h · 7d)` & `Claude (5h · 7d)` headers, `100% · 36%` for Pro, `-- · 100%` for weekly-only Free, and `--` for Free Claude
  const dualHover = agySvc.buildAccountsHoverTooltip(
    [
      {
        id: 'pro-dual',
        name: 'Sernine',
        email: 'sernine@charlier.dev',
        updatedAt: now,
        cachedQuota: {
          plan: 'PRO',
          gemini: '36%',
          gemini5h: '100%',
          gemini5hReset: future4h,
          gemini7d: '36%',
          gemini7dReset: future5d,
          claudeGpt: '49%',
          claude5h: '100%',
          claude7d: '49%',
          claude7dReset: future5d,
          argon: '--',
          updatedAt: now
        }
      },
      {
        id: 'free-wk',
        name: 'Jean. D',
        email: 'jean@charlier.dev',
        updatedAt: now - 60_000,
        cachedQuota: {
          plan: 'FREE',
          gemini: '100%',
          gemini7d: '100%',
          gemini7dReset: future5d,
          claudeGpt: '--',
          argon: '--',
          updatedAt: now - 60_000
        }
      }
    ],
    'pro-dual',
    'sernine@charlier.dev',
    null
  );
  assert.match(dualHover.value, /\| &nbsp;G&nbsp;5h&nbsp; \| &nbsp;G&nbsp;7d&nbsp; \| &nbsp;C&nbsp;5h&nbsp; \| &nbsp;C&nbsp;7d&nbsp; \|/);
  assert.match(dualHover.value, /\*\*100%\*\*<\/span>&nbsp; \| &nbsp;<span[^>]*>\*\*36%\*\*<\/span>&nbsp; \| &nbsp;<span[^>]*>\*\*100%\*\*<\/span>&nbsp; \| &nbsp;<span[^>]*>\*\*49%\*\*/);
  assert.match(dualHover.value, /--<\/span>&nbsp; \| &nbsp;<span[^>]*>100%<\/span>&nbsp; \| &nbsp;<span[^>]*>--<\/span>&nbsp; \| &nbsp;<span[^>]*>--<\/span>/);

  // Pure single-window deck collapses `G 5h | G 7d` headers cleanly back to `Gemini`
  const singleHover = agySvc.buildAccountsHoverTooltip(
    [
      {
        id: 'free-only',
        name: 'Jean. D',
        email: 'jean@charlier.dev',
        updatedAt: now,
        cachedQuota: { plan: 'FREE', gemini: '92%', gemini7d: '92%', gemini7dReset: future5d, claudeGpt: '--', argon: '--', updatedAt: now }
      }
    ],
    'free-only',
    'jean@charlier.dev',
    null
  );
  assert.doesNotMatch(singleHover.value, /G&nbsp;5h/);
  assert.match(singleHover.value, /\| &nbsp;Gemini&nbsp; \|/);

  // Cached Hero shows *(7d cap)* on both Gemini and Claude when capped by 7d=0%
  const cappedHover = agySvc.buildAccountsHoverTooltip(
    [
      {
        id: 'pro-capped',
        name: 'Hortense',
        email: 'hortense@charlier.dev',
        updatedAt: now,
        cachedQuota: {
          plan: 'PRO',
          gemini: '0%',
          gemini5h: '0%',
          gemini5hCappedBy7d: true,
          gemini7d: '0%',
          gemini7dReset: future5d,
          claudeGpt: '0%',
          claude5h: '0%',
          claude5hCappedBy7d: true,
          claude7d: '0%',
          claude7dReset: future5d,
          argon: '--',
          updatedAt: now
        }
      }
    ],
    'pro-capped',
    'hortense@charlier.dev',
    null
  );
  const capMatches = cappedHover.value.match(/\*\(7d cap\)\*/g) || [];
  assert.equal(capMatches.length, 2, 'cached Hero must show *(7d cap)* on both Gemini and Claude');

  // escapeHoverLinkTitle safely escapes quotes, backslashes, parens, and newlines
  assert.equal(values.escapeHoverLinkTitle('a"b\\c)d\ne'), 'a\\"b\\\\c\\)d e');

  // Codex hover: accountId-only unsaved session, STALE pill on unsaved RE-AUTH, and *--* for updatedAt=0
  const cxSvc = new codex.CodexQuotaService();
  const cxHover = cxSvc.buildCodexHoverTooltip(
    [
      {
        id: 'cx-api',
        name: 'API Key',
        email: 'api@charlier.dev',
        authMode: 'apikey',
        cachedQuota: { plan: 'API_KEY', gemini: '--', claudeGpt: '--', argon: '--', codex5h: '--', codex7d: '--', updatedAt: 0 },
        updatedAt: 0
      }
    ],
    null,
    { plan: 'PRO', gemini: '40%', claudeGpt: '70%', argon: '--', codex5h: '40%', codex7d: '70%', updatedAt: now - 3600_000 },
    { accountId: 'acc-only-99', authStatus: 'revoked', hasOAuthCreds: true, tokenExpiryDate: null, isExpired: false }
  );
  assert.match(cxHover.value, /acc-only-99/);
  assert.match(cxHover.value, /\*\*RE-AUTH\*\*[\s\S]*\*\*STALE\*\*[\s\S]*\*\*UNSAVED\*\*/);
  assert.match(cxHover.value, /\*--\*/);
  assert.doesNotMatch(cxHover.value, /\*never\*/);

  // Multi-workspace same-email unsaved Codex account (`acc-ws-2`) must NOT match saved `acc-ws-1` by email alone
  const multiWsHover = cxSvc.buildCodexHoverTooltip(
    [
      {
        id: 'ws-1',
        name: 'Personal WS',
        email: 'shared@charlier.dev',
        accountId: 'acc-ws-1',
        authMode: 'chatgpt',
        cachedQuota: { plan: 'PLUS', gemini: '90%', claudeGpt: '90%', argon: '--', codex5h: '90%', codex7d: '90%', updatedAt: now },
        updatedAt: now
      }
    ],
    null,
    { plan: 'TEAM', gemini: '55%', claudeGpt: '70%', argon: '--', codex5h: '55%', codex7d: '70%', updatedAt: now },
    { email: 'shared@charlier.dev', accountId: 'acc-ws-2', authMode: 'chatgpt', hasOAuthCreds: true, tokenExpiryDate: null, isExpired: false }
  );
  assert.match(multiWsHover.value, /ACTIVE&nbsp;·&nbsp;UNSAVED/, 'distinct workspace accountId sharing an email must render as UNSAVED');
  assert.match(multiWsHover.value, /Save&nbsp;to&nbsp;Vault/);

  // formatAntigravityStatusBarSummary freezes expired-snapshot healing when activeAuthStatus is unverified/revoked
  const pastIso = new Date(now - 600_000).toISOString();
  const sbGate = values.formatAntigravityStatusBarSummary({
    activeProfile: {
      id: 'p-gate',
      name: 'Gate',
      email: 'g@charlier.dev',
      cachedQuota: { plan: 'PRO', gemini: '12%', gemini5h: '12%', gemini5hReset: pastIso, claudeGpt: '80%', argon: '--', updatedAt: now - 3600_000 }
    },
    liveEmail: 'g@charlier.dev',
    quota: null,
    liveMetrics: null,
    activeAuthStatus: 'unverified'
  });
  assert.equal(sbGate.minPct, 12, 'activeAuthStatus=unverified must freeze expired 5h healing to 100%');
});

test('Busted-last profile sorting by tier, compact two-line hover auth banners, and Codex inactive authMode sync', async () => {
  const fs = nodeRequire('fs');
  const os = nodeRequire('os');
  const path = nodeRequire('path');
  const values = await loadSource('src/quota-values.ts');
  const quota = await loadSource('src/quota.ts');
  const codex = await loadSource('src/codex.ts');
  const now = Date.now();

  // 1. Active Hero stays first (even when busted), healthy CLI first, healthy standby by tier,
  //    then busted CLI first, then busted standbys sorted by their own tier rank.
  const agyMixed = [
    { id: 'b-free', name: 'Busted Free', email: 'bf@charlier.dev', authStatus: 'unverified', cachedQuota: { plan: 'FREE', updatedAt: now - 10_000 }, updatedAt: now - 10_000 },
    { id: 'b-pro', name: 'Busted Pro', email: 'bp@charlier.dev', authStatus: 'revoked', cachedQuota: { plan: 'PRO', updatedAt: now - 20_000 }, updatedAt: now - 20_000 },
    { id: 'b-cli', name: 'Busted CLI', email: 'bc@charlier.dev', authStatus: 'revoked', cachedQuota: { plan: 'FREE', updatedAt: now - 30_000 }, updatedAt: now - 30_000 },
    { id: 'h-free', name: 'Healthy Free', email: 'hf@charlier.dev', cachedQuota: { plan: 'FREE', updatedAt: now - 40_000 }, updatedAt: now - 40_000 },
    { id: 'h-pro', name: 'Healthy Pro', email: 'hp@charlier.dev', cachedQuota: { plan: 'PRO', updatedAt: now - 50_000 }, updatedAt: now - 50_000 },
    { id: 'h-cli', name: 'Healthy CLI', email: 'hc@charlier.dev', cachedQuota: { plan: 'FREE', updatedAt: now - 60_000 }, updatedAt: now - 60_000 },
    { id: 'active-busted', name: 'Active Verify', email: 'av@charlier.dev', authStatus: 'unverified', cachedQuota: { plan: 'PRO', updatedAt: now }, updatedAt: now }
  ];
  const sortedAgy = values.sortProfilesForDisplay(
    agyMixed,
    'active-busted',
    new Set(['h-cli', 'b-cli']),
    'av@charlier.dev',
    'antigravity'
  );
  assert.deepEqual(
    sortedAgy.map((p) => p.id),
    ['active-busted', 'h-cli', 'h-pro', 'h-free', 'b-cli', 'b-pro', 'b-free'],
    'sortProfilesForDisplay must pin active Hero, then healthy CLI, healthy by tier, busted CLI, busted by tier'
  );

  // 2. Hover Matrix 4-row cap keeps healthy accounts ahead of busted rows and wraps VERIFY/RE-AUTH onto line 2 (no right-edge stretch)
  const agySvc = new quota.QuotaService();
  const hover = agySvc.buildAccountsHoverTooltip(
    [
      { id: 'active-v', name: 'Arghya', email: 'arghya@charlier.dev', authStatus: 'unverified', cachedQuota: { plan: 'PRO', gemini: '--', claudeGpt: '--', argon: '--', updatedAt: now }, updatedAt: now },
      { id: 'h-pro', name: 'Sernine', email: 'sernine@charlier.dev', cachedQuota: { plan: 'PRO', gemini: '52%', gemini5h: '100%', gemini7d: '52%', claudeGpt: '49%', claude5h: '100%', claude7d: '49%', argon: '--', updatedAt: now - 60_000 }, updatedAt: now - 60_000 },
      { id: 'b-free', name: 'Verify Free', email: 'vf@charlier.dev', authStatus: 'unverified', cachedQuota: { plan: 'FREE', gemini: '--', claudeGpt: '--', argon: '--', updatedAt: now - 120_000 }, updatedAt: now - 120_000 },
      { id: 'h-free', name: 'Jean. D', email: 'jean@charlier.dev', cachedQuota: { plan: 'FREE', gemini: '100%', gemini7d: '100%', claudeGpt: '--', argon: '--', updatedAt: now - 180_000 }, updatedAt: now - 180_000 }
    ],
    'active-v',
    'arghya@charlier.dev',
    null
  );
  // Email and Verification needed live on separate paragraphs (no single 100-char horizontal banner)
  assert.match(hover.value, /`arghya@charlier\.dev`\n\n<span[^>]*>\*\*\$\(shield\) Verification needed\*\*/);
  // Healthy Free (`Jean. D`) appears ABOVE busted `Verify Free` in the Hover Matrix!
  const jeanIdx = hover.value.indexOf('Jean.&nbsp;D');
  const bustedIdx = hover.value.indexOf('Verify&nbsp;Free');
  assert.ok(jeanIdx > 0 && bustedIdx > 0 && jeanIdx < bustedIdx, 'Healthy Free row must render before busted VERIFY NEEDED row');

  // Codex RE-AUTH subheader splits email and warning onto two paragraphs
  const cxSvc = new codex.CodexQuotaService();
  const cxHover = cxSvc.buildCodexHoverTooltip(
    [
      { id: 'cx-rev', name: 'P. Sernine', email: 'p.sernine@charlier.dev', accountId: 'acc-r', authMode: 'chatgpt', authStatus: 'revoked', cachedQuota: { plan: 'PLUS', codex5h: '35%', codex7d: '60%', codexResetCredits: 2, updatedAt: now - 3600_000 }, updatedAt: now - 3600_000 }
    ],
    'cx-rev',
    null,
    { email: 'p.sernine@charlier.dev', accountId: 'acc-r', authMode: 'chatgpt', authStatus: 'revoked', hasOAuthCreds: true }
  );
  assert.match(cxHover.value, /`p\.sernine@charlier\.dev`[^\n]*\n\n<span[^>]*>\*\*\$\(warning\) Stale snapshot/);

  // 3. CodexVault.syncProfileAuthMode detects chatgpt -> apikey drift during refreshProfileQuota
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'charlier-cx-authmode-'));
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const prevCodexHome = process.env.CODEX_HOME;
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;
  process.env.CODEX_HOME = path.join(tmpHome, '.codex');
  try {
    const cxVault = new codex.CodexVault();
    const profDir = path.join(tmpHome, '.gemini', 'charlier', 'providers', 'codex', 'profiles', 'cx-drift');
    fs.mkdirSync(profDir, { recursive: true });
    fs.writeFileSync(
      path.join(profDir, 'metadata.json'),
      JSON.stringify({
        id: 'cx-drift',
        name: 'Drift',
        email: 'drift@charlier.dev',
        authMode: 'chatgpt',
        authStatus: 'revoked',
        cachedQuota: { plan: 'PLUS', codex5h: '40%', codex7d: '50%', updatedAt: now - 60_000 },
        updatedAt: now - 60_000
      })
    );
    fs.writeFileSync(
      path.join(profDir, 'auth.json'),
      JSON.stringify({ OPENAI_API_KEY: 'sk-test-drift-key-1234567890' })
    );
    const res = await cxSvc.refreshProfileQuota('cx-drift', cxVault, false);
    assert.equal(res, null);
    const after = cxVault.listProfiles().find((p) => p.id === 'cx-drift');
    assert.equal(after?.authMode, 'apikey', 'refreshProfileQuota must sync chatgpt -> apikey authMode drift');
    assert.equal(after?.cachedQuota?.plan, 'API_KEY');
    assert.equal(after?.authStatus, 'ok');
  } finally {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = prevCodexHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('v0.4.1 Relay readiness (window-agnostic WAIT/CHECK/G ONLY/C ONLY, matching-tier grey-out, Hover pills), agy 1.6.1 / codex 0.179.0 exhaustive tier parsers, and quota/window bug fixes', async () => {
  const now = Date.now();
  const in45m = new Date(now + 45 * 60_000).toISOString();
  const in2h = new Date(now + 2 * 3600_000).toISOString();
  const in3d = new Date(now + 72 * 3600_000).toISOString();
  const ago10s = new Date(now - 10_000).toISOString();

  // 1. Exhaustive agy 1.6.1 AntigravityExtension.UserTier (all 43 enum values + live main.js literals)
  const agySvc = new quota.QuotaService();
  const agyTierCases = [
    ['gcp-ge-paygo-tier', 'ENTERPRISE'], // Regression: must NOT match `go-tier -> GO`!
    ['ge-essentials-tier', 'TEAM'],      // New in agy 1.6.1
    ['GE_ESSENTIALS_TIER', 'TEAM'],
    ['g1-ultra-tier', 'ULTRA'],
    ['g1-ultra-lite-tier', 'ULTRA_LITE'],
    ['gcp-ge-ultra-tier', 'ULTRA'],
    ['ws-ai-ultra-business-tier', 'ULTRA'],
    ['g1-pro-tier', 'PRO'],
    ['gdp-premium-tier', 'PRO'],
    ['ge-business-premium-tier', 'PRO'],
    ['gcp-ge-edu-pro-tier', 'PRO'],
    ['gcp-ge-edu-pro-emerging-tier', 'PRO'],
    ['ws-gemini-teams-premium-tier', 'PRO'],
    ['ge-workspace-ai-expanded-access-tier', 'PRO'],
    ['g1-plus-tier', 'PLUS'],
    ['gcp-ge-plus-tier', 'PLUS'],
    ['ge-workspace-business-plus-tier', 'PLUS'],
    ['gcp-ge-edu-tier', 'EDU'],
    ['gcp-ge-edu-emerging-tier', 'EDU'],
    ['gcp-ge-edu-gov-emerging-tier', 'EDU'],
    ['gcp-enterprise-tier', 'ENTERPRISE'],
    ['enterprise-agent-tier', 'ENTERPRISE'],
    ['agy-business-paygo-tier', 'ENTERPRISE'],
    ['ge-workspace-enterprise-starter-tier', 'ENTERPRISE'],
    ['ge-workspace-enterprise-standard-tier', 'ENTERPRISE'],
    ['ge-workspace-enterprise-plus-tier', 'ENTERPRISE'],
    ['googler-tier', 'ENTERPRISE'],
    ['googler-dogfood-tier', 'ENTERPRISE'],
    ['aida-tier', 'ENTERPRISE'],
    ['standard-tier', 'TEAM'],
    ['cs-standard-tier', 'TEAM'],
    ['gcp-standard-tier', 'TEAM'],
    ['gcp-ge-standard-tier', 'TEAM'],
    ['gcp-ge-standard-emerging-tier', 'TEAM'],
    ['ge-business-tier', 'TEAM'],
    ['ge-business-trial-tier', 'TEAM'],
    ['ge-workspace-business-starter-tier', 'TEAM'],
    ['ge-workspace-business-standard-tier', 'TEAM'],
    ['ws-gemini-teams-standard-tier', 'TEAM'],
    ['ws-paygo-starter-tier', 'TEAM'],
    ['ws-paygo-standard-tier', 'TEAM'],
    ['gcp-ge-frontline-worker-tier', 'TEAM'],
    ['gcp-ge-frontline-starter-tier', 'TEAM'],
    ['go-tier', 'GO'],
    ['free-tier', 'FREE'],
    ['legacy-tier', 'FREE'],
    ['unlicensed-tier', 'FREE'],
    ['unprovisioned-tier', 'FREE'],
    ['promo-starter', 'FREE']
  ];
  for (const [id, expected] of agyTierCases) {
    assert.equal(agySvc.resolvePlanTier({ id }, undefined, false), expected, `agy tier ${id} -> ${expected}`);
  }

  // 2. Codex 0.179.0-alpha.5.1 / 26.1215.41732 newly covered plans
  assert.equal(codex.normalizeCodexPlanTier('hc26'), 'ENTERPRISE');
  assert.equal(codex.normalizeCodexPlanTier('family_basic'), 'PLUS');
  assert.equal(codex.normalizeCodexPlanTier('family_premium'), 'PLUS');
  assert.equal(codex.normalizeCodexPlanTier('guest'), 'FREE');
  assert.equal(codex.normalizeCodexPlanTier('sci_plus'), 'PLUS');

  // 3. Relay eligibility ordering: tier mismatch stays hidden even when auth-busted; matching-tier temporary blocks set showDisabledButton
  const proAct = { id: 'a-pro', name: 'Active Pro', email: 'pro@charlier.dev', planOverride: 'PRO', updatedAt: now };
  const freeBusted = { id: 'a-fb', name: 'Free Unverified', email: 'fb@charlier.dev', planOverride: 'FREE', authStatus: 'unverified', updatedAt: now };
  const proBusted = { id: 'a-pb', name: 'Pro Unverified', email: 'pb@charlier.dev', planOverride: 'PRO', authStatus: 'unverified', updatedAt: now };
  const agyUnk = { id: 'a-u', name: 'Unknown', email: 'u@charlier.dev', updatedAt: now };
  const freeAct = { id: 'a-free', name: 'Free Act', email: 'f@charlier.dev', planOverride: 'FREE', updatedAt: now };

  const eFreeBusted = values.isProfileEligibleForFailoverRail({ provider: 'antigravity', activeProfile: proAct, candidate: freeBusted });
  assert.equal(eFreeBusted.eligible, false);
  assert.equal(eFreeBusted.ineligibleKind, 'tier');
  assert.ok(!eFreeBusted.showDisabledButton, 'FREE + VERIFY NEEDED under PRO must stay hidden (tier mismatch)');

  const eProBusted = values.isProfileEligibleForFailoverRail({ provider: 'antigravity', activeProfile: proAct, candidate: proBusted });
  assert.equal(eProBusted.eligible, false);
  assert.equal(eProBusted.ineligibleKind, 'auth');
  assert.equal(eProBusted.showDisabledButton, true);

  const eUnkUnderPro = values.isProfileEligibleForFailoverRail({ provider: 'antigravity', activeProfile: proAct, candidate: agyUnk });
  assert.equal(eUnkUnderPro.eligible, false);
  assert.equal(eUnkUnderPro.ineligibleKind, 'unknown-plan');
  assert.equal(eUnkUnderPro.showDisabledButton, true);

  // Free active on Antigravity can back up onto any tier (Free or Paid)
  assert.equal(
    values.isProfileEligibleForFailoverRail({ provider: 'antigravity', activeProfile: freeAct, candidate: agyUnk }).eligible,
    true
  );

  // Codex CLI CLAIMED sets showDisabledButton=true, API Key keeps showDisabledButton falsy
  const cxPro = { id: 'c-pro', name: 'Cx Pro', email: 'cp@daspry.dev', authMode: 'chatgpt', planOverride: 'PRO', updatedAt: now };
  const cxPlus = { id: 'c-plus', name: 'Cx Plus', email: 'cpl@daspry.dev', authMode: 'chatgpt', planOverride: 'PLUS', updatedAt: now };
  const cxCliRes = values.isProfileEligibleForFailoverRail({ provider: 'codex', activeProfile: cxPro, candidate: cxPlus, claimedProfileIds: ['c-plus'] });
  assert.equal(cxCliRes.eligible, false);
  assert.equal(cxCliRes.cliPaused, true);
  assert.equal(cxCliRes.showDisabledButton, true);

  // 4. Window-agnostic assessStandbyFailoverReadiness across dual-window, 7d-only, 24h-only, 5hCappedBy7d, and AGY partial pools
  // 4a. Codex dual-window both depleted picks MAX (later) reset
  const cxBothDep = values.assessStandbyFailoverReadiness({
    provider: 'codex',
    candidate: {
      ...cxPlus,
      cachedQuota: {
        plan: 'PLUS',
        codex5h: '0%',
        codex5hResetAtMs: now + 2 * 3600_000,
        codex7d: '0%',
        codex7dResetAtMs: now + 72 * 3600_000,
        updatedAt: now
      }
    },
    thresholdPct: 5,
    now
  });
  assert.equal(cxBothDep.state, 'waiting');
  assert.equal(cxBothDep.hasHeadroomNow, false);
  assert.equal(cxBothDep.chipLabel, 'WAIT · 3d');

  // 4b. Codex single-window 7d-only (NO 5h window)
  const cxSingle7d = values.assessStandbyFailoverReadiness({
    provider: 'codex',
    candidate: {
      ...cxPlus,
      cachedQuota: {
        plan: 'PLUS',
        codex5h: '--',
        codex7d: '3%',
        codex7dResetAtMs: now + 45 * 60_000,
        codex7dWindowMins: 10080,
        updatedAt: now
      }
    },
    thresholdPct: 5,
    now
  });
  assert.equal(cxSingle7d.state, 'waiting');
  assert.equal(cxSingle7d.chipLabel, 'WAIT · 45m');

  // 4c. Codex single-window 24h-only (daily)
  const cxSingle24h = values.assessStandbyFailoverReadiness({
    provider: 'codex',
    candidate: {
      ...cxPlus,
      cachedQuota: {
        plan: 'GO',
        codex5h: '--',
        codex7d: '0%',
        codex7dResetAtMs: now + 6 * 3600_000,
        codex7dWindowMins: 1440,
        updatedAt: now
      }
    },
    thresholdPct: 5,
    now
  });
  assert.equal(cxSingle24h.state, 'waiting');
  assert.equal(cxSingle24h.chipLabel, 'WAIT · 6h');

  // 4d. Antigravity single-window 7d-only both pools empty picks MIN (sooner) recovery ETA
  const agyBothDep = values.assessStandbyFailoverReadiness({
    provider: 'antigravity',
    candidate: {
      id: 'a-u7', name: 'Ultra 7d', email: 'u7@charlier.dev', planOverride: 'ULTRA', updatedAt: now,
      cachedQuota: { plan: 'ULTRA', gemini: '0%', gemini7d: '0%', gemini7dReset: in2h, claudeGpt: '0%', claude7d: '0%', claude7dReset: in3d, argon: '--', updatedAt: now }
    },
    thresholdPct: 5,
    now
  });
  assert.equal(agyBothDep.state, 'waiting');
  assert.equal(agyBothDep.hasHeadroomNow, false);
  assert.equal(agyBothDep.chipLabel, 'WAIT · 2h');

  // 4e. Antigravity Paid partial-pool readiness (G healthy, C depleted -> G ONLY; C healthy, G 5hCappedBy7d -> C ONLY)
  const agyGOnly = values.assessStandbyFailoverReadiness({
    provider: 'antigravity',
    candidate: {
      ...proAct,
      id: 'a-g1',
      cachedQuota: { plan: 'PRO', gemini: '80%', gemini7d: '80%', claudeGpt: '0%', claude5h: '0%', claude5hReset: in45m, claude7d: '90%', argon: '--', updatedAt: now }
    },
    thresholdPct: 5,
    now
  });
  assert.equal(agyGOnly.state, 'partial-gemini');
  assert.equal(agyGOnly.hasHeadroomNow, true);
  assert.equal(agyGOnly.chipLabel, 'G ONLY');

  const agyCOnly = values.assessStandbyFailoverReadiness({
    provider: 'antigravity',
    candidate: {
      ...proAct,
      id: 'a-c1',
      cachedQuota: { plan: 'PRO', gemini: '0%', gemini5h: '0%', gemini5hCappedBy7d: true, gemini7d: '0%', gemini7dReset: in3d, claudeGpt: '100%', claude5h: '100%', claude7d: '100%', argon: '--', updatedAt: now }
    },
    thresholdPct: 5,
    now
  });
  assert.equal(agyCOnly.state, 'partial-claude');
  assert.equal(agyCOnly.hasHeadroomNow, true);
  assert.equal(agyCOnly.chipLabel, 'C ONLY');
  assert.equal(agyCOnly.resetEta, '3d');

  // 5. hasUnconfirmedExpiredReset catches locally healed resets where updatedAt < resetAt <= now
  assert.equal(
    values.hasUnconfirmedExpiredReset('antigravity', { plan: 'PRO', gemini: '0%', gemini7d: '0%', gemini7dReset: ago10s, claudeGpt: '100%', argon: '--', updatedAt: now - 30_000 }, now),
    true
  );
  assert.equal(
    values.hasUnconfirmedExpiredReset('antigravity', { plan: 'PRO', gemini: '100%', gemini7d: '100%', gemini7dReset: ago10s, claudeGpt: '100%', argon: '--', updatedAt: now - 5_000 }, now),
    false,
    'snapshot fetched AFTER reset timestamp must not flag unconfirmed'
  );
  assert.equal(
    values.hasUnconfirmedExpiredReset('codex', { plan: 'PLUS', gemini: '100%', claudeGpt: '100%', argon: '--', codex5h: '100%', codex5hResetAtMs: now - 10_000, updatedAt: now - 30_000 }, now),
    true
  );

  // 6. Hover Matrix pills: AGY `#1 · G`, `$(clock) #2 wait`, `#3 check` + Codex Bug #7 (activeProfile.cachedQuota.plan)
  const agyHover = agySvc.buildAccountsHoverTooltip(
    [
      { ...proAct, cachedQuota: { plan: 'PRO', gemini: '90%', claudeGpt: '90%', argon: '--', updatedAt: now } },
      { id: 'h-g', name: 'GOnly', email: 'g@charlier.dev', planOverride: 'PRO', updatedAt: now - 1000, cachedQuota: { plan: 'PRO', gemini: '90%', claudeGpt: '0%', claude5h: '0%', claude5hReset: in45m, claude7d: '80%', argon: '--', updatedAt: now } },
      { id: 'h-w', name: 'Waiting', email: 'w@charlier.dev', planOverride: 'PRO', updatedAt: now - 2000, cachedQuota: { plan: 'PRO', gemini: '0%', gemini7d: '0%', gemini7dReset: in2h, claudeGpt: '0%', claude7d: '0%', claude7dReset: in3d, argon: '--', updatedAt: now } },
      { id: 'h-c', name: 'NoData', email: 'c@charlier.dev', planOverride: 'PRO', updatedAt: now - 3000 }
    ],
    'a-pro',
    'pro@charlier.dev',
    null,
    null,
    { enabled: true, queue: ['h-g', 'h-w', 'h-c'] },
    5
  );
  assert.match(agyHover.value, /#1&nbsp;·&nbsp;G/);
  assert.match(agyHover.value, /\$\(clock\)&nbsp;#2&nbsp;wait/);
  assert.match(agyHover.value, /#3&nbsp;check/);

  const cxSvc = new codex.CodexQuotaService();
  const cxHover = cxSvc.buildCodexHoverTooltip(
    [
      { id: 'cx-act', name: 'Active', email: 'a@daspry.dev', accountId: 'acc-a', authMode: 'chatgpt', cachedQuota: { plan: 'PRO', codex5h: '80%', codex7d: '80%', updatedAt: now }, updatedAt: now },
      { id: 'cx-free', name: 'FreeMismatch', email: 'f@daspry.dev', accountId: 'acc-f', authMode: 'chatgpt', planOverride: 'FREE', cachedQuota: { plan: 'FREE', codex7d: '100%', updatedAt: now }, updatedAt: now - 1000 },
      { id: 'cx-wait', name: 'WaitPro', email: 'w@daspry.dev', accountId: 'acc-w', authMode: 'chatgpt', planOverride: 'PRO', cachedQuota: { plan: 'PRO', codex5h: '0%', codex5hResetAtMs: now + 3600_000, codex7d: '80%', updatedAt: now }, updatedAt: now - 2000 }
    ],
    'cx-act',
    null, // no liveMetric
    { email: 'a@daspry.dev', accountId: 'acc-a', authMode: 'chatgpt', hasOAuthCreds: true }, // no liveSession.planTier!
    null,
    { enabled: true, queue: ['cx-free', 'cx-wait'] },
    5
  );
  assert.doesNotMatch(cxHover.value, /FreeMismatch[^\n]*\*\*(?:\$\(clock\)&nbsp;)?#1\b/, 'Codex Hover must read activeProfile.cachedQuota.plan so FREE never gets #1 behind PRO');
  assert.match(cxHover.value, /WaitPro[^\n]*\$\(clock\)&nbsp;#2&nbsp;wait/);

  // 7. Scathing quota/window bug fixes:
  // 7a. Bug #3: Antigravity single-window resetless 100% overwrites stale cached 0%
  agySvc.postCloudCodeJson = async (_tok, ep) => {
    if (ep.includes('loadCodeAssist')) return { status: 200, data: { paidTier: { id: 'g1-ultra-tier' } } };
    if (ep.includes('fetchAvailableModels')) {
      return { status: 200, data: { models: { 'gemini-4-hydrogen': { quotaInfo: { remainingFraction: 1 } } } } };
    }
    return { status: 200, data: { groups: [] } };
  };
  agySvc.getAICodeJson = async () => ({ status: 200, data: { licenses: [] } });
  const mockVault = {
    getProfileAccessToken: () => ({ accessToken: 'at', expiryMs: now + 3_600_000 }),
    getProfileRefreshToken: () => 'rt',
    updateInactiveProfileToken: () => {},
    updateProfileCachedQuota: () => {},
    updateProfileAuthHealth: () => true
  };
  const healedSingle = await agySvc.refreshInactiveProfile(
    {
      id: 'u-resetless',
      name: 'Ultra Single',
      email: 'us@charlier.dev',
      updatedAt: now,
      cachedQuota: { plan: 'ULTRA', gemini: '0%', gemini7d: '0%', gemini7dReset: in3d, claudeGpt: '--', argon: '--', updatedAt: now - 60_000 }
    },
    mockVault,
    true
  );
  assert.equal(healedSingle?.gemini7d, '100%', 'resetless live 100% on single-window account must overwrite stale 0%');
  assert.equal(healedSingle?.gemini7dReset, undefined);

  // 7b. Bug #10d: claude5hReset > 6h promotes to claude7dReset
  const promotedClaude = values.healExpiredAntigravityMetricCore({
    plan: 'PRO',
    gemini: '100%',
    claudeGpt: '50%',
    claude5h: '50%',
    claude5hReset: in3d,
    claude7d: '50%',
    argon: '--',
    updatedAt: now
  });
  assert.equal(promotedClaude?.claude5hReset, undefined);
  assert.equal(promotedClaude?.claude7dReset, in3d);

  // 7c. Bug #10: Codex parseWhamUsagePayload treats empty `{}` secondary_window as absent & infers weekly when reset > 6h without limit_window_seconds
  const parsedEmptySec = cxSvc.parseWhamUsagePayload(
    {
      plan_type: 'go',
      rate_limit: {
        primary_window: { used_percent: 40, reset_after_seconds: 5 * 86400 },
        secondary_window: {}
      }
    },
    { email: 'g@daspry.dev', accountId: 'acc-g', authMode: 'chatgpt', planTier: 'GO', hasOAuthCreds: true }
  );
  assert.equal(parsedEmptySec.metric.codex5h, '--', 'empty {} secondary_window with >6h reset must NOT fabricate 5h window');
  assert.equal(parsedEmptySec.metric.codex7d, '60%');

  // 7d. Bug #6: resolveBestStandbyProfile never misclassifies UNKNOWN plan as FREE and never clamps 0% RE-AUTH rescue to 1%
  const unkBest = values.resolveBestStandbyProfile({
    provider: 'antigravity',
    profiles: [
      { ...proAct, cachedQuota: { plan: 'PRO', gemini: '2%', claudeGpt: '2%', argon: '--', updatedAt: now } },
      { id: 'u-cand', name: 'Unfetched', email: 'uc@charlier.dev', updatedAt: now, cachedQuota: { plan: 'UNKNOWN', gemini: '100%', claudeGpt: '100%', argon: '--', updatedAt: now } }
    ],
    activeProfileId: 'a-pro',
    activeMinPct: 2,
    activeNeedsAction: false,
    activePlan: 'PRO'
  });
  assert.equal(unkBest, null, 'UNKNOWN plan standby must never be recommended as Free fallback behind a Paid Hero');

  const reauthBest = values.resolveBestStandbyProfile({
    provider: 'antigravity',
    profiles: [
      { ...proAct, authStatus: 'revoked', cachedQuota: { plan: 'PRO', gemini: '100%', claudeGpt: '100%', argon: '--', updatedAt: now } },
      { id: 'p-half', name: 'Half Pro', email: 'hp@charlier.dev', planOverride: 'PRO', updatedAt: now, cachedQuota: { plan: 'PRO', gemini: '0%', claudeGpt: '100%', argon: '--', updatedAt: now } }
    ],
    activeProfileId: 'a-pro',
    activeMinPct: 100,
    activeNeedsAction: true,
    activePlan: 'PRO'
  });
  assert.equal(reauthBest?.profile.id, 'p-half');
  assert.equal(reauthBest?.scorePct, 50, 'RE-AUTH rescue with G=0%/C=100% must NOT fabricate a fake 1% headroom');

  // 8. Adversarial audit regression checks:
  // 8a. Confirmed healthy (>floor) standby with expired reset & unrelated pool reset never false-triggers hasUnconfirmedExpiredReset
  assert.equal(
    values.hasUnconfirmedExpiredReset(
      'antigravity',
      { plan: 'PRO', gemini: '90%', gemini5h: '90%', gemini5hReset: ago10s, claudeGpt: '0%', claude5h: '0%', claude5hReset: ago10s, argon: '--', updatedAt: now - 30_000 },
      now,
      { thresholdPct: 5, triggeredPoolKey: 'gemini', plan: 'PRO' }
    ),
    false,
    'healthy Gemini 90% with expired reset + depleted Claude reset must NOT block Gemini trigger'
  );
  const healedHealthyCodex = codex.healExpiredCodexMetric({
    plan: 'PLUS',
    gemini: '90%',
    claudeGpt: '80%',
    argon: '--',
    codex5h: '90%',
    codex5hResetAtMs: now - 10_000,
    codex7d: '80%',
    updatedAt: now - 30_000
  });
  assert.equal(
    values.hasUnconfirmedExpiredReset('codex', healedHealthyCodex, now, { thresholdPct: 5 }),
    false,
    'Codex standby confirmed at 90% before reset must NOT be rejected offline after local heal'
  );
  const healedEmptyCodex = codex.healExpiredCodexMetric({
    plan: 'PLUS',
    gemini: '0%',
    claudeGpt: '80%',
    argon: '--',
    codex5h: '0%',
    codex5hResetAtMs: now - 10_000,
    codex7d: '80%',
    updatedAt: now - 30_000
  });
  assert.equal(
    values.hasUnconfirmedExpiredReset('codex', healedEmptyCodex, now, { thresholdPct: 5 }),
    true,
    'Codex standby at 0% before reset MUST require live probe after local heal'
  );

  // 8b. activePlan='UNKNOWN' falls back to activeProfile.planOverride instead of short-circuiting
  assert.equal(
    values.isProfileEligibleForFailoverRail({
      provider: 'antigravity',
      activeProfile: proAct,
      activePlan: 'UNKNOWN',
      candidate: { id: 'a-f2', name: 'Free', email: 'f2@charlier.dev', planOverride: 'FREE', updatedAt: now }
    }).ineligibleKind,
    'tier',
    'UNKNOWN activePlan must fall back to activeProfile.planOverride (PRO -> FREE is tier mismatch)'
  );

  // 8c. UNKNOWN standby behind FREE active is never promoted to Paid/PRO in Best Standby
  const freeBestVsUnk = values.resolveBestStandbyProfile({
    provider: 'antigravity',
    profiles: [
      { ...freeAct, cachedQuota: { plan: 'FREE', gemini: '2%', claudeGpt: '--', argon: '--', updatedAt: now } },
      { id: 'f-good', name: 'Free 90', email: 'fg@charlier.dev', planOverride: 'FREE', updatedAt: now, cachedQuota: { plan: 'FREE', gemini: '90%', claudeGpt: '--', argon: '--', updatedAt: now } },
      { id: 'u-mid', name: 'Unk 60', email: 'um@charlier.dev', updatedAt: now, cachedQuota: { plan: 'UNKNOWN', gemini: '60%', claudeGpt: '--', argon: '--', updatedAt: now } }
    ],
    activeProfileId: 'a-free',
    activeMinPct: 2,
    activeNeedsAction: false,
    activePlan: 'FREE'
  });
  assert.equal(freeBestVsUnk?.profile.id, 'f-good', 'confirmed FREE 90% must beat UNKNOWN 60% (no fake PRO promotion)');

  // 8d. assessStandbyFailoverReadiness compares numeric 5h reset vs relative string 7d reset cleanly
  const cxMixedResets = values.assessStandbyFailoverReadiness({
    provider: 'codex',
    candidate: {
      ...cxPlus,
      cachedQuota: {
        plan: 'PLUS',
        codex5h: '0%',
        codex5hResetAtMs: now + 2 * 3600_000,
        codex7d: '0%',
        codex7dReset: '4d 2h',
        updatedAt: now
      }
    },
    thresholdPct: 5,
    now
  });
  assert.equal(cxMixedResets.chipLabel, 'WAIT · 4d 2h');

  // 8e. Paid profile with only cached gemini7d receiving fresh <=6h non-matching reset populates gemini5h (not gemini7d)
  const in4h = new Date(now + 4 * 3600_000).toISOString();
  agySvc.postCloudCodeJson = async (_tok, ep) => {
    if (ep.includes('loadCodeAssist')) return { status: 200, data: { paidTier: { id: 'g1-pro-tier' } } };
    if (ep.includes('fetchAvailableModels')) {
      return { status: 200, data: { models: { 'gemini-4-hydrogen': { quotaInfo: { remainingFraction: 0.4, resetTime: in4h } } } } };
    }
    return { status: 200, data: { groups: [] } };
  };
  const fresh5hPaid = await agySvc.refreshInactiveProfile(
    {
      id: 'p-4h',
      name: 'Paid 4h',
      email: 'p4h@charlier.dev',
      updatedAt: now,
      cachedQuota: { plan: 'PRO', gemini: '100%', gemini7d: '100%', gemini7dReset: in3d, claudeGpt: '100%', argon: '--', updatedAt: now - 60_000 }
    },
    mockVault,
    true
  );
  assert.equal(fresh5hPaid?.gemini5h, '40%', 'fresh <=6h non-matching reset on Paid must populate gemini5h');
  assert.equal(fresh5hPaid?.gemini7d, '100%', 'gemini7d must stay intact when a fresh <=6h 5h window burns');

  // 8f. Codex applyLiveRateLimitsPush rejects cross-account cachedMetric bleed and clears resetAtMs at 100%
  const bleedSvc = new codex.CodexQuotaService();
  const fakeVaultA = {
    readDecodedActiveAuth: () => ({ email: 'a@daspry.dev', accountId: 'acc-a', authMode: 'chatgpt', planTier: 'PRO' }),
    findMatchingProfile: () => null,
    updateProfileCachedQuota: () => {},
    updateProfileAuthHealth: () => {}
  };
  const fakeVaultB = {
    readDecodedActiveAuth: () => ({ email: 'b@daspry.dev', accountId: 'acc-b', authMode: 'chatgpt', planTier: 'PLUS' }),
    findMatchingProfile: () => null,
    updateProfileCachedQuota: () => {},
    updateProfileAuthHealth: () => {}
  };
  bleedSvc.applyLiveRateLimitsPush(fakeVaultA, {
    planType: 'pro',
    primary: { usedPercent: 95, resetsAt: Math.floor((now - 10_000) / 1000) },
    secondary: { usedPercent: 50, resetsAt: Math.floor((now + 86_400_000) / 1000) },
    credits: { hasCredits: true, balance: '$25.00' }
  });
  const pushB = bleedSvc.applyLiveRateLimitsPush(fakeVaultB, {
    planType: 'plus',
    primary: { usedPercent: 0 },
    secondary: { usedPercent: 0 }
  });
  assert.equal(pushB?.codexCreditsBalance, undefined, 'Account A credits balance must NEVER bleed into Account B live push');
  assert.equal(pushB?.codex5hResetAtMs, undefined, 'server-confirmed 100% push must NOT inherit stale resetAtMs');
  assert.equal(pushB?.codex7dResetAtMs, undefined);
});

test('v0.4.1 Round 2: resolveAntigravityModelPool, active-model-aware readiness (zero Claude<->Gemini swaps), and Hover Matrix override', () => {
  const now = Date.now();
  const in2h = new Date(now + 2 * 3600_000).toISOString();
  const in4d = new Date(now + 4 * 86400_000).toISOString();

  // 1. resolveAntigravityModelPool maps MODEL_PLACEHOLDER_M* through GetUserStatus clientModelConfigs
  const configs = [
    { label: 'Gemini Neon (XHigh)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M535' } },
    { label: 'Claude Opus 5.5 (High)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M402' } },
    { label: 'Orchestrator (Carbon)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M510' } },
    { label: 'GPT-OSS 120B (Medium)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M35' } }
  ];
  assert.equal(values.resolveAntigravityModelPool('MODEL_PLACEHOLDER_M535', configs), 'gemini');
  assert.equal(values.resolveAntigravityModelPool('MODEL_PLACEHOLDER_M510', configs), 'gemini');
  assert.equal(
    values.resolveAntigravityModelPool('MODEL_PLACEHOLDER_M510', configs, { hasStandaloneCarbonPool: true }),
    null,
    'standalone Carbon pool must return null rather than mis-gating primary Gemini'
  );
  assert.equal(values.resolveAntigravityModelPool('MODEL_PLACEHOLDER_M402', configs), 'claude');
  assert.equal(values.resolveAntigravityModelPool('MODEL_PLACEHOLDER_M35', configs), 'claude');
  assert.equal(values.resolveAntigravityModelPool('MODEL_PLACEHOLDER_UNKNOWN', configs), null);
  assert.equal(values.resolveAntigravityModelPool(null, configs), null);

  // 2. Active-model-aware assessStandbyFailoverReadiness
  const gEmptyCFull = {
    id: 'p-gc',
    name: 'Claude Only Pro',
    email: 'gc@charlier.dev',
    planOverride: 'PRO',
    updatedAt: now,
    cachedQuota: {
      plan: 'PRO',
      gemini: '0%',
      gemini7d: '0%',
      gemini7dReset: in2h,
      claudeGpt: '100%',
      claude7d: '100%',
      argon: '--',
      updatedAt: now
    }
  };
  const onGemini = values.assessStandbyFailoverReadiness({
    provider: 'antigravity',
    candidate: gEmptyCFull,
    thresholdPct: 5,
    activeModelPool: 'gemini',
    now
  });
  assert.equal(onGemini.state, 'waiting');
  assert.equal(onGemini.hasHeadroomNow, false);
  assert.equal(onGemini.chipLabel, 'WAIT · G 2h');
  assert.match(onGemini.detail, /active model is Gemini\. Claude \(100%\) cannot back up a Gemini run/);

  const onClaude = values.assessStandbyFailoverReadiness({
    provider: 'antigravity',
    candidate: gEmptyCFull,
    thresholdPct: 5,
    activeModelPool: 'claude',
    now
  });
  assert.equal(onClaude.state, 'partial-claude');
  assert.equal(onClaude.hasHeadroomNow, true);
  assert.equal(onClaude.chipLabel, 'C ONLY');
  assert.match(onClaude.detail, /Ready for Claude \(100%\)\. Gemini is 0% \(resets in 2h\)/);

  const onNullOffline = values.assessStandbyFailoverReadiness({
    provider: 'antigravity',
    candidate: gEmptyCFull,
    thresholdPct: 5,
    activeModelPool: null,
    now
  });
  assert.equal(onNullOffline.state, 'partial-claude');
  assert.equal(onNullOffline.hasHeadroomNow, true);

  // Missing telemetry specifically for the active pool requires refresh (CHECK)
  const onlyGeminiCached = {
    id: 'p-gonly-tel',
    name: 'Partial Telemetry Pro',
    email: 'pt@charlier.dev',
    planOverride: 'PRO',
    updatedAt: now,
    cachedQuota: {
      plan: 'PRO',
      gemini: '100%',
      gemini7d: '100%',
      claudeGpt: '--',
      argon: '--',
      updatedAt: now
    }
  };
  const missingClaudeRes = values.assessStandbyFailoverReadiness({
    provider: 'antigravity',
    candidate: onlyGeminiCached,
    thresholdPct: 5,
    activeModelPool: 'claude',
    now
  });
  assert.equal(missingClaudeRes.state, 'unknown');
  assert.equal(missingClaudeRes.hasHeadroomNow, false);
  assert.match(missingClaudeRes.detail, /verify Claude quota/);

  // Both pools depleted on active='claude' uses Claude's reset ETA (4d), not Gemini's (2h)
  const bothEmpty = {
    id: 'p-both-empty',
    name: 'Both Empty',
    email: 'be@charlier.dev',
    planOverride: 'PRO',
    updatedAt: now,
    cachedQuota: {
      plan: 'PRO',
      gemini: '0%',
      gemini7d: '0%',
      gemini7dReset: in2h,
      claudeGpt: '0%',
      claude7d: '0%',
      claude7dReset: in4d,
      argon: '--',
      updatedAt: now
    }
  };
  const bothEmptyClaude = values.assessStandbyFailoverReadiness({
    provider: 'antigravity',
    candidate: bothEmpty,
    thresholdPct: 5,
    activeModelPool: 'claude',
    now
  });
  assert.equal(bothEmptyClaude.chipLabel, 'WAIT · 4d');

  // 3. Antigravity Hover Matrix respects activeModelPoolOverride (#1 · C on Claude vs #1 wait on Gemini)
  const agySvc = new quota.QuotaService();
  const proActive = {
    id: 'p-act',
    name: 'Active Pro',
    email: 'act@charlier.dev',
    planOverride: 'PRO',
    updatedAt: now,
    cachedQuota: { plan: 'PRO', gemini: '80%', claudeGpt: '80%', argon: '--', updatedAt: now }
  };
  const hoverOnGemini = agySvc.buildAccountsHoverTooltip(
    [proActive, gEmptyCFull],
    'p-act',
    'act@charlier.dev',
    { email: 'act@charlier.dev', planTier: 'PRO', groups: [], activeModelPool: 'gemini', fetchedAt: now },
    new Set(),
    { enabled: true, queue: ['p-gc'] },
    5
  ).value;
  assert.match(hoverOnGemini, /Claude&nbsp;Only&nbsp;Pro[^\n]*\$\(clock\)&nbsp;#1&nbsp;wait/);

  const hoverOnClaude = agySvc.buildAccountsHoverTooltip(
    [proActive, gEmptyCFull],
    'p-act',
    'act@charlier.dev',
    { email: 'act@charlier.dev', planTier: 'PRO', groups: [], activeModelPool: 'gemini', fetchedAt: now },
    new Set(),
    { enabled: true, queue: ['p-gc'] },
    5,
    'claude'
  ).value;
  assert.match(hoverOnClaude, /Claude&nbsp;Only&nbsp;Pro[^\n]*#1&nbsp;·&nbsp;C/);

  // 4. Audit fixes: legacy promoted single-window Codex codex5hResetAtMs ETA + fresh 7d-capped 5h rollover suppression
  const promotedSingleWin = values.assessStandbyFailoverReadiness({
    provider: 'codex',
    candidate: {
      id: 'cx-leg7',
      name: 'Legacy 7d',
      email: 'leg7@daspry.dev',
      authMode: 'chatgpt',
      planOverride: 'FREE',
      updatedAt: now,
      cachedQuota: {
        plan: 'FREE',
        gemini: '--',
        claudeGpt: '--',
        argon: '--',
        codex5h: '0%',
        codex5hWindowMins: 10080,
        codex5hResetAtMs: now + 3 * 3600_000,
        updatedAt: now
      }
    },
    thresholdPct: 5,
    now
  });
  assert.equal(promotedSingleWin.chipLabel, 'WAIT · 3h', 'promoted single-window codex5hResetAtMs must populate WAIT ETA');

  assert.equal(
    values.hasUnconfirmedExpiredReset(
      'codex',
      codex.healExpiredCodexMetric({
        plan: 'PLUS',
        gemini: '0%',
        claudeGpt: '0%',
        argon: '--',
        codex5h: '0%',
        codex5hResetAtMs: now - 10_000,
        codex7d: '0%',
        codex7dResetAtMs: now + 4 * 86400_000,
        updatedAt: now - 20_000
      }),
      now,
      { thresholdPct: 5 }
    ),
    false,
    'freshly confirmed 7d-capped Codex account stays confirmed depleted even after 5h reset passes'
  );

  assert.equal(
    values.hasUnconfirmedExpiredReset(
      'antigravity',
      {
        plan: 'PRO',
        gemini: '0%',
        gemini5h: '0%',
        gemini5hReset: new Date(now - 10_000).toISOString(),
        gemini7d: '0%',
        gemini7dReset: new Date(now + 4 * 86400_000).toISOString(),
        claudeGpt: '90%',
        argon: '--',
        updatedAt: now - 20_000
      },
      now,
      { thresholdPct: 5, triggeredPoolKey: 'gemini', plan: 'PRO' }
    ),
    false,
    'freshly confirmed 7d-capped Antigravity pool stays confirmed depleted even after 5h reset passes'
  );
});

test('v0.4.1 Holistic Audit E2E Simulations: cacheEpoch races, standalone Carbon clear, unidentified Codex isolation, window_minutes, 7d-end preservation, resetless 0% recovery, and Hero UNKNOWN omission', async () => {
  const now = Date.now();

  // 1. QuotaService.refreshActiveModelPoolFast:
  //    1a) Cross-account cacheEpoch race: Account A's slow RPC must NEVER stamp B's fresh cachedSummary
  const qsRace = new quota.QuotaService();
  const mockDaemon = { httpPort: 9999, csrfToken: 'tok' };
  qsRace.findActiveDaemon = () => mockDaemon;
  qsRace.resolveLocalWindowDaemonAsync = async () => mockDaemon;
  qsRace.cachedSummary = { email: 'a@charlier.dev', planTier: 'PRO', groups: [], activeModelPool: 'gemini', fetchedAt: now };
  qsRace.cachedClientModelConfigs = [
    { label: 'Gemini Neon (XHigh)', modelOrAlias: { model: 'M_GEM' } },
    { label: 'Claude Opus 5.5 (High)', modelOrAlias: { model: 'M_CLAUDE' } },
    { label: 'Gemini 4 Carbon', modelOrAlias: { model: 'M_CARB' } }
  ];
  let resolveSlowState;
  qsRace.fetchLiveStateForDaemon = () =>
    new Promise((resolve) => {
      resolveSlowState = resolve;
    });
  const inFlightA = qsRace.refreshActiveModelPoolFast(500);
  await new Promise((r) => setTimeout(r, 0));
  // Mid-flight account switch A -> B
  qsRace.invalidate();
  qsRace.cachedSummary = { email: 'b@charlier.dev', planTier: 'PRO', groups: [], activeModelPool: 'gemini', fetchedAt: now + 10 };
  resolveSlowState({ appState: { lastSelectedAgentModel: 'M_CLAUDE' } });
  const raceResult = await inFlightA;
  assert.equal(raceResult, null, 'stale-epoch refreshActiveModelPoolFast must bail out');
  assert.equal(qsRace.getCachedSummary()?.activeModelPool, 'gemini', 'Account A RPC must never overwrite Account B activeModelPool');

  //    1b) Switching to a standalone Carbon / unmapped model clears stale sticky 'claude' to null
  qsRace.cachedClientModelConfigs = [
    { label: 'Claude Opus 5.5 (High)', modelOrAlias: { model: 'M_CLAUDE' } },
    { label: 'Gemini 4 Carbon', modelOrAlias: { model: 'M_CARB' } }
  ];
  qsRace.cachedHasStandaloneCarbonPool = true;
  qsRace.cachedSummary = { email: 'b@charlier.dev', planTier: 'PRO', groups: [], activeModelPool: 'claude', fetchedAt: now + 20 };
  qsRace.fetchLiveStateForDaemon = async () => ({ appState: { lastSelectedAgentModel: 'M_CARB' } });
  const clearedPool = await qsRace.refreshActiveModelPoolFast(200);
  assert.equal(clearedPool, null, 'standalone Carbon selection must return null');
  assert.equal(qsRace.getCachedSummary()?.activeModelPool, null, 'stale activeModelPool must clear to null instead of sticking on claude');

  //    1c) fetchFromDaemon transient GetUserStatus timeout preserves cachedClientModelConfigs AND respects cacheEpoch
  qsRace.cachedHasStandaloneCarbonPool = false;
  qsRace.cachedClientModelConfigs = [{ label: 'Claude Opus 5.5 (High)', modelOrAlias: { model: 'M_CLAUDE' } }];
  qsRace.queryDaemonRpcWithMeta = async (_d, rpcPath) => {
    if (rpcPath.includes('GetUserStatus')) return { status: 0, data: null };
    return {
      status: 200,
      data: { response: { groups: [{ displayName: 'Claude & GPT', buckets: [{ remainingFraction: 0.8 }] }] } }
    };
  };
  qsRace.fetchLiveStateForDaemon = async () => ({ appState: { lastSelectedAgentModel: 'M_CLAUDE' } });
  const transientSummary = await qsRace.getQuotaSummary(true);
  assert.equal(transientSummary?.activeModelPool, 'claude', 'transient GetUserStatus timeout must reuse cachedClientModelConfigs');

  // 2. QuotaService.refreshInactiveProfile clears stale resetless gemini7d='0%' once live models return > 0%
  const qsInactive = new quota.QuotaService();
  qsInactive.mintAccessTokenFromRefresh = async () => ({ accessToken: 'tok', ok: true });
  qsInactive.getAICodeJson = async () => ({ status: 200, data: { licenses: [] } });
  const in3h = new Date(now + 3 * 3600_000).toISOString();
  qsInactive.postCloudCodeJson = async (_tok, ep) => {
    if (ep.includes('loadCodeAssist')) return { status: 200, data: { paidTier: { id: 'g1-pro-tier' } } };
    if (ep.includes('fetchAvailableModels')) {
      return { status: 200, data: { models: { 'gemini-4-hydrogen': { quotaInfo: { remainingFraction: 0.5, resetTime: in3h } } } } };
    }
    return { status: 200, data: { groups: [] } };
  };
  const mockVault = {
    getProfileAccessToken: () => ({ accessToken: 'tok', expiryMs: now + 3_600_000 }),
    getProfileRefreshToken: () => 'rt',
    updateInactiveProfileToken: () => {},
    updateProfileCachedQuota: () => {},
    updateProfileAuthHealth: () => true
  };
  const recovered = await qsInactive.refreshInactiveProfile(
    {
      id: 'p-resetless0',
      name: 'Resetless Zero',
      email: 'r0@charlier.dev',
      updatedAt: now - 60_000,
      cachedQuota: { plan: 'PRO', gemini: '0%', gemini5h: '0%', gemini7d: '0%', claudeGpt: '80%', argon: '--', updatedAt: now - 60_000 }
    },
    mockVault,
    true
  );
  assert.equal(recovered?.gemini5h, '50%');
  assert.equal(recovered?.gemini, '50%', 'live 50% 5h model quota must clear stale resetless gemini7d=0%');

  // 3. CodexQuotaService.applyLiveRateLimitsPush:
  //    3a) Unidentified A -> Unidentified B zero-bleed + mismatched cachedSummary cleared
  const cxSvc = new codex.CodexQuotaService();
  const anonVaultA = {
    readDecodedActiveAuth: () => ({ authMode: 'chatgpt', planTier: 'PLUS' }),
    findMatchingProfile: () => null,
    updateProfileCachedQuota: () => {},
    updateProfileAuthHealth: () => {}
  };
  cxSvc.applyLiveRateLimitsPush(anonVaultA, {
    planType: 'plus',
    primary: { usedPercent: 40 },
    secondary: { usedPercent: 20 },
    credits: { hasCredits: true, balance: '$19.00' }
  });
  const anonPushB = cxSvc.applyLiveRateLimitsPush(anonVaultA, {
    planType: 'plus',
    primary: { usedPercent: 0 },
    secondary: { usedPercent: 0 }
  });
  assert.equal(anonPushB?.codexCreditsBalance, undefined, 'unidentified Account A balance must not bleed into unidentified Account B');

  //    3b) window_minutes: 1440 (24h) + single-window 7d preserving codex7dWindowMins in final <=6h
  const wkVault = {
    readDecodedActiveAuth: () => ({ email: 'wk@daspry.dev', accountId: 'acc-wk2', authMode: 'chatgpt', planTier: 'FREE' }),
    findMatchingProfile: () => null,
    updateProfileCachedQuota: () => {},
    updateProfileAuthHealth: () => {}
  };
  cxSvc.cachedSummary = { email: 'other@daspry.dev', accountId: 'acc-other', tier: 'PRO', planTier: 'PRO', fetchedAt: now };
  const dailyPush = cxSvc.applyLiveRateLimitsPush(wkVault, {
    planType: 'free',
    primary: { usedPercent: 25, window_minutes: 1440, resetsAt: Math.floor((now + 2 * 3600_000) / 1000) }
  });
  assert.equal(dailyPush?.codex7d, '75%', 'window_minutes:1440 with <=6h left must route to codex7d (24h single-window)');
  assert.equal(dailyPush?.codex7dWindowMins, 1440);
  assert.equal(dailyPush?.codex5h, '--');
  assert.equal(cxSvc.cachedSummary, null, 'mismatched cachedSummary from another account must be cleared, not rewritten with B identity');

  // Follow-up push omitting window_minutes in final 2h keeps prev single-window 7d layout
  const nearEndPush = cxSvc.applyLiveRateLimitsPush(wkVault, {
    planType: 'free',
    primary: { usedPercent: 60, resetsAt: Math.floor((now + 2 * 3600_000) / 1000) }
  });
  assert.equal(nearEndPush?.codex7d, '40%', 'single-window 24h/7d account must not flap into codex5h in final <=6h');
  assert.equal(nearEndPush?.codex5h, '--');

  // 4. Codex Hover Hero + unsaved row omit fake PLUS / incl. Code Review when plan is UNKNOWN
  const unkHover = cxSvc.buildCodexHoverTooltip(
    [],
    null,
    { email: 'unk@daspry.dev', accountId: 'acc-u', authMode: 'chatgpt', hasOAuthCreds: true },
    { plan: 'UNKNOWN', gemini: '--', claudeGpt: '--', argon: '--', codex5h: '80%', codex7d: '90%', updatedAt: now }
  ).value;
  assert.doesNotMatch(unkHover, /PLUS/, 'UNKNOWN unsaved Codex Hero/row must not fabricate a PLUS pill');
  assert.doesNotMatch(unkHover, /incl\./, 'UNKNOWN unsaved Codex row must not fabricate incl. Code Review');

  // 5. Blast-radius catches:
  //    5a) Resetless 100% single-window FREE Codex routes to codex7d (not codex5h) in both parseWhamUsagePayload & applyLiveRateLimitsPush
  const resetlessFreeParsed = cxSvc.parseWhamUsagePayload(
    { plan_type: 'free', rate_limit: { primary_window: { used_percent: 0 } } },
    { email: 'f100@daspry.dev', accountId: 'acc-f100', authMode: 'chatgpt', planTier: 'FREE', hasOAuthCreds: true }
  );
  assert.equal(resetlessFreeParsed.metric.codex7d, '100%');
  assert.equal(resetlessFreeParsed.metric.codex5h, '--');
  const resetlessFreePush = cxSvc.applyLiveRateLimitsPush(
    {
      readDecodedActiveAuth: () => ({ email: 'f100@daspry.dev', accountId: 'acc-f100', authMode: 'chatgpt', planTier: 'FREE' }),
      findMatchingProfile: () => null,
      updateProfileCachedQuota: () => {},
      updateProfileAuthHealth: () => {}
    },
    { planType: 'free', primary: { usedPercent: 0 } }
  );
  assert.equal(resetlessFreePush?.codex7d, '100%');
  assert.equal(resetlessFreePush?.codex5h, '--');

  //    5b) adoptFresherDiskMetric requires accountId equality on same-email multi-workspace accounts
  cxSvc.cachedSummary = { email: 'shared@daspry.dev', accountId: 'ws-A', tier: 'PRO', planTier: 'PRO', fetchedAt: now - 5000 };
  cxSvc.cachedMetric = { plan: 'PRO', gemini: '--', claudeGpt: '--', argon: '--', codex5h: '50%', codex7d: '80%', updatedAt: now - 5000 };
  cxSvc.cachedMetricAccountKey = 'ws-A';
  const adoptedDifferentWs = cxSvc.adoptFresherDiskMetric(
    { plan: 'PRO', gemini: '--', claudeGpt: '--', argon: '--', codex5h: '10%', codex7d: '10%', updatedAt: now },
    { email: 'shared@daspry.dev', accountId: 'ws-B' }
  );
  assert.equal(adoptedDifferentWs, false, 'different accountId with same email must NOT overwrite ws-A cachedMetric');

  //    5c) pickKnownPlan keeps confirmed saved PRO badge in Codex Hover when transient liveMetric has plan=UNKNOWN
  const savedPro = {
    id: 'cx-saved-pro',
    name: 'Saved Pro',
    email: 'sp@daspry.dev',
    accountId: 'acc-sp',
    authMode: 'chatgpt',
    cachedQuota: { plan: 'PRO', gemini: '--', claudeGpt: '--', argon: '--', codex5h: '80%', codex7d: '80%', updatedAt: now },
    updatedAt: now
  };
  const transientUnknownHover = cxSvc.buildCodexHoverTooltip(
    [savedPro],
    'cx-saved-pro',
    { email: 'sp@daspry.dev', accountId: 'acc-sp', authMode: 'chatgpt', hasOAuthCreds: true },
    { plan: 'UNKNOWN', gemini: '--', claudeGpt: '--', argon: '--', codex5h: '75%', codex7d: '80%', updatedAt: now }
  ).value;
  assert.match(transientUnknownHover, /\*\*Saved&nbsp;Pro\*\*[^\n]*PRO/, 'transient UNKNOWN liveMetric must keep confirmed cached PRO badge');
});

test('v0.4.1 Paranoid Audit Hardening: strict 403/400 auth, cross-process RTR lock, resetless gemini7d > prev clear, expired Codex push guard, API-key cache clear, and Hover UNKNOWN omission', async () => {
  const now = Date.now();
  const fs = nodeRequire('fs');
  const os = nodeRequire('os');
  const path = nodeRequire('path');

  // 1. Strict explicit-code 403/400 auth classification (bare WAF/proxy 403 and bare 400 stay transient!)
  assert.equal(codex.classifyCodexAuthFailure(null, { statusCode: 400, code: 'bad_request', message: 'malformed' }), null);
  assert.equal(codex.classifyCodexAuthFailure(null, { statusCode: 400, code: 'invalid_grant', message: 'revoked' })?.authStatus, 'revoked');
  assert.equal(codex.classifyCodexAuthFailure(null, { statusCode: 400, code: 'refresh_token_expired', message: 'Refresh token expired' })?.authStatus, 'revoked');
  assert.equal(codex.classifyCodexAuthFailure({ statusCode: 403, code: 'cf_waf', detailMessage: 'Forbidden by firewall' }, null), null);
  assert.equal(codex.classifyCodexAuthFailure({ statusCode: 403, code: 'deactivated_workspace', detailMessage: 'Workspace deactivated' }, null)?.authStatus, 'revoked');

  // 2. Antigravity refreshInactiveProfile clears stale resetless gemini7d='20%' when live fetchAvailableModels returns '80%'
  const qs7d = new quota.QuotaService();
  qs7d.mintAccessTokenFromRefresh = async () => ({ ok: true, access_token: 'tok', expires_in: 3600 });
  qs7d.getAICodeJson = async () => ({ status: 200, data: { licenses: [] } });
  const in3h = new Date(now + 3 * 3600_000).toISOString();
  qs7d.postCloudCodeJson = async (_tok, ep) => {
    if (ep.includes('loadCodeAssist')) return { status: 200, data: { paidTier: { id: 'g1-pro-tier' } } };
    if (ep.includes('fetchAvailableModels')) {
      return { status: 200, data: { models: { 'gemini-4-hydrogen': { quotaInfo: { remainingFraction: 0.8, resetTime: in3h } } } } };
    }
    return { status: 200, data: { groups: [] } };
  };
  let savedMetric = null;
  const mockVault = {
    getProfileRefreshToken: () => 'rt-1',
    updateInactiveProfileToken: () => {},
    updateProfileAuthHealth: () => {},
    updateProfileCachedQuota: (_id, m) => { savedMetric = m; }
  };
  const staleProfile = {
    id: 'p-stale-7d',
    name: 'Stale 7d',
    email: 'stale@charlier.dev',
    updatedAt: now - 120_000,
    cachedQuota: { plan: 'PRO', gemini: '20%', gemini5h: '100%', gemini7d: '20%', claudeGpt: '100%', argon: '--', updatedAt: now - 120_000 }
  };
  const updated = await qs7d.refreshInactiveProfile(staleProfile, mockVault, true);
  assert.equal(updated?.gemini, '80%', 'live 80% 5h must clear lower stale resetless gemini7d (20%)');
  assert.equal(updated?.gemini7d, undefined);

  // 2b. Disk cachedQuota.updatedAt multi-window dedupe skips non-forced refresh within 45s
  let mintCount = 0;
  qs7d.mintAccessTokenFromRefresh = async () => { mintCount++; return { ok: true, access_token: 'tok2', expires_in: 3600 }; };
  const freshDiskProfile = {
    id: 'p-fresh-disk',
    name: 'Fresh Disk',
    email: 'fresh@charlier.dev',
    updatedAt: now - 5_000,
    cachedQuota: { plan: 'PRO', gemini: '95%', gemini5h: '95%', gemini7d: '95%', claudeGpt: '90%', argon: '--', updatedAt: now - 5_000 }
  };
  const skipped = await qs7d.refreshInactiveProfile(freshDiskProfile, mockVault, false);
  assert.equal(skipped?.gemini, '95%');
  assert.equal(mintCount, 0, 'fresh disk cachedQuota.updatedAt (<45s) must skip redundant multi-window HTTPS call');

  // 3. Codex applyLiveRateLimitsPush must NEVER inherit an already-expired prev resetAtMs onto a fresh <100% push
  const cxSvc = new codex.CodexQuotaService();
  cxSvc.cachedSummary = { email: 'cx@charlier.dev', accountId: 'acc-exp', tier: 'PLUS', planTier: 'PLUS', fetchedAt: now - 60_000 };
  cxSvc.cachedMetric = {
    plan: 'PLUS', gemini: '--', claudeGpt: '--', argon: '--',
    codex5h: '0%', codex5hResetAtMs: now - 10_000, codex5hWindowMins: 300,
    codex7d: '80%', codex7dResetAtMs: now + 3 * 86_400_000, codex7dWindowMins: 10080,
    updatedAt: now - 60_000
  };
  cxSvc.cachedMetricAccountKey = 'acc-exp';
  const freshPush = cxSvc.applyLiveRateLimitsPush(
    {
      readDecodedActiveAuth: () => ({ email: 'cx@charlier.dev', accountId: 'acc-exp', authMode: 'chatgpt', planTier: 'PLUS' }),
      getLiveSessionInfo: () => ({ email: 'cx@charlier.dev', accountId: 'acc-exp', authMode: 'chatgpt', hasOAuthCreds: true }),
      findMatchingProfile: () => null,
      updateProfileCachedQuota: () => {},
      updateProfileAuthHealth: () => {}
    },
    { planType: 'plus', primary: { usedPercent: 10 }, secondary: { usedPercent: 20 } }
  );
  assert.equal(freshPush?.codex5h, '90%');
  assert.equal(freshPush?.codex5hResetAtMs, undefined, 'expired prev codex5hResetAtMs must NOT be inherited onto fresh 90% push');
  const healed = codex.healExpiredCodexMetric(freshPush, now + 1000);
  assert.equal(healed?.codex5h, '90%', 'healing must keep real 90% usage instead of falsely promoting to 100%');

  // 4. Codex getActiveQuotaSummary clears stale cache on API Key switch + getCachedMetricForIdentity blocks cross-account bleed
  const mismatch = cxSvc.getCachedMetricForIdentity({ accountId: 'acc-other', email: 'other@charlier.dev', authMode: 'chatgpt' });
  assert.equal(mismatch, null, 'getCachedMetricForIdentity must reject mismatched account');
  const apiKeyMismatch = cxSvc.getCachedMetricForIdentity({ accountId: 'acc-exp', email: 'sk-proj...1234', authMode: 'apikey' });
  assert.equal(apiKeyMismatch, null, 'getCachedMetricForIdentity must reject apikey sessions');
  await cxSvc.getActiveQuotaSummary({ readDecodedActiveAuth: () => ({ authMode: 'apikey', email: 'sk-proj...1234', accountId: 'apikey:123' }) }, false);
  assert.equal(cxSvc.getCachedMetric(), null, 'switching to API key must clear stale ChatGPT cachedMetric');

  // 5. Cross-process RTR lock: executeCodexOAuthTokenRefresh re-reads vault auth.json rotated by sibling window
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'charlier-rtr-lock-'));
  try {
    const jwtPayload = Buffer.from(JSON.stringify({
      'https://api.openai.com/auth': { chatgpt_account_id: 'acc-rtr-test', chatgpt_plan_type: 'plus' },
      'https://api.openai.com/profile': { email: 'rtr@charlier.dev' },
      exp: Math.floor(Date.now() / 1000) + 3600
    })).toString('base64url');
    const oldAt = `hdr.${jwtPayload}.oldsig`;
    const newAt = `hdr.${jwtPayload}.newsig`;
    const oldAuth = { tokens: { access_token: oldAt, refresh_token: 'rt-old' } };
    const rotatedAuth = { tokens: { access_token: newAt, refresh_token: 'rt-new' } };
    fs.writeFileSync(path.join(tmpDir, 'auth.json'), JSON.stringify(rotatedAuth), 'utf8');
    const reused = await cxSvc.executeCodexOAuthTokenRefresh(oldAuth, tmpDir, false);
    assert.equal(reused?.accessToken, newAt, 'after acquiring cross-process RTR lock, must reuse sibling-rotated token from disk without hitting /oauth/token');
    assert.equal(reused?.refreshToken, 'rt-new');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 6. Antigravity Hover Hero omits fake FREE/UNKNOWN pill when plan is unknown + Codex Hover renders clean OpenAI API Key
  const agyHoverUnk = new quota.QuotaService().buildAccountsHoverTooltip(
    [{ id: 'p-unv', name: 'Newbie', email: 'newbie@charlier.dev', authStatus: 'unverified', updatedAt: now }],
    'p-unv',
    'newbie@charlier.dev',
    { email: 'newbie@charlier.dev', planTier: 'UNKNOWN', authStatus: 'unverified', groups: [], fetchedAt: now }
  ).value;
  assert.doesNotMatch(agyHoverUnk, />\s*&nbsp;\*\*(?:FREE|UNKNOWN)\*\*&nbsp;\s*</, 'Antigravity Hover Hero must omit bogus FREE/UNKNOWN plan pill');
  const cxApiKeyHover = cxSvc.buildCodexHoverTooltip(
    [],
    null,
    null,
    { email: 'sk-proj...1234', accountId: 'apikey:abc', authMode: 'apikey', planTier: 'API_KEY', hasOAuthCreds: true }
  ).value;
  assert.match(cxApiKeyHover, /\*\*OpenAI&nbsp;API&nbsp;Key\*\*/, 'Unsaved Codex API Key hover must show OpenAI API Key title instead of repeating masked key');
});
