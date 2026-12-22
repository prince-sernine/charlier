import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
  getActiveGoogleAccountsPath,
  getActiveOAuthCredsPath,
  getCharlierDir,
  getProfilesDir,
  getStateFilePath
} from './constants';
import {
  buildAntigravityCliTokenFromOAuth,
  getProfileCliHomeDir,
  resolveSafeProfileSubdir,
  syncAntigravityCliHomeToVault
} from './cli-isolation';
import {
  ProfileMetadata,
  CharlierState,
  FailoverRailConfig,
  LiveSessionInfo,
  CachedQuotaMetric,
  PrepareNewLoginResult,
  ActiveProviderId,
  AuthHealthStatus
} from './types';
import { KeyringManager } from './keyring';
import {
  isUnverifiedPlaceholderProQuota,
  sanitizeUnverifiedAntigravityQuota
} from './quota-values';

export const FAILOVER_LOCK_STALE_MS = 15_000;
export const FAILOVER_COOLDOWN_MS = 60_000;
export const CODEX_DRAIN_LEASE_MAX_MS = 10 * 60_000;
export const DRAIN_LEASE_MAX_MS = CODEX_DRAIN_LEASE_MAX_MS;
export const ANTIGRAVITY_CUT_SIGNAL_MAX_MS = 15_000;

export interface AntigravityCutSignalPayload {
  id: string;
  originWindowId: string;
  originPid: number;
  fromEmail: string | null;
  targetEmail: string;
  targetProfileName: string;
  triggerKind: 'cut_now' | 'usage_limit' | 'autopilot';
  isAutoFailover: boolean;
  committed: boolean;
  createdAt: number;
}

export interface DrainLeasePayload {
  windowId: string;
  pid: number;
  fromProfileId: string | null;
  toProfileId: string;
  leasedAt: number;
}
export type CodexDrainLeasePayload = DrainLeasePayload;

export interface FailoverLockPayload {
  token: string;
  pid: number;
  windowId: string;
  fromProfileId: string | null;
  toProfileId: string | null;
  acquiredAt: number;
}

export interface FailoverStampPayload {
  windowId: string;
  pid: number;
  fromProfileId: string | null;
  toProfileId: string;
  reason: string;
  completedAt: number;
}

export function isPidAliveCrossOs(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === 'EPERM';
  }
}

function sleepSyncBackoff(ms: number): void {
  if (ms <= 0) return;
  try {
    if (typeof SharedArrayBuffer === 'function' && typeof Atomics?.wait === 'function') {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    }
  } catch {}
}

export function getFailoverLockPath(provider: ActiveProviderId): string {
  return path.join(getCharlierDir(), `failover-${provider}.lock`);
}

export function getFailoverStampPath(provider: ActiveProviderId): string {
  return path.join(getCharlierDir(), `failover-${provider}.last.json`);
}

export function getDrainLeasePath(provider: ActiveProviderId): string {
  return path.join(getCharlierDir(), `failover-${provider}-drain.lease.json`);
}

export function getCodexDrainLeasePath(): string {
  return getDrainLeasePath('codex');
}

export function getAntigravityCutSignalPath(): string {
  return path.join(getCharlierDir(), 'antigravity-cut-signal.json');
}

function writeAtomicJsonFileSync(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const buf = Buffer.from(JSON.stringify(data, null, 2), 'utf8');
  const retryDelays = [10, 25, 50];
  try {
    fs.writeFileSync(tmpPath, buf, { mode: 0o600 });
    let lastErr: any = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        fs.renameSync(tmpPath, filePath);
        return;
      } catch (err: any) {
        lastErr = err;
        if (err?.code !== 'EBUSY' && err?.code !== 'EPERM' && err?.code !== 'EACCES') {
          break;
        }
        if (attempt < retryDelays.length) {
          sleepSyncBackoff(retryDelays[attempt]);
        }
      }
    }
    try {
      fs.copyFileSync(tmpPath, filePath);
      return;
    } catch {
      if (lastErr) throw lastErr;
    }
  } finally {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {}
  }
}

/**
 * Cross-OS kernel-atomic (`O_CREAT | O_EXCL` / `CREATE_NEW`) multi-window failover lock.
 * Recovers automatically from stale (>15s) or dead-PID locks while guarding against
 * freshly opened lockfiles mid-write (<2s).
 */
export function acquireFailoverLock(
  provider: ActiveProviderId,
  info: { windowId: string; fromProfileId: string | null; toProfileId?: string | null },
  now = Date.now(),
  staleMs = FAILOVER_LOCK_STALE_MS
): FailoverLockPayload | null {
  const charlierDir = getCharlierDir();
  if (!fs.existsSync(charlierDir)) {
    fs.mkdirSync(charlierDir, { recursive: true, mode: 0o700 });
  }
  const lockPath = getFailoverLockPath(provider);
  const payload: FailoverLockPayload = {
    token: `${process.pid}-${now}-${crypto.randomBytes(6).toString('hex')}`,
    pid: process.pid,
    windowId: info.windowId,
    fromProfileId: info.fromProfileId,
    toProfileId: info.toProfileId ?? null,
    acquiredAt: now
  };

  for (let attempt = 0; attempt < 2; attempt++) {
    let fd: number | null = null;
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeSync(fd, JSON.stringify(payload), 0, 'utf8');
      fs.closeSync(fd);
      fd = null;
      return payload;
    } catch (err: any) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {}
      }
      if (err?.code !== 'EEXIST') {
        return null;
      }
      try {
        const st = fs.statSync(lockPath);
        const raw = fs.readFileSync(lockPath, 'utf8').trim();
        let existing: Partial<FailoverLockPayload> | null = null;
        if (raw) {
          try {
            existing = JSON.parse(raw);
          } catch {
            existing = null;
          }
        }
        const mtimeAgeMs = now - st.mtimeMs;
        const payloadAgeMs =
          typeof existing?.acquiredAt === 'number' && Number.isFinite(existing.acquiredAt)
            ? now - existing.acquiredAt
            : mtimeAgeMs;
        const deadForeignPid = Boolean(
          existing &&
            typeof existing.pid === 'number' &&
            existing.pid !== process.pid &&
            !isPidAliveCrossOs(existing.pid)
        );
        const unparseableStale = !existing && mtimeAgeMs > 2000;
        if (payloadAgeMs > staleMs || deadForeignPid || unparseableStale) {
          try {
            // Re-verify lock identity before unlinking so two sibling windows recovering the
            // same stale lock do not unlink each other's freshly acquired lock.
            const recheckSt = fs.statSync(lockPath);
            const recheckRaw = fs.readFileSync(lockPath, 'utf8').trim();
            let sameStaleLock = recheckSt.mtimeMs === st.mtimeMs;
            if (existing?.token && recheckRaw) {
              try {
                const recheckParsed = JSON.parse(recheckRaw) as Partial<FailoverLockPayload>;
                sameStaleLock = recheckParsed?.token === existing.token;
              } catch {
                sameStaleLock = false;
              }
            }
            if (sameStaleLock) {
              fs.unlinkSync(lockPath);
            }
          } catch {}
          continue;
        }
      } catch (inspectErr: any) {
        if (inspectErr?.code === 'ENOENT') {
          continue;
        }
      }
      return null;
    }
  }
  return null;
}

export function isFailoverLockOwned(provider: ActiveProviderId, token: string): boolean {
  const lockPath = getFailoverLockPath(provider);
  try {
    const raw = fs.readFileSync(lockPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<FailoverLockPayload>;
    return parsed?.token === token;
  } catch {
    return false;
  }
}

export function releaseFailoverLock(provider: ActiveProviderId, token: string): void {
  const lockPath = getFailoverLockPath(provider);
  try {
    const raw = fs.readFileSync(lockPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<FailoverLockPayload>;
    if (parsed?.token === token) {
      fs.unlinkSync(lockPath);
    }
  } catch {}
}

export function recordFailoverStamp(
  provider: ActiveProviderId,
  stamp: FailoverStampPayload
): void {
  writeAtomicJsonFileSync(getFailoverStampPath(provider), stamp);
}

export function writeDrainLease(
  provider: ActiveProviderId,
  lease: DrainLeasePayload
): void {
  try {
    writeAtomicJsonFileSync(getDrainLeasePath(provider), lease);
  } catch {}
}

export function clearDrainLease(provider: ActiveProviderId, windowId: string): void {
  const leasePath = getDrainLeasePath(provider);
  try {
    if (!fs.existsSync(leasePath)) return;
    const parsed = JSON.parse(fs.readFileSync(leasePath, 'utf8')) as Partial<DrainLeasePayload>;
    if (!parsed?.windowId || parsed.windowId === windowId) {
      fs.unlinkSync(leasePath);
    }
  } catch {}
}

export function readForeignDrainLease(
  provider: ActiveProviderId,
  ownWindowId: string,
  activeFromProfileId: string | null,
  now = Date.now(),
  maxAgeMs = DRAIN_LEASE_MAX_MS
): DrainLeasePayload | null {
  const leasePath = getDrainLeasePath(provider);
  try {
    if (!fs.existsSync(leasePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(leasePath, 'utf8')) as Partial<DrainLeasePayload>;
    if (
      !parsed ||
      typeof parsed.windowId !== 'string' ||
      !parsed.windowId ||
      typeof parsed.pid !== 'number' ||
      typeof parsed.leasedAt !== 'number' ||
      !Number.isFinite(parsed.leasedAt) ||
      typeof parsed.toProfileId !== 'string'
    ) {
      return null;
    }
    if (parsed.windowId === ownWindowId) {
      return null;
    }
    const ageMs = now - parsed.leasedAt;
    if (ageMs < -5000 || ageMs > maxAgeMs || !isPidAliveCrossOs(parsed.pid)) {
      try {
        fs.unlinkSync(leasePath);
      } catch {}
      return null;
    }
    if (
      activeFromProfileId &&
      parsed.fromProfileId &&
      parsed.fromProfileId !== activeFromProfileId
    ) {
      return null;
    }
    return {
      windowId: parsed.windowId,
      pid: parsed.pid,
      fromProfileId: typeof parsed.fromProfileId === 'string' ? parsed.fromProfileId : null,
      toProfileId: parsed.toProfileId,
      leasedAt: parsed.leasedAt
    };
  } catch {
    return null;
  }
}

export function writeCodexDrainLease(lease: CodexDrainLeasePayload): void {
  writeDrainLease('codex', lease);
}

export function writeAntigravityCutSignal(signal: AntigravityCutSignalPayload): void {
  try {
    writeAtomicJsonFileSync(getAntigravityCutSignalPath(), signal);
  } catch {}
}

export function clearAntigravityCutSignal(signalId?: string): void {
  const signalPath = getAntigravityCutSignalPath();
  try {
    if (!fs.existsSync(signalPath)) return;
    if (signalId) {
      const parsed = JSON.parse(
        fs.readFileSync(signalPath, 'utf8')
      ) as Partial<AntigravityCutSignalPayload>;
      if (parsed?.id && parsed.id !== signalId) {
        return;
      }
    }
    fs.unlinkSync(signalPath);
  } catch {}
}

export function readForeignAntigravityCutSignal(
  ownWindowId: string,
  expectedTargetEmail: string | null,
  lastConsumedId: string | null = null,
  now = Date.now(),
  maxAgeMs = ANTIGRAVITY_CUT_SIGNAL_MAX_MS
): AntigravityCutSignalPayload | null {
  const signalPath = getAntigravityCutSignalPath();
  try {
    if (!fs.existsSync(signalPath)) return null;
    const parsed = JSON.parse(
      fs.readFileSync(signalPath, 'utf8')
    ) as Partial<AntigravityCutSignalPayload>;
    if (
      !parsed ||
      typeof parsed.id !== 'string' ||
      !parsed.id ||
      typeof parsed.originWindowId !== 'string' ||
      !parsed.originWindowId ||
      typeof parsed.originPid !== 'number' ||
      typeof parsed.targetEmail !== 'string' ||
      !parsed.targetEmail.trim() ||
      typeof parsed.createdAt !== 'number' ||
      !Number.isFinite(parsed.createdAt)
    ) {
      return null;
    }
    const ageMs = now - parsed.createdAt;
    if (ageMs < -5000 || ageMs > maxAgeMs) {
      try {
        fs.unlinkSync(signalPath);
      } catch {}
      return null;
    }
    if (parsed.originWindowId === ownWindowId) {
      return null;
    }
    if (lastConsumedId && parsed.id === lastConsumedId) {
      return null;
    }
    const normTarget = parsed.targetEmail.trim().toLowerCase();
    if (
      expectedTargetEmail &&
      expectedTargetEmail.trim().toLowerCase() !== normTarget
    ) {
      return null;
    }
    const triggerKind: 'cut_now' | 'usage_limit' | 'autopilot' =
      parsed.triggerKind === 'usage_limit' || parsed.triggerKind === 'autopilot'
        ? parsed.triggerKind
        : 'cut_now';
    return {
      id: parsed.id,
      originWindowId: parsed.originWindowId,
      originPid: parsed.originPid,
      fromEmail: typeof parsed.fromEmail === 'string' && parsed.fromEmail.trim()
        ? parsed.fromEmail.trim().toLowerCase()
        : null,
      targetEmail: normTarget,
      targetProfileName:
        typeof parsed.targetProfileName === 'string' && parsed.targetProfileName.trim()
          ? parsed.targetProfileName.trim()
          : parsed.targetEmail.trim(),
      triggerKind,
      isAutoFailover: Boolean(parsed.isAutoFailover),
      committed: Boolean(parsed.committed),
      createdAt: parsed.createdAt
    };
  } catch {
    return null;
  }
}

export function clearCodexDrainLease(windowId: string): void {
  clearDrainLease('codex', windowId);
}

export function readForeignCodexDrainLease(
  ownWindowId: string,
  activeFromProfileId: string | null,
  now = Date.now(),
  maxAgeMs = CODEX_DRAIN_LEASE_MAX_MS
): CodexDrainLeasePayload | null {
  return readForeignDrainLease('codex', ownWindowId, activeFromProfileId, now, maxAgeMs);
}

export function readRecentFailoverStamp(provider: ActiveProviderId): FailoverStampPayload | null {
  const stampPath = getFailoverStampPath(provider);
  try {
    if (!fs.existsSync(stampPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(stampPath, 'utf8')) as Partial<FailoverStampPayload>;
    if (
      parsed &&
      typeof parsed.completedAt === 'number' &&
      Number.isFinite(parsed.completedAt) &&
      typeof parsed.toProfileId === 'string'
    ) {
      return {
        windowId: typeof parsed.windowId === 'string' ? parsed.windowId : '',
        pid: typeof parsed.pid === 'number' ? parsed.pid : 0,
        fromProfileId: typeof parsed.fromProfileId === 'string' ? parsed.fromProfileId : null,
        toProfileId: parsed.toProfileId,
        reason: typeof parsed.reason === 'string' ? parsed.reason : '',
        completedAt: parsed.completedAt
      };
    }
  } catch {}
  return null;
}

/**
 * Mirrors `agy`'s `NewCompositeTokenStorage` / `shouldBypassKeyring` detectors across
 * Windows, macOS, and Linux so `~/.gemini/jetski-standalone-oauth-token` is populated
 * whenever `agy` falls back to `fileTokenStorage` (keyring unavailable, explicit override,
 * `*-keyring-unavailable` timeout marker, headless Linux without D-Bus, SSH, WSL, or container).
 */
export function shouldWriteAntigravityFileTokenStore(
  geminiDir: string,
  keyringWriteOk: boolean,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  hasDockerEnv?: boolean
): boolean {
  if (!keyringWriteOk) return true;
  const forceFileEnv = String(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE || '').trim().toLowerCase();
  if (forceFileEnv === 'true' || forceFileEnv === '1' || forceFileEnv === 't') {
    return true;
  }
  try {
    if (fs.existsSync(geminiDir)) {
      const entries = fs.readdirSync(geminiDir);
      if (entries.some((name) => name.endsWith('-keyring-unavailable'))) {
        return true;
      }
    }
  } catch {}
  if (platform === 'linux') {
    if (!(env.DBUS_SESSION_BUS_ADDRESS || '').trim()) return true;
    if (env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) return true;
    if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) return true;
    if (env.container) return true;
    if (hasDockerEnv !== undefined) {
      if (hasDockerEnv) return true;
    } else {
      try {
        if (fs.existsSync('/.dockerenv')) return true;
      } catch {}
    }
  }
  return false;
}

export class Vault {
  private keyring: KeyringManager;
  private cachedLiveSession: LiveSessionInfo | null = null;
  private cachedLiveSessionTime = 0;

  constructor(keyring: KeyringManager) {
    this.keyring = keyring;
    this.ensureDirectories();
  }

  public isLinuxSecretToolMissing(): boolean {
    return Boolean(this.keyring?.lastLinuxSecretToolMissing);
  }

  public invalidateLiveSessionCache(): void {
    this.cachedLiveSession = null;
    this.cachedLiveSessionTime = 0;
  }

  public ensureDirectories(): void {
    const profilesDir = getProfilesDir();
    if (!fs.existsSync(profilesDir)) {
      fs.mkdirSync(profilesDir, { recursive: true, mode: 0o700 });
    }
  }

  private getSafeProfileFolder(id: string): string | null {
    try {
      return resolveSafeProfileSubdir(getProfilesDir(), id);
    } catch {
      return null;
    }
  }

  private parseDiskSessionState(): {
    email: string | null;
    tokenExpiryDate: number | null;
    hasOAuthCreds: boolean;
    hasRefreshToken: boolean;
  } {
    let email: string | null = null;
    let tokenExpiryDate: number | null = null;
    let hasOAuthCreds = false;
    let hasRefreshToken = false;

    const accountsPath = getActiveGoogleAccountsPath();
    if (fs.existsSync(accountsPath)) {
      try {
        const raw = fs.readFileSync(accountsPath, 'utf8');
        const parsed = JSON.parse(raw);
        if (typeof parsed?.active === 'string' && parsed.active.trim()) {
          email = parsed.active.trim();
        }
      } catch {}
    }

    const oauthPath = getActiveOAuthCredsPath();
    if (fs.existsSync(oauthPath)) {
      try {
        const raw = fs.readFileSync(oauthPath, 'utf8');
        const parsed = JSON.parse(raw);
        hasOAuthCreds = true;
        if (parsed?.refresh_token) {
          hasRefreshToken = true;
        }
        if (typeof parsed?.expiry_date === 'number') {
          tokenExpiryDate = parsed.expiry_date;
        }
      } catch {}
    }

    return { email, tokenExpiryDate, hasOAuthCreds, hasRefreshToken };
  }

  private applyKeyringFallback(
    keyringRaw: string | null,
    state: {
      email: string | null;
      tokenExpiryDate: number | null;
      hasOAuthCreds: boolean;
      hasRefreshToken: boolean;
    }
  ): void {
    if (!keyringRaw) return;
    try {
      const parsedKeyring = JSON.parse(keyringRaw);
      const keyringEmail =
        typeof parsedKeyring?.id_token_email === 'string' && parsedKeyring.id_token_email.trim()
          ? parsedKeyring.id_token_email.trim()
          : null;

      if (!state.email && keyringEmail) {
        state.email = keyringEmail;
        // Self-heal google_accounts.json on disk so future calls resolve in 0.05ms without touching PowerShell
        try {
          const accountsPath = getActiveGoogleAccountsPath();
          this.atomicWriteFile(
            accountsPath,
            Buffer.from(JSON.stringify({ active: keyringEmail, old: [] }, null, 2), 'utf8')
          );
        } catch {}
      }

      if (parsedKeyring?.token) {
        state.hasOAuthCreds = true;
        if (parsedKeyring.token.refresh_token) {
          state.hasRefreshToken = true;
        }
        if (typeof parsedKeyring.token.expiry === 'string' && !state.tokenExpiryDate) {
          const parsedTime = new Date(parsedKeyring.token.expiry).getTime();
          if (Number.isFinite(parsedTime)) {
            state.tokenExpiryDate = parsedTime;
          }
        }
        // Self-heal missing/mismatched oauth_creds.json on disk if keyring holds a valid token
        const oauthPath = getActiveOAuthCredsPath();
        let shouldWriteOAuth = !fs.existsSync(oauthPath) && Boolean(parsedKeyring.token.access_token);
        if (!shouldWriteOAuth && fs.existsSync(oauthPath) && parsedKeyring.token.refresh_token) {
          try {
            const diskOAuth = JSON.parse(fs.readFileSync(oauthPath, 'utf8'));
            if (
              diskOAuth?.refresh_token &&
              diskOAuth.refresh_token !== parsedKeyring.token.refresh_token &&
              parsedKeyring.token.access_token
            ) {
              // Keyring belongs to a newer account while oauth_creds.json wasn't rotated yet
              shouldWriteOAuth = true;
            }
          } catch {}
        }
        if (shouldWriteOAuth && parsedKeyring.token.access_token) {
          try {
            const synthesized = this.synthesizeOAuthCredsFromKeyring(parsedKeyring);
            if (synthesized) {
              this.atomicWriteFile(oauthPath, Buffer.from(JSON.stringify(synthesized, null, 2), 'utf8'));
            }
          } catch {}
        }
      }
    } catch {}
  }

  private synthesizeOAuthCredsFromKeyring(parsedKeyring: any): Record<string, any> | null {
    const tok = parsedKeyring?.token;
    if (!tok || (!tok.access_token && !tok.refresh_token)) return null;
    const expiryMs =
      typeof tok.expiry === 'string' && Number.isFinite(new Date(tok.expiry).getTime())
        ? new Date(tok.expiry).getTime()
        : Date.now() + 3600 * 1000;
    return {
      access_token: tok.access_token || '',
      refresh_token: tok.refresh_token || '',
      token_type: tok.token_type || 'Bearer',
      expiry_date: expiryMs
    };
  }

  private getActiveStandaloneTokenPath(): string {
    return path.join(path.dirname(getActiveOAuthCredsPath()), 'jetski-standalone-oauth-token');
  }

  private readActiveStandaloneToken(): string | null {
    const standalonePath = this.getActiveStandaloneTokenPath();
    if (!fs.existsSync(standalonePath)) return null;
    try {
      const raw = fs.readFileSync(standalonePath, 'utf8').trim();
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (parsed?.token && (parsed.token.access_token || parsed.token.refresh_token)) {
        return raw;
      }
    } catch {}
    return null;
  }

  private readActiveStoredToken(): string | null {
    const geminiDir = path.dirname(getActiveOAuthCredsPath());
    if (shouldWriteAntigravityFileTokenStore(geminiDir, true)) {
      return this.readActiveStandaloneToken() ?? this.keyring.read();
    }
    return this.keyring.read() ?? this.readActiveStandaloneToken();
  }

  private async readActiveStoredTokenAsync(): Promise<string | null> {
    const geminiDir = path.dirname(getActiveOAuthCredsPath());
    if (shouldWriteAntigravityFileTokenStore(geminiDir, true)) {
      return this.readActiveStandaloneToken() ?? (await this.keyring.readAsync());
    }
    return (await this.keyring.readAsync()) ?? this.readActiveStandaloneToken();
  }

  public getLiveSessionInfo(force = false): LiveSessionInfo {
    const now = Date.now();
    if (!force && this.cachedLiveSession && now - this.cachedLiveSessionTime < 4000) {
      return this.cachedLiveSession;
    }

    const disk = this.parseDiskSessionState();
    const geminiDir = path.dirname(getActiveOAuthCredsPath());

    // Query OS Keyring / standalone fileTokenStorage fallback when disk info is incomplete
    // or when agy is running in fileTokenStorage mode (headless Linux, SSH, WSL, container).
    if (!disk.email || !disk.hasOAuthCreds || shouldWriteAntigravityFileTokenStore(geminiDir, true)) {
      const keyringRaw = this.readActiveStoredToken();
      this.applyKeyringFallback(keyringRaw, disk);
    }

    const isExpired =
      disk.hasOAuthCreds &&
      !disk.hasRefreshToken &&
      disk.tokenExpiryDate !== null &&
      disk.tokenExpiryDate <= now;

    this.cachedLiveSession = {
      email: disk.email,
      hasOAuthCreds: disk.hasOAuthCreds,
      tokenExpiryDate: disk.tokenExpiryDate,
      isExpired
    };
    this.cachedLiveSessionTime = now;

    return this.cachedLiveSession;
  }

  public async getLiveSessionInfoAsync(force = false): Promise<LiveSessionInfo> {
    const now = Date.now();
    if (!force && this.cachedLiveSession && now - this.cachedLiveSessionTime < 4000) {
      return this.cachedLiveSession;
    }

    const disk = this.parseDiskSessionState();
    const geminiDir = path.dirname(getActiveOAuthCredsPath());

    if (!disk.email || !disk.hasOAuthCreds || shouldWriteAntigravityFileTokenStore(geminiDir, true)) {
      const keyringRaw = await this.readActiveStoredTokenAsync();
      this.applyKeyringFallback(keyringRaw, disk);
    }

    const isExpired =
      disk.hasOAuthCreds &&
      !disk.hasRefreshToken &&
      disk.tokenExpiryDate !== null &&
      disk.tokenExpiryDate <= now;

    this.cachedLiveSession = {
      email: disk.email,
      hasOAuthCreds: disk.hasOAuthCreds,
      tokenExpiryDate: disk.tokenExpiryDate,
      isExpired
    };
    this.cachedLiveSessionTime = now;

    return this.cachedLiveSession;
  }

  public listProfiles(): ProfileMetadata[] {
    this.ensureDirectories();
    const profilesDir = getProfilesDir();
    const entries = fs.readdirSync(profilesDir, { withFileTypes: true });
    const profiles: ProfileMetadata[] = [];

    for (const entry of entries) {
      if (entry.isDirectory()) {
        const folderPath = path.join(profilesDir, entry.name);
        const metaPath = path.join(folderPath, 'metadata.json');
        if (fs.existsSync(metaPath)) {
          try {
            const raw = fs.readFileSync(metaPath, 'utf8');
            const parsed = JSON.parse(raw) as ProfileMetadata;
            const hasCreds =
              fs.existsSync(path.join(folderPath, 'oauth_creds.json')) ||
              fs.existsSync(path.join(folderPath, 'keyring_credential.json'));
            const emailNorm = (parsed.email || '').trim();
            if ((!emailNorm || emailNorm === 'Unknown') && !hasCreds) {
              try {
                fs.rmSync(folderPath, { recursive: true, force: true });
              } catch {}
              continue;
            }
            profiles.push(parsed);
          } catch {
            // Skip damaged metadata
          }
        }
      }
    }

    profiles.sort((a, b) => b.updatedAt - a.updatedAt);

    // Deduplicate any profiles sharing the same non-Unknown email (keeping the newest/credentialed entry)
    const seenEmails = new Map<string, ProfileMetadata>();
    const deduped: ProfileMetadata[] = [];
    const prunedMap = new Map<string, string>();
    for (const p of profiles) {
      const emailKey = (p.email || '').trim().toLowerCase();
      if (!emailKey || emailKey === 'unknown') {
        deduped.push(p);
        continue;
      }
      const prev = seenEmails.get(emailKey);
      if (!prev) {
        seenEmails.set(emailKey, p);
        deduped.push(p);
      } else {
        const prevHasRt = Boolean(this.getProfileRefreshToken(prev.id));
        const currHasRt = Boolean(this.getProfileRefreshToken(p.id));
        if (!prevHasRt && currHasRt) {
          // Promote the entry that actually has a refresh token
          const idx = deduped.indexOf(prev);
          if (idx >= 0) deduped[idx] = p;
          seenEmails.set(emailKey, p);
          if (!fs.existsSync(getProfileCliHomeDir('antigravity', prev.id))) {
            try {
              fs.rmSync(path.join(profilesDir, prev.id), { recursive: true, force: true });
              prunedMap.set(prev.id, p.id);
            } catch {}
          }
        } else if (!fs.existsSync(getProfileCliHomeDir('antigravity', p.id))) {
          try {
            fs.rmSync(path.join(profilesDir, p.id), { recursive: true, force: true });
            prunedMap.set(p.id, prev.id);
          } catch {}
        }
      }
    }

    if (prunedMap.size > 0) {
      try {
        const state = this.getState();
        let stateChanged = false;
        const patch: Partial<CharlierState> = {};
        if (state.activeProfileId && prunedMap.has(state.activeProfileId)) {
          patch.activeProfileId = prunedMap.get(state.activeProfileId)!;
          stateChanged = true;
        }
        const rail = state.failoverRail?.antigravity;
        if (rail && Array.isArray(rail.queue) && rail.queue.some((id) => prunedMap.has(id))) {
          const seenQ = new Set<string>();
          const nextQueue: string[] = [];
          for (const id of rail.queue) {
            const mapped = prunedMap.get(id) ?? id;
            if (!seenQ.has(mapped)) {
              seenQ.add(mapped);
              nextQueue.push(mapped);
            }
          }
          patch.failoverRail = {
            ...state.failoverRail,
            antigravity: { ...rail, queue: nextQueue }
          };
          stateChanged = true;
        }
        if (stateChanged) {
          this.saveState(patch);
        }
      } catch {}
    }

    return deduped.map((p) => this.sanitizeLoadedProfile(p));
  }

  private sanitizeLoadedProfile(meta: ProfileMetadata): ProfileMetadata {
    if (!meta || !meta.cachedQuota) return meta;
    let cq: CachedQuotaMetric = { ...meta.cachedQuota };
    let needsDiskSelfHeal = false;
    if (isUnverifiedPlaceholderProQuota(cq, meta.authStatus, meta.planOverride)) {
      cq = sanitizeUnverifiedAntigravityQuota(cq, meta.authStatus, meta.planOverride) || cq;
      needsDiskSelfHeal = true;
    }
    const effectivePlan = String(meta.planOverride || cq.plan || 'FREE').toUpperCase();
    cq.argon = '--';
    delete cq.argonReset;
    if (cq.carbon === 'incl.' || effectivePlan === 'FREE') {
      delete cq.carbon;
      delete cq.carbonReset;
    }
    if (effectivePlan === 'FREE') {
      cq.claudeGpt = '--';
      delete cq.claude5h;
      delete cq.claude5hReset;
      delete cq.claude7d;
      delete cq.claude7dReset;
      delete cq.claudeReset;
    }
    const sanitized: ProfileMetadata = { ...meta, cachedQuota: cq };
    if (needsDiskSelfHeal && meta.id) {
      try {
        const folder = this.getSafeProfileFolder(meta.id);
        if (folder) {
          const metaPath = path.join(folder, 'metadata.json');
          if (fs.existsSync(metaPath)) {
            this.atomicWriteFile(metaPath, Buffer.from(JSON.stringify(sanitized, null, 2), 'utf8'));
          }
        }
      } catch {}
    }
    return sanitized;
  }

  public getProfile(id: string): ProfileMetadata | null {
    const folder = this.getSafeProfileFolder(id);
    if (!folder) return null;
    const metaPath = path.join(folder, 'metadata.json');
    if (!fs.existsSync(metaPath)) {
      return null;
    }
    try {
      return this.sanitizeLoadedProfile(
        JSON.parse(fs.readFileSync(metaPath, 'utf8')) as ProfileMetadata
      );
    } catch {
      return null;
    }
  }

  public getState(): CharlierState {
    const stateFile = getStateFilePath();
    if (fs.existsSync(stateFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as CharlierState;
        return {
          ...parsed,
          selectedProviderByHost: parsed.selectedProviderByHost ?? {},
          failoverRail: parsed.failoverRail ?? {}
        };
      } catch {
        // Fallback
      }
    }
    return { activeProfileId: null, selectedProviderByHost: {}, failoverRail: {}, lastUpdated: 0 };
  }

  public saveState(state: Partial<CharlierState>): void {
    const stateFile = getStateFilePath();
    const dir = path.dirname(stateFile);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const lockPath = `${stateFile}.lock`;
    let lockFd: number | null = null;
    for (let attempt = 0; attempt < 40; attempt++) {
      try {
        lockFd = fs.openSync(lockPath, 'wx', 0o600);
        break;
      } catch (err: any) {
        if (err?.code === 'EEXIST') {
          try {
            const st = fs.statSync(lockPath);
            if (Date.now() - st.mtimeMs > 5000) {
              fs.unlinkSync(lockPath);
              continue;
            }
          } catch {}
          // Tight cross-process spin wait (~2ms) before re-acquiring
          const until = Date.now() + 3;
          while (Date.now() < until) {}
          continue;
        }
        break;
      }
    }
    try {
      const current = this.getState();
      const mergedHostMap =
        state.selectedProviderByHost || current.selectedProviderByHost
          ? {
              ...(current.selectedProviderByHost || {}),
              ...(state.selectedProviderByHost || {})
            }
          : undefined;
      const mergedFailoverRail =
        state.failoverRail || current.failoverRail
          ? {
              ...(current.failoverRail || {}),
              ...(state.failoverRail || {})
            }
          : undefined;
      const merged: CharlierState = {
        ...current,
        ...state,
        ...(mergedHostMap ? { selectedProviderByHost: mergedHostMap } : {}),
        ...(mergedFailoverRail ? { failoverRail: mergedFailoverRail } : {}),
        lastUpdated: state.lastUpdated ?? Date.now()
      };
      this.atomicWriteFile(stateFile, Buffer.from(JSON.stringify(merged, null, 2), 'utf8'));
    } finally {
      if (lockFd !== null) {
        try {
          fs.closeSync(lockFd);
        } catch {}
        try {
          fs.unlinkSync(lockPath);
        } catch {}
      }
    }
  }

  public getFailoverRail(provider: ActiveProviderId): FailoverRailConfig {
    const entry = this.getState().failoverRail?.[provider];
    const queue = Array.isArray(entry?.queue)
      ? Array.from(
          new Set(
            entry.queue
              .filter((id): id is string => typeof id === 'string')
              .map((id) => id.trim())
              .filter(Boolean)
          )
        )
      : [];
    return {
      enabled: Boolean(entry?.enabled),
      queue
    };
  }

  public setFailoverRail(
    provider: ActiveProviderId,
    rail: FailoverRailConfig
  ): FailoverRailConfig {
    const normalized: FailoverRailConfig = {
      enabled: Boolean(rail.enabled),
      queue: Array.isArray(rail.queue)
        ? Array.from(
            new Set(
              rail.queue
                .filter((id): id is string => typeof id === 'string')
                .map((id) => id.trim())
                .filter(Boolean)
            )
          )
        : []
    };
    this.saveState({
      failoverRail: { [provider]: normalized },
      lastUpdated: Date.now()
    });
    return normalized;
  }

  public pruneProfileFromFailoverRail(provider: ActiveProviderId, profileId: string): boolean {
    const current = this.getFailoverRail(provider);
    if (!current.queue.includes(profileId)) return false;
    const nextQueue = current.queue.filter((id) => id !== profileId);
    this.setFailoverRail(provider, {
      enabled: nextQueue.length > 0 ? current.enabled : false,
      queue: nextQueue
    });
    return true;
  }

  public setSelectedProvider(provider: ActiveProviderId): void {
    this.saveState({ selectedProvider: provider, lastUpdated: Date.now() });
  }

  public setSelectedProviderForHost(
    host: 'antigravity' | 'vscode',
    provider: ActiveProviderId
  ): void {
    this.saveState({
      ...(host === 'vscode' ? { selectedProvider: provider } : {}),
      selectedProviderByHost: { [host]: provider },
      lastUpdated: Date.now()
    });
  }

  public setActiveCodexProfileId(id: string | null): void {
    this.saveState({ activeCodexProfileId: id, lastUpdated: Date.now() });
  }

  private persistProfileFiles(
    id: string,
    name: string,
    resolvedEmail: string,
    live: LiveSessionInfo,
    keyringSecret: string | null,
    existing: ProfileMetadata | null,
    liveMetric?: CachedQuotaMetric | null
  ): ProfileMetadata {
    const accountsPath = getActiveGoogleAccountsPath();
    const oauthPath = getActiveOAuthCredsPath();

    const profileFolder = resolveSafeProfileSubdir(getProfilesDir(), id);
    if (!fs.existsSync(profileFolder)) {
      fs.mkdirSync(profileFolder, { recursive: true, mode: 0o700 });
    }

    const targetAccounts = path.join(profileFolder, 'google_accounts.json');
    const targetOAuth = path.join(profileFolder, 'oauth_creds.json');
    const targetKeyring = path.join(profileFolder, 'keyring_credential.json');
    const targetMeta = path.join(profileFolder, 'metadata.json');

    // Never store an empty active email in google_accounts.json
    const validEmail = resolvedEmail && resolvedEmail !== 'Unknown' ? resolvedEmail : existing?.email || '';
    const cleanAccountsPayload = JSON.stringify({ active: validEmail, old: [] }, null, 2);
    this.atomicWriteFile(targetAccounts, Buffer.from(cleanAccountsPayload, 'utf8'));

    // Also ensure active google_accounts.json is healed if it matches
    if (validEmail) {
      try {
        this.atomicWriteFile(accountsPath, Buffer.from(cleanAccountsPayload, 'utf8'));
      } catch {}
    }

    if (fs.existsSync(oauthPath)) {
      this.atomicWriteFile(targetOAuth, fs.readFileSync(oauthPath));
    } else if (keyringSecret) {
      try {
        const parsedKr = JSON.parse(keyringSecret);
        const synthesized = this.synthesizeOAuthCredsFromKeyring(parsedKr);
        if (synthesized) {
          this.atomicWriteFile(targetOAuth, Buffer.from(JSON.stringify(synthesized, null, 2), 'utf8'));
        }
      } catch {}
    }

    if (keyringSecret) {
      this.atomicWriteFile(targetKeyring, Buffer.from(keyringSecret, 'utf8'));
    }

    const now = Date.now();
    const prevRt = existing ? this.getProfileRefreshToken(id) : null;
    let nextRt: string | null = null;
    if (keyringSecret) {
      try {
        const parsedKr = JSON.parse(keyringSecret);
        if (parsedKr?.token?.refresh_token) {
          nextRt = String(parsedKr.token.refresh_token);
        }
      } catch {}
    }
    if (!nextRt && fs.existsSync(targetOAuth)) {
      try {
        const parsedOAuth = JSON.parse(fs.readFileSync(targetOAuth, 'utf8'));
        if (parsedOAuth?.refresh_token) {
          nextRt = String(parsedOAuth.refresh_token);
        }
      } catch {}
    }
    const isUnverifiedLive = live.authStatus === 'unverified';
    const isBrokenLive = live.authStatus === 'revoked' || live.authStatus === 'expired';
    const preserveUnverifiedExisting = Boolean(
      !isUnverifiedLive &&
        !isBrokenLive &&
        existing?.authStatus === 'unverified' &&
        live.authStatus !== 'ok' &&
        !liveMetric
    );
    const preserveRevokedStatus = Boolean(
      !isUnverifiedLive &&
        !isBrokenLive &&
        existing &&
        (existing.authStatus === 'revoked' || existing.authStatus === 'expired') &&
        ((!prevRt && !nextRt) || (Boolean(prevRt) && nextRt === prevRt))
    );
    const resolvedAuthStatus: AuthHealthStatus = isBrokenLive
      ? live.authStatus!
      : isUnverifiedLive
        ? 'unverified'
        : preserveUnverifiedExisting
          ? 'unverified'
          : preserveRevokedStatus
            ? existing!.authStatus!
            : 'ok';
    const resolvedErrorCode = isBrokenLive
      ? live.authErrorCode || existing?.authErrorCode
      : isUnverifiedLive
        ? live.authErrorCode || 'VALIDATION_REQUIRED'
        : preserveUnverifiedExisting || preserveRevokedStatus
          ? existing?.authErrorCode
          : undefined;
    const resolvedErrorMessage = isBrokenLive
      ? live.authErrorMessage || existing?.authErrorMessage
      : isUnverifiedLive
        ? live.authErrorMessage || 'Verify your account to continue.'
        : preserveUnverifiedExisting || preserveRevokedStatus
          ? existing?.authErrorMessage
          : undefined;
    const resolvedValidationUrl = isUnverifiedLive
      ? live.validationUrl || existing?.validationUrl
      : preserveUnverifiedExisting
        ? existing?.validationUrl
        : undefined;

    const cachedQuotaToKeep =
      liveMetric &&
      (!existing?.cachedQuota ||
        liveMetric.updatedAt >= (existing.cachedQuota.updatedAt || 0))
        ? liveMetric
        : existing?.cachedQuota;

    const metadata: ProfileMetadata = {
      id,
      name: name.trim(),
      email: validEmail || 'Unknown',
      createdAt: existing ? existing.createdAt : now,
      updatedAt: now,
      tokenExpiryDate: live.tokenExpiryDate || existing?.tokenExpiryDate,
      authStatus: resolvedAuthStatus,
      authCheckedAt:
        preserveRevokedStatus || preserveUnverifiedExisting
          ? existing!.authCheckedAt || now
          : now,
      ...(resolvedErrorCode ? { authErrorCode: resolvedErrorCode } : {}),
      ...(resolvedErrorMessage ? { authErrorMessage: resolvedErrorMessage } : {}),
      ...(resolvedValidationUrl ? { validationUrl: resolvedValidationUrl } : {}),
      ...(existing?.planOverride ? { planOverride: existing.planOverride } : {}),
      ...(cachedQuotaToKeep ? { cachedQuota: cachedQuotaToKeep } : {})
    };

    this.atomicWriteFile(targetMeta, Buffer.from(JSON.stringify(metadata, null, 2), 'utf8'));
    this.saveState({ activeProfileId: id, lastUpdated: now });
    this.invalidateLiveSessionCache();

    return metadata;
  }

  public updateProfileCredentials(id: string, newName?: string): ProfileMetadata {
    const existing = this.getProfile(id);
    if (!existing) {
      throw new Error(`Profile "${id}" does not exist.`);
    }

    const live = this.getLiveSessionInfo();
    const keyringSecret = this.readActiveStoredToken();
    const targetName = newName && newName.trim() ? newName.trim() : existing.name;
    const resolvedEmail = live.email || existing.email;

    return this.persistProfileFiles(id, targetName, resolvedEmail, live, keyringSecret, existing);
  }

  public async updateProfileCredentialsAsync(
    id: string,
    newName?: string,
    liveMetric?: CachedQuotaMetric | null,
    sessionHint?: Partial<LiveSessionInfo>
  ): Promise<ProfileMetadata> {
    const existing = this.getProfile(id);
    if (!existing) {
      throw new Error(`Profile "${id}" does not exist.`);
    }

    const baseLive = await this.getLiveSessionInfoAsync();
    const live: LiveSessionInfo = {
      ...baseLive,
      ...(sessionHint?.email ? { email: sessionHint.email } : {}),
      ...(sessionHint?.authStatus ? { authStatus: sessionHint.authStatus } : {}),
      ...(sessionHint?.authErrorCode ? { authErrorCode: sessionHint.authErrorCode } : {}),
      ...(sessionHint?.authErrorMessage ? { authErrorMessage: sessionHint.authErrorMessage } : {}),
      ...(sessionHint?.validationUrl ? { validationUrl: sessionHint.validationUrl } : {})
    };
    const keyringSecret = await this.readActiveStoredTokenAsync();
    const targetName = newName && newName.trim() ? newName.trim() : existing.name;
    const resolvedEmail = live.email || existing.email;

    return this.persistProfileFiles(
      id,
      targetName,
      resolvedEmail,
      live,
      keyringSecret,
      existing,
      liveMetric
    );
  }

  private hasValidOAuthFile(oauthPath: string): boolean {
    if (!fs.existsSync(oauthPath)) return false;
    try {
      const parsed = JSON.parse(fs.readFileSync(oauthPath, 'utf8'));
      return Boolean(parsed?.refresh_token || parsed?.access_token);
    } catch {
      return false;
    }
  }

  public saveCurrentAsProfile(
    name: string,
    sessionHint?: Partial<LiveSessionInfo>
  ): ProfileMetadata {
    const baseLive = this.getLiveSessionInfo();
    const live: LiveSessionInfo = {
      ...baseLive,
      ...(sessionHint?.email ? { email: sessionHint.email } : {}),
      ...(sessionHint?.authStatus ? { authStatus: sessionHint.authStatus } : {}),
      ...(sessionHint?.authErrorCode ? { authErrorCode: sessionHint.authErrorCode } : {}),
      ...(sessionHint?.authErrorMessage ? { authErrorMessage: sessionHint.authErrorMessage } : {}),
      ...(sessionHint?.validationUrl ? { validationUrl: sessionHint.validationUrl } : {})
    };
    const oauthPath = getActiveOAuthCredsPath();
    const keyringSecret = this.readActiveStoredToken();
    const hasCreds = this.hasValidOAuthFile(oauthPath) || Boolean(keyringSecret);
    const resolvedEmail = (live.email || '').trim();

    if (!hasCreds && (!resolvedEmail || resolvedEmail === 'Unknown')) {
      throw new Error('No active Antigravity credentials found to save.');
    }
    if (!resolvedEmail || resolvedEmail === 'Unknown') {
      throw new Error(
        'Cannot save profile: active Antigravity account email is unavailable.'
      );
    }

    const profiles = this.listProfiles();
    const existingByEmail = profiles.find(
      (p) => p.email.toLowerCase() === resolvedEmail.toLowerCase()
    );
    if (existingByEmail) {
      return this.persistProfileFiles(
        existingByEmail.id,
        name,
        resolvedEmail,
        live,
        keyringSecret,
        existingByEmail
      );
    }

    let id = this.slugify(name);
    let existingById = this.getProfile(id);
    if (
      existingById &&
      existingById.email.toLowerCase() !== resolvedEmail.toLowerCase()
    ) {
      let suffix = 2;
      while (this.getProfile(`${id}-${suffix}`)) {
        suffix++;
      }
      id = `${id}-${suffix}`;
      existingById = null;
    }
    return this.persistProfileFiles(
      id,
      name,
      resolvedEmail,
      live,
      keyringSecret,
      existingById
    );
  }

  public async saveCurrentAsProfileAsync(
    name: string,
    liveMetric?: CachedQuotaMetric | null,
    sessionHint?: Partial<LiveSessionInfo>
  ): Promise<ProfileMetadata> {
    const baseLive = await this.getLiveSessionInfoAsync();
    const live: LiveSessionInfo = {
      ...baseLive,
      ...(sessionHint?.email ? { email: sessionHint.email } : {}),
      ...(sessionHint?.authStatus ? { authStatus: sessionHint.authStatus } : {}),
      ...(sessionHint?.authErrorCode ? { authErrorCode: sessionHint.authErrorCode } : {}),
      ...(sessionHint?.authErrorMessage ? { authErrorMessage: sessionHint.authErrorMessage } : {}),
      ...(sessionHint?.validationUrl ? { validationUrl: sessionHint.validationUrl } : {})
    };
    const oauthPath = getActiveOAuthCredsPath();
    const keyringSecret = await this.readActiveStoredTokenAsync();
    const hasCreds = this.hasValidOAuthFile(oauthPath) || Boolean(keyringSecret);
    const resolvedEmail = (live.email || '').trim();

    if (!hasCreds && (!resolvedEmail || resolvedEmail === 'Unknown')) {
      throw new Error('No active Antigravity credentials found to save.');
    }
    if (!resolvedEmail || resolvedEmail === 'Unknown') {
      throw new Error(
        'Cannot save profile: active Antigravity account email is unavailable.'
      );
    }

    const profiles = this.listProfiles();
    let existingMatch = profiles.find(
      (p) => p.email.toLowerCase() === resolvedEmail.toLowerCase()
    );
    if (!existingMatch) {
      const activeRt = await this.getActiveSessionRefreshTokenAsync();
      if (activeRt) {
        existingMatch = profiles.find(
          (p) => this.getProfileRefreshToken(p.id) === activeRt
        );
      }
    }
    if (existingMatch) {
      return this.persistProfileFiles(
        existingMatch.id,
        name,
        resolvedEmail,
        live,
        keyringSecret,
        existingMatch,
        liveMetric
      );
    }

    let id = this.slugify(name);
    let existingById = this.getProfile(id);
    if (
      existingById &&
      existingById.email.toLowerCase() !== resolvedEmail.toLowerCase()
    ) {
      let suffix = 2;
      while (this.getProfile(`${id}-${suffix}`)) {
        suffix++;
      }
      id = `${id}-${suffix}`;
      existingById = null;
    }
    return this.persistProfileFiles(
      id,
      name,
      resolvedEmail,
      live,
      keyringSecret,
      existingById,
      liveMetric
    );
  }

  /**
   * Automatically saves an active Antigravity session into the vault when its email is not
   * yet stored, preventing Switch / CLI Only from losing an unsaved sign-in.
   * When the active email already exists in the vault, syncs fresh active tokens instead and returns null.
   */
  public async autoSaveUnsavedActiveSessionAsync(
    liveMetric?: CachedQuotaMetric | null,
    sessionHint?: Partial<LiveSessionInfo>
  ): Promise<ProfileMetadata | null> {
    const baseLive = await this.getLiveSessionInfoAsync(true);
    const email = (baseLive.email || sessionHint?.email || '').trim();
    if (!email || email === 'Unknown') {
      return null;
    }
    const existing = this.listProfiles().find(
      (p) => p.email.toLowerCase() === email.toLowerCase()
    );
    if (existing) {
      const mergedLive: LiveSessionInfo = {
        ...baseLive,
        ...(sessionHint?.email ? { email: sessionHint.email } : {}),
        ...(sessionHint?.authStatus ? { authStatus: sessionHint.authStatus } : {}),
        ...(sessionHint?.authErrorCode ? { authErrorCode: sessionHint.authErrorCode } : {}),
        ...(sessionHint?.authErrorMessage ? { authErrorMessage: sessionHint.authErrorMessage } : {}),
        ...(sessionHint?.validationUrl ? { validationUrl: sessionHint.validationUrl } : {})
      };
      await this.syncActiveCredentialsToProfileAsync(existing.id, mergedLive);
      if (liveMetric && liveMetric.updatedAt > (existing.cachedQuota?.updatedAt || 0)) {
        const metaPath = path.join(getProfilesDir(), existing.id, 'metadata.json');
        if (fs.existsSync(metaPath)) {
          try {
            const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as ProfileMetadata;
            meta.cachedQuota = liveMetric;
            this.atomicWriteFile(metaPath, Buffer.from(JSON.stringify(meta, null, 2), 'utf8'));
          } catch {}
        }
      }
      return null;
    }
    const defaultName = email.includes('@') ? email.split('@')[0] : email;
    return this.saveCurrentAsProfileAsync(defaultName, liveMetric, {
      ...sessionHint,
      email
    });
  }

  public async switchProfile(id: string): Promise<ProfileMetadata> {
    try {
      syncAntigravityCliHomeToVault(id);
    } catch {}
    const profileFolder = resolveSafeProfileSubdir(getProfilesDir(), id);
    const sourceAccounts = path.join(profileFolder, 'google_accounts.json');
    const sourceOAuth = path.join(profileFolder, 'oauth_creds.json');
    const sourceKeyring = path.join(profileFolder, 'keyring_credential.json');
    const sourceMeta = path.join(profileFolder, 'metadata.json');

    if (!fs.existsSync(sourceMeta)) {
      throw new Error(`Profile "${id}" does not exist.`);
    }

    const meta = JSON.parse(fs.readFileSync(sourceMeta, 'utf8')) as ProfileMetadata;

    const accountsPath = getActiveGoogleAccountsPath();
    const oauthPath = getActiveOAuthCredsPath();

    // 1. Prepare authoritative google_accounts.json payload and auto-heal the profile copy
    const cleanAccountsPayload = Buffer.from(
      JSON.stringify({ active: meta.email || '', old: [] }, null, 2),
      'utf8'
    );
    try {
      this.atomicWriteFile(sourceAccounts, cleanAccountsPayload);
    } catch {}

    // 2. Inspect profile keyring & oauth snapshots, preferring whichever carries the newer token
    let parsedSourceKr: Record<string, any> | null = null;
    let rawSourceKr: string | null = null;
    let sourceKrExpiryMs = 0;
    if (fs.existsSync(sourceKeyring)) {
      try {
        const rawKr = fs.readFileSync(sourceKeyring, 'utf8');
        const parsedKr = JSON.parse(rawKr);
        if (parsedKr && typeof parsedKr === 'object') {
          rawSourceKr = rawKr;
          parsedSourceKr = parsedKr;
          if (typeof parsedKr?.token?.expiry === 'string') {
            const parsedMs = Date.parse(parsedKr.token.expiry);
            if (Number.isFinite(parsedMs)) sourceKrExpiryMs = parsedMs;
          } else if (typeof parsedKr?.token?.expiry === 'number') {
            sourceKrExpiryMs = parsedKr.token.expiry;
          }
        }
      } catch {}
    }

    let parsedSourceOAuth: Record<string, any> | null = null;
    let rawSourceOAuthBuf: Buffer | null = null;
    let sourceOAuthExpiryMs = 0;
    if (fs.existsSync(sourceOAuth)) {
      try {
        rawSourceOAuthBuf = fs.readFileSync(sourceOAuth);
        const parsedO = JSON.parse(rawSourceOAuthBuf.toString('utf8'));
        if (parsedO && typeof parsedO === 'object') {
          parsedSourceOAuth = parsedO;
          if (typeof parsedO?.expiry_date === 'number' && Number.isFinite(parsedO.expiry_date)) {
            sourceOAuthExpiryMs = parsedO.expiry_date;
          }
        }
      } catch {}
    }

    const krHasCreds = Boolean(
      parsedSourceKr?.token &&
        (parsedSourceKr.token.access_token || parsedSourceKr.token.refresh_token)
    );
    const krIsNewerThanOAuth = Boolean(
      krHasCreds &&
        (!parsedSourceOAuth ||
          (sourceKrExpiryMs > 0 && sourceKrExpiryMs > sourceOAuthExpiryMs + 1000))
    );

    let activeOAuthPayload: Buffer | null = null;
    if (krIsNewerThanOAuth && parsedSourceKr) {
      try {
        const synthesized = this.synthesizeOAuthCredsFromKeyring(parsedSourceKr);
        if (synthesized) {
          const buf = Buffer.from(JSON.stringify(synthesized, null, 2), 'utf8');
          this.atomicWriteFile(sourceOAuth, buf);
          activeOAuthPayload = buf;
          parsedSourceOAuth = synthesized;
          sourceOAuthExpiryMs = synthesized.expiry_date || sourceKrExpiryMs;
        }
      } catch {}
    } else if (rawSourceOAuthBuf) {
      activeOAuthPayload = rawSourceOAuthBuf;
    }

    let keyringPayload: string | null = rawSourceKr;
    if (parsedSourceOAuth) {
      if (!keyringPayload || (sourceOAuthExpiryMs > 0 && sourceOAuthExpiryMs > sourceKrExpiryMs + 1000)) {
        const synthesizedKr = buildAntigravityCliTokenFromOAuth(
          parsedSourceOAuth,
          meta.email,
          parsedSourceKr
        );
        if (synthesizedKr) {
          keyringPayload = synthesizedKr;
          try {
            this.atomicWriteFile(sourceKeyring, Buffer.from(synthesizedKr, 'utf8'));
          } catch {}
        }
      }
    }

    // 3. Commit OS Keyring + standalone token store BEFORE flipping active disk JSONs/state.json.
    // On macOS (`/usr/bin/security`) and Linux (`secret-tool`), keyring writes take ~50-250ms;
    // committing them first guarantees that the moment any sibling window's CredentialWatcher
    // wakes on `oauth_creds.json` / `google_accounts.json` / `state.json`, OS Keyring already
    // holds Account B (preventing stale-Account-A `HasAuthToken` mismatches or fallback resurrection).
    const geminiDir = path.dirname(oauthPath);
    const standaloneTokenPath = path.join(
      geminiDir,
      'jetski-standalone-oauth-token'
    );
    if (keyringPayload) {
      const keyringOk = await this.keyring.writeAsync(keyringPayload);
      if (
        fs.existsSync(standaloneTokenPath) ||
        shouldWriteAntigravityFileTokenStore(geminiDir, keyringOk)
      ) {
        try {
          this.atomicWriteFile(standaloneTokenPath, Buffer.from(keyringPayload, 'utf8'));
        } catch {}
      }
    } else {
      await this.keyring.deleteAsync();
      if (fs.existsSync(standaloneTokenPath)) {
        try {
          fs.unlinkSync(standaloneTokenPath);
        } catch {}
      }
    }

    // 4. Publish active disk credential stores and vault state atomically
    if (activeOAuthPayload) {
      this.atomicWriteFile(oauthPath, activeOAuthPayload);
    } else if (fs.existsSync(oauthPath)) {
      try {
        fs.unlinkSync(oauthPath);
      } catch {}
    }
    this.atomicWriteFile(accountsPath, cleanAccountsPayload);
    this.saveState({ activeProfileId: id, lastUpdated: Date.now() });
    this.invalidateLiveSessionCache();

    return meta;
  }

  public deleteProfile(id: string): void {
    const profileFolder = resolveSafeProfileSubdir(getProfilesDir(), id);
    if (fs.existsSync(profileFolder)) {
      fs.rmSync(profileFolder, { recursive: true, force: true });
    }
    const state = this.getState();
    const agRail = this.getFailoverRail('antigravity');
    const inRail = agRail.queue.includes(id);
    if (state.activeProfileId === id || inRail) {
      const nextAgQueue = agRail.queue.filter((q) => q !== id);
      this.saveState({
        ...(state.activeProfileId === id ? { activeProfileId: null } : {}),
        ...(inRail
          ? {
              failoverRail: {
                antigravity: {
                  enabled: nextAgQueue.length > 0 ? agRail.enabled : false,
                  queue: nextAgQueue
                }
              }
            }
          : {}),
        lastUpdated: Date.now()
      });
    }
    this.invalidateLiveSessionCache();
  }

  public renameProfile(
    id: string,
    newName: string,
    planOverride?: import('./types').UserPlanTier | null
  ): ProfileMetadata {
    const trimmed = newName.trim();
    if (!trimmed) {
      throw new Error('Profile name cannot be empty.');
    }
    const metaPath = path.join(resolveSafeProfileSubdir(getProfilesDir(), id), 'metadata.json');
    if (!fs.existsSync(metaPath)) {
      throw new Error(`Profile "${id}" does not exist.`);
    }
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as ProfileMetadata;
    meta.name = trimmed;
    if (planOverride !== undefined) {
      if (planOverride === null) {
        delete meta.planOverride;
      } else {
        meta.planOverride = planOverride;
        if (meta.cachedQuota) {
          meta.cachedQuota.plan = planOverride;
          meta.cachedQuota.argon = '--';
          delete meta.cachedQuota.argonReset;
          if (planOverride === 'FREE') {
            meta.cachedQuota.claudeGpt = '--';
            meta.cachedQuota.claude5h = '--';
            meta.cachedQuota.claude7d = '--';
            meta.cachedQuota.carbon = undefined;
            delete meta.cachedQuota.carbonReset;
          } else if (meta.cachedQuota.carbon === 'incl.') {
            meta.cachedQuota.carbon = undefined;
            delete meta.cachedQuota.carbonReset;
          }
        }
      }
    }
    meta.updatedAt = Date.now();
    this.atomicWriteFile(metaPath, Buffer.from(JSON.stringify(meta, null, 2), 'utf8'));
    return meta;
  }

  public updateProfileCachedQuota(id: string, cachedQuota: CachedQuotaMetric): void {
    const folder = this.getSafeProfileFolder(id);
    if (!folder) return;
    const metaPath = path.join(folder, 'metadata.json');
    if (!fs.existsSync(metaPath)) return;
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as ProfileMetadata;
      const existingUpdatedAt = meta.cachedQuota?.updatedAt ?? 0;
      const incomingUpdatedAt = cachedQuota.updatedAt ?? 0;
      if (existingUpdatedAt > 0 && incomingUpdatedAt > 0 && incomingUpdatedAt < existingUpdatedAt) {
        return;
      }
      const effectivePlan = meta.planOverride || cachedQuota.plan;
      let nextQuota: CachedQuotaMetric = {
        ...cachedQuota,
        plan: effectivePlan
      };
      if (isUnverifiedPlaceholderProQuota(nextQuota, meta.authStatus, meta.planOverride)) {
        nextQuota =
          sanitizeUnverifiedAntigravityQuota(nextQuota, meta.authStatus, meta.planOverride) ||
          nextQuota;
      }
      meta.cachedQuota = nextQuota;
      this.atomicWriteFile(metaPath, Buffer.from(JSON.stringify(meta, null, 2), 'utf8'));
    } catch {}
  }

  public updateProfileAuthHealth(
    id: string,
    health: {
      authStatus: AuthHealthStatus;
      authErrorCode?: string;
      authErrorMessage?: string;
      validationUrl?: string;
      authCheckedAt?: number;
    }
  ): boolean {
    const folder = this.getSafeProfileFolder(id);
    if (!folder) return false;
    const metaPath = path.join(folder, 'metadata.json');
    if (!fs.existsSync(metaPath)) return false;
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as ProfileMetadata;
      const nextCode = health.authStatus === 'ok' ? undefined : health.authErrorCode;
      const nextMsg = health.authStatus === 'ok' ? undefined : health.authErrorMessage;
      const nextUrl =
        health.authStatus === 'unverified'
          ? health.validationUrl || meta.validationUrl
          : undefined;
      const changed =
        meta.authStatus !== health.authStatus ||
        meta.authErrorCode !== nextCode ||
        meta.authErrorMessage !== nextMsg ||
        meta.validationUrl !== nextUrl;

      meta.authStatus = health.authStatus;
      meta.authCheckedAt = health.authCheckedAt || Date.now();
      if (nextCode) meta.authErrorCode = nextCode;
      else delete meta.authErrorCode;
      if (nextMsg) meta.authErrorMessage = nextMsg;
      else delete meta.authErrorMessage;
      if (nextUrl) meta.validationUrl = nextUrl;
      else delete meta.validationUrl;
      if (
        health.authStatus === 'unverified' &&
        isUnverifiedPlaceholderProQuota(meta.cachedQuota, 'unverified', meta.planOverride)
      ) {
        meta.cachedQuota = sanitizeUnverifiedAntigravityQuota(
          meta.cachedQuota,
          'unverified',
          meta.planOverride
        );
      }

      this.atomicWriteFile(metaPath, Buffer.from(JSON.stringify(meta, null, 2), 'utf8'));
      return changed;
    } catch {
      return false;
    }
  }

  public async getActiveSessionRefreshTokenAsync(): Promise<string | null> {
    const oauthPath = getActiveOAuthCredsPath();
    const geminiDir = path.dirname(oauthPath);
    const preferStored = shouldWriteAntigravityFileTokenStore(geminiDir, true);
    const extractStoredRt = (raw: string | null): string | null => {
      if (!raw) return null;
      try {
        const parsed = JSON.parse(raw);
        if (parsed?.token?.refresh_token) {
          return String(parsed.token.refresh_token);
        }
      } catch {}
      return null;
    };

    if (preferStored) {
      const storedRt = extractStoredRt(await this.readActiveStoredTokenAsync());
      if (storedRt) return storedRt;
    }

    if (fs.existsSync(oauthPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(oauthPath, 'utf8'));
        if (parsed?.refresh_token) {
          return String(parsed.refresh_token);
        }
      } catch {}
    }

    if (!preferStored) {
      const storedRt = extractStoredRt(await this.readActiveStoredTokenAsync());
      if (storedRt) return storedRt;
    }
    return null;
  }

  public async syncActiveCredentialsToProfileAsync(
    id: string,
    preloadedLive?: LiveSessionInfo
  ): Promise<boolean> {
    const existing = this.getProfile(id);
    if (!existing) return false;
    const live = preloadedLive ?? (await this.getLiveSessionInfoAsync(true));
    if (
      live.email &&
      existing.email &&
      existing.email !== 'Unknown' &&
      live.email.toLowerCase() !== existing.email.toLowerCase()
    ) {
      return false;
    }

    const oauthPath = getActiveOAuthCredsPath();
    const geminiDir = path.dirname(oauthPath);
    const preferStored = shouldWriteAntigravityFileTokenStore(geminiDir, true);
    const hasDiskOAuth = fs.existsSync(oauthPath);
    let parsedDiskOAuth: any = null;
    let diskExpiryMs = 0;
    if (hasDiskOAuth) {
      try {
        parsedDiskOAuth = JSON.parse(fs.readFileSync(oauthPath, 'utf8'));
        if (typeof parsedDiskOAuth?.expiry_date === 'number' && Number.isFinite(parsedDiskOAuth.expiry_date)) {
          diskExpiryMs = parsedDiskOAuth.expiry_date;
        }
      } catch {}
    }
    // Always read live stored token (OS keyring / standalone fileTokenStorage) across Windows,
    // macOS, and Linux so tokens rotated inside `agy`'s keyring are never overwritten by stale oauth_creds.json.
    const keyringSecret = await this.readActiveStoredTokenAsync();
    if (!hasDiskOAuth && !keyringSecret) {
      return false;
    }

    const profileFolder = path.join(getProfilesDir(), id);
    if (!fs.existsSync(profileFolder)) return false;

    const targetOAuth = path.join(profileFolder, 'oauth_creds.json');
    const targetKeyring = path.join(profileFolder, 'keyring_credential.json');
    const prevRt = this.getProfileRefreshToken(id);
    let prevAt: string | null = null;
    if (fs.existsSync(targetOAuth)) {
      try {
        prevAt = JSON.parse(fs.readFileSync(targetOAuth, 'utf8'))?.access_token || null;
      } catch {}
    }

    let nextRt: string | null = null;
    let nextAt: string | null = null;
    let parsedKrObj: any = null;
    let krExpiryMs = 0;
    if (keyringSecret) {
      try {
        parsedKrObj = JSON.parse(keyringSecret);
        if (typeof parsedKrObj?.token?.expiry === 'string') {
          const parsedMs = Date.parse(parsedKrObj.token.expiry);
          if (Number.isFinite(parsedMs)) krExpiryMs = parsedMs;
        } else if (typeof parsedKrObj?.token?.expiry === 'number') {
          krExpiryMs = parsedKrObj.token.expiry;
        }
      } catch {}
    }
    const storedHasCreds = Boolean(
      parsedKrObj?.token && (parsedKrObj.token.access_token || parsedKrObj.token.refresh_token)
    );
    const krIsNewer = Boolean(
      storedHasCreds &&
        (!parsedDiskOAuth || (krExpiryMs > 0 && krExpiryMs > diskExpiryMs + 1000))
    );
    if ((preferStored || krIsNewer) && storedHasCreds) {
      nextRt = parsedKrObj.token.refresh_token ? String(parsedKrObj.token.refresh_token) : null;
      nextAt = parsedKrObj.token.access_token ? String(parsedKrObj.token.access_token) : null;
      const synthesized = this.synthesizeOAuthCredsFromKeyring(parsedKrObj);
      if (synthesized) {
        this.atomicWriteFile(targetOAuth, Buffer.from(JSON.stringify(synthesized, null, 2), 'utf8'));
      }
    } else if (fs.existsSync(oauthPath)) {
      const oauthBuf = fs.readFileSync(oauthPath);
      try {
        const parsedO = JSON.parse(oauthBuf.toString('utf8'));
        nextRt = parsedO?.refresh_token ? String(parsedO.refresh_token) : null;
        nextAt = parsedO?.access_token ? String(parsedO.access_token) : null;
      } catch {}
      this.atomicWriteFile(targetOAuth, oauthBuf);
    } else if (storedHasCreds) {
      nextRt = parsedKrObj.token.refresh_token ? String(parsedKrObj.token.refresh_token) : null;
      nextAt = parsedKrObj.token.access_token ? String(parsedKrObj.token.access_token) : null;
      const synthesized = this.synthesizeOAuthCredsFromKeyring(parsedKrObj);
      if (synthesized) {
        this.atomicWriteFile(targetOAuth, Buffer.from(JSON.stringify(synthesized, null, 2), 'utf8'));
      }
    }
    const diskIsNewer = Boolean(
      !preferStored &&
        !krIsNewer &&
        parsedDiskOAuth &&
        (!storedHasCreds || (diskExpiryMs > 0 && diskExpiryMs > krExpiryMs + 1000))
    );
    if (keyringSecret && !diskIsNewer) {
      if (!nextRt) {
        try {
          const parsedKr = JSON.parse(keyringSecret);
          nextRt = parsedKr?.token?.refresh_token ? String(parsedKr.token.refresh_token) : null;
          nextAt = nextAt || (parsedKr?.token?.access_token ? String(parsedKr.token.access_token) : null);
        } catch {}
      }
      this.atomicWriteFile(targetKeyring, Buffer.from(keyringSecret, 'utf8'));
    } else if (parsedDiskOAuth || fs.existsSync(oauthPath)) {
      try {
        const parsedO = parsedDiskOAuth || JSON.parse(fs.readFileSync(oauthPath, 'utf8'));
        let existingStoredToken: any = parsedKrObj || undefined;
        if (!existingStoredToken && fs.existsSync(targetKeyring)) {
          try {
            existingStoredToken = JSON.parse(fs.readFileSync(targetKeyring, 'utf8'));
          } catch {}
        }
        const synthesizedKr = buildAntigravityCliTokenFromOAuth(
          parsedO,
          existing.email && existing.email !== 'Unknown' ? existing.email : live.email,
          existingStoredToken
        );
        if (synthesizedKr) {
          this.atomicWriteFile(targetKeyring, Buffer.from(synthesizedKr, 'utf8'));
        } else if (keyringSecret) {
          this.atomicWriteFile(targetKeyring, Buffer.from(keyringSecret, 'utf8'));
        }
      } catch {
        if (keyringSecret) {
          this.atomicWriteFile(targetKeyring, Buffer.from(keyringSecret, 'utf8'));
        }
      }
    }

    const refreshTokenRotated = Boolean(nextRt && nextRt !== prevRt);
    const metaPath = path.join(profileFolder, 'metadata.json');
    if (fs.existsSync(metaPath)) {
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as ProfileMetadata;
        meta.updatedAt = Date.now();
        if (live.tokenExpiryDate) meta.tokenExpiryDate = live.tokenExpiryDate;
        const wasBroken = meta.authStatus === 'revoked' || meta.authStatus === 'expired';
        if (
          live.authStatus === 'revoked' ||
          live.authStatus === 'expired' ||
          live.authStatus === 'unverified'
        ) {
          meta.authStatus = live.authStatus;
          meta.authCheckedAt = Date.now();
          if (live.authErrorCode) meta.authErrorCode = live.authErrorCode;
          if (live.authErrorMessage) meta.authErrorMessage = live.authErrorMessage;
          if (live.authStatus === 'unverified' && live.validationUrl) {
            meta.validationUrl = live.validationUrl;
          }
        } else if (
          meta.authStatus !== 'unverified' &&
          (!wasBroken || (refreshTokenRotated && !live.isExpired))
        ) {
          meta.authStatus = 'ok';
          meta.authCheckedAt = Date.now();
          delete meta.authErrorCode;
          delete meta.authErrorMessage;
          delete meta.validationUrl;
        }
        this.atomicWriteFile(metaPath, Buffer.from(JSON.stringify(meta, null, 2), 'utf8'));
      } catch {}
    }
    return true;
  }

  public getProfileAccessToken(id: string): { accessToken: string; expiryMs: number } | null {
    const profileFolder = this.getSafeProfileFolder(id);
    if (!profileFolder) return null;
    const candidates: Array<{ accessToken: string; expiryMs: number }> = [];

    const sourceKeyring = path.join(profileFolder, 'keyring_credential.json');
    if (fs.existsSync(sourceKeyring)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(sourceKeyring, 'utf8'));
        const tok = parsed?.token;
        if (typeof tok?.access_token === 'string' && tok.access_token.trim()) {
          let expiryMs = 0;
          if (typeof tok.expiry === 'string') {
            const ms = Date.parse(tok.expiry);
            if (Number.isFinite(ms)) expiryMs = ms;
          } else if (typeof tok.expiry === 'number' && Number.isFinite(tok.expiry)) {
            expiryMs = tok.expiry;
          }
          candidates.push({ accessToken: tok.access_token.trim(), expiryMs });
        }
      } catch {}
    }

    const sourceOAuth = path.join(profileFolder, 'oauth_creds.json');
    if (fs.existsSync(sourceOAuth)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(sourceOAuth, 'utf8'));
        if (typeof parsed?.access_token === 'string' && parsed.access_token.trim()) {
          const expiryMs =
            typeof parsed.expiry_date === 'number' && Number.isFinite(parsed.expiry_date)
              ? parsed.expiry_date
              : 0;
          candidates.push({ accessToken: parsed.access_token.trim(), expiryMs });
        }
      } catch {}
    }

    if (candidates.length === 0) return null;
    candidates.sort((a, b) => b.expiryMs - a.expiryMs);
    return candidates[0];
  }

  public getProfileRefreshToken(id: string): string | null {
    const profileFolder = this.getSafeProfileFolder(id);
    if (!profileFolder) return null;
    const sourceKeyring = path.join(profileFolder, 'keyring_credential.json');
    const sourceOAuth = path.join(profileFolder, 'oauth_creds.json');

    if (fs.existsSync(sourceKeyring)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(sourceKeyring, 'utf8'));
        if (parsed?.token?.refresh_token) {
          return String(parsed.token.refresh_token);
        }
      } catch {}
    }

    if (fs.existsSync(sourceOAuth)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(sourceOAuth, 'utf8'));
        if (parsed?.refresh_token) {
          return String(parsed.refresh_token);
        }
      } catch {}
    }

    return null;
  }

  public updateInactiveProfileToken(id: string, accessToken: string, expiresInSec: number): void {
    const profileFolder = this.getSafeProfileFolder(id);
    if (!profileFolder || !fs.existsSync(profileFolder)) return;

    const expiryMs = Date.now() + expiresInSec * 1000;
    const expiryIso = new Date(expiryMs).toISOString();

    const sourceKeyring = path.join(profileFolder, 'keyring_credential.json');
    if (fs.existsSync(sourceKeyring)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(sourceKeyring, 'utf8'));
        if (parsed && parsed.token) {
          parsed.token.access_token = accessToken;
          parsed.token.expiry = expiryIso;
          parsed.token.expires_in = expiresInSec;
          this.atomicWriteFile(sourceKeyring, Buffer.from(JSON.stringify(parsed), 'utf8'));
        }
      } catch {}
    }

    const sourceOAuth = path.join(profileFolder, 'oauth_creds.json');
    if (fs.existsSync(sourceOAuth)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(sourceOAuth, 'utf8'));
        if (parsed) {
          parsed.access_token = accessToken;
          parsed.expiry_date = expiryMs;
          this.atomicWriteFile(sourceOAuth, Buffer.from(JSON.stringify(parsed, null, 2), 'utf8'));
        }
      } catch {}
    }

    const sourceMeta = path.join(profileFolder, 'metadata.json');
    if (fs.existsSync(sourceMeta)) {
      try {
        const meta = JSON.parse(fs.readFileSync(sourceMeta, 'utf8')) as ProfileMetadata;
        meta.tokenExpiryDate = expiryMs;
        // Never wipe a busted authStatus ('unverified', 'revoked', 'expired') merely because an
        // access token minted: Google still mints access tokens for unverified/restricted accounts.
        // Callers mark authStatus = 'ok' only after Cloud Code models/quota endpoints actually succeed.
        this.atomicWriteFile(sourceMeta, Buffer.from(JSON.stringify(meta, null, 2), 'utf8'));
      } catch {}
    }
  }

  public async prepareNewLoginAsync(options?: {
    liveMetric?: CachedQuotaMetric | null;
    sessionHint?: Partial<LiveSessionInfo>;
  }): Promise<PrepareNewLoginResult> {
    let backedUpProfile: ProfileMetadata | null = null;
    let wasExisting = false;

    // 1. Back up current active session non-blockingly
    const live = await this.getLiveSessionInfoAsync(true);
    const resolvedEmail = (live.email || options?.sessionHint?.email || '').trim();
    if (resolvedEmail && resolvedEmail !== 'Unknown') {
      const existing = this.listProfiles().find(
        (p) => p.email.toLowerCase() === resolvedEmail.toLowerCase()
      );
      if (existing) {
        wasExisting = true;
        backedUpProfile = await this.updateProfileCredentialsAsync(
          existing.id,
          undefined,
          options?.liveMetric,
          { ...options?.sessionHint, email: resolvedEmail }
        );
      } else {
        wasExisting = false;
        const defaultName = resolvedEmail.includes('@')
          ? resolvedEmail.split('@')[0]
          : resolvedEmail;
        backedUpProfile = await this.saveCurrentAsProfileAsync(
          defaultName,
          options?.liveMetric,
          { ...options?.sessionHint, email: resolvedEmail }
        );
      }
    }

    // 2. Clear OS Keyring credential non-blockingly
    await this.keyring.deleteAsync();

    // 3. Clear disk credentials cleanly (unlink both files so no empty 31-byte google_accounts.json stub remains)
    const accountsPath = getActiveGoogleAccountsPath();
    const oauthPath = getActiveOAuthCredsPath();
    const standaloneTokenPath = path.join(
      path.dirname(oauthPath),
      'jetski-standalone-oauth-token'
    );

    for (const target of [oauthPath, accountsPath, standaloneTokenPath]) {
      if (!fs.existsSync(target)) continue;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          fs.unlinkSync(target);
          break;
        } catch (err: any) {
          if (err?.code === 'ENOENT') break;
          if (attempt < 2 && (err?.code === 'EBUSY' || err?.code === 'EPERM' || err?.code === 'EACCES')) {
            await new Promise((r) => setTimeout(r, 30));
          } else {
            break;
          }
        }
      }
    }

    this.saveState({ activeProfileId: null, lastUpdated: Date.now() });
    this.invalidateLiveSessionCache();

    return { backedUpProfile, wasExisting };
  }

  private atomicWriteFile(targetPath: string, data: Buffer): void {
    const dir = path.dirname(targetPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const unique = `${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
    const tmpPath = `${targetPath}.${unique}.tmp`;
    fs.writeFileSync(tmpPath, data, { mode: 0o600 });
    const retryable = new Set(['EBUSY', 'EPERM', 'EACCES']);
    const retryDelays = [10, 25, 50];
    try {
      let renamed = false;
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          fs.renameSync(tmpPath, targetPath);
          renamed = true;
          break;
        } catch (err: any) {
          if (!retryable.has(err?.code) || attempt === 3) {
            if (!retryable.has(err?.code)) throw err;
            break;
          }
          if (attempt < retryDelays.length) {
            sleepSyncBackoff(retryDelays[attempt]);
          }
        }
      }
      if (!renamed) {
        try {
          if (fs.lstatSync(targetPath).isSymbolicLink()) fs.unlinkSync(targetPath);
        } catch {}
        fs.copyFileSync(tmpPath, targetPath);
      }
      try {
        fs.chmodSync(targetPath, 0o600);
      } catch {}
    } finally {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {}
    }
  }

  private slugify(text: string): string {
    return (
      text
        .toLowerCase()
        .trim()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '') || `profile-${Date.now()}`
    );
  }
}
