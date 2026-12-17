import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import * as esbuild from 'esbuild';

const nodeRequire = createRequire(import.meta.url);
const result = await esbuild.build({
  entryPoints: ['src/cli-isolation.ts'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  external: ['vscode'],
  write: false,
  logLevel: 'silent'
});
const mod = { exports: {} };
new Function('require', 'module', 'exports', '__dirname', result.outputFiles[0].text)(
  (name) => (name === 'vscode' ? {} : nodeRequire(name)),
  mod,
  mod.exports,
  path.resolve('dist')
);

const {
  buildAntigravityCliTokenFromOAuth,
  buildIsolatedCodexConfigToml,
  cleanupProfileCliHome,
  prepareAntigravityCliHome,
  prepareCodexCliHome,
  resolveCliBinary,
  resolveSafeProfileSubdir,
  syncAntigravityCliHomeToVault,
  syncCodexCliHomeToVault
} = mod.exports;

function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'charlier-isolation-test-'));
  const realHome = path.join(root, 'home');
  const realCodex = path.join(realHome, '.codex');
  const realGemini = path.join(realHome, '.gemini');
  const charlierDir = path.join(realGemini, 'charlier');
  const profilesDir = path.join(charlierDir, 'profiles');
  const codexProfilesDir = path.join(charlierDir, 'providers', 'codex', 'profiles');
  for (const d of [realHome, realCodex, realGemini, charlierDir, profilesDir, codexProfilesDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
  return {
    root,
    roots: {
      charlierDir,
      profilesDir,
      codexProfilesDir,
      realHomeDir: realHome,
      realCodexHomeDir: realCodex,
      realGeminiHomeDir: realGemini
    },
    realHome,
    realCodex,
    realGemini,
    profilesDir,
    codexProfilesDir,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true })
  };
}

test('resolveSafeProfileSubdir blocks traversal and empty identifiers', () => {
  const base = path.join(os.tmpdir(), 'charlier-safe-base');
  assert.equal(resolveSafeProfileSubdir(base, 'sernine'), path.resolve(base, 'sernine'));
  for (const bad of ['', '   ', '.', '..', '../evil', 'a/b', 'a\\b', 'bad\0id']) {
    assert.throws(() => resolveSafeProfileSubdir(base, bad));
  }
});

test('buildIsolatedCodexConfigToml strips root keyring setting and prepends file store before trailing [projects] tables', () => {
  const input = [
    'model = "gpt-5.4"',
    'cli_auth_credentials_store = "keyring"',
    '',
    '[projects."S:\\\\Projects\\\\Charlier"]',
    'trust_level = "trusted"',
    ''
  ].join('\r\n');

  const out = buildIsolatedCodexConfigToml(input);
  const lines = out.split(/\r\n/);
  assert.equal(lines[0], 'cli_auth_credentials_store = "file"');
  assert.equal(lines.includes('cli_auth_credentials_store = "keyring"'), false);
  const fileStoreIdx = lines.indexOf('cli_auth_credentials_store = "file"');
  const projectIdx = lines.findIndex((l) => l.startsWith('[projects.'));
  assert.equal(fileStoreIdx, 0);
  assert.ok(projectIdx > fileStoreIdx);

  // Also works cleanly when user has no config.toml
  assert.equal(buildIsolatedCodexConfigToml(''), 'cli_auth_credentials_store = "file"\n');
});

test('Codex CLI isolation materializes isolated CODEX_HOME, syncs fresher RTR back to vault, and cleans up safely', () => {
  const sb = makeSandbox();
  try {
    const profileId = 'bakup';
    const profileDir = path.join(sb.codexProfilesDir, profileId);
    fs.mkdirSync(profileDir, { recursive: true });
    const vaultAuth = {
      auth_mode: 'chatgpt',
      last_refresh: '2026-11-15T10:00:00.000Z',
      tokens: { access_token: 'tok-v1', refresh_token: 'rt-v1', account_id: 'acc-b' }
    };
    fs.writeFileSync(path.join(profileDir, 'auth.json'), JSON.stringify(vaultAuth), 'utf8');
    fs.writeFileSync(path.join(sb.realCodex, 'auth.json'), JSON.stringify({ tokens: { access_token: 'ide-hero', refresh_token: 'rt-hero' } }), 'utf8');
    fs.writeFileSync(
      path.join(sb.realCodex, 'config.toml'),
      'cli_auth_credentials_store = "auto"\n\n[projects."foo"]\ntrust_level = "trusted"\n',
      'utf8'
    );
    fs.mkdirSync(path.join(sb.realCodex, 'skills'), { recursive: true });
    fs.writeFileSync(path.join(sb.realCodex, 'skills', 'demo.md'), '# skill', 'utf8');
    fs.writeFileSync(path.join(sb.realCodex, 'AGENTS.md'), '# instructions', 'utf8');

    const res = prepareCodexCliHome(profileId, { ...sb.roots, platform: 'win32', env: { PATH: 'C:\\Windows\\System32' } });
    assert.equal(res.env.CODEX_HOME, res.homeDir);
    assert.equal(JSON.parse(fs.readFileSync(path.join(res.homeDir, 'auth.json'), 'utf8')).tokens.refresh_token, 'rt-v1');
    assert.match(fs.readFileSync(path.join(res.homeDir, 'config.toml'), 'utf8'), /^cli_auth_credentials_store = "file"/);
    assert.equal(fs.existsSync(path.join(res.homeDir, 'skills', 'demo.md')), true);
    assert.equal(fs.existsSync(path.join(res.homeDir, 'AGENTS.md')), true);
    // Global IDE auth untouched
    assert.equal(JSON.parse(fs.readFileSync(path.join(sb.realCodex, 'auth.json'), 'utf8')).tokens.refresh_token, 'rt-hero');

    // Simulate Codex CLI rotating single-use RTR inside isolated home
    const rotatedCliAuth = {
      auth_mode: 'chatgpt',
      last_refresh: '2026-11-15T12:00:00.000Z',
      tokens: { access_token: 'tok-v2', refresh_token: 'rt-v2', account_id: 'acc-b' }
    };
    fs.writeFileSync(path.join(res.homeDir, 'auth.json'), JSON.stringify(rotatedCliAuth), 'utf8');

    // Syncing or re-preparing preserves fresher rotated token in vault instead of overwriting with stale rt-v1
    assert.equal(syncCodexCliHomeToVault(profileId, sb.roots), true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(profileDir, 'auth.json'), 'utf8')).tokens.refresh_token, 'rt-v2');
    prepareCodexCliHome(profileId, { ...sb.roots, platform: 'win32', env: { PATH: 'C:\\Windows\\System32' } });
    assert.equal(JSON.parse(fs.readFileSync(path.join(res.homeDir, 'auth.json'), 'utf8')).tokens.refresh_token, 'rt-v2');

    // Cleanup removes isolated home without deleting symlinked/junctioned shared skill file
    cleanupProfileCliHome('codex', profileId, sb.roots);
    assert.equal(fs.existsSync(res.homeDir), false);
    assert.equal(fs.existsSync(path.join(sb.realCodex, 'skills', 'demo.md')), true);
  } finally {
    sb.cleanup();
  }
});

test('Antigravity CLI isolation emits cross-OS file-store env, materializes token with OAuth fallback, syncs fresher CLI tokens, and never touches real home', () => {
  const sb = makeSandbox();
  try {
    const profileId = 'standby';
    const profileDir = path.join(sb.profilesDir, profileId);
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(
      path.join(profileDir, 'google_accounts.json'),
      JSON.stringify({ active: 'standby@example.test', old: [] }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(profileDir, 'oauth_creds.json'),
      JSON.stringify({ access_token: 'agy-at-1', refresh_token: 'agy-rt-1', token_type: 'Bearer', expiry_date: 1795000000000 }),
      'utf8'
    );
    fs.mkdirSync(path.join(sb.realHome, '.ssh'), { recursive: true });
    fs.writeFileSync(path.join(sb.realHome, '.ssh', 'known_hosts'), 'github.com', 'utf8');
    fs.mkdirSync(path.join(sb.realGemini, 'skills'), { recursive: true });
    fs.writeFileSync(path.join(sb.realGemini, 'skills', 'charlier.md'), 'hi', 'utf8');
    fs.mkdirSync(path.join(sb.realGemini, 'antigravity'), { recursive: true });
    fs.writeFileSync(path.join(sb.realGemini, 'antigravity', 'ide_only.txt'), 'secret', 'utf8');

    // Win32
    const winRes = prepareAntigravityCliHome(profileId, { ...sb.roots, platform: 'win32', env: { PATH: 'C:\\Windows\\System32' } });
    assert.equal(winRes.env.HOME, winRes.homeDir);
    assert.equal(winRes.env.USERPROFILE, winRes.homeDir);
    assert.equal(winRes.env.WSL_DISTRO_NAME, 'Charlier');

    // macOS (darwin)
    const macRes = prepareAntigravityCliHome(profileId, { ...sb.roots, platform: 'darwin', env: { PATH: '/usr/bin' } });
    assert.equal(macRes.env.HOME, macRes.homeDir);
    assert.equal(macRes.env.USERPROFILE, undefined);
    assert.equal(macRes.env.WSL_DISTRO_NAME, 'Charlier');

    // Linux
    fs.mkdirSync(path.join(sb.realHome, '.config', 'secret'), { recursive: true });
    fs.mkdirSync(path.join(sb.realHome, '.local', 'share'), { recursive: true });
    const linRes = prepareAntigravityCliHome(profileId, { ...sb.roots, platform: 'linux', env: { PATH: '/usr/bin', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' } });
    assert.equal(linRes.env.HOME, linRes.homeDir);
    assert.equal(linRes.env.XDG_CONFIG_HOME, path.join(linRes.homeDir, '.xdg', 'config'));
    assert.equal(linRes.env.XDG_DATA_HOME, path.join(linRes.homeDir, '.xdg', 'data'));
    assert.equal(linRes.env.XDG_STATE_HOME, path.join(linRes.homeDir, '.xdg', 'state'));
    assert.equal(linRes.env.DBUS_SESSION_BUS_ADDRESS, null);
    assert.equal(linRes.env.GNOME_KEYRING_CONTROL, null);
    assert.equal(linRes.env.WSL_DISTRO_NAME, undefined);
    assert.equal(fs.existsSync(path.join(linRes.homeDir, '.config')), false);
    assert.equal(fs.existsSync(path.join(linRes.homeDir, '.local')), false);

    // Synthesized keyring token exists in exact binary path <home>/.gemini/antigravity-cli/antigravity-oauth-token
    const tokenPath = path.join(winRes.homeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    const tokenObj = JSON.parse(fs.readFileSync(tokenPath, 'utf8'));
    assert.equal(tokenObj.auth_method, 'consumer');
    assert.equal(tokenObj.id_token_email, 'standby@example.test');
    assert.equal(tokenObj.token.refresh_token, 'agy-rt-1');

    // Safe mirroring includes .ssh & .gemini/skills while excluding IDE .gemini/antigravity
    assert.equal(fs.existsSync(path.join(winRes.homeDir, '.ssh', 'known_hosts')), true);
    assert.equal(fs.existsSync(path.join(winRes.homeDir, '.gemini', 'skills', 'charlier.md')), true);
    assert.equal(fs.existsSync(path.join(winRes.homeDir, '.gemini', 'antigravity')), false);

    // Newer CLI token with rotated refresh_token refreshes back into vault and clears stale revoked status
    fs.writeFileSync(
      path.join(profileDir, 'metadata.json'),
      JSON.stringify({ id: profileId, name: 'Standby', email: 'standby@example.test', authStatus: 'revoked', authErrorCode: 'token_revoked' }),
      'utf8'
    );
    const newerCliToken = JSON.parse(buildAntigravityCliTokenFromOAuth({
      access_token: 'agy-at-2',
      refresh_token: 'agy-rt-2',
      expiry_date: 1796000000000
    }, 'standby@example.test'));
    fs.writeFileSync(tokenPath, JSON.stringify(newerCliToken), 'utf8');
    assert.equal(syncAntigravityCliHomeToVault(profileId, sb.roots), true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(profileDir, 'keyring_credential.json'), 'utf8')).token.access_token, 'agy-at-2');
    assert.equal(JSON.parse(fs.readFileSync(path.join(profileDir, 'oauth_creds.json'), 'utf8')).access_token, 'agy-at-2');
    assert.equal(JSON.parse(fs.readFileSync(path.join(profileDir, 'metadata.json'), 'utf8')).authStatus, 'ok');

    // Codex CLI token rotation also heals stale revoked status in metadata.json
    const codexProfileDir = path.join(sb.codexProfilesDir, 'codex-revoked');
    fs.mkdirSync(codexProfileDir, { recursive: true });
    fs.writeFileSync(
      path.join(codexProfileDir, 'metadata.json'),
      JSON.stringify({ id: 'codex-revoked', name: 'Codex Revoked', email: 'c@example.test', provider: 'codex', authStatus: 'revoked' }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(codexProfileDir, 'auth.json'),
      JSON.stringify({ tokens: { access_token: 'c-at-1', refresh_token: 'c-rt-1' }, last_refresh: '2026-01-01T00:00:00.000Z' }),
      'utf8'
    );
    const codexEnv = prepareCodexCliHome('codex-revoked', sb.roots);
    fs.writeFileSync(
      path.join(codexEnv.homeDir, 'auth.json'),
      JSON.stringify({ tokens: { access_token: 'c-at-2', refresh_token: 'c-rt-2' }, last_refresh: '2026-02-01T00:00:00.000Z' }),
      'utf8'
    );
    assert.equal(syncCodexCliHomeToVault('codex-revoked', sb.roots), true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(codexProfileDir, 'metadata.json'), 'utf8')).authStatus, 'ok');

    // Syncing Codex CLI home with UNCHANGED refresh_token (access-token churn or stale copy) must NOT clear revoked!
    fs.writeFileSync(
      path.join(codexProfileDir, 'metadata.json'),
      JSON.stringify({ id: 'codex-revoked', name: 'Codex Revoked', email: 'c@example.test', provider: 'codex', authStatus: 'revoked', authCheckedAt: Date.now() }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(codexEnv.homeDir, 'auth.json'),
      JSON.stringify({ tokens: { access_token: 'c-at-3', refresh_token: 'c-rt-2' }, last_refresh: '2026-03-01T00:00:00.000Z' }),
      'utf8'
    );
    assert.equal(syncCodexCliHomeToVault('codex-revoked', sb.roots), true);
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(codexProfileDir, 'metadata.json'), 'utf8')).authStatus,
      'revoked',
      'unchanged refresh_token must NOT heal revoked Codex profile'
    );

    // Safe cleanup preserves real ~/.ssh
    cleanupProfileCliHome('antigravity', profileId, sb.roots);
    assert.equal(fs.existsSync(winRes.homeDir), false);
    assert.equal(fs.existsSync(path.join(sb.realHome, '.ssh', 'known_hosts')), true);
  } finally {
    sb.cleanup();
  }
});

test('prepareCodexCliHome honors custom CODEX_HOME env for config.toml and AGENTS.md mirroring', () => {
  const sb = makeSandbox();
  try {
    const customCodexHome = path.join(sb.root, 'custom-codex-home');
    fs.mkdirSync(customCodexHome, { recursive: true });
    fs.writeFileSync(path.join(customCodexHome, 'config.toml'), 'model = "gpt-5.4"\ncli_auth_credentials_store = "keyring"\n', 'utf8');
    fs.writeFileSync(path.join(customCodexHome, 'AGENTS.md'), '# custom codex rules\n', 'utf8');

    const profDir = path.join(sb.codexProfilesDir, 'custom-home-prof');
    fs.mkdirSync(profDir, { recursive: true });
    fs.writeFileSync(path.join(profDir, 'auth.json'), JSON.stringify({ tokens: { access_token: 'at', refresh_token: 'rt' } }), 'utf8');

    const res = prepareCodexCliHome('custom-home-prof', {
      ...sb.roots,
      realCodexHomeDir: undefined,
      env: { CODEX_HOME: customCodexHome }
    });
    const stagedConfig = fs.readFileSync(path.join(res.homeDir, 'config.toml'), 'utf8');
    assert.match(stagedConfig, /model = "gpt-5\.4"/, 'must mirror config.toml from custom CODEX_HOME');
    assert.match(stagedConfig, /cli_auth_credentials_store = "file"/, 'must override keyring store to file inside isolated CLI home');
    assert.equal(fs.existsSync(path.join(res.homeDir, 'AGENTS.md')), true, 'must mirror AGENTS.md from custom CODEX_HOME');
  } finally {
    sb.cleanup();
  }
});

test('Wave 3 CLI sync hardening: unchanged Antigravity RT preserves revoked and Codex future JWT exp never beats newer vault last_refresh', () => {
  const sb = makeSandbox();
  try {
    // 1. Antigravity CLI home sync with UNCHANGED refresh_token (access_token churn only) must NOT clear revoked
    const agyId = 'agy-revoked-keep';
    const agyDir = path.join(sb.profilesDir, agyId);
    fs.mkdirSync(agyDir, { recursive: true });
    fs.writeFileSync(
      path.join(agyDir, 'metadata.json'),
      JSON.stringify({ id: agyId, name: 'Agy Revoked', email: 'rev@charlier.dev', authStatus: 'revoked', authCheckedAt: Date.now() }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(agyDir, 'keyring_credential.json'),
      JSON.stringify({
        token: { access_token: 'at-1', refresh_token: 'rt-same', expiry: '2026-12-01T00:00:00.000Z' },
        email: 'rev@charlier.dev'
      }),
      'utf8'
    );
    const agyEnv = prepareAntigravityCliHome(agyId, sb.roots);
    const cliTokPath = path.join(agyEnv.homeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    fs.writeFileSync(
      cliTokPath,
      JSON.stringify({
        token: { access_token: 'at-2', refresh_token: 'rt-same', expiry: '2026-12-02T00:00:00.000Z' },
        email: 'rev@charlier.dev'
      }),
      'utf8'
    );
    assert.equal(syncAntigravityCliHomeToVault(agyId, sb.roots), true);
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(agyDir, 'metadata.json'), 'utf8')).authStatus,
      'revoked',
      'unchanged Antigravity refresh_token must NOT clear revoked authStatus'
    );

    // 2. Codex CLI auth with missing last_refresh/iat and a far-future JWT exp must NOT overwrite newer vault auth
    const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
    const futureExpSec = Math.floor((Date.now() + 30 * 86_400_000) / 1000);
    const expOnlyJwt = `${b64({ alg: 'none' })}.${b64({ exp: futureExpSec })}.sig`;
    const cxId = 'cx-exp-guard';
    const cxDir = path.join(sb.codexProfilesDir, cxId);
    fs.mkdirSync(cxDir, { recursive: true });
    fs.writeFileSync(
      path.join(cxDir, 'metadata.json'),
      JSON.stringify({ id: cxId, name: 'Cx Fresh', email: 'fresh@charlier.dev', provider: 'codex' }),
      'utf8'
    );
    const vaultAuthPath = path.join(cxDir, 'auth.json');
    fs.writeFileSync(
      vaultAuthPath,
      JSON.stringify({
        tokens: { access_token: 'vault-new-at', refresh_token: 'vault-new-rt' },
        last_refresh: new Date(Date.now() + 5_000).toISOString()
      }),
      'utf8'
    );
    const cxEnv = prepareCodexCliHome(cxId, sb.roots);
    const cliAuthPath = path.join(cxEnv.homeDir, 'auth.json');
    fs.writeFileSync(
      cliAuthPath,
      JSON.stringify({
        tokens: { access_token: expOnlyJwt, refresh_token: 'cli-stale-rt' }
      }),
      'utf8'
    );
    // Backdate CLI file mtime so vault last_refresh is genuinely newer
    const oldDate = new Date(Date.now() - 60_000);
    fs.utimesSync(cliAuthPath, oldDate, oldDate);

    assert.equal(syncCodexCliHomeToVault(cxId, sb.roots), false, 'future JWT exp must NOT make stale CLI auth look fresher than vault last_refresh');
    const afterVault = JSON.parse(fs.readFileSync(vaultAuthPath, 'utf8'));
    assert.equal(afterVault.tokens.refresh_token, 'vault-new-rt');
  } finally {
    sb.cleanup();
  }
});

test('Custom configured CLI prepends ahead of earlier PATH entries and Antigravity CLI sync respects oauth_creds.json without keyring_credential.json', () => {
  const sb = makeSandbox();
  try {
    // 1. Custom chatgpt.cliExecutable in a dir that appears LATER in PATH must still be prepended to FRONT of PATH
    const dirA = path.join(sb.root, 'bin-a');
    const dirB = path.join(sb.root, 'bin-b');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    const binName = process.platform === 'win32' ? 'codex.exe' : 'codex';
    const binA = path.join(dirA, binName);
    const binB = path.join(dirB, binName);
    fs.writeFileSync(binA, 'a');
    fs.writeFileSync(binB, 'b');
    if (process.platform !== 'win32') {
      fs.chmodSync(binA, 0o755);
      fs.chmodSync(binB, 0o755);
    }
    const sep = process.platform === 'win32' ? ';' : ':';
    const resolved = resolveCliBinary('codex', {
      configuredExecutable: binB,
      env: { PATH: `${dirA}${sep}${dirB}` }
    });
    assert.equal(resolved?.source, 'config');
    assert.equal(resolved?.executablePath, binB);
    assert.ok(
      (resolved?.pathOverride?.PATH || '').startsWith(`${dirB}${sep}`),
      'configured executable dir must be moved to front of PATH so earlier PATH binaries cannot shadow it'
    );

    // 2. syncAntigravityCliHomeToVault must not overwrite newer vault oauth_creds.json when keyring_credential.json is absent
    const agyId = 'agy-oauth-only';
    const profDir = path.join(sb.roots.profilesDir, agyId);
    fs.mkdirSync(profDir, { recursive: true });
    fs.writeFileSync(
      path.join(profDir, 'metadata.json'),
      JSON.stringify({ id: agyId, name: 'OAuth Only', email: 'oa@charlier.dev' })
    );
    const futureNew = Date.now() + 3600_000;
    const futureOld = Date.now() + 600_000;
    const vaultOAuthPath = path.join(profDir, 'oauth_creds.json');
    fs.writeFileSync(
      vaultOAuthPath,
      JSON.stringify({ access_token: 'vault-newer-at', refresh_token: 'vault-newer-rt', expiry_date: futureNew })
    );

    const cliTokenDir = path.join(sb.roots.charlierDir, 'cli-homes', 'antigravity', agyId, '.gemini', 'antigravity-cli');
    fs.mkdirSync(cliTokenDir, { recursive: true });
    fs.writeFileSync(
      path.join(cliTokenDir, 'antigravity-oauth-token'),
      JSON.stringify({
        email: 'oa@charlier.dev',
        token: { access_token: 'cli-older-at', refresh_token: 'cli-older-rt', expiry: new Date(futureOld).toISOString() }
      })
    );

    assert.equal(
      syncAntigravityCliHomeToVault(agyId, sb.roots),
      false,
      'older CLI-home token must not overwrite newer vault oauth_creds.json when keyring_credential.json is absent'
    );
    const vaultAfter = JSON.parse(fs.readFileSync(vaultOAuthPath, 'utf8'));
    assert.equal(vaultAfter.access_token, 'vault-newer-at');
  } finally {
    sb.cleanup();
  }
});
