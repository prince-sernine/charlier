import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import * as esbuild from 'esbuild';

const nodeRequire = createRequire(import.meta.url);
const result = await esbuild.build({
  entryPoints: ['src/sidebar.ts'], bundle: true, platform: 'node', format: 'cjs',
  external: ['vscode'], write: false, logLevel: 'silent'
});
const module = { exports: {} };
const requireModule = (name) => name === 'vscode' ? {} : nodeRequire(name);
new Function('require', 'module', 'exports', '__dirname', result.outputFiles[0].text)(
  requireModule, module, module.exports, path.resolve('dist')
);
const { CharlierSidebarProvider } = module.exports;

const profile = (id, provider = 'codex') => ({
  id, provider, name: `Account ${id}`, email: `${id}@example.test`,
  planOverride: provider === 'codex' ? 'PLUS' : 'PRO', updatedAt: Date.now(),
  cachedQuota: provider === 'codex'
    ? { plan: 'PLUS', gemini: '--', claudeGpt: '--', argon: '--', codex5h: '58%', codex7d: '81%', updatedAt: Date.now(), codex5hWindowMins: 300 }
    : { plan: 'PRO', gemini: '70%', claudeGpt: '20%', argon: '0%', updatedAt: Date.now() }
});
const liveSession = (email = null) => ({ email, accountId: null, hasOAuthCreds: Boolean(email), tokenExpiryDate: null, isExpired: false });
const state = (provider, profiles, activeProfileId = null, sessionKind = 'none') => ({
  selectedProvider: provider,
  antigravity: {
    profiles: provider === 'antigravity' ? profiles : [],
    activeProfileId: provider === 'antigravity' ? activeProfileId : null,
    sessionKind: provider === 'antigravity' ? sessionKind : 'none',
    liveSession: liveSession(provider === 'antigravity' && activeProfileId ? `${activeProfileId}@example.test` : null),
    liveMetrics: null, formatReset: () => ''
  },
  codex: {
    profiles: provider === 'codex' ? profiles : [],
    activeProfileId: provider === 'codex' ? activeProfileId : null,
    sessionKind: provider === 'codex' ? sessionKind : 'none',
    liveSession: liveSession(provider === 'codex' && activeProfileId ? `${activeProfileId}@example.test` : null),
    liveMetrics: null
  }
});

const provider = new CharlierSidebarProvider({});
const html = (frame) => provider.buildHtml(frame);

test('saved Codex active profile appears only in hero without redundant VIEW_DETAILS button', () => {
  const output = html(state('codex', [profile('active'), profile('other')], 'active', 'saved'));
  assert.equal((output.match(/data-profile-card data-search=/g) || []).length, 1);
  assert.doesNotMatch(output, /data-action="VIEW_DETAILS"/);
  assert.match(output, /5h Fast Pool/);
  assert.match(output, /Codex · 7-Day Weekly Pool/);
  assert.match(output, /data-action="REFRESH_SINGLE" data-provider="codex" data-profile-id="active"/);
  assert.match(output, /data-action="RENAME_PROFILE" data-provider="codex" data-profile-id="active"/);
  assert.match(output, /class="btn-icon danger is-disabled" data-action="DELETE_PROFILE" data-provider="codex" data-profile-id="active" aria-disabled="true" title="Switch to another account or use \+ Add Account to make inactive before deleting"/);
  assert.match(output, /class="btn-icon danger" data-action="DELETE_PROFILE" data-provider="codex" data-profile-id="other"/);
  assert.match(output, /data-cli-only="true"/);
  assert.match(output, /data-toggle-drawer="other" data-provider="codex"/);
  assert.match(output, /id="drawer-other" data-drawer-for="other" data-provider="codex" hidden/);
  assert.match(output, /script-src 'nonce-/);
  assert.match(output, /charlier-codex-prompt|<svg[^>]+viewBox="0 0 24 24"/);
});

test('Antigravity hero includes Claude 5h pool inline, preserves .included color, and decks reconcile smoothly', () => {
  const activeAgy = {
    ...profile('active', 'antigravity'),
    cachedQuota: {
      plan: 'PRO', gemini: '80%', gemini5h: '90%', gemini7d: '80%',
      claudeGpt: '55%', claude5h: '65%', claude7d: '55%',
      argon: '100%', carbon: '100%', updatedAt: Date.now()
    }
  };
  const standbyAgy = profile('standby', 'antigravity');
  const proHtml = html(state('antigravity', [activeAgy, standbyAgy], 'active', 'saved'));
  assert.doesNotMatch(proHtml, /data-action="VIEW_DETAILS"/);
  assert.match(proHtml, /Claude &amp; GPT · 5h Fast Pool/);
  assert.match(proHtml, /Claude &amp; GPT · 7d Pool/);
  assert.match(proHtml, /data-toggle-drawer="standby" data-provider="antigravity"/);
  assert.match(proHtml, /id="drawer-standby" data-drawer-for="standby" data-provider="antigravity" hidden/);
  assert.match(proHtml, /deck-snap/);
  assert.match(proHtml, /expandedCardIds/);
  assert.doesNotMatch(proHtml, /root\.innerHTML\s*=\s*['"]/);

  const ultraAgy = {
    ...profile('ultra', 'antigravity'),
    planOverride: 'ULTRA',
    cachedQuota: {
      plan: 'ULTRA', gemini: '100%', gemini5h: '100%', gemini7d: '100%',
      claudeGpt: '80%', claude5h: '90%', claude7d: '80%',
      argon: '--', carbon: '--', updatedAt: Date.now()
    }
  };
  const ultraHtml = html(state('antigravity', [ultraAgy], 'ultra', 'saved'));
  assert.match(ultraHtml, /style="--gauge-count:2"/);
  assert.doesNotMatch(ultraHtml, /Argon/);
  assert.match(ultraHtml, /\.wheel-item\.included \.wheel-center/);

  const freeRow = { ...profile('free-acc', 'antigravity'), name: 'Charlier Labs', planOverride: 'FREE', updatedAt: 900 };
  const proRow = { ...profile('pro-acc', 'antigravity'), name: 'Rénine', planOverride: 'PRO', updatedAt: 100 };
  const sortedHtml = html(state('antigravity', [ultraAgy, freeRow, proRow], 'ultra', 'saved'));
  assert.ok(sortedHtml.indexOf('Rénine') < sortedHtml.indexOf('Charlier Labs'));
});

test('revoked profiles surface RE-AUTH badges, active warning banner, drawer guidance, Code Review parity, and reset credits wording', () => {
  const revokedActive = {
    ...profile('bad1', 'codex'),
    authStatus: 'revoked',
    authErrorCode: 'token_revoked',
    cachedQuota: {
      plan: 'PRO', gemini: '--', claudeGpt: '--', argon: '--',
      codex5h: '80%', codex7d: '65%', codex5hReset: '1s', codex7dReset: '4d 6h',
      codexResetCredits: 3, codexCreditsBalance: '$14.50', updatedAt: Date.now() - 10 * 60_000
    }
  };
  const revokedStandby = {
    ...profile('bad2', 'codex'),
    authStatus: 'revoked',
    authErrorCode: 'invalid_grant',
    cachedQuota: {
      plan: 'PRO', gemini: '--', claudeGpt: '--', argon: '--',
      codex5h: '62%', codex7d: '45%', codex5hReset: '1s', codex7dReset: '5d 2h',
      codexResetCredits: 3, updatedAt: Date.now() - 10 * 60_000
    }
  };
  const claimedStandby = {
    ...profile('cli2', 'codex'),
    cachedQuota: {
      plan: 'PRO', gemini: '--', claudeGpt: '--', argon: '--',
      codex5h: '76%', codex7d: '84%', updatedAt: Date.now() - 60_000
    }
  };
  const frame = state('codex', [revokedActive, revokedStandby, claimedStandby], 'bad1', 'saved');
  frame.codex.claimedProfileIds = ['cli2'];
  const output = html(frame);
  assert.match(output, /class="hero-card needs-reauth"/);
  assert.match(output, /class="reauth-badge">RE-AUTH<\/span>/);
  assert.match(output, /class="stale-badge">STALE<\/span>/);
  assert.match(output, /Stale snapshot \([^)]+\) · Re-auth for live quota/);
  assert.match(output, /class="snap-age">stale · /);
  assert.match(output, /stroke="var\(--quota-unknown\)"/);
  assert.match(output, /class="reauth-banner"[^>]*role="alert"/);
  assert.match(output, /Session revoked or signed out \(token_revoked\)/);
  assert.match(output, /class="drawer-reauth-note">OAuth session revoked or signed out \(invalid_grant\)\. Click ⇄ Switch to load and re-authenticate\./);
  assert.match(output, /Codex · Code Review Pool[\s\S]*On demand/);
  assert.match(output, /⚡ 3 reset credits/);
  assert.match(output, /⚡ 3 Reset Credits/);
  assert.match(output, /\$14\.50/);
  assert.match(output, /hero-card needs-reauth[\s\S]*?5h Fast Pool[\s\S]*?80%/);
  assert.match(output, /account-card[^>]*needs-reauth[\s\S]*?62%/);
  assert.doesNotMatch(output, /5h Fast Pool[\s\S]{0,200}>100%</);
  assert.match(output, /class="claimed-tag"[^>]*>CLI CLAIMED<\/span>/);
  assert.match(output, /class="btn-cli-only is-claimed"[^>]*>&gt;_ Focus CLI<\/button>/);
});

test('unsaved and unidentified sessions never receive destructive hero actions', () => {
  const unsaved = state('antigravity', [], null, 'unsaved');
  unsaved.antigravity.liveSession = liveSession('new@example.test');
  assert.match(html(unsaved), /data-action="SAVE_ACTIVE" data-provider="antigravity"/);
  assert.doesNotMatch(html(unsaved), /data-action="DELETE_PROFILE"/);
  const unidentified = state('codex', [], null, 'unidentified');
  assert.match(html(unidentified), /account identity is unavailable/);
  assert.doesNotMatch(html(unidentified), /data-action="SAVE_ACTIVE"/);
  const emptyCodex = state('codex', [], null, 'none');
  assert.match(html(emptyCodex), /No active Codex account signed in\./);
  assert.doesNotMatch(html(emptyCodex), /~\/\.codex\/auth\.json/);
});

test('search appears at six saved accounts and filters only roster cards', () => {
  const five = Array.from({ length: 5 }, (_, i) => profile(`p${i}`));
  assert.doesNotMatch(html(state('codex', five)), /id="vault-search"/);
  const six = [...five, profile('p5')];
  const output = html(state('codex', six, 'p0', 'saved'));
  assert.match(output, /id="vault-search"/);
  assert.equal((output.match(/data-profile-card data-search=/g) || []).length, 5);
  assert.match(output, /No standby accounts match this search/);
  assert.match(output, /vscode\.getState\(\)/);
});

test('API key and missing Codex quota never show a full gauge', () => {
  const key = profile('key');
  key.authMode = 'apikey';
  key.planOverride = 'API_KEY';
  const output = html(state('codex', [key], 'key', 'saved'));
  assert.match(output, /rate windows are unavailable for API key sessions/);
  assert.doesNotMatch(output, />100%</);
  const missing = profile('missing');
  missing.cachedQuota = undefined;
  const unknown = html(state('codex', [missing], 'missing', 'saved'));
  assert.match(unknown, /Quota not yet synced/);
  assert.doesNotMatch(unknown, />100%</);
});

test('all webview actions keep their provider, profile routing, and scoped CLEAR_BUSY payload', async () => {
  const calls = [];
  const posted = [];
  let receive;
  const callbacks = Object.fromEntries([
    'onSelectProvider', 'onSwitchProfile', 'onRefreshAll', 'onRefreshSingle',
    'onSaveActive', 'onAddAccount', 'onRenameProfile', 'onDeleteProfile'
  ].map((name) => [name, async (...args) => { calls.push([name, ...args]); }]));
  const cockpit = new CharlierSidebarProvider(callbacks);
  cockpit.resolveWebviewView({ webview: {
    options: {},
    postMessage: (m) => { posted.push(m); },
    onDidReceiveMessage: (handler) => { receive = handler; }
  } }, {}, {});
  cockpit.render(state('codex', [profile('p1')], 'p1', 'saved'));
  const profileActions = [
    ['SWITCH_PROFILE', 'onSwitchProfile'], ['REFRESH_SINGLE', 'onRefreshSingle'],
    ['RENAME_PROFILE', 'onRenameProfile'], ['DELETE_PROFILE', 'onDeleteProfile']
  ];
  for (const [type, expected] of profileActions) {
    await receive({ type, provider: 'codex', profileId: 'p1', cliOnly: type === 'SWITCH_PROFILE' });
    assert.equal(calls.at(-1)[0], expected);
    assert.equal(calls.at(-1)[1], 'codex');
    assert.equal(calls.at(-1)[2], 'p1');
    const clearMsg = posted.findLast((m) => m.type === 'CLEAR_BUSY');
    assert.deepEqual(clearMsg, { type: 'CLEAR_BUSY', action: type, provider: 'codex', profileId: 'p1' });
  }
  assert.equal(calls[0][3], true);
  for (const [type, expected] of [
    ['SELECT_PROVIDER', 'onSelectProvider'], ['REFRESH_ALL', 'onRefreshAll'],
    ['SAVE_ACTIVE', 'onSaveActive'], ['ADD_ACCOUNT', 'onAddAccount']
  ]) {
    await receive({ type, provider: 'codex' });
    assert.equal(calls.at(-1)[0], expected);
  }
  const before = calls.length;
  await receive({ type: 'DELETE_PROFILE', provider: 'codex', profileId: '../other' });
  await receive({ type: 'SAVE_ACTIVE', provider: 'unknown' });
  assert.equal(calls.length, before);
});

test('cockpit keys hero blocks and wheels, updates busy button origText without flip-flop, and skips redundant visibility reloads', async () => {
  const codexOut = html(state('codex', [profile('p1', 'codex')], 'p1', 'saved'));
  assert.match(codexOut, /data-card-key="hero-header"/);
  assert.match(codexOut, /data-card-key="hero-wheels"/);
  assert.match(codexOut, /data-card-key="hero-pools"/);
  assert.match(codexOut, /data-card-key="hero-actions"/);
  assert.match(codexOut, /data-card-key="wheel-5h Fast Pool"/);
  assert.match(codexOut, /data-card-key="wheel-7d Weekly"/);
  assert.match(codexOut, /data-card-key="wheel-Code Review"/);
  assert.match(codexOut, /if \(to\.textContent !== null && to\.textContent !== undefined\)\s*\{\s*from\.dataset\.origText = to\.textContent;/);
  assert.match(codexOut, /if \(preserveBusy && attr\.name === 'class'\)/);

  let visibilityCb;
  let htmlWrites = 0;
  let currentHtml = '';
  const posted = [];
  const view = {
    visible: true,
    onDidChangeVisibility: (cb) => { visibilityCb = cb; return { dispose() {} }; },
    webview: {
      options: {},
      get html() { return currentHtml; },
      set html(v) { htmlWrites++; currentHtml = v; },
      postMessage: async (m) => { posted.push(m); },
      onDidReceiveMessage: () => {}
    }
  };
  const cockpit = new CharlierSidebarProvider({});
  cockpit.resolveWebviewView(view, {}, {});
  cockpit.render(state('codex', [profile('p1', 'codex')], 'p1', 'saved'));
  assert.equal(htmlWrites, 1);

  // No PATCH_DOM sent yet -> visibility change must NOT trigger redundant full HTML rebuild
  visibilityCb();
  assert.equal(htmlWrites, 1);

  // Retained webview (postMessage === true) delivers PATCH_DOM without triggering full HTML rebuild on show
  let retainedHtmlWrites = 0;
  let retainedHtml = '';
  let retainedVisCb;
  const retainedView = {
    visible: true,
    onDidChangeVisibility: (cb) => { retainedVisCb = cb; return { dispose() {} }; },
    webview: {
      options: {},
      get html() { return retainedHtml; },
      set html(v) { retainedHtmlWrites++; retainedHtml = v; },
      postMessage: async () => true,
      onDidReceiveMessage: () => {}
    }
  };
  const retainedCockpit = new CharlierSidebarProvider({});
  retainedCockpit.resolveWebviewView(retainedView, {}, {});
  retainedCockpit.render(state('antigravity', [profile('p1', 'antigravity')], 'p1', 'saved'));
  assert.equal(retainedHtmlWrites, 1);
  retainedCockpit.render(state('codex', [profile('p2', 'codex')], 'p2', 'saved'));
  await new Promise((r) => setTimeout(r, 15));
  retainedVisCb();
  assert.equal(retainedHtmlWrites, 1, 'retained webview confirmed delivery must skip full HTML reload on show');

  // Unretained fallback (postMessage resolves undefined) -> next visibility show rebuilds from latest state
  cockpit.render(state('codex', [profile('p2', 'codex')], 'p2', 'saved'));
  assert.equal(posted.length, 1);
  assert.equal(htmlWrites, 1);
  visibilityCb();
  assert.equal(htmlWrites, 2);
});

test('unverified profiles surface VERIFY NEEDED badges, active verification banner, CLI Locked standby button, drawer guidance, and VERIFY_ACCOUNT routing', async () => {
  const activeOk = profile('a-ok', 'antigravity');
  const standbyUnverified = profile('a-verify', 'antigravity');
  standbyUnverified.authStatus = 'unverified';
  standbyUnverified.authErrorCode = 'VALIDATION_REQUIRED';
  standbyUnverified.authErrorMessage = 'Verify your account to continue.';
  standbyUnverified.validationUrl = 'https://accounts.google.com/signin/continue?Email=a-verify%40example.test';
  standbyUnverified.cachedQuota = undefined;

  const standbyOut = html(state('antigravity', [activeOk, standbyUnverified], 'a-ok', 'saved'));
  assert.match(standbyOut, /account-card[^>]*needs-verify/);
  assert.match(standbyOut, /VERIFY NEEDED/);
  assert.match(standbyOut, /btn-cli-only is-disabled"/);
  assert.match(standbyOut, />CLI Locked</);
  assert.match(standbyOut, /drawer-verify-note/);

  const activeUnverified = { ...standbyUnverified };
  const activeSt = state('antigravity', [activeUnverified], 'a-verify', 'saved');
  activeSt.antigravity.liveMetrics = null;
  const activeOut = html(activeSt);
  assert.match(activeOut, /hero-card[^"]*needs-verify/);
  assert.match(activeOut, /verify-banner/);
  assert.match(activeOut, /complete Google phone\/QR verification in Antigravity to unlock quota/);
  assert.match(activeOut, /data-action="VERIFY_ACCOUNT"/);

  let verifiedArgs = null;
  let receive;
  const posted = [];
  const cockpit = new CharlierSidebarProvider({
    onVerifyAccount: async (...args) => {
      verifiedArgs = args;
    }
  });
  cockpit.resolveWebviewView({
    webview: {
      options: {},
      postMessage: (m) => posted.push(m),
      onDidReceiveMessage: (h) => {
        receive = h;
      }
    }
  }, {}, {});
  cockpit.render(activeSt);
  await receive({ type: 'VERIFY_ACCOUNT', provider: 'antigravity', profileId: 'a-verify' });
  assert.deepEqual(verifiedArgs, ['antigravity', 'a-verify']);
  assert.deepEqual(posted.at(-1), {
    type: 'CLEAR_BUSY',
    action: 'VERIFY_ACCOUNT',
    provider: 'antigravity',
    profileId: 'a-verify'
  });
});

test('cockpit renders theme-adaptive hero watermarks, keyed pool rows, and floats CLI CLAIMED standby cards above unclaimed tiers', () => {
  const active = { ...profile('act', 'codex'), planOverride: 'PRO', updatedAt: 500 };
  const standbyUltra = { ...profile('ultra', 'codex'), name: 'Idle Ultra', planOverride: 'ULTRA', updatedAt: 400 };
  const claimedFree = { ...profile('cli-free', 'codex'), name: 'Claimed Free', planOverride: 'FREE', updatedAt: 100 };
  const st = state('codex', [active, standbyUltra, claimedFree], 'act', 'saved');
  st.codex.claimedProfileIds = ['cli-free'];
  const codexOut = html(st);
  assert.match(codexOut, /<div class="hero-watermark" data-card-key="hero-watermark" aria-hidden="true"><svg/);
  assert.match(codexOut, /data-card-key="pool-Codex · 5-Hour Fast Pool"/);
  assert.ok(
    codexOut.indexOf('Claimed Free') < codexOut.indexOf('Idle Ultra'),
    'CLI CLAIMED lower-tier card must appear above unclaimed higher-tier standby cards'
  );
  assert.match(
    codexOut,
    /class="btn-icon danger is-disabled" data-action="DELETE_PROFILE" data-provider="codex" data-profile-id="cli-free" aria-disabled="true"/
  );
  assert.doesNotMatch(
    codexOut,
    /class="btn-icon danger is-disabled"[^>]*data-profile-id="ultra"/
  );

  // Scalloped Codex glyph in media/glyphs/codex-prompt.svg contains 4 contours (outer ring + prompt > and _)
  const fs = nodeRequire('fs');
  const glyphSvg = fs.readFileSync('media/glyphs/codex-prompt.svg', 'utf8');
  assert.match(glyphSvg, /viewBox="0 0 24 24" fill="currentColor"/);
  assert.ok(glyphSvg.length > 2000, 'Expected scalloped Codex contour glyph rather than old bare >_');
});

test('cockpit guards FREE Carbon leakage, single-window FREE Codex strips, API_KEY labels, wheels-4 class, provider-keyed buttons, and HC CSS', () => {
  const freeWithStrayCarbon = {
    ...profile('free-agy', 'antigravity'),
    planOverride: 'FREE',
    cachedQuota: { plan: 'FREE', gemini: '95%', claudeGpt: '80%', argon: '70%', carbon: '88%', updatedAt: Date.now() }
  };
  const standbyFreeAgy = { ...freeWithStrayCarbon, id: 'free-agy-2', name: 'Standby Free' };
  const freeOut = html(state('antigravity', [freeWithStrayCarbon, standbyFreeAgy], 'free-agy', 'saved'));
  assert.doesNotMatch(freeOut, /Gemini 4 Carbon/);
  assert.doesNotMatch(freeOut, /class="mini-label">Carbon</);

  const proWithCarbon = {
    ...profile('pro-agy', 'antigravity'),
    planOverride: 'PRO',
    cachedQuota: { plan: 'PRO', gemini: '90%', claudeGpt: '85%', argon: '80%', carbon: '75%', updatedAt: Date.now() }
  };
  const proOut = html(state('antigravity', [proWithCarbon], 'pro-agy', 'saved'));
  assert.match(proOut, /style="--gauge-count:3"/);
  assert.doesNotMatch(proOut, /Argon/);

  const standbyCodexWithCredits = {
    ...profile('codex-standby-credits', 'codex'),
    cachedQuota: { plan: 'PLUS', codex5h: '72%', codex7d: '88%', codexResetCredits: 2, codexCreditsBalance: '$12.50', updatedAt: Date.now() }
  };

  const standbyFreeCodex = {
    ...profile('codex-free-single', 'codex'),
    planOverride: 'FREE',
    cachedQuota: { plan: 'FREE', codex5h: '90%', updatedAt: Date.now() }
  };
  const standbyApiKey = {
    ...profile('codex-apikey', 'codex'),
    authMode: 'apikey',
    planOverride: undefined,
    cachedQuota: undefined
  };
  const codexOut = html(state('codex', [profile('c-act', 'codex'), standbyCodexWithCredits, standbyFreeCodex, standbyApiKey], 'c-act', 'saved'));
  assert.match(codexOut, /data-card-key="codex-standby-credits"[\s\S]*?class="credits-tag"[^>]*>⚡ 2 Reset Credits<\/span>/);
  assert.match(codexOut, /data-card-key="codex-standby-credits"[\s\S]*?class="credits-tag balance-tag"[^>]*>\$12\.50<\/span>/);
  assert.match(codexOut, /data-card-key="refresh-all"[^>]*data-provider="codex"/);
  assert.match(codexOut, /data-card-key="add-account"[^>]*data-provider="codex"/);
  assert.match(codexOut, /class="mini-label">Primary</);
  assert.doesNotMatch(codexOut, /data-card-key="codex-free-single"[\s\S]*?7d Pool/);
  assert.match(codexOut, /data-card-key="codex-apikey"[\s\S]*?>API_KEY<\/span>[\s\S]*?API key usage unavailable/);
  assert.match(codexOut, /busyProvider/);
  assert.match(codexOut, /!btn\.classList\.contains\('is-disabled'\)/);

  const fs = nodeRequire('fs');
  const css = fs.readFileSync('media/cockpit.css', 'utf8');
  assert.match(css, /\.wheels-grid\.wheels-4/);
  assert.match(css, /body\.vscode-high-contrast \.verify-badge/);
  assert.match(css, /body\.vscode-high-contrast \.reauth-badge/);
  assert.match(css, /body\.vscode-high-contrast \.card-drawer,\s*body\.vscode-high-contrast-light \.card-drawer\s*\{\s*background:\s*var\(--bg-card\)/);
});

test('cockpit recovers cleanly when hidden postMessage resolves false and renders latest deck on reopen', async () => {
  let visibilityCb;
  let visible = true;
  let currentHtml = '';
  let postResult = true;
  const view = {
    get visible() { return visible; },
    onDidChangeVisibility: (cb) => { visibilityCb = cb; return { dispose() {} }; },
    webview: {
      options: {},
      get html() { return currentHtml; },
      set html(v) { currentHtml = v; },
      postMessage: async () => postResult,
      onDidReceiveMessage: () => {}
    }
  };
  const cockpit = new CharlierSidebarProvider({});
  cockpit.resolveWebviewView(view, {}, {});
  const agyState = state('antigravity', [profile('p1', 'antigravity')], 'p1', 'saved');
  const codexState = state('codex', [profile('c1', 'codex')], 'c1', 'saved');

  cockpit.render(agyState);
  assert.match(currentHtml, /data-card-key="refresh-all"[^>]*data-provider="antigravity"/);

  // Switch away from Charlier so postMessage returns false (hidden webview)
  visible = false;
  postResult = false;
  cockpit.render(codexState);
  await new Promise((r) => setTimeout(r, 20));

  // Switching back with same state (must NOT early-return!) and reopening must paint Codex
  visible = true;
  postResult = true;
  visibilityCb();
  assert.match(currentHtml, /data-card-key="refresh-all"[^>]*data-provider="codex"/);

  // Flipping back to Antigravity while hidden and re-calling render(agyState) also recovers cleanly
  visible = false;
  postResult = false;
  cockpit.render(agyState);
  await new Promise((r) => setTimeout(r, 20));
  cockpit.render(agyState);
  visible = true;
  postResult = true;
  visibilityCb();
  assert.match(currentHtml, /data-card-key="refresh-all"[^>]*data-provider="antigravity"/);
});

test('cockpit renders Best Standby pit-stop banner & NEXT UP tag on degraded hero, omits when healthy, and ships keyboard search + HC styles', () => {
  const now = Date.now();
  const lowCodexHero = {
    ...profile('c-low', 'codex'),
    cachedQuota: { plan: 'PRO', codex5h: '5%', codex7d: '70%', updatedAt: now }
  };
  const freshCodexStandby = {
    ...profile('c-fresh', 'codex'),
    cachedQuota: { plan: 'PLUS', codex5h: '94%', codex7d: '88%', updatedAt: now }
  };
  const degradedHtml = html(state('codex', [lowCodexHero, freshCodexStandby], 'c-low', 'saved'));
  assert.match(degradedHtml, /data-card-key="hero-pitstop"/);
  assert.match(degradedHtml, /Low 5h pool \(5%\)/);
  assert.match(degradedHtml, /data-action="SWITCH_PROFILE" data-provider="codex" data-profile-id="c-fresh"/);
  assert.match(degradedHtml, /account-card[^>]*is-next-up[\s\S]*data-card-key="c-fresh"[\s\S]*<span class="nextup-tag"[^>]*>NEXT UP<\/span>/);
  assert.match(degradedHtml, /e\.key === '\/'/);
  assert.match(degradedHtml, /e\.key === 'Escape'/);

  const healthyCodexHero = {
    ...profile('c-ok', 'codex'),
    cachedQuota: { plan: 'PRO', codex5h: '82%', codex7d: '75%', updatedAt: now }
  };
  const healthyHtml = html(state('codex', [healthyCodexHero, freshCodexStandby], 'c-ok', 'saved'));
  assert.doesNotMatch(healthyHtml, /data-card-key="hero-pitstop"/);
  assert.doesNotMatch(healthyHtml, /<span class="nextup-tag"/);

  // Antigravity Ultra Hero with Claude depleted (0%) triggers bottleneck banner even with Gemini 85%
  const claudeZeroHero = {
    ...profile('a-cl0', 'antigravity'),
    planOverride: 'ULTRA',
    cachedQuota: { plan: 'ULTRA', gemini: '85%', claudeGpt: '0%', argon: 'incl.', updatedAt: now }
  };
  const ultraStandby = {
    ...profile('a-u55', 'antigravity'),
    planOverride: 'ULTRA',
    cachedQuota: { plan: 'ULTRA', gemini: '55%', claudeGpt: '30%', argon: 'incl.', updatedAt: now }
  };
  const pro100Standby = {
    ...profile('a-p100', 'antigravity'),
    planOverride: 'PRO',
    cachedQuota: { plan: 'PRO', gemini: '100%', claudeGpt: '100%', argon: '100%', updatedAt: now }
  };
  const agyBottleneckHtml = html(state('antigravity', [claudeZeroHero, pro100Standby, ultraStandby], 'a-cl0', 'saved'));
  assert.match(agyBottleneckHtml, /Claude depleted \(0%\)/);
  assert.match(agyBottleneckHtml, /data-action="SWITCH_PROFILE" data-provider="antigravity" data-profile-id="a-u55"/);

  const fs = nodeRequire('fs');
  const css = fs.readFileSync('media/cockpit.css', 'utf8');
  assert.match(css, /\.pitstop-banner/);
  assert.match(css, /body\.vscode-high-contrast \.pitstop-banner/);
  assert.match(css, /body\.vscode-high-contrast \.nextup-tag/);
});

test('cockpit emits onVisibilityChanged and guards overlapping postMessage deliveries with renderSeq', async () => {
  let visibilityCb;
  let visible = true;
  let currentHtml = '';
  const visEvents = [];
  const pendingPosts = [];
  const view = {
    get visible() { return visible; },
    onDidChangeVisibility: (cb) => { visibilityCb = cb; return { dispose() {} }; },
    webview: {
      options: {},
      get html() { return currentHtml; },
      set html(v) { currentHtml = v; },
      postMessage: (msg) => new Promise((resolve) => pendingPosts.push({ msg, resolve })),
      onDidReceiveMessage: () => {}
    }
  };
  const cockpit = new CharlierSidebarProvider({
    onVisibilityChanged: (v) => visEvents.push(v)
  });
  cockpit.resolveWebviewView(view, {}, {});
  assert.deepEqual(visEvents, [true]);

  const s1 = state('antigravity', [profile('p1', 'antigravity')], 'p1', 'saved');
  const s2 = state('codex', [profile('c1', 'codex')], 'c1', 'saved');
  const s3 = state('antigravity', [profile('p1', 'antigravity'), profile('p2', 'antigravity')], 'p1', 'saved');

  cockpit.render(s1);
  cockpit.render(s2);
  cockpit.render(s3);
  assert.equal(pendingPosts.length, 2);

  // Newer render resolves true FIRST, then stale older render resolves false -> must NOT clobber newer frame
  const htmlBefore = currentHtml;
  pendingPosts[1].resolve(true);
  await new Promise((r) => setTimeout(r, 15));
  pendingPosts[0].resolve(false);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(currentHtml, htmlBefore, 'stale postMessage rejection/false must not trigger full HTML rebuild over newer confirmed render');

  visible = false;
  visibilityCb();
  visible = true;
  visibilityCb();
  assert.deepEqual(visEvents, [true, false, true]);
});

test('cockpit renders Relay Rail (collapsed OFF, armed chips, CLI shared-quota / Codex PAUSED · CLI cues), eligible-only standby toggles, and HC/responsive CSS', () => {
  const now = Date.now();
  const proActive = {
    ...profile('a-pro', 'antigravity'),
    planOverride: 'PRO',
    cachedQuota: { plan: 'PRO', gemini: '80%', claudeGpt: '60%', argon: '--', updatedAt: now }
  };
  const ultraStandby = {
    ...profile('a-ultra', 'antigravity'),
    name: 'Hortense Ultra',
    planOverride: 'ULTRA',
    cachedQuota: { plan: 'ULTRA', gemini: '95%', claudeGpt: '90%', argon: '--', updatedAt: now }
  };
  const freeStandby = {
    ...profile('a-free', 'antigravity'),
    name: 'Renine Free',
    planOverride: 'FREE',
    cachedQuota: { plan: 'FREE', gemini: '100%', claudeGpt: '--', argon: '--', updatedAt: now }
  };
  const unverifiedStandby = {
    ...profile('a-unv', 'antigravity'),
    name: 'Unverified',
    authStatus: 'unverified',
    planOverride: 'PRO'
  };

  // 1. Omitted when 0 standbys exist
  const soloHtml = html(state('antigravity', [proActive], 'a-pro', 'saved'));
  assert.doesNotMatch(soloHtml, /data-card-key="relay-rail"/);

  // 2. Quiet collapsed strip when OFF and empty; + Relay rendered on eligible Paid card, hidden on tier mismatch,
  //    and greyed-out disabled with tooltip on matching-tier VERIFY NEEDED card
  const collapsedHtml = html(
    state('antigravity', [proActive, ultraStandby, freeStandby, unverifiedStandby], 'a-pro', 'saved')
  );
  const cardSlice = (doc, cardId) => {
    const start = doc.indexOf(`data-card-key="${cardId}"`);
    assert.ok(start >= 0, `card ${cardId} must exist`);
    const next = doc.indexOf('<div class="account-card', start + 20);
    return next >= 0 ? doc.slice(start, next) : doc.slice(start);
  };
  assert.match(collapsedHtml, /class="relay-rail is-collapsed" data-card-key="relay-rail"/);
  assert.match(cardSlice(collapsedHtml, 'a-ultra'), /class="btn-relay"[^>]*data-action="TOGGLE_FAILOVER_PROFILE"[^>]*>\+ Relay/);
  assert.doesNotMatch(cardSlice(collapsedHtml, 'a-free'), /data-action="TOGGLE_FAILOVER_PROFILE"/, 'tier-incompatible Free standby must hide + Relay');
  assert.match(
    cardSlice(collapsedHtml, 'a-unv'),
    /class="btn-relay is-disabled"[^>]*data-action="TOGGLE_FAILOVER_PROFILE"[^>]*aria-disabled="true"[^>]*title="Verify this account before using it on the Relay Rail\."/,
    'matching-tier VERIFY NEEDED standby must show greyed-out + Relay with tooltip'
  );

  // 3. Armed Antigravity rail with CLI CLAIMED standby shows ARMED, #1 chip, CLI badge, and shared-quota cue
  const agyArmedState = state('antigravity', [proActive, ultraStandby, freeStandby], 'a-pro', 'saved');
  agyArmedState.antigravity.failoverEnabled = true;
  agyArmedState.antigravity.failoverQueue = ['a-ultra'];
  agyArmedState.antigravity.failoverThresholdPct = 5;
  agyArmedState.antigravity.claimedProfileIds = ['a-ultra'];
  const agyArmedHtml = html(agyArmedState);
  assert.match(agyArmedHtml, /class="relay-rail is-armed" data-card-key="relay-rail"/);
  assert.match(agyArmedHtml, /relay-status-pill is-armed">ARMED</);
  assert.match(agyArmedHtml, /data-card-key="relay-chip-a-ultra"[\s\S]*?#1[\s\S]*?Hortense Ultra[\s\S]*?relay-chip-note is-warn[^>]*>CLI</);
  assert.match(agyArmedHtml, /Active CLI shares this quota pool/);
  assert.match(agyArmedHtml, /data-card-key="a-ultra"[\s\S]*?btn-relay is-queued[^>]*>#1</);

  // 4. Armed Codex rail where queued #1 is later CLI CLAIMED shows PAUSED · CLI chip + RTR info cue
  const cxActive = {
    ...profile('c-act', 'codex'),
    planOverride: 'PLUS',
    authMode: 'chatgpt',
    cachedQuota: { plan: 'PLUS', codex5h: '75%', codex7d: '80%', updatedAt: now }
  };
  const cxStandby = {
    ...profile('c-cli', 'codex'),
    name: 'Victoire CLI',
    planOverride: 'PRO',
    authMode: 'chatgpt',
    cachedQuota: { plan: 'PRO', codex5h: '90%', codex7d: '90%', updatedAt: now }
  };
  const cxApi = {
    ...profile('c-api', 'codex'),
    name: 'API Key',
    authMode: 'apikey'
  };
  const cxArmedState = state('codex', [cxActive, cxStandby, cxApi], 'c-act', 'saved');
  cxArmedState.codex.failoverEnabled = true;
  cxArmedState.codex.failoverQueue = ['c-cli'];
  cxArmedState.codex.claimedProfileIds = ['c-cli'];
  const cxArmedHtml = html(cxArmedState);
  assert.match(cxArmedHtml, /relay-chip-note is-paused[^>]*>PAUSED · CLI</);
  assert.match(cxArmedHtml, /single-use Refresh Token Rotation/);
  assert.match(cxArmedHtml, /data-card-key="c-cli"[\s\S]*?btn-relay is-queued is-paused[^>]*>#1 · CLI</);
  assert.doesNotMatch(cxArmedHtml, /data-card-key="c-api"[\s\S]*?data-action="TOGGLE_FAILOVER_PROFILE"/);

  // 5. CSS includes Relay Rail, High Contrast, responsive rules, and variable --live-cut-duration
  const fs = nodeRequire('fs');
  const css = fs.readFileSync('media/cockpit.css', 'utf8');
  assert.match(css, /\.relay-rail\.is-armed/);
  assert.match(css, /\.btn-relay\.is-queued/);
  assert.match(css, /body\.vscode-high-contrast \.relay-rail/);
  assert.match(css, /--live-cut-duration/);
  assert.match(css, /\.drain-banner/);
  assert.match(css, /\.btn-switch\.is-cut-now/);

  // 6. Codex Deferred Turn-Boundary Drain renders keyed .drain-banner + QUEUED / Cut Now card morph
  const drainState = state('codex', [cxActive, cxStandby], 'c-act', 'saved');
  drainState.codex.pendingDrain = {
    targetProfileId: 'c-cli',
    targetProfileName: 'Victoire CLI',
    isAutoFailover: false,
    activeTurnCount: 1
  };
  const drainHtml = html(drainState);
  assert.match(drainHtml, /class="drain-banner" data-card-key="drain-banner"/);
  assert.match(drainHtml, /Switching<\/strong> -> Victoire CLI after current turn/);
  assert.match(drainHtml, /data-action="CUT_NOW_CODEX"/);
  assert.match(drainHtml, /data-action="CANCEL_CODEX_DRAIN"/);
  assert.match(drainHtml, /data-card-key="c-cli"[\s\S]*?class="queued-tag"[^>]*>QUEUED</);
  assert.match(drainHtml, /data-card-key="c-cli"[\s\S]*?btn-switch is-cut-now[\s\S]*?Cut Now/);
});

test('Cockpit renders cap-window dial subtitles (7d cap / 5h cap), labeled Free fallback banner, and single-window layouts without fake 5h gauges', () => {
  const now = Date.now();
  const future14h = new Date(now + 14 * 3600_000).toISOString();
  const future4d = new Date(now + 4 * 86400_000).toISOString();

  // 1. Active Antigravity PRO with Gemini 5h=100%, 7d=14% shows explicit "7d cap" subtitle and "Low Gemini 7d (14%)" banner
  const activeCap7d = {
    ...profile('a-cap7d', 'antigravity'),
    planOverride: 'PRO',
    cachedQuota: {
      plan: 'PRO',
      gemini: '14%',
      gemini5h: '100%',
      gemini7d: '14%',
      gemini7dReset: future14h,
      claudeGpt: '100%',
      claude5h: '100%',
      claude7d: '100%',
      argon: '--',
      updatedAt: now
    }
  };
  const standbyPro28 = {
    ...profile('a-pro28', 'antigravity'),
    name: 'Hortense Pro',
    planOverride: 'PRO',
    cachedQuota: {
      plan: 'PRO',
      gemini: '28%',
      gemini5h: '100%',
      gemini7d: '28%',
      claudeGpt: '100%',
      argon: '--',
      updatedAt: now
    }
  };
  const capFrame = state('antigravity', [activeCap7d, standbyPro28], 'a-cap7d', 'saved');
  capFrame.antigravity.formatReset = (iso) => (iso === future14h ? '13h 48m' : iso === future4d ? '4d 0h' : '');
  const capHtml = html(capFrame);
  assert.match(capHtml, /7d cap · 13h 48m/);
  assert.match(capHtml, /Low Gemini 7d \(14%\) · Best standby: <strong>Hortense Pro<\/strong> \(28%\)/);

  // 2. Hard 0% on Antigravity PRO with only Free 97% standby labels Free fallback explicitly
  const activeZero = {
    ...activeCap7d,
    id: 'a-zero',
    cachedQuota: { ...activeCap7d.cachedQuota, gemini: '0%', gemini7d: '0%' }
  };
  const freeOnly = {
    ...profile('a-free97', 'antigravity'),
    name: 'Charlier Free',
    planOverride: 'FREE',
    cachedQuota: { plan: 'FREE', gemini: '97%', gemini7d: '97%', gemini7dReset: future4d, claudeGpt: '--', argon: '--', updatedAt: now }
  };
  const fallbackHtml = html(state('antigravity', [activeZero, freeOnly], 'a-zero', 'saved'));
  assert.match(fallbackHtml, /Gemini 7d depleted \(0%\) · Best standby: <strong>Charlier Free<\/strong> \(Free · 97%\)/);

  // 3. Single-window weekly-only Antigravity profile omits fake 5h Fast Pool row in Hero and drawer
  const agyWeeklyFrame = state('antigravity', [freeOnly], 'a-free97', 'saved');
  agyWeeklyFrame.antigravity.formatReset = (iso) => (iso === future4d ? '4d 0h' : '');
  const agyWeeklyHtml = html(agyWeeklyFrame);
  assert.match(agyWeeklyHtml, /7d · 4d 0h/);
  assert.match(agyWeeklyHtml, /Gemini · 7d Weekly Pool/);
  assert.doesNotMatch(agyWeeklyHtml, /Gemini · 5h Fast Pool/);

  // 4. Single-window weekly-only Codex account (no 5h cap) renders 1 wheel (7d Weekly), no 5h Fast Pool, and single 7d Weekly card bar
  const cxWeeklyHero = {
    ...profile('cx-wk', 'codex'),
    name: 'Weekly Hero',
    planOverride: 'FREE',
    cachedQuota: {
      plan: 'FREE',
      gemini: '--',
      claudeGpt: '--',
      argon: '--',
      codex5h: '--',
      codex7d: '78%',
      codex7dReset: '4d 12h',
      codex7dWindowMins: 10080,
      updatedAt: now
    }
  };
  const cxWeeklyStandby = {
    ...cxWeeklyHero,
    id: 'cx-wk-2',
    name: 'Weekly Standby'
  };
  const cxWeeklyHtml = html(state('codex', [cxWeeklyHero, cxWeeklyStandby], 'cx-wk', 'saved'));
  assert.match(cxWeeklyHtml, /style="--gauge-count:1"/);
  assert.match(cxWeeklyHtml, /data-card-key="wheel-7d Weekly"/);
  assert.doesNotMatch(cxWeeklyHtml, /wheel-5h Fast Pool/);
  assert.doesNotMatch(cxWeeklyHtml, /Codex · 5-Hour Fast Pool/);
  assert.match(cxWeeklyHtml, /Codex · 7-Day Weekly Pool/);
  assert.match(cxWeeklyHtml, /mini-label">7d Weekly<\/span>/);
  assert.doesNotMatch(cxWeeklyHtml, /mini-label">5h Pool<\/span>/);

  // 5. Dual-window PRO at 7d=0% keeps 5h Fast Pool pinned with "7d cap" pill and "7d cap · 21m" dial in BOTH Hero and Standby Drawer
  const in21m = new Date(now + 21 * 60_000).toISOString();
  const pro7dCapped = {
    ...profile('a-7dcap0', 'antigravity'),
    name: 'Sernine Pro',
    planOverride: 'PRO',
    cachedQuota: {
      plan: 'PRO',
      gemini: '0%',
      gemini5h: '0%',
      gemini5hCappedBy7d: true,
      gemini7d: '0%',
      gemini7dReset: in21m,
      claudeGpt: '100%',
      claude5h: '100%',
      claude7d: '100%',
      argon: '--',
      updatedAt: now
    }
  };
  const cappedHeroFrame = state('antigravity', [pro7dCapped, freeOnly], 'a-7dcap0', 'saved');
  cappedHeroFrame.antigravity.formatReset = (iso) => (iso === in21m ? '21m' : '');
  const cappedHeroHtml = html(cappedHeroFrame);
  assert.match(cappedHeroHtml, /7d cap · 21m/, 'Hero dial must stay labeled 7d cap · 21m');
  assert.match(cappedHeroHtml, /Gemini · 5h Fast Pool[\s\S]*?7d cap<\/span>[\s\S]*?0%/, 'Hero must keep 5h Fast Pool pinned with 7d cap pill');
  assert.match(cappedHeroHtml, /Gemini · 7d Weekly Pool[\s\S]*?Depleted<\/span>[\s\S]*?21m<\/span>[\s\S]*?0%/);

  // Standby drawer keeps 5h Fast Pool pinned with 7d cap pill when switched away
  const cappedStandbyFrame = state('antigravity', [freeOnly, pro7dCapped], 'a-free97', 'saved');
  cappedStandbyFrame.antigravity.formatReset = (iso) => (iso === in21m ? '21m' : '');
  const cappedStandbyHtml = html(cappedStandbyFrame);
  assert.match(cappedStandbyHtml, /data-drawer-for="a-7dcap0"[\s\S]*?Gemini · 5h Fast Pool[\s\S]*?7d cap<\/span>[\s\S]*?0%/);

  // 6. Image 2 scenario: Active PRO at 1% weekly + 43% 5h with only Free 97% available renders Best Standby banner
  const pro1pct = {
    ...activeCap7d,
    id: 'a-pro-1',
    cachedQuota: {
      plan: 'PRO',
      gemini: '1%',
      gemini5h: '43%',
      gemini5hReset: future14h,
      gemini7d: '1%',
      gemini7dReset: future14h,
      claudeGpt: '71%',
      claude5h: '71%',
      claude7d: '85%',
      argon: '--',
      updatedAt: now
    }
  };
  const cliffHtml = html(state('antigravity', [pro1pct, pro7dCapped, freeOnly], 'a-pro-1', 'saved'));
  assert.match(cliffHtml, /Low Gemini 7d \(1%\) · Best standby: <strong>Charlier Free<\/strong> \(Free · 97%\)/);

  // 7. Background-only drain & external sync banners render "after background task(s)" across Antigravity & Codex
  const agyBgFrame = state('antigravity', [pro1pct, freeOnly], 'a-pro-1', 'saved');
  agyBgFrame.antigravity.pendingDrain = {
    targetProfileId: '__external_sync__',
    targetProfileName: 'Hortense',
    isAutoFailover: false,
    activeTurnCount: 1,
    hasWaitingPrompt: false,
    hasDaemonTasks: false,
    hasBackgroundOnly: true,
    isExternalSync: true
  };
  const agyBgHtml = html(agyBgFrame);
  assert.match(agyBgHtml, /<strong>Syncing<\/strong> -> Hortense after background task/);

  const cxBgFrame = state('codex', [cxWeeklyHero, cxWeeklyStandby], 'cx-wk', 'saved');
  cxBgFrame.codex.pendingDrain = {
    targetProfileId: 'cx-wk-2',
    targetProfileName: 'Weekly Standby',
    isAutoFailover: false,
    activeTurnCount: 2,
    hasWaitingPrompt: false,
    hasBackgroundOnly: true
  };
  const cxBgHtml = html(cxBgFrame);
  assert.match(cxBgHtml, /<strong>Switching<\/strong> -> Weekly Standby after 2 background tasks/);

  // 8. Cross-window Antigravity shared-keyring drain banners render honest sibling copy + Cut All Now button
  const sibOnlyFrame = state('antigravity', [pro1pct, freeOnly], 'a-pro-1', 'saved');
  sibOnlyFrame.antigravity.pendingDrain = {
    targetProfileId: 'a-free97',
    targetProfileName: 'Charlier Free',
    isAutoFailover: false,
    activeTurnCount: 1,
    hasWaitingPrompt: false,
    hasDaemonTasks: false,
    hasBackgroundOnly: true,
    siblingWindowCount: 1,
    hasLocalWork: false
  };
  const sibOnlyHtml = html(sibOnlyFrame);
  assert.match(sibOnlyHtml, /<strong>Switching<\/strong> -> Charlier Free after subagent\/task in another window/);
  assert.match(sibOnlyHtml, />Cut All Now<\/button>/);
  assert.match(
    sibOnlyHtml,
    /data-card-key="a-free97"[\s\S]*?btn-switch is-queued-wait is-disabled" data-action="SWITCH_PROFILE"[\s\S]*?aria-disabled="true"[\s\S]*?>Queued<\/button>/,
    'Cross-window Antigravity drain must lock queued card button to disabled Queued so 2nd click on card never accidentally force-cuts sibling windows'
  );
  assert.doesNotMatch(
    sibOnlyHtml,
    /data-card-key="a-free97"[\s\S]*?btn-switch is-cut-now/,
    'Cross-window Antigravity drain must not expose Cut Now directly on the queued profile card'
  );
  const cssText = nodeRequire('fs').readFileSync('media/cockpit.css', 'utf8');
  assert.match(cssText, /\.btn-switch\.is-queued-wait/);
  assert.match(cssText, /body\.vscode-high-contrast-light \.btn-switch\.is-queued-wait[\s\S]*?#1F5FBF/);

  // Single-window local Antigravity drain keeps the fast ⚡ Cut Now button on the queued card
  const localOnlyFrame = state('antigravity', [pro1pct, freeOnly], 'a-pro-1', 'saved');
  localOnlyFrame.antigravity.pendingDrain = {
    targetProfileId: 'a-free97',
    targetProfileName: 'Charlier Free',
    isAutoFailover: false,
    activeTurnCount: 1,
    hasWaitingPrompt: false,
    hasDaemonTasks: false,
    hasBackgroundOnly: false,
    siblingWindowCount: 0,
    hasLocalWork: true
  };
  const localOnlyHtml = html(localOnlyFrame);
  assert.match(
    localOnlyHtml,
    /data-card-key="a-free97"[\s\S]*?btn-switch is-cut-now" data-action="CUT_NOW_ANTIGRAVITY"/,
    'Single-window local Antigravity drain must keep fast Cut Now shortcut on the queued card'
  );

  const bothWinFrame = state('antigravity', [pro1pct, freeOnly], 'a-pro-1', 'saved');
  bothWinFrame.antigravity.pendingDrain = {
    targetProfileId: 'a-free97',
    targetProfileName: 'Charlier Free',
    isAutoFailover: false,
    activeTurnCount: 2,
    hasWaitingPrompt: false,
    hasDaemonTasks: false,
    hasBackgroundOnly: false,
    siblingWindowCount: 1,
    hasLocalWork: true
  };
  const bothWinHtml = html(bothWinFrame);
  assert.match(bothWinHtml, /<strong>Switching<\/strong> -> Charlier Free after active work across 2 windows/);
  assert.match(bothWinHtml, />Cut All Now<\/button>/);

  const multiSibFrame = state('antigravity', [pro1pct, freeOnly], 'a-pro-1', 'saved');
  multiSibFrame.antigravity.pendingDrain = {
    targetProfileId: 'a-free97',
    targetProfileName: 'Charlier Free',
    isAutoFailover: true,
    activeTurnCount: 3,
    hasWaitingPrompt: false,
    hasDaemonTasks: false,
    hasBackgroundOnly: false,
    siblingWindowCount: 2,
    hasLocalWork: false
  };
  const multiSibHtml = html(multiSibFrame);
  assert.match(multiSibHtml, /<strong>Autopilot queued<\/strong> -> Charlier Free after 2 other windows finish/);
  assert.match(multiSibHtml, />Cut All Now<\/button>/);
});

test('Cockpit Relay renders WAITING rail + WAIT chips for depleted standbys, G ONLY / C ONLY partial cues, greyed-out matching-tier blocks, and omits fake UNKNOWN plan badges', () => {
  const now = Date.now();
  const in90m = new Date(now + 90 * 60_000).toISOString();
  const in2d = new Date(now + 48 * 3600_000).toISOString();
  const cardSlice = (doc, cardId) => {
    const start = doc.indexOf(`data-card-key="${cardId}"`);
    assert.ok(start >= 0, `card ${cardId} must exist`);
    const next = doc.indexOf('<div class="account-card', start + 20);
    return next >= 0 ? doc.slice(start, next) : doc.slice(start);
  };

  // 1. Antigravity Paid deck: depleted 7d-only Ultra, partial G-only Pro, unknown-quota Pro,
  //    unknown-plan standby, FREE+unverified (tier mismatch -> hidden), PRO+revoked (matching tier -> disabled)
  const agyActive = {
    ...profile('a-act', 'antigravity'),
    name: 'Active Pro',
    planOverride: 'PRO',
    cachedQuota: { plan: 'PRO', gemini: '95%', gemini5h: '95%', gemini7d: '95%', claudeGpt: '90%', claude5h: '90%', claude7d: '90%', argon: '--', updatedAt: now }
  };
  const agyDepleted7dOnly = {
    ...profile('a-dep', 'antigravity'),
    name: 'Empty Ultra',
    planOverride: 'ULTRA',
    cachedQuota: { plan: 'ULTRA', gemini: '0%', gemini7d: '0%', gemini7dReset: in90m, claudeGpt: '0%', claude7d: '0%', claude7dReset: in2d, argon: '--', updatedAt: now }
  };
  const agyPartialG = {
    ...profile('a-gonly', 'antigravity'),
    name: 'Gemini Only Pro',
    planOverride: 'PRO',
    cachedQuota: { plan: 'PRO', gemini: '100%', gemini5h: '100%', gemini7d: '100%', claudeGpt: '0%', claude5h: '0%', claude5hReset: in90m, claude7d: '80%', argon: '--', updatedAt: now }
  };
  const agyNoQuota = {
    ...profile('a-nodata', 'antigravity'),
    name: 'Fresh Pro',
    planOverride: 'PRO',
    cachedQuota: undefined
  };
  const agyUnknownPlan = {
    ...profile('a-unk', 'antigravity'),
    name: 'Unknown Account',
    planOverride: undefined,
    cachedQuota: undefined
  };
  const agyFreeUnverified = {
    ...profile('a-free-unv', 'antigravity'),
    name: 'Free Unverified',
    authStatus: 'unverified',
    planOverride: 'FREE',
    cachedQuota: { plan: 'FREE', gemini: '--', claudeGpt: '--', argon: '--', updatedAt: now }
  };
  const agyProRevoked = {
    ...profile('a-pro-rev', 'antigravity'),
    name: 'Pro Revoked',
    authStatus: 'revoked',
    planOverride: 'PRO',
    cachedQuota: { plan: 'PRO', gemini: '90%', claudeGpt: '90%', argon: '--', updatedAt: now }
  };

  // Queue ONLY depleted + unknown-quota standbys -> rail must stay WAITING (never green ARMED!)
  const waitingSt = state(
    'antigravity',
    [agyActive, agyDepleted7dOnly, agyPartialG, agyNoQuota, agyUnknownPlan, agyFreeUnverified, agyProRevoked],
    'a-act',
    'saved'
  );
  waitingSt.antigravity.failoverEnabled = true;
  waitingSt.antigravity.failoverQueue = ['a-dep', 'a-nodata'];
  waitingSt.antigravity.failoverThresholdPct = 5;
  const waitingHtml = html(waitingSt);

  assert.match(waitingHtml, /class="relay-rail is-paused" data-card-key="relay-rail"/, '0 ready chips must NOT style rail is-armed');
  assert.match(waitingHtml, /class="relay-status-pill is-waiting"[^>]*>WAITING</);
  assert.match(waitingHtml, /Waiting on queued backup quota to recover/);
  assert.match(waitingHtml, /data-card-key="relay-chip-a-dep"[\s\S]*?WAIT · 1h 30m/);
  assert.match(waitingHtml, /data-card-key="relay-chip-a-nodata"[\s\S]*?relay-chip-note is-check[^>]*>CHECK</);
  assert.match(cardSlice(waitingHtml, 'a-dep'), /btn-relay is-queued is-paused[^>]*>#1 · Wait</);
  assert.match(cardSlice(waitingHtml, 'a-gonly'), /btn-relay is-partial"[^>]*title="Ready for Gemini \(100%\), waiting on Claude \(0%, resets in 1h 30m\)\."/);
  assert.match(cardSlice(waitingHtml, 'a-unk'), /btn-relay is-disabled"[^>]*aria-disabled="true"[^>]*Refresh limits to confirm/);
  assert.doesNotMatch(cardSlice(waitingHtml, 'a-unk'), /class="plan-badge/, 'UNKNOWN plan card must NOT show a fake FREE badge');
  assert.doesNotMatch(cardSlice(waitingHtml, 'a-free-unv'), /data-action="TOGGLE_FAILOVER_PROFILE"/, 'tier-mismatched FREE + VERIFY NEEDED card under PRO Hero must stay hidden');
  assert.match(cardSlice(waitingHtml, 'a-pro-rev'), /btn-relay is-disabled"[^>]*aria-disabled="true"[^>]*Re-authenticate/);

  // Queue partial G-only standby -> rail flips to ARMED with G ONLY chip and #1 · G card button
  const partialSt = state('antigravity', [agyActive, agyPartialG, agyDepleted7dOnly, agyNoQuota], 'a-act', 'saved');
  partialSt.antigravity.failoverEnabled = true;
  partialSt.antigravity.failoverQueue = ['a-gonly'];
  const partialHtml = html(partialSt);
  assert.match(partialHtml, /class="relay-rail is-armed" data-card-key="relay-rail"/);
  assert.match(partialHtml, /relay-status-pill is-armed">ARMED</);
  assert.match(partialHtml, /data-card-key="relay-chip-a-gonly"[\s\S]*?G ONLY/);
  assert.match(cardSlice(partialHtml, 'a-gonly'), /btn-relay is-queued is-partial[^>]*>#1 · G</);
  assert.match(
    cardSlice(partialHtml, 'a-dep'),
    /btn-relay is-disabled"[^>]*aria-disabled="true"[^>]*title="Currently Gemini 0% \(1h 30m\), Claude 0% \(2d\) - available for Relay once quota recovers\."/
  );
  assert.match(
    cardSlice(partialHtml, 'a-nodata'),
    /btn-relay is-disabled"[^>]*aria-disabled="true"[^>]*title="Refresh limits to verify quota before adding to Relay Rail\."/
  );

  // 1b. Active-model-aware matching (zero Claude <-> Gemini swaps):
  //     - activeModelPool='gemini' + standby G 100% / C 0% -> clickable partial (G ONLY), rail ARMED
  //     - activeModelPool='claude' + SAME standby G 100% / C 0% -> unqueued greyed out; queued dims WAIT · C 1h 30m & rail WAITING
  const agyOnGemini = state('antigravity', [agyActive, agyPartialG], 'a-act', 'saved');
  agyOnGemini.antigravity.activeModelPool = 'gemini';
  const agyOnGeminiHtml = html(agyOnGemini);
  assert.match(
    cardSlice(agyOnGeminiHtml, 'a-gonly'),
    /btn-relay is-partial"[^>]*title="Ready for Gemini \(100%\)\. Claude is 0% \(resets in 1h 30m\) if you switch models later\."/
  );

  const agyOnClaudeUnqueued = state('antigravity', [agyActive, agyPartialG], 'a-act', 'saved');
  agyOnClaudeUnqueued.antigravity.activeModelPool = 'claude';
  const agyOnClaudeUnqueuedHtml = html(agyOnClaudeUnqueued);
  assert.match(
    cardSlice(agyOnClaudeUnqueuedHtml, 'a-gonly'),
    /btn-relay is-disabled"[^>]*aria-disabled="true"[^>]*title="Claude is 0% \(resets in 1h 30m\) - active model is Claude\. Gemini \(100%\) cannot back up a Claude run\."/
  );

  const agyOnClaudeQueued = state('antigravity', [agyActive, agyPartialG], 'a-act', 'saved');
  agyOnClaudeQueued.antigravity.activeModelPool = 'claude';
  agyOnClaudeQueued.antigravity.failoverEnabled = true;
  agyOnClaudeQueued.antigravity.failoverQueue = ['a-gonly'];
  const agyOnClaudeQueuedHtml = html(agyOnClaudeQueued);
  assert.match(agyOnClaudeQueuedHtml, /class="relay-rail is-paused" data-card-key="relay-rail"/);
  assert.match(agyOnClaudeQueuedHtml, /class="relay-status-pill is-waiting"[^>]*>WAITING</);
  assert.match(agyOnClaudeQueuedHtml, /data-card-key="relay-chip-a-gonly"[\s\S]*?WAIT · C 1h 30m/);
  assert.match(cardSlice(agyOnClaudeQueuedHtml, 'a-gonly'), /btn-relay is-queued is-paused[^>]*>#1 · Wait</);

  // 1c. Active FREE always enforces Gemini pool even if a stale 'claude' activeModelPool lingered
  const agyFreeAct = {
    ...profile('a-free-act', 'antigravity'),
    name: 'Active Free',
    planOverride: 'FREE',
    cachedQuota: { plan: 'FREE', gemini: '90%', claudeGpt: '--', argon: '--', updatedAt: now }
  };
  const agyProCOnly = {
    ...profile('a-pro-conly', 'antigravity'),
    name: 'Claude Only Pro',
    planOverride: 'PRO',
    cachedQuota: { plan: 'PRO', gemini: '0%', gemini7d: '0%', gemini7dReset: in90m, claudeGpt: '100%', claude7d: '100%', argon: '--', updatedAt: now }
  };
  const freeWithStaleClaude = state('antigravity', [agyFreeAct, agyProCOnly], 'a-free-act', 'saved');
  freeWithStaleClaude.antigravity.activeModelPool = 'claude';
  const freeWithStaleClaudeHtml = html(freeWithStaleClaude);
  assert.match(
    cardSlice(freeWithStaleClaudeHtml, 'a-pro-conly'),
    /btn-relay is-disabled"[^>]*aria-disabled="true"[^>]*active model is Gemini\. Claude \(100%\) cannot back up a Gemini run\./
  );

  // 2. Codex single-window 7d-only depleted standby, CLI CLAIMED disabled button, and UNKNOWN plan badge omission
  const cxAct = {
    ...profile('c-act', 'codex'),
    planOverride: 'PLUS',
    authMode: 'chatgpt',
    cachedQuota: { plan: 'PLUS', codex5h: '80%', codex7d: '90%', updatedAt: now }
  };
  const cxDep7d = {
    ...profile('c-dep7', 'codex'),
    name: 'Weekly Empty',
    planOverride: 'PRO',
    authMode: 'chatgpt',
    cachedQuota: { plan: 'PRO', codex5h: '--', codex7d: '0%', codex7dResetAtMs: now + 3 * 3600_000, codex7dWindowMins: 10080, updatedAt: now }
  };
  const cxCli = {
    ...profile('c-cli2', 'codex'),
    name: 'CLI Pro',
    planOverride: 'PRO',
    authMode: 'chatgpt',
    cachedQuota: { plan: 'PRO', codex5h: '90%', codex7d: '90%', updatedAt: now }
  };
  const cxUnk = {
    ...profile('c-unk', 'codex'),
    name: 'Unfetched Codex',
    planOverride: undefined,
    authMode: 'chatgpt',
    cachedQuota: undefined
  };
  const cxSt = state('codex', [cxAct, cxDep7d, cxCli, cxUnk], 'c-act', 'saved');
  cxSt.codex.claimedProfileIds = ['c-cli2'];
  cxSt.codex.failoverEnabled = true;
  cxSt.codex.failoverQueue = ['c-dep7'];
  const cxHtml = html(cxSt);
  assert.match(cxHtml, /class="relay-status-pill is-waiting"[^>]*>WAITING</);
  assert.match(cxHtml, /data-card-key="relay-chip-c-dep7"[\s\S]*?WAIT · 3h/);
  assert.match(cardSlice(cxHtml, 'c-cli2'), /btn-relay is-disabled"[^>]*aria-disabled="true"[^>]*Refresh Token Rotation/);
  assert.match(cardSlice(cxHtml, 'c-unk'), /btn-relay is-disabled"[^>]*aria-disabled="true"[^>]*Refresh limits to confirm/);
  assert.doesNotMatch(cardSlice(cxHtml, 'c-unk'), /class="plan-badge/, 'UNKNOWN Codex card must NOT show a fake PLUS badge');

  // Unqueued depleted Codex standby is strictly greyed out with reset tooltip
  const cxUnqueuedDepSt = state('codex', [cxAct, cxDep7d], 'c-act', 'saved');
  const cxUnqueuedDepHtml = html(cxUnqueuedDepSt);
  assert.match(
    cardSlice(cxUnqueuedDepHtml, 'c-dep7'),
    /btn-relay is-disabled"[^>]*aria-disabled="true"[^>]*title="Currently 0% \(resets in 3h\) - available for Relay once quota recovers\."/
  );

  // 3. CSS includes Relay disabled, partial, waiting status pill, and check chip rules
  const fs = nodeRequire('fs');
  const css = fs.readFileSync('media/cockpit.css', 'utf8');
  assert.match(css, /\.btn-relay\.is-disabled/);
  assert.match(css, /\.btn-relay\.is-partial/);
  assert.match(css, /\.relay-status-pill\.is-waiting/);
  assert.match(css, /\.relay-chip-note\.is-check/);

  // 4. Blast-radius catches: CHECK-only rail info copy & pickKnownPlan Hero preservation under transient UNKNOWN liveMetrics
  const checkOnlySt = state('antigravity', [agyActive, agyNoQuota], 'a-act', 'saved');
  checkOnlySt.antigravity.failoverEnabled = true;
  checkOnlySt.antigravity.failoverQueue = ['a-nodata'];
  const checkOnlyHtml = html(checkOnlySt);
  assert.match(checkOnlyHtml, /Waiting on queued backup quota to verify - refresh limits to confirm headroom before Autopilot cuts\./);

  const transientUnkHeroSt = state('antigravity', [agyActive], 'a-act', 'saved');
  transientUnkHeroSt.antigravity.liveMetrics = { plan: 'UNKNOWN', gemini: '80%', claudeGpt: '80%', argon: '--', updatedAt: now };
  const transientUnkHeroHtml = html(transientUnkHeroSt);
  assert.match(transientUnkHeroHtml, /<span class="plan-badge ">PRO<\/span>/, 'transient UNKNOWN liveMetrics must preserve saved PRO Hero badge');

  // 5. Paranoid Audit UI & CSS catches:
  //    5a) Queued unknown-quota card button renders "#2 · Check" (matching Rail CHECK & Hover #2 check)
  assert.match(cardSlice(waitingHtml, 'a-nodata'), /btn-relay is-queued is-paused[^>]*>#2 · Check</);
  //    5b) Empty 0-profile signed-out Cockpit hides Refresh All (keeping clean + Add Account footer)
  const emptySt = state('antigravity', [], null, 'none');
  const emptyHtml = html(emptySt);
  assert.doesNotMatch(emptyHtml, /data-action="REFRESH_ALL"/, '0-profile signed-out Cockpit must hide Refresh All');
  assert.match(emptyHtml, /data-action="ADD_ACCOUNT"/, '0-profile signed-out Cockpit must keep + Add Account CTA');
  //    5c) Unsaved Codex API Key Hero renders OpenAI API Key title without duplicating masked key
  const apiKeySt = state('codex', [], null, 'unsaved');
  apiKeySt.codex.liveSession = { email: 'sk-proj...9999', accountId: 'apikey:999', authMode: 'apikey', planTier: 'API_KEY', hasOAuthCreds: true, tokenExpiryDate: null, isExpired: false };
  const apiKeyHtml = html(apiKeySt);
  assert.match(apiKeyHtml, /<span class="hero-name">OpenAI API Key<\/span>/);
  //    5d) HC disabled relay opacity reset & light-theme amber rules exist
  assert.match(css, /body\.vscode-high-contrast \.btn-relay\.is-disabled[\s\S]*?opacity:\s*1/);
  assert.match(css, /body\.vscode-light \.btn-relay\.is-partial/);
});
