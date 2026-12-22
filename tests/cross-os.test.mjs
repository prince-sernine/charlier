import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as esbuild from 'esbuild';

const nodeRequire = createRequire(import.meta.url);

const builtCli = await esbuild.build({
  entryPoints: ['src/cli-isolation.ts'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  external: ['vscode'],
  write: false,
  logLevel: 'silent'
});
const cliMod = { exports: {} };
new Function('require', 'module', 'exports', '__dirname', builtCli.outputFiles[0].text)(
  (name) => (name === 'vscode' ? {} : nodeRequire(name)),
  cliMod,
  cliMod.exports,
  path.resolve('dist')
);

const {
  resolveCliBinary,
  prepareAntigravityCliHome
} = cliMod.exports;

test('resolveCliBinary discovers newest extension bundle, ~/.gemini/bin/agy, nvm descending semver, config override, and blocks directories / non-exec POSIX files', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'charlier-crossos-cli-'));
  try {
    // 1. Windows extension-bundled codex.exe (picks newest semver when multiple versions exist)
    const winHome = path.join(root, 'win-home');
    const oldWinExt = path.join(winHome, '.vscode', 'extensions', 'openai.chatgpt-26.0.1-win32-x64', 'bin', 'windows-x86_64');
    const newWinExt = path.join(winHome, '.vscode', 'extensions', 'openai.chatgpt-26.1111.21308-win32-x64', 'bin', 'windows-x86_64');
    const agyWinDir = path.join(winHome, '.gemini', 'bin');
    fs.mkdirSync(oldWinExt, { recursive: true });
    fs.mkdirSync(newWinExt, { recursive: true });
    fs.mkdirSync(agyWinDir, { recursive: true });
    fs.writeFileSync(path.join(oldWinExt, 'codex.exe'), 'old');
    const newWinCodex = path.join(newWinExt, 'codex.exe');
    fs.writeFileSync(newWinCodex, 'new');
    const winAgy = path.join(agyWinDir, 'agy.exe');
    fs.writeFileSync(winAgy, 'agy');

    const resWinCodex = resolveCliBinary('codex', {
      platform: 'win32',
      arch: 'x64',
      realHomeDir: winHome,
      env: { Path: 'C:\\Windows\\System32' }
    });
    assert.ok(resWinCodex);
    assert.equal(resWinCodex.executablePath, newWinCodex);
    assert.equal(resWinCodex.source, 'extension');
    assert.ok(resWinCodex.pathOverride.Path.startsWith(newWinExt + ';'), 'must preserve Path key casing on Windows');

    const resWinAgy = resolveCliBinary('agy', {
      platform: 'win32',
      arch: 'x64',
      realHomeDir: winHome,
      env: { PATH: '' }
    });
    assert.ok(resWinAgy);
    assert.equal(resWinAgy.executablePath, winAgy);
    assert.equal(resWinAgy.source, 'standard');

    // 2. macOS arm64 bundle + explicit config override
    const macHome = path.join(root, 'mac-home');
    const macExtDir = path.join(macHome, '.vscode', 'extensions', 'openai.chatgpt-26.5.0-darwin-arm64');
    const macBinDir = path.join(macExtDir, 'bin', 'aarch64-apple-darwin');
    const macCustomBin = path.join(root, 'custom-codex');
    fs.mkdirSync(macBinDir, { recursive: true });
    fs.writeFileSync(path.join(macBinDir, 'codex'), 'mac-bin', { mode: 0o755 });
    fs.writeFileSync(macCustomBin, 'custom', { mode: 0o755 });

    const resMacExt = resolveCliBinary('codex', {
      platform: 'darwin',
      arch: 'arm64',
      realHomeDir: macHome,
      env: { PATH: '/usr/bin:/bin' },
      extensionPaths: [macExtDir]
    });
    assert.ok(resMacExt);
    assert.equal(resMacExt.executablePath, path.join(macBinDir, 'codex'));
    assert.equal(resMacExt.source, 'extension');

    const resConfig = resolveCliBinary('codex', {
      platform: 'darwin',
      arch: 'arm64',
      realHomeDir: macHome,
      env: { PATH: '/usr/bin:/bin' },
      configuredExecutable: macCustomBin
    });
    assert.equal(resConfig?.executablePath, macCustomBin);
    assert.equal(resConfig?.source, 'config');

    // 3. Linux: ignores a directory named `codex` (& skips non-exec 0o644 on POSIX hosts); picks highest NVM version
    const linHome = path.join(root, 'lin-home');
    const dirCollision = path.join(root, 'lin-path-dir');
    const nonExecDir = path.join(root, 'lin-nonexec-dir');
    const nvm20 = path.join(linHome, '.nvm', 'versions', 'node', 'v20.18.0', 'bin');
    const nvm22 = path.join(linHome, '.nvm', 'versions', 'node', 'v22.12.0', 'bin');
    fs.mkdirSync(path.join(dirCollision, 'codex'), { recursive: true });
    fs.mkdirSync(nonExecDir, { recursive: true });
    fs.mkdirSync(nvm20, { recursive: true });
    fs.mkdirSync(nvm22, { recursive: true });
    if (process.platform !== 'win32') {
      fs.writeFileSync(path.join(nonExecDir, 'codex'), 'no-x', { mode: 0o644 });
    }
    fs.writeFileSync(path.join(nvm20, 'codex'), 'v20', { mode: 0o755 });
    const v22Codex = path.join(nvm22, 'codex');
    fs.writeFileSync(v22Codex, 'v22', { mode: 0o755 });

    const resLin = resolveCliBinary('codex', {
      platform: 'linux',
      arch: 'x64',
      realHomeDir: linHome,
      env: { PATH: `${dirCollision}:${nonExecDir}` }
    });
    assert.ok(resLin);
    assert.equal(resLin.executablePath, v22Codex);
    assert.equal(resLin.source, 'standard');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('prepareAntigravityCliHome refreshes stale copied dotfiles and replaces dangling symlinks atomically', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'charlier-dotfile-sync-'));
  try {
    const realHome = path.join(root, 'real-home');
    const realGemini = path.join(realHome, '.gemini');
    const charlierDir = path.join(realGemini, 'charlier');
    const profilesDir = path.join(charlierDir, 'profiles');
    const profDir = path.join(profilesDir, 'a1');
    fs.mkdirSync(profDir, { recursive: true });
    fs.writeFileSync(
      path.join(profDir, 'oauth_creds.json'),
      JSON.stringify({ access_token: 'tok', refresh_token: 'ref' })
    );
    const realProjects = path.join(realGemini, 'projects.json');
    fs.writeFileSync(realProjects, JSON.stringify({ projects: { one: 1 } }));

    const roots = { realHomeDir: realHome, realGeminiHomeDir: realGemini, charlierDir, profilesDir };
    const first = prepareAntigravityCliHome('a1', roots);
    const isoGemini = path.join(first.homeDir, '.gemini');
    const isoProjects = path.join(isoGemini, 'projects.json');
    assert.match(fs.readFileSync(isoProjects, 'utf8'), /"one"/);

    // Modify source projects.json with a newer mtime and different content -> next prepare must refresh copy
    const older = new Date(Date.now() - 10_000);
    try { fs.utimesSync(isoProjects, older, older); } catch {}
    fs.writeFileSync(realProjects, JSON.stringify({ projects: { one: 1, two: 2 } }));
    const nowPlus = new Date(Date.now() + 2000);
    fs.utimesSync(realProjects, nowPlus, nowPlus);

    prepareAntigravityCliHome('a1', roots);
    assert.match(fs.readFileSync(isoProjects, 'utf8'), /"two"/, 'stale copied dotfile should refresh when source mtime/size changes');

    // Replace target oauth_creds.json with a dangling symlink if supported -> writeFileAtomic must unlink safely without throwing
    const isoCreds = path.join(isoGemini, 'oauth_creds.json');
    try {
      fs.unlinkSync(isoCreds);
      fs.symlinkSync(path.join(root, 'nonexistent-target'), isoCreds);
    } catch {}
    prepareAntigravityCliHome('a1', roots);
    assert.ok(fs.existsSync(isoCreds));
    assert.equal(fs.lstatSync(isoCreds).isSymbolicLink(), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('UIController.handleSwitch cliOnly shows actionable error modal, skips createTerminal, and stays retryable when codex/agy CLI is missing', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'charlier-missing-cli-'));
  const fakeHome = path.join(root, 'empty-home');
  fs.mkdirSync(fakeHome, { recursive: true });
  const prevEnv = { ...process.env };
  const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === 'path') || 'PATH';
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  process.env.CODEX_HOME = path.join(fakeHome, '.codex');
  process.env.APPDATA = path.join(root, 'empty-appdata');
  process.env.LOCALAPPDATA = path.join(root, 'empty-localappdata');
  process.env[pathKey] = root;
  delete process.env.NVM_SYMLINK;

  const createdTerminals = [];
  const errorsShown = [];
  const vscode = {
    StatusBarAlignment: { Right: 2 },
    QuickPickItemKind: { Separator: -1, Default: 0 },
    ThemeIcon: class { constructor(id) { this.id = id; } },
    ThemeColor: class { constructor(id) { this.id = id; } },
    MarkdownString: class { value = ''; appendMarkdown(v) { this.value += v; } },
    Uri: { parse: (u) => u },
    env: { appName: 'Antigravity', openExternal: async () => true },
    extensions: { getExtension: () => undefined },
    commands: { executeCommand: async () => undefined },
    workspace: { getConfiguration: () => ({ get: (_k, fallback) => fallback }) },
    window: {
      terminals: createdTerminals,
      createStatusBarItem: () => ({
        text: '', color: undefined, backgroundColor: undefined,
        accessibilityInformation: undefined, tooltip: undefined,
        show() {}, hide() {}, dispose() {}
      }),
      createTerminal: (opts) => {
        const t = { opts, show() {}, sendText() {} };
        createdTerminals.push(t);
        return t;
      },
      showErrorMessage: async (msg, opts, ...actions) => {
        errorsShown.push({ msg, opts, actions });
        return undefined;
      },
      showWarningMessage: async () => undefined,
      showInformationMessage: async () => undefined,
      setStatusBarMessage: () => ({ dispose() {} })
    }
  };

  const builtUi = await esbuild.build({
    entryPoints: ['src/ui.ts'],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['vscode'],
    write: false,
    logLevel: 'silent'
  });
  const mod = { exports: {} };
  const osProxy = { ...os, homedir: () => fakeHome };
  new Function('require', 'module', 'exports', '__dirname', builtUi.outputFiles[0].text)(
    (name) => (name === 'vscode' ? vscode : name === 'os' ? osProxy : nodeRequire(name)),
    mod,
    mod.exports,
    path.resolve('dist')
  );

  // Only inspect missing-binary behavior when no global system binary exists outside mocked dirs
  const codexProbe = resolveCliBinary('codex', { realHomeDir: fakeHome, env: { [pathKey]: root } });
  const agyProbe = resolveCliBinary('agy', { realHomeDir: fakeHome, env: { [pathKey]: root } });

  const controller = new mod.exports.UIController(
    {
      getState: () => ({ selectedProvider: 'codex', activeProfileId: 'a1', activeCodexProfileId: 'c1' }),
      setActiveCodexProfileId: () => {},
      saveState: () => {},
      listProfiles: () => [{ id: 'a2', name: 'Agy CLI', email: 'a2@example.test', cachedQuota: { updatedAt: Date.now() } }],
      getLiveSessionInfoAsync: async () => ({ email: 'a1@example.test', hasOAuthCreds: true, isExpired: false }),
      autoSaveUnsavedActiveSessionAsync: async () => null
    },
    { getCachedSummary: () => null, refreshInactiveProfile: async () => null, invalidate: () => {}, buildAccountsHoverTooltip: () => '' },
    {
      listProfiles: () => [{ id: 'c2', name: 'Codex CLI', email: 'c2@example.test', cachedQuota: { updatedAt: Date.now() } }],
      getLiveSessionInfo: () => ({ email: 'c1@example.test', hasOAuthCreds: true }),
      findMatchingProfile: () => null,
      autoSaveUnsavedActiveSession: () => null
    },
    { getCachedMetric: () => null, invalidateCache: () => {}, refreshProfileQuota: async () => null, buildCodexHoverTooltip: () => '' }
  );
  controller.update = async () => {};

  try {
    if (!codexProbe) {
      await controller.handleSwitch('c2', 'codex', true);
      assert.equal(createdTerminals.length, 0, 'missing codex CLI must NOT spawn an empty broken terminal');
      assert.equal(controller.getClaimedProfileIds('codex').size, 0, 'missing codex CLI must NOT leave a phantom claim');
      assert.equal(errorsShown.length, 1);
      assert.equal(errorsShown[0].opts?.modal, true);
      assert.ok(errorsShown[0].actions.includes('Install Codex CLI'));
    }

    if (!agyProbe) {
      await controller.handleSwitch('a2', 'antigravity', true);
      assert.equal(createdTerminals.length, 0, 'missing agy CLI must NOT spawn an empty broken terminal');
      assert.equal(controller.getClaimedProfileIds('antigravity').size, 0);
      assert.ok(errorsShown.some((e) => e.actions.includes('Install agy CLI')));
    }

    // Now place valid executables inside root (on PATH) and retry -> must succeed immediately!
    for (const binName of process.platform === 'win32' ? ['codex.exe', 'agy.exe'] : ['codex', 'agy']) {
      fs.writeFileSync(path.join(root, binName), 'echo ok\n', { mode: 0o755 });
    }
    await controller.handleSwitch('c2', 'codex', true);
    await controller.handleSwitch('a2', 'antigravity', true);
    assert.equal(controller.getClaimedProfileIds('codex').has('c2'), true);
    assert.equal(controller.getClaimedProfileIds('antigravity').has('a2'), true);

    // Leading ~/ in chatgpt.cliExecutable must expand cleanly against home dir
    const binDir = path.join(fakeHome, 'custom-bin');
    fs.mkdirSync(binDir, { recursive: true });
    const binFile = path.join(binDir, process.platform === 'win32' ? 'codex.exe' : 'codex');
    fs.writeFileSync(binFile, 'echo ok\n', { mode: 0o755 });
    const tildeRes = resolveCliBinary('codex', {
      realHomeDir: fakeHome,
      configuredExecutable: `~/custom-bin/${path.basename(binFile)}`,
      env: { [pathKey]: '' }
    });
    assert.ok(tildeRes);
    assert.equal(tildeRes.source, 'config');
    assert.equal(tildeRes.executablePath, binFile);
  } finally {
    controller.dispose();
    for (const k of Object.keys(process.env)) {
      if (!(k in prevEnv)) delete process.env[k];
    }
    Object.assign(process.env, prevEnv);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cross-OS storage & manifest guards: Vault blocks traversal IDs, CredentialWatcher start is idempotent with error listeners, and package.json stays within Marketplace limits', async () => {
  const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
  assert.ok(Array.isArray(pkg.categories) && pkg.categories.includes('AI'), 'Marketplace categories must include AI');
  assert.ok(Array.isArray(pkg.keywords) && pkg.keywords.length <= 10, 'VS Code Marketplace enforces max 10 keywords');
  assert.equal(pkg.contributes?.configuration?.properties?.['charlier.autoRefreshInterval']?.default, 60);

  const builtVault = await esbuild.build({
    entryPoints: ['src/vault.ts'],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['vscode'],
    write: false,
    logLevel: 'silent'
  });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'charlier-vault-safe-'));
  const osProxy = { ...os, homedir: () => root };
  const vMod = { exports: {} };
  new Function('require', 'module', 'exports', '__dirname', builtVault.outputFiles[0].text)(
    (name) => (name === 'vscode' ? {} : name === 'os' ? osProxy : nodeRequire(name)),
    vMod,
    vMod.exports,
    path.resolve('dist')
  );
  try {
    const vault = new vMod.exports.Vault({
      read: () => null,
      readAsync: async () => null,
      writeAsync: async (s) => { lastKeyringWritten = s; return true; },
      deleteAsync: async () => true
    });
    let lastKeyringWritten = null;
    assert.equal(vault.getProfile('../evil'), null);
    assert.throws(() => vault.deleteProfile('../evil'));

    // Verify stale disk Argon/incl. sanitization + oauth_creds -> keyring_credential synthesis on switch
    const profDir = path.join(root, '.gemini', 'charlier', 'profiles', 'pro-legacy');
    fs.mkdirSync(profDir, { recursive: true });
    fs.writeFileSync(
      path.join(profDir, 'metadata.json'),
      JSON.stringify({
        id: 'pro-legacy',
        name: 'Legacy Pro',
        email: 'sernine@charlier.dev',
        createdAt: 1,
        updatedAt: 2,
        cachedQuota: { plan: 'PRO', gemini: '88%', claudeGpt: '76%', argon: '100%', carbon: 'incl.', updatedAt: 2 }
      })
    );
    fs.writeFileSync(
      path.join(profDir, 'oauth_creds.json'),
      JSON.stringify({
        access_token: 'ya29.test',
        refresh_token: '1//test-rt',
        expiry_date: Date.now() + 3600_000
      })
    );
    const loaded = vault.getProfile('pro-legacy');
    assert.equal(loaded.cachedQuota.argon, '--', 'Vault.getProfile must sanitize retired legacy argon % on disk');
    assert.equal(loaded.cachedQuota.carbon, undefined, 'Vault.getProfile must strip legacy incl. carbon');

    await vault.switchProfile('pro-legacy');
    assert.ok(lastKeyringWritten, 'switchProfile must synthesize StoredToken keyring payload from oauth_creds.json when keyring_credential.json was absent');
    const parsedKr = JSON.parse(lastKeyringWritten);
    assert.equal(parsedKr.token.refresh_token, '1//test-rt');
    assert.equal(parsedKr.id_token_email, 'sernine@charlier.dev');

    // Regression guard: fresher oauth_creds.json WITHOUT refresh_token must preserve
    // refresh_token and metadata already saved in keyring_credential.json
    fs.writeFileSync(
      path.join(profDir, 'keyring_credential.json'),
      JSON.stringify({
        token: {
          access_token: 'ya29.older',
          refresh_token: '1//preserved-rt',
          token_type: 'Bearer',
          expiry: new Date(Date.now() + 100_000).toISOString()
        },
        auth_method: 'consumer',
        project_id: 'proj-keep',
        id_token_email: 'sernine@charlier.dev'
      })
    );
    fs.writeFileSync(
      path.join(profDir, 'oauth_creds.json'),
      JSON.stringify({
        access_token: 'ya29.newer-no-rt',
        expiry_date: Date.now() + 7200_000
      })
    );
    lastKeyringWritten = null;
    await vault.switchProfile('pro-legacy');
    const mergedKr = JSON.parse(lastKeyringWritten);
    assert.equal(mergedKr.token.access_token, 'ya29.newer-no-rt');
    assert.equal(
      mergedKr.token.refresh_token,
      '1//preserved-rt',
      'fresher oauth_creds.json without refresh_token must NOT wipe keyring refresh_token'
    );
    assert.equal(mergedKr.project_id, 'proj-keep', 'existing StoredToken metadata must be preserved');

    // Regression guard: corrupt JSON in keyring_credential.json must NOT be written raw to OS keyring;
    // Vault.switchProfile must fall back to synthesizing clean StoredToken JSON from oauth_creds.json
    fs.writeFileSync(path.join(profDir, 'keyring_credential.json'), '{corrupt-not-json');
    fs.writeFileSync(
      path.join(profDir, 'oauth_creds.json'),
      JSON.stringify({
        access_token: 'ya29.recovered',
        refresh_token: '1//recovered-rt'
      })
    );
    lastKeyringWritten = null;
    await vault.switchProfile('pro-legacy');
    const recoveredKr = JSON.parse(lastKeyringWritten);
    assert.equal(recoveredKr.token.access_token, 'ya29.recovered');
    assert.equal(recoveredKr.token.refresh_token, '1//recovered-rt');

    // Cross-OS fileTokenStorage fallback parity (headless Linux / SSH / WSL / marker / keyring fail)
    const { shouldWriteAntigravityFileTokenStore } = vMod.exports;
    const geminiDir = path.join(root, '.gemini');
    assert.equal(typeof shouldWriteAntigravityFileTokenStore, 'function');
    assert.equal(
      shouldWriteAntigravityFileTokenStore(geminiDir, true, {}, 'win32'),
      false,
      'normal Windows desktop with working keyring should not create stray standalone file'
    );
    assert.equal(
      shouldWriteAntigravityFileTokenStore(geminiDir, false, {}, 'win32'),
      true,
      'failed keyring write must mirror StoredToken to jetski-standalone-oauth-token'
    );
    assert.equal(
      shouldWriteAntigravityFileTokenStore(
        geminiDir,
        true,
        { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true' },
        'darwin'
      ),
      true
    );
    assert.equal(
      shouldWriteAntigravityFileTokenStore(geminiDir, true, {}, 'linux'),
      true,
      'Linux without DBUS_SESSION_BUS_ADDRESS must write fileTokenStorage'
    );
    assert.equal(
      shouldWriteAntigravityFileTokenStore(
        geminiDir,
        true,
        { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus', SSH_CONNECTION: '1 2 3 4' },
        'linux'
      ),
      true,
      'Linux over SSH must write fileTokenStorage matching agy sshDetector'
    );
    assert.equal(
      shouldWriteAntigravityFileTokenStore(
        geminiDir,
        true,
        { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus', WSL_DISTRO_NAME: 'Ubuntu' },
        'linux'
      ),
      true,
      'WSL must write fileTokenStorage matching agy wslDetector'
    );
    assert.equal(
      shouldWriteAntigravityFileTokenStore(
        geminiDir,
        true,
        { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' },
        'linux',
        false
      ),
      false,
      'normal Linux desktop with D-Bus session and working keyring stays keyring-only unless marker exists'
    );
    assert.equal(
      shouldWriteAntigravityFileTokenStore(
        geminiDir,
        true,
        { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' },
        'linux',
        true
      ),
      true,
      'Linux Docker container (/.dockerenv) must write fileTokenStorage'
    );
    fs.writeFileSync(path.join(geminiDir, 'antigravity-keyring-unavailable'), '1');
    assert.equal(
      shouldWriteAntigravityFileTokenStore(
        geminiDir,
        true,
        { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' },
        'linux',
        false
      ),
      true,
      'presence of *-keyring-unavailable marker must write fileTokenStorage'
    );

    // Read-side jetski-standalone-oauth-token symmetry (save/live/sync when keyring is empty)
    const standalonePath = path.join(geminiDir, 'jetski-standalone-oauth-token');
    try { fs.unlinkSync(path.join(geminiDir, 'oauth_creds.json')); } catch {}
    try { fs.unlinkSync(path.join(geminiDir, 'google_accounts.json')); } catch {}
    fs.writeFileSync(
      standalonePath,
      JSON.stringify({
        token: {
          access_token: 'ya29.standalone-live',
          refresh_token: '1//standalone-rt',
          token_type: 'Bearer',
          expiry: new Date(Date.now() + 3600_000).toISOString()
        },
        auth_method: 'consumer',
        id_token_email: 'standalone@charlier.dev'
      })
    );
    vault.invalidateLiveSessionCache();
    const standaloneLive = await vault.getLiveSessionInfoAsync(true);
    assert.equal(standaloneLive.email, 'standalone@charlier.dev', 'Vault must read email from jetski-standalone-oauth-token when keyring is empty');
    assert.equal(standaloneLive.hasOAuthCreds, true);
    const savedStandalone = await vault.saveCurrentAsProfileAsync('Standalone User');
    assert.equal(savedStandalone.email, 'standalone@charlier.dev');
    assert.equal(
      vault.getProfileRefreshToken(savedStandalone.id),
      '1//standalone-rt',
      'saveCurrentAsProfileAsync must persist refresh token from jetski-standalone-oauth-token'
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Cross-OS atomic failover lockfile (wx contention, 15s stale & dead-PID recovery, mid-write guard), cooldown stamp, and Vault failoverRail deep-merge/prune', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'charlier-failover-lock-'));
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const builtVault = await esbuild.build({
    entryPoints: ['src/vault.ts'],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['vscode'],
    write: false,
    logLevel: 'silent'
  });
  const mod = { exports: {} };
  const osProxy = { ...os, homedir: () => home };
  new Function('require', 'module', 'exports', '__dirname', builtVault.outputFiles[0].text)(
    (name) => (name === 'vscode' ? {} : name === 'os' ? osProxy : nodeRequire(name)),
    mod,
    mod.exports,
    path.resolve('dist')
  );
  const {
    Vault,
    acquireFailoverLock,
    releaseFailoverLock,
    recordFailoverStamp,
    readRecentFailoverStamp,
    getFailoverLockPath
  } = mod.exports;

  try {
    const now = Date.now();
    // 1. Atomic acquire blocks sibling window until winner releases with matching token
    const lock1 = acquireFailoverLock('codex', { windowId: 'win-a', fromProfileId: 'c1' }, now);
    assert.ok(lock1 && lock1.token);
    const lock2 = acquireFailoverLock('codex', { windowId: 'win-b', fromProfileId: 'c1' }, now + 50);
    assert.equal(lock2, null, 'second concurrent acquire must fail atomically with EEXIST');

    // Wrong token must NEVER release winner's lock
    releaseFailoverLock('codex', 'wrong-token');
    assert.equal(
      acquireFailoverLock('codex', { windowId: 'win-b', fromProfileId: 'c1' }, now + 100),
      null
    );

    releaseFailoverLock('codex', lock1.token);
    const lock3 = acquireFailoverLock('codex', { windowId: 'win-b', fromProfileId: 'c1' }, now + 120);
    assert.ok(lock3 && lock3.windowId === 'win-b');
    releaseFailoverLock('codex', lock3.token);

    // 2. Stale (>15s) lock recovers automatically
    const staleLockPath = getFailoverLockPath('antigravity');
    fs.writeFileSync(
      staleLockPath,
      JSON.stringify({ token: 'old', pid: process.pid, windowId: 'win-old', acquiredAt: now - 20_000 })
    );
    const recoveredStale = acquireFailoverLock('antigravity', { windowId: 'win-c', fromProfileId: 'a1' }, now);
    assert.ok(recoveredStale && recoveredStale.windowId === 'win-c', 'stale >15s lock must recover');
    releaseFailoverLock('antigravity', recoveredStale.token);

    // 3. Dead foreign PID lock recovers even if timestamp is fresh
    fs.writeFileSync(
      staleLockPath,
      JSON.stringify({ token: 'dead', pid: 99999999, windowId: 'win-crashed', acquiredAt: now - 100 })
    );
    const recoveredDead = acquireFailoverLock('antigravity', { windowId: 'win-d', fromProfileId: 'a1' }, now);
    assert.ok(recoveredDead && recoveredDead.windowId === 'win-d', 'dead-PID lock must recover cleanly');
    releaseFailoverLock('antigravity', recoveredDead.token);

    // 4. Freshly created empty/mid-write lock (<2s mtime) must NOT be unlinked prematurely
    fs.writeFileSync(staleLockPath, '');
    const blockedMidWrite = acquireFailoverLock('antigravity', { windowId: 'win-e', fromProfileId: 'a1' }, Date.now());
    assert.equal(blockedMidWrite, null, 'fresh empty lockfile mid-write must not be stolen');
    fs.unlinkSync(staleLockPath);

    // 5. Cross-window failover stamp persists atomically
    recordFailoverStamp('codex', {
      windowId: 'win-a',
      pid: process.pid,
      fromProfileId: 'c1',
      toProfileId: 'c2',
      reason: '5h Window hit 4%',
      completedAt: now
    });
    const stamp = readRecentFailoverStamp('codex');
    assert.equal(stamp?.toProfileId, 'c2');
    assert.equal(stamp?.reason, '5h Window hit 4%');

    // 6. Vault failoverRail deep-merges providers independently and deleteProfile prunes rail
    const vault = new Vault({ read: () => null, write: () => true, delete: () => true });
    vault.setFailoverRail('antigravity', { enabled: true, queue: ['p2', 'p3', 'p2'] });
    vault.setFailoverRail('codex', { enabled: true, queue: ['c2'] });
    assert.deepEqual(vault.getFailoverRail('antigravity'), { enabled: true, queue: ['p2', 'p3'] });
    assert.deepEqual(vault.getFailoverRail('codex'), { enabled: true, queue: ['c2'] });

    // Deleting p2 prunes only p2 from antigravity rail while leaving p3 and codex untouched
    vault.deleteProfile('p2');
    assert.deepEqual(vault.getFailoverRail('antigravity'), { enabled: true, queue: ['p3'] });
    assert.deepEqual(vault.getFailoverRail('codex'), { enabled: true, queue: ['c2'] });

    // Deleting / pruning the final profile from a rail disarms enabled -> false cleanly
    vault.deleteProfile('p3');
    assert.deepEqual(vault.getFailoverRail('antigravity'), { enabled: false, queue: [] });
    vault.pruneProfileFromFailoverRail('codex', 'c2');
    assert.deepEqual(vault.getFailoverRail('codex'), { enabled: false, queue: [] });

    // 7. AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 (Go strconv.ParseBool parity) + duplicate-profile rail cleanup
    assert.equal(
      mod.exports.shouldWriteAntigravityFileTokenStore(home, true, { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' }, 'win32', false),
      true,
      'AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 must enable fileTokenStorage mirror'
    );
    const dupA = path.join(home, '.gemini', 'charlier', 'profiles', 'dup-a');
    const dupB = path.join(home, '.gemini', 'charlier', 'profiles', 'dup-b');
    fs.mkdirSync(dupA, { recursive: true });
    fs.mkdirSync(dupB, { recursive: true });
    fs.writeFileSync(path.join(dupA, 'metadata.json'), JSON.stringify({ id: 'dup-a', name: 'A', email: 'dup@charlier.dev', createdAt: 1, updatedAt: 200 }));
    fs.writeFileSync(path.join(dupB, 'metadata.json'), JSON.stringify({ id: 'dup-b', name: 'B', email: 'dup@charlier.dev', createdAt: 1, updatedAt: 100 }));
    fs.writeFileSync(path.join(dupA, 'oauth_creds.json'), JSON.stringify({ access_token: 'a', refresh_token: 'rt-a' }));
    vault.setFailoverRail('antigravity', { enabled: true, queue: ['dup-b', 'p3'] });
    vault.saveState({ activeProfileId: 'dup-b' });
    const deduped = vault.listProfiles();
    assert.equal(deduped.filter((p) => p.email === 'dup@charlier.dev').length, 1);
    assert.deepEqual(vault.getFailoverRail('antigravity').queue, ['dup-a', 'p3'], 'duplicate pruning must remap pruned IDs in failoverRail.queue');
    assert.equal(vault.getState().activeProfileId, 'dup-a', 'duplicate pruning must remap activeProfileId to surviving entry');

    // 8. Generic provider drain lease works for both antigravity and codex
    mod.exports.writeDrainLease('antigravity', {
      windowId: 'win-agy-1',
      pid: process.pid,
      fromProfileId: 'dup-a',
      toProfileId: 'p3',
      leasedAt: now
    });
    const foreignAgy = mod.exports.readForeignDrainLease('antigravity', 'win-agy-2', 'dup-a', now);
    assert.equal(foreignAgy?.toProfileId, 'p3');
    mod.exports.clearDrainLease('antigravity', 'win-agy-1');
    assert.equal(mod.exports.readForeignDrainLease('antigravity', 'win-agy-2', 'dup-a', now), null);

    // 9. Cross-OS atomic Antigravity coordinated cut signal round-trip, window isolation, dedupe, expiry, and selective clear
    mod.exports.writeAntigravityCutSignal({
      id: 'sig-cut-1',
      originWindowId: 'win-agy-1',
      originPid: process.pid,
      fromEmail: 'a@charlier.dev',
      targetEmail: 'B@CHARLIER.DEV',
      targetProfileName: 'Hortense',
      triggerKind: 'cut_now',
      isAutoFailover: false,
      committed: true,
      createdAt: now
    });
    assert.equal(
      mod.exports.readForeignAntigravityCutSignal('win-agy-1', 'b@charlier.dev', null, now),
      null,
      'origin window must never read its own coordinated cut signal'
    );
    const foreignCut = mod.exports.readForeignAntigravityCutSignal('win-agy-2', 'b@charlier.dev', null, now);
    assert.equal(foreignCut?.id, 'sig-cut-1');
    assert.equal(foreignCut?.targetEmail, 'b@charlier.dev');
    assert.equal(foreignCut?.committed, true);
    assert.equal(
      mod.exports.readForeignAntigravityCutSignal('win-agy-2', 'b@charlier.dev', 'sig-cut-1', now),
      null,
      'lastConsumedId must prevent sibling window from processing the same cut signal twice'
    );
    assert.equal(
      mod.exports.readForeignAntigravityCutSignal('win-agy-2', 'other@charlier.dev', null, now),
      null,
      'mismatched targetEmail must ignore stale/different cut signal'
    );
    mod.exports.clearAntigravityCutSignal('wrong-id');
    assert.ok(
      mod.exports.readForeignAntigravityCutSignal('win-agy-2', 'b@charlier.dev', null, now),
      'clearAntigravityCutSignal with non-matching id must preserve newer signal'
    );
    assert.equal(
      mod.exports.readForeignAntigravityCutSignal('win-agy-2', 'b@charlier.dev', null, now + 20_000),
      null,
      'expired cut signal (>15s) must auto-unlink and return null'
    );
    assert.equal(fs.existsSync(mod.exports.getAntigravityCutSignalPath()), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Cross-OS Antigravity extension binary discovery, Vault monotonic cachedQuota, and newer oauth_creds keyring synthesis', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'charlier-crossos-extra-'));
  try {
    // 1. resolveCliBinary('agy') discovers google.google-antigravity-* extension bundle
    const extDir = path.join(root, '.vscode', 'extensions', 'google.google-antigravity-1.14.0', 'bin');
    fs.mkdirSync(extDir, { recursive: true });
    const agyName = process.platform === 'win32' ? 'agy.exe' : 'agy';
    const agyBin = path.join(extDir, agyName);
    fs.writeFileSync(agyBin, 'stub', { mode: 0o755 });
    const resolved = resolveCliBinary('agy', {
      env: { PATH: '' },
      realHomeDir: root
    });
    assert.equal(resolved?.executablePath, agyBin, 'resolveCliBinary(agy) must find google.google-antigravity-* bundled binary');
    assert.equal(resolved?.source, 'extension');

    // 2. Vault.updateProfileCachedQuota never overwrites a fresher disk snapshot with an older updatedAt
    // AND syncActiveCredentialsToProfileAsync synthesizes fresh keyring_credential.json when oauth_creds.json is newer than OS keyring
    const geminiDir = path.join(root, '.gemini');
    const profDir = path.join(geminiDir, 'charlier', 'profiles', 'pro-sync');
    fs.mkdirSync(profDir, { recursive: true });
    fs.writeFileSync(path.join(geminiDir, 'google_accounts.json'), JSON.stringify({ active: 'sernine@charlier.dev' }));
    fs.writeFileSync(
      path.join(geminiDir, 'oauth_creds.json'),
      JSON.stringify({
        access_token: 'ya29.disk-newer',
        refresh_token: '1//disk-newer-rt',
        expiry_date: Date.now() + 7200_000
      })
    );
    fs.writeFileSync(
      path.join(profDir, 'metadata.json'),
      JSON.stringify({
        id: 'pro-sync',
        name: 'Pro Sync',
        email: 'sernine@charlier.dev',
        createdAt: 1,
        updatedAt: 2,
        cachedQuota: { plan: 'PRO', gemini: '15%', claudeGpt: '30%', argon: '--', updatedAt: 2000 }
      })
    );
    const staleKeyringSecret = JSON.stringify({
      token: {
        access_token: 'ya29.kr-older',
        refresh_token: '1//kr-older-rt',
        token_type: 'Bearer',
        expiry: new Date(Date.now() + 60_000).toISOString()
      },
      auth_method: 'consumer',
      id_token_email: 'sernine@charlier.dev'
    });
    const builtVault = await esbuild.build({
      entryPoints: ['src/vault.ts'],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      external: ['vscode'],
      write: false,
      logLevel: 'silent'
    });
    const osProxy = { ...os, homedir: () => root };
    const vMod = { exports: {} };
    new Function('require', 'module', 'exports', '__dirname', builtVault.outputFiles[0].text)(
      (name) => (name === 'vscode' ? {} : name === 'os' ? osProxy : nodeRequire(name)),
      vMod,
      vMod.exports,
      path.resolve('dist')
    );
    const vault = new vMod.exports.Vault({
      read: () => staleKeyringSecret,
      readAsync: async () => staleKeyringSecret,
      writeAsync: async () => true,
      deleteAsync: async () => true
    });

    vault.updateProfileCachedQuota('pro-sync', {
      plan: 'PRO',
      gemini: '90%',
      claudeGpt: '90%',
      argon: '--',
      updatedAt: 1500
    });
    assert.equal(vault.getProfile('pro-sync')?.cachedQuota?.gemini, '15%', 'older updatedAt must not overwrite fresher cachedQuota');
    vault.updateProfileCachedQuota('pro-sync', {
      plan: 'PRO',
      gemini: '10%',
      claudeGpt: '25%',
      argon: '--',
      updatedAt: 2500
    });
    assert.equal(vault.getProfile('pro-sync')?.cachedQuota?.gemini, '10%', 'newer updatedAt must update cachedQuota');

    await vault.syncActiveCredentialsToProfileAsync('pro-sync');
    const syncedKr = JSON.parse(fs.readFileSync(path.join(profDir, 'keyring_credential.json'), 'utf8'));
    assert.equal(
      syncedKr.token.access_token,
      'ya29.disk-newer',
      'syncActiveCredentialsToProfileAsync must synthesize fresh keyring_credential.json when oauth_creds.json is newer than OS keyring'
    );
    assert.equal(syncedKr.token.refresh_token, '1//disk-newer-rt');

    // 3. Vault.switchProfile must commit OS Keyring BEFORE flipping disk oauth_creds.json,
    //    google_accounts.json, and state.json so macOS/Linux sibling watchers never see Account B
    //    on disk while OS Keyring still holds Account A.
    const profB = path.join(geminiDir, 'charlier', 'profiles', 'pro-b');
    fs.mkdirSync(profB, { recursive: true });
    fs.writeFileSync(
      path.join(profB, 'metadata.json'),
      JSON.stringify({ id: 'pro-b', name: 'Renine', email: 'renine@charlier.dev', createdAt: 1, updatedAt: 2 })
    );
    fs.writeFileSync(
      path.join(profB, 'oauth_creds.json'),
      JSON.stringify({ access_token: 'ya29.b', refresh_token: '1//b-rt', expiry_date: Date.now() + 3600_000 })
    );
    fs.writeFileSync(
      path.join(profB, 'google_accounts.json'),
      JSON.stringify({ active: 'renine@charlier.dev', old: [] })
    );
    let activeAccountsDuringKeyringWrite = null;
    let activeOAuthDuringKeyringWrite = null;
    const orderingVault = new vMod.exports.Vault({
      read: () => staleKeyringSecret,
      readAsync: async () => staleKeyringSecret,
      writeAsync: async () => {
        activeAccountsDuringKeyringWrite = JSON.parse(
          fs.readFileSync(path.join(geminiDir, 'google_accounts.json'), 'utf8')
        ).active;
        activeOAuthDuringKeyringWrite = JSON.parse(
          fs.readFileSync(path.join(geminiDir, 'oauth_creds.json'), 'utf8')
        ).access_token;
        return true;
      },
      deleteAsync: async () => true
    });
    await orderingVault.switchProfile('pro-b');
    assert.equal(
      activeAccountsDuringKeyringWrite,
      'sernine@charlier.dev',
      'google_accounts.json must still hold outgoing Account A while keyring.writeAsync is in flight'
    );
    assert.equal(
      activeOAuthDuringKeyringWrite,
      'ya29.disk-newer',
      'oauth_creds.json must still hold outgoing Account A while keyring.writeAsync is in flight'
    );
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(geminiDir, 'google_accounts.json'), 'utf8')).active,
      'renine@charlier.dev',
      'google_accounts.json must flip to Account B right after keyring.writeAsync finishes'
    );
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(geminiDir, 'oauth_creds.json'), 'utf8')).access_token,
      'ya29.b'
    );
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
});

test('QuotaService.fetchLiveSummariesForDaemon falls back to IPv6 ::1 when 127.0.0.1 refuses', async () => {
  const httpMod = nodeRequire('http');
  const builtQuota = await esbuild.build({
    entryPoints: ['src/quota.ts'],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['vscode'],
    write: false,
    logLevel: 'silent'
  });
  const qMod = { exports: {} };
  const vscodeMock = {
    commands: { executeCommand: async () => {} },
    workspace: { getConfiguration: () => ({ get: (_k, d) => d }), workspaceFolders: [] },
    MarkdownString: class { value = ''; appendMarkdown(v) { this.value += v; } }
  };
  new Function('require', 'module', 'exports', '__dirname', builtQuota.outputFiles[0].text)(
    (name) => (name === 'vscode' ? vscodeMock : nodeRequire(name)),
    qMod,
    qMod.exports,
    path.resolve('dist')
  );

  const payload = Buffer.from(
    JSON.stringify({ updates: { 'cid-ipv6': { summary: { notFullyIdle: true, hasRunningSubagents: true } } } }),
    'utf8'
  );
  const frame = Buffer.alloc(5 + payload.length);
  frame[0] = 0;
  frame.writeUInt32BE(payload.length, 1);
  payload.copy(frame, 5);

  const srv = httpMod.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/connect+json' });
    res.write(frame);
  });

  let port = 0;
  try {
    await new Promise((resolve, reject) => {
      srv.once('error', reject);
      srv.listen({ host: '::1', port: 0, ipv6Only: true }, () => {
        port = srv.address().port;
        resolve();
      });
    });
  } catch {
    // Host has IPv6 loopback disabled; skip gracefully
    try { srv.close(); } catch {}
    return;
  }

  try {
    const qs = new qMod.exports.QuotaService();
    const updates = await qs.fetchLiveSummariesForDaemon({ httpPort: port, csrfToken: 'tok-v6' }, 1000);
    assert.equal(updates?.['cid-ipv6']?.summary?.notFullyIdle, true);
    assert.equal(updates?.['cid-ipv6']?.summary?.hasRunningSubagents, true);
  } finally {
    await new Promise((resolve) => srv.close(() => resolve()));
  }
});

test('QuotaService.fetchLiveStateForDaemon parses Connect+JSON gzip frame over IPv6 ::1 fallback', async () => {
  const httpMod = nodeRequire('http');
  const zlibMod = nodeRequire('zlib');
  const builtQuota = await esbuild.build({
    entryPoints: ['src/quota.ts'],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['vscode'],
    write: false,
    logLevel: 'silent'
  });
  const qMod = { exports: {} };
  const vscodeMock = {
    commands: { executeCommand: async () => {} },
    workspace: { getConfiguration: () => ({ get: (_k, d) => d }), workspaceFolders: [] },
    MarkdownString: class { value = ''; appendMarkdown(v) { this.value += v; } }
  };
  new Function('require', 'module', 'exports', '__dirname', builtQuota.outputFiles[0].text)(
    (name) => (name === 'vscode' ? vscodeMock : nodeRequire(name)),
    qMod,
    qMod.exports,
    path.resolve('dist')
  );

  const gzipped = zlibMod.gzipSync(
    Buffer.from(
      JSON.stringify({ appState: { lastSelectedAgentModel: 'MODEL_PLACEHOLDER_M535' } }),
      'utf8'
    )
  );
  const frame = Buffer.alloc(5 + gzipped.length);
  frame[0] = 0x01; // Connect+JSON compressed data frame
  frame.writeUInt32BE(gzipped.length, 1);
  gzipped.copy(frame, 5);

  let seenPath = '';
  const srv = httpMod.createServer((req, res) => {
    seenPath = req.url || '';
    res.writeHead(200, { 'Content-Type': 'application/connect+json' });
    res.write(frame);
  });

  let port = 0;
  try {
    await new Promise((resolve, reject) => {
      srv.once('error', reject);
      srv.listen({ host: '::1', port: 0, ipv6Only: true }, () => {
        port = srv.address().port;
        resolve();
      });
    });
  } catch {
    try { srv.close(); } catch {}
    return;
  }

  try {
    const qs = new qMod.exports.QuotaService();
    const state = await qs.fetchLiveStateForDaemon({ httpPort: port, csrfToken: 'tok-state-v6' }, 1000);
    assert.equal(seenPath, '/exa.language_server_pb.LanguageServerService/JetboxSubscribeToState');
    assert.equal(state?.appState?.lastSelectedAgentModel, 'MODEL_PLACEHOLDER_M535');
  } finally {
    await new Promise((resolve) => srv.close(() => resolve()));
  }
});

test('QuotaService persistent JetboxSubscribeToState stream pushes instant dropdown flips, locks mid-turn running chat model via GetCascadeTrajectoryGeneratorMetadata, handles parallel Gemini+Claude tabs, and stops cleanly on legacy 404', async () => {
  const httpMod = nodeRequire('http');
  const builtQuota = await esbuild.build({
    entryPoints: ['src/quota.ts'],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['vscode'],
    write: false,
    logLevel: 'silent'
  });
  const qMod = { exports: {} };
  const vscodeMock = {
    commands: { executeCommand: async () => {} },
    workspace: { getConfiguration: () => ({ get: (_k, d) => d }), workspaceFolders: [] },
    MarkdownString: class { value = ''; appendMarkdown(v) { this.value += v; } }
  };
  new Function('require', 'module', 'exports', '__dirname', builtQuota.outputFiles[0].text)(
    (name) => (name === 'vscode' ? vscodeMock : nodeRequire(name)),
    qMod,
    qMod.exports,
    path.resolve('dist')
  );

  const encodeConnectFrame = (obj) => {
    const payload = Buffer.from(JSON.stringify(obj), 'utf8');
    const frame = Buffer.alloc(5 + payload.length);
    frame[0] = 0x00;
    frame.writeUInt32BE(payload.length, 1);
    payload.copy(frame, 5);
    return frame;
  };

  let activeStreamRes = null;
  let runningTrajs = {};
  const gmByCascade = {
    'cid-gem': [
      { stepIndices: [1, 2], chatModel: { model: 'MODEL_PLACEHOLDER_M402' } }, // Turn 1 (Claude, older)
      { stepIndices: [11, 12], chatModel: { model: 'MODEL_PLACEHOLDER_M535' } } // Turn 2 (Gemini, > lastUserInputStepIndex=10)
    ],
    'cid-cla': [
      { stepIndices: [6], chatModel: { model: 'MODEL_PLACEHOLDER_M402' } }
    ],
    'cid-carb': [
      { stepIndices: [3], chatModel: { model: 'MODEL_PLACEHOLDER_CARB' } }
    ]
  };
  let legacy404Mode = false;
  let streamRequests = 0;
  let gmRequestCountByCascade = {};
  let delayNextTrajMs = 0;

  const srv = httpMod.createServer((req, res) => {
    const url = req.url || '';
    if (url.endsWith('/JetboxSubscribeToState')) {
      streamRequests++;
      if (legacy404Mode) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/connect+json' });
      activeStreamRes = res;
      res.write(encodeConnectFrame({ appState: { lastSelectedAgentModel: 'MODEL_PLACEHOLDER_M535' } }));
      return;
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBuf = Buffer.concat(chunks);
      // queryDaemonRpcWithMeta wraps request JSON in a 5-byte gRPC-Web envelope
      const jsonText =
        rawBuf.length >= 5 && rawBuf[0] === 0x00 && rawBuf[5] === 0x7b
          ? rawBuf.subarray(5).toString('utf8')
          : rawBuf.toString('utf8');
      let body = {};
      try { body = JSON.parse(jsonText); } catch {}
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (url.endsWith('/GetAllCascadeTrajectories')) {
        const delay = delayNextTrajMs;
        delayNextTrajMs = 0;
        const finish = () => res.end(JSON.stringify({ trajectorySummaries: runningTrajs }));
        if (delay > 0) setTimeout(finish, delay);
        else finish();
      } else if (url.endsWith('/GetCascadeTrajectoryGeneratorMetadata')) {
        const cid = body.cascadeId || '';
        gmRequestCountByCascade[cid] = (gmRequestCountByCascade[cid] || 0) + 1;
        res.end(JSON.stringify({ generatorMetadata: gmByCascade[cid] || [] }));
      } else {
        res.end('{}');
      }
    });
  });

  await new Promise((resolve) => srv.listen({ host: '127.0.0.1', port: 0 }, resolve));
  const port = srv.address().port;
  const qs = new qMod.exports.QuotaService();
  try {
    const daemon = { httpPort: port, csrfToken: 'tok-stream' };
    qs.findActiveDaemon = () => daemon;
    qs.resolveLocalWindowDaemonAsync = async () => daemon;
    qs.cachedClientModelConfigs = [
      { label: 'Gemini Neon (XHigh)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M535' } },
      { label: 'Claude Opus 5.5 (High)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M402' } },
      { label: 'Gemini Carbon (Medium)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_CARB' } }
    ];
    qs.cachedSummary = { email: 'sernine@charlier.dev', planTier: 'PRO', groups: [], activeModelPool: 'gemini', fetchedAt: Date.now() };

    const seenPools = [];
    const waitForLen = (n, timeoutMs = 1500) =>
      new Promise((resolve, reject) => {
        const start = Date.now();
        const check = () => {
          if (seenPools.length >= n) return resolve();
          if (Date.now() - start > timeoutMs) return reject(new Error(`Expected ${n} pool updates, got ${JSON.stringify(seenPools)}`));
          setTimeout(check, 15);
        };
        check();
      });

    qs.startStateStream((pool) => seenPools.push(pool));
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(streamRequests, 1, 'persistent stream must open once');

    // 1. Idle dropdown flip Gemini -> Claude -> Gemini pushes instantaneously on the SAME open stream
    activeStreamRes.write(encodeConnectFrame({ appState: { lastSelectedAgentModel: 'MODEL_PLACEHOLDER_M402' } }));
    await waitForLen(1);
    assert.equal(seenPools[0], 'claude');
    assert.equal(qs.getCachedSummary()?.activeModelPool, 'claude');

    activeStreamRes.write(encodeConnectFrame({ appState: { lastSelectedAgentModel: 'MODEL_PLACEHOLDER_M535' } }));
    await waitForLen(2);
    assert.equal(seenPools[1], 'gemini');

    // 2. Mid-turn edge case: local chat is RUNNING on Gemini (Turn 2, stepIndices [11,12] > lastUserInputStepIndex=10).
    //    User flips dropdown to Claude mid-turn -> must stay locked to 'gemini' (zero false WAITING flip)!
    runningTrajs = {
      'cid-gem': { status: 'CASCADE_RUN_STATUS_RUNNING', lastUserInputStepIndex: 10, lastModifiedTime: new Date().toISOString() }
    };
    activeStreamRes.write(encodeConnectFrame({ appState: { lastSelectedAgentModel: 'MODEL_PLACEHOLDER_M402' } }));
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(seenPools.length, 2, 'mid-turn dropdown flip to Claude while Gemini chat is running must NOT emit claude');
    assert.equal(qs.getCachedSummary()?.activeModelPool, 'gemini');
    assert.equal(qs.getLiveActiveModelPool(), 'gemini');

    // 3. Parallel local tabs running BOTH Gemini and Claude simultaneously -> pool-neutral null!
    runningTrajs = {
      'cid-gem': { status: 'CASCADE_RUN_STATUS_RUNNING', lastUserInputStepIndex: 10, lastModifiedTime: new Date().toISOString() },
      'cid-cla': { status: 'CASCADE_RUN_STATUS_RUNNING', lastUserInputStepIndex: 5, lastModifiedTime: new Date().toISOString() }
    };
    await qs.reconcileRunningModelLockNow();
    await waitForLen(3);
    assert.equal(seenPools[2], null, 'parallel Gemini + Claude running tabs must resolve pool-neutral null');
    assert.equal(qs.getCachedSummary()?.activeModelPool, null);

    // 4. Running chats finish (IDLE) -> reconcileRunningModelLockNow snaps immediately to dropdown's 'claude'!
    runningTrajs = {
      'cid-gem': { status: 'CASCADE_RUN_STATUS_IDLE', lastUserInputStepIndex: 10, lastModifiedTime: new Date().toISOString() }
    };
    await qs.reconcileRunningModelLockNow();
    await waitForLen(4);
    assert.equal(seenPools[3], 'claude', 'settling to IDLE must snap immediately to the dropdown model (claude)');
    assert.equal(qs.getCachedSummary()?.activeModelPool, 'claude');

    // 4b. Standalone Carbon running chat caches explicit null and stays pool-neutral without redundant metadata RPCs
    qs.cachedHasStandaloneCarbonPool = true;
    runningTrajs = {
      'cid-carb': { status: 'CASCADE_RUN_STATUS_RUNNING', lastUserInputStepIndex: 2, lastModifiedTime: new Date().toISOString() }
    };
    await qs.reconcileRunningModelLockNow();
    await waitForLen(5);
    assert.equal(seenPools[4], null, 'standalone Carbon running chat must resolve pool-neutral null');
    assert.equal(gmRequestCountByCascade['cid-carb'], 1);
    await qs.reconcileRunningModelLockNow();
    assert.equal(gmRequestCountByCascade['cid-carb'], 1, 'cached null for standalone Carbon must avoid re-fetching generator metadata');
    qs.cachedHasStandaloneCarbonPool = false;

    // 4c. Rapid out-of-order flip concurrency guard (modelPoolMutationSeq):
    //     slow Gemini flip started BEFORE fast Claude flip must NOT overwrite newer Claude state!
    runningTrajs = {};
    await qs.reconcileRunningModelLockNow();
    await waitForLen(6);
    assert.equal(seenPools[5], 'claude');
    delayNextTrajMs = 140;
    const slowGemini = qs.handleStateStreamModelId('MODEL_PLACEHOLDER_M535', daemon);
    await new Promise((r) => setTimeout(r, 20));
    const fastClaude = qs.handleStateStreamModelId('MODEL_PLACEHOLDER_M402', daemon);
    await Promise.all([slowGemini, fastClaude]);
    assert.equal(qs.getCachedSummary()?.activeModelPool, 'claude', 'older slow flip must never overwrite newer dropdown state');

    // 4d. Missing lastUserInputStepIndex (-1) must NOT cache Turn 1 forever, and metadata error preserves active lock
    runningTrajs = {
      'cid-gem': { status: 'CASCADE_RUN_STATUS_RUNNING', lastModifiedTime: new Date().toISOString() }
    };
    const lockNoIdx = await qs.resolveRunningLocalCascadeModelLock(daemon, 'claude', 500);
    assert.equal(lockNoIdx?.pool, 'gemini');
    assert.equal(qs.cascadeTurnModelCache.has('cid-gem:-1'), false, 'missing lastUserInputStepIndex (-1) must never be cached across turns');

    // 5. Legacy agy <= 1.5.25 returning HTTP 404 stops retrying cleanly (stateStreamUnsupported=true)
    qs.stopStateStream();
    legacy404Mode = true;
    const before404 = streamRequests;
    qs.startStateStream(() => {});
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(streamRequests, before404 + 1, 'HTTP 404 on legacy agy must not retry');
    assert.equal(qs.stateStreamUnsupported, true);

    // 6. Codex-only window (!daemon, never connected) stays silent (zero reconnect timer)
    const qsCodexOnly = new qMod.exports.QuotaService();
    try {
      qsCodexOnly.resolveLocalWindowDaemonAsync = async () => null;
      qsCodexOnly.startStateStream(() => {});
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(qsCodexOnly.stateStreamReconnectTimer, null, 'Codex-only window must stay silent with zero reconnect timers');
    } finally {
      qsCodexOnly.dispose();
    }
  } finally {
    qs.dispose();
    if (activeStreamRes && !activeStreamRes.destroyed) {
      try { activeStreamRes.end(); } catch {}
    }
    await new Promise((resolve) => srv.close(() => resolve()));
  }
});
