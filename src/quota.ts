import * as http from 'http';
import * as https from 'https';
import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';
import { execFile } from 'child_process';
import * as vscode from 'vscode';
import {
  getActiveGoogleAccountsPath,
  getActiveOAuthCredsPath,
  getDaemonSearchDirs
} from './constants';
import {
  readAntigravityCliHomeTokenReadOnly,
  resolveCliBinary,
  syncAntigravityCliHomeToVault
} from './cli-isolation';
import {
  AntigravityModelPool,
  AuthHealthStatus,
  FailoverRailConfig,
  QuotaSummary,
  QuotaGroup,
  CachedQuotaMetric,
  ProfileMetadata,
  UserPlanTier
} from './types';
import { Vault, isPidAliveCrossOs } from './vault';
import {
  assessStandbyFailoverReadiness,
  BestStandbyRecommendation,
  canonicalizeGoogleEmail,
  classifyAntigravityCascadeEntry,
  escapeHoverLinkTitle,
  FAILOVER_DEFAULT_THRESHOLD_PCT,
  formatPlanBadgeLabel,
  getHoverPalette,
  getHoverProviderIconHtml,
  getPlanTierRank,
  healExpiredAntigravityMetricCore,
  isAgyVersionSessionEpochDestructive,
  isAntigravityAuthGateStatus,
  isAntigravityHubProcess,
  isProfileEligibleForFailoverRail,
  percentFromFraction,
  percentFromText,
  pickKnownPlan,
  quotaMatchesIdentity,
  renderAntigravityMatrixWindowCells,
  renderFailoverHoverPill,
  renderHoverGaugeCell,
  renderHoverPct,
  renderHoverPill,
  resolveAntigravityModelPool,
  resolveAntigravityPoolWindows,
  resolveAntigravityPrimaryPools,
  resolveBestStandbyProfile,
  resolveEffectiveAuthStatus,
  sanitizeFailoverRailQueue,
  sortProfilesForDisplay
} from './quota-values';

interface DaemonInfo {
  pid?: number;
  httpPort: number;
  csrfToken: string;
}

interface DaemonRpcResult<T = any> {
  status: number;
  data: T | null;
  grpcStatus?: string;
  grpcMessage?: string;
  rawErrorText?: string;
}

export interface AntigravityActiveCascadeEntry {
  cascadeId: string;
  daemon: DaemonInfo;
  isWaitingOnUser: boolean;
  isRunning: boolean;
  isSubagent: boolean;
  isBackgroundTask?: boolean;
  isSubagentParent?: boolean;
  isFiniteBackgroundTask?: boolean;
  isSiblingDaemon?: boolean;
  parentRootCascadeId?: string;
  hasDaemonTasks: boolean;
  terminatedWithError: boolean;
  terminatedByUserCancel?: boolean;
  lastModifiedMs: number;
}

export interface AntigravityCascadeInspection {
  daemonsQueried: number;
  blockingCascades: AntigravityActiveCascadeEntry[];
  resumeCandidates: AntigravityActiveCascadeEntry[];
  subagentParentCandidates?: AntigravityActiveCascadeEntry[];
  errorTerminatedRoots: AntigravityActiveCascadeEntry[];
  userCanceledEntries?: AntigravityActiveCascadeEntry[];
  busyDaemonPids: Set<number>;
  localBlockingCount?: number;
  siblingBlockingCount?: number;
  siblingWindowCount?: number;
  idleDaemonTaskCount: number;
}

export interface GoogleValidationInfo {
  isValidationRequired: boolean;
  validationUrl?: string;
  message?: string;
  emailFromUrl?: string;
}

function unescapeJsonUrl(raw: string | undefined): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  const cleaned = raw
    .replace(/\\u0026/gi, '&')
    .replace(/\\u003d/gi, '=')
    .replace(/\\&/g, '&')
    .replace(/\\\//g, '/')
    .trim();
  return cleaned.startsWith('http://') || cleaned.startsWith('https://') ? cleaned : undefined;
}

function extractEmailFromValidationUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  const match = url.match(/[?&]Email=([^&#\s"']+)/i);
  if (!match || !match[1]) return undefined;
  try {
    const decoded = decodeURIComponent(match[1]).trim();
    return decoded.includes('@') ? decoded : undefined;
  } catch {
    return match[1].includes('@') ? match[1].trim() : undefined;
  }
}

export function extractGoogleValidationInfo(input: any): GoogleValidationInfo {
  if (!input) {
    return { isValidationRequired: false };
  }

  if (typeof input === 'string') {
    const hasMarker =
      input.includes('VALIDATION_REQUIRED') ||
      input.includes('ACCOUNT_VALIDATION_REQUIRED') ||
      /verify your account to continue/i.test(input) ||
      /failure_kind=ineligible/i.test(input);
    if (!hasMarker) {
      return { isValidationRequired: false };
    }
    const urlMatch =
      input.match(/"(?:validation_url|validationUrl|verification_url)"\s*:\s*"([^"]+)"/) ||
      input.match(/(https:\/\/accounts\.google\.com\/[^\s"'\\<>]+)/);
    const validationUrl = unescapeJsonUrl(urlMatch?.[1]);
    const msgMatch = input.match(
      /"(?:validation_error_message|validationErrorMessage|message)"\s*:\s*"([^"]+)"/
    );
    return {
      isValidationRequired: true,
      validationUrl,
      message: msgMatch?.[1] || 'Verify your account to continue.',
      emailFromUrl: extractEmailFromValidationUrl(validationUrl)
    };
  }

  if (typeof input === 'object') {
    // 1. Check loadCodeAssist ineligibleTiers[]
    const ineligibleTiers = Array.isArray(input.ineligibleTiers)
      ? input.ineligibleTiers
      : Array.isArray(input.userStatus?.ineligibleTiers)
        ? input.userStatus.ineligibleTiers
        : null;
    // Note: Google frequently includes static `allowedTiers` alongside `ineligibleTiers`; only
    // an active provisioned `currentTier` or `paidTier` (with a real id/name, not `{}`) indicates
    // the user cleared onboarding.
    const hasProvisionedTier = Boolean(
      (input.currentTier &&
        typeof input.currentTier === 'object' &&
        (input.currentTier.id || input.currentTier.name)) ||
        (input.paidTier &&
          typeof input.paidTier === 'object' &&
          (input.paidTier.id || input.paidTier.name))
    );
    if (ineligibleTiers && ineligibleTiers.length > 0 && !hasProvisionedTier) {
      for (const tier of ineligibleTiers) {
        if (!tier || typeof tier !== 'object') continue;
        const code = String(tier.reasonCode ?? '');
        const msg = String(tier.validationErrorMessage || tier.reasonMessage || '');
        const rawUrl = tier.validationUrl || tier.validation_url || tier.verificationUrl;
        if (
          code === 'VALIDATION_REQUIRED' ||
          code === 'ACCOUNT_VALIDATION_REQUIRED' ||
          code === '10' ||
          /verify your account/i.test(msg) ||
          Boolean(rawUrl)
        ) {
          const validationUrl = unescapeJsonUrl(rawUrl);
          return {
            isValidationRequired: true,
            validationUrl,
            message: msg || 'Verify your account to continue.',
            emailFromUrl: extractEmailFromValidationUrl(validationUrl)
          };
        }
      }
    }

    // 2. Check Google RPC error envelope (HTTP 403 PERMISSION_DENIED + ErrorInfo details[])
    // and agy AuthResult payloads (`verificationRequired`, `verification_required`, `ineligible`)
    const errObj = input.error && typeof input.error === 'object' ? input.error : input;
    const details = Array.isArray(errObj.details)
      ? errObj.details
      : Array.isArray(input.details)
        ? input.details
        : [];
    let detailReason = '';
    let detailUrl: string | undefined;
    let detailMsg: string | undefined;
    for (const d of details) {
      if (!d || typeof d !== 'object') continue;
      if (typeof d.reason === 'string') {
        detailReason = d.reason;
      }
      const meta = d.metadata && typeof d.metadata === 'object' ? d.metadata : d;
      if (meta.validation_url || meta.validationUrl || meta.verification_url || meta.verificationUrl) {
        detailUrl = meta.validation_url || meta.validationUrl || meta.verification_url || meta.verificationUrl;
      }
      if (meta.validation_error_message || meta.validationErrorMessage) {
        detailMsg = meta.validation_error_message || meta.validationErrorMessage;
      }
      if (!detailUrl && Array.isArray(d.links) && d.links[0]?.url) {
        detailUrl = d.links[0].url;
      }
    }

    const authResult = input.authResult && typeof input.authResult === 'object' ? input.authResult : input;
    const verReq = authResult.verification_required || authResult.verificationRequired;
    const ineligObj = authResult.ineligible;
    const topMsg = String(errObj.message || input.grpcMessage || authResult.ui_message || authResult.uiMessage || '');
    const isPermDeniedVerify =
      (errObj.status === 'PERMISSION_DENIED' || errObj.code === 403 || input.status === 403) &&
      /verify your account/i.test(topMsg);
    if (
      detailReason === 'VALIDATION_REQUIRED' ||
      detailReason === 'ACCOUNT_VALIDATION_REQUIRED' ||
      isPermDeniedVerify ||
      Boolean(verReq) ||
      ineligObj?.reason === 'VALIDATION_REQUIRED' ||
      ineligObj?.reason === 'ACCOUNT_VALIDATION_REQUIRED' ||
      Boolean(ineligObj?.verification_url || ineligObj?.verificationUrl)
    ) {
      const validationUrl = unescapeJsonUrl(
        detailUrl ||
          verReq?.verification_url ||
          verReq?.verificationUrl ||
          ineligObj?.verification_url ||
          ineligObj?.verificationUrl
      );
      return {
        isValidationRequired: true,
        validationUrl,
        message: detailMsg || topMsg || 'Verify your account to continue.',
        emailFromUrl: extractEmailFromValidationUrl(validationUrl)
      };
    }

    // 3. Check raw string fields on DaemonRpcResult or serialized payload
    if (typeof input.grpcMessage === 'string' && input.grpcMessage) {
      const fromGrpc = extractGoogleValidationInfo(input.grpcMessage);
      if (fromGrpc.isValidationRequired) return fromGrpc;
    }
    if (typeof input.rawErrorText === 'string' && input.rawErrorText) {
      const fromRaw = extractGoogleValidationInfo(input.rawErrorText);
      if (fromRaw.isValidationRequired) return fromRaw;
    }
  }

  return { isValidationRequired: false };
}

export interface GoogleAuthFailureInfo {
  authStatus: 'revoked' | 'expired';
  errorCode: string;
  errorMessage?: string;
}

const GOOGLE_TERMINAL_REASON_RE =
  /\b(INVALID_GRANT|TOKEN_REVOKED|INVALID_SCOPE|SCOPE_REFUSAL|RAPT_REQUIRED|REAUTH_REQUIRED|LOGIN_REQUIRED|ACCOUNT_RESTRICTED|TOS_VIOLATION|TOS_VIOLATION_CONTACT_SUPPORT|INELIGIBLE_ACCOUNT|UNSUPPORTED_LOCATION|RESTRICTED_NETWORK|RESTRICTED_AGE|NON_USER_ACCOUNT|RESTRICTED_DASHER_USER|GOOGLE_TOS_NOT_SUPPORTED_BY_CLIENT|GEMINI_ENTERPRISE_LICENSE_NOT_VALID)\b/i;

const GOOGLE_TERMINAL_MSG_RE =
  /token has been expired or revoked|invalid_grant|invalid grant|re-?auth(?:entication)? required|rapt_required|not logged in|no auth token|missing user token|account(?: has been)? (?:disabled|suspended|restricted)|tos_violation|terms of service/i;

/**
 * Classifies non-validation terminal Google Cloud Code / `agy` daemon auth & eligibility
 * failures (HTTP 401/403, gRPC UNAUTHENTICATED/PERMISSION_DENIED, `AuthResult` errors,
 * `ineligibleTiers` non-validation blocks, `ACCOUNT_RESTRICTED`, `TOS_VIOLATION`, `RAPT_REQUIRED`)
 * into `RE-AUTH` (`revoked`) with the exact upstream error code.
 * Call `extractGoogleValidationInfo()` first so phone/QR `VALIDATION_REQUIRED` gates map to `'unverified'`.
 */
export function classifyGoogleAuthFailure(
  input: any,
  httpStatus?: number
): GoogleAuthFailureInfo | null {
  const status =
    typeof httpStatus === 'number'
      ? httpStatus
      : typeof input?.status === 'number'
        ? input.status
        : 0;

  if (typeof input === 'string') {
    const reasonMatch = input.match(GOOGLE_TERMINAL_REASON_RE);
    if (reasonMatch) {
      return {
        authStatus: 'revoked',
        errorCode: reasonMatch[1].toUpperCase(),
        errorMessage: input.trim().slice(0, 200)
      };
    }
    if (GOOGLE_TERMINAL_MSG_RE.test(input)) {
      return {
        authStatus: 'revoked',
        errorCode: /invalid.?grant|expired or revoked/i.test(input) ? 'invalid_grant' : 'reauth_required',
        errorMessage: input.trim().slice(0, 200)
      };
    }
    if (status === 401 || status === 403) {
      return {
        authStatus: 'revoked',
        errorCode: `http_${status}`,
        errorMessage: input.trim().slice(0, 200) || undefined
      };
    }
    return null;
  }

  if (input && typeof input === 'object') {
    const grpcStatus = String(input.grpcStatus ?? '').trim();
    const grpcMessage = String(input.grpcMessage ?? '').trim();
    const rawErrorText = String(input.rawErrorText ?? '').trim();
    const errObj = input.error && typeof input.error === 'object' ? input.error : input;
    const errCodeNum = typeof errObj.code === 'number' ? errObj.code : 0;
    const errStatusStr = String(errObj.status ?? '').trim().toUpperCase();
    const topMsg = String(errObj.message || grpcMessage || input.ui_message || input.uiMessage || '').trim();

    // 1. Inspect ErrorInfo details[]
    const details = Array.isArray(errObj.details)
      ? errObj.details
      : Array.isArray(input.details)
        ? input.details
        : [];
    for (const d of details) {
      if (!d || typeof d !== 'object') continue;
      const reason = String(d.reason || d.metadata?.aicode_error_reason || '').trim();
      if (reason && GOOGLE_TERMINAL_REASON_RE.test(reason)) {
        return {
          authStatus: 'revoked',
          errorCode: reason.toUpperCase(),
          errorMessage: topMsg || String(d.message || '') || undefined
        };
      }
    }

    // 2. Inspect loadCodeAssist ineligibleTiers[] (non-validation terminal reasons when unprovisioned)
    const ineligibleTiers = Array.isArray(input.ineligibleTiers)
      ? input.ineligibleTiers
      : Array.isArray(input.userStatus?.ineligibleTiers)
        ? input.userStatus.ineligibleTiers
        : null;
    const hasProvisionedTier = Boolean(
      (input.currentTier &&
        typeof input.currentTier === 'object' &&
        (input.currentTier.id || input.currentTier.name)) ||
        (input.paidTier &&
          typeof input.paidTier === 'object' &&
          (input.paidTier.id || input.paidTier.name))
    );
    if (ineligibleTiers && ineligibleTiers.length > 0 && !hasProvisionedTier) {
      for (const tier of ineligibleTiers) {
        if (!tier || typeof tier !== 'object') continue;
        const code = String(tier.reasonCode ?? '').trim();
        const msg = String(tier.reasonMessage || tier.validationErrorMessage || '').trim();
        if (code && code !== '0' && code !== 'UNKNOWN' && code !== 'VALIDATION_REQUIRED' && code !== 'ACCOUNT_VALIDATION_REQUIRED' && code !== '10') {
          return {
            authStatus: 'revoked',
            errorCode: code.toUpperCase(),
            errorMessage: msg || 'Account is not eligible for Antigravity access.'
          };
        }
      }
    }

    // 3. Inspect agy AuthResult envelope (`hasValidAuth === false` with explicit failure info)
    const authResult = input.authResult && typeof input.authResult === 'object' ? input.authResult : input;
    const tosErr = authResult.tos_violation || authResult.tosViolation;
    if (tosErr) {
      return {
        authStatus: 'revoked',
        errorCode: 'TOS_VIOLATION',
        errorMessage: String(tosErr.message || topMsg || 'Terms of service restriction on this account.')
      };
    }
    const headlessAuth = authResult.headless_auth_required || authResult.headlessAuthRequired;
    if (headlessAuth) {
      return {
        authStatus: 'revoked',
        errorCode: 'REAUTH_REQUIRED',
        errorMessage: topMsg || 'Re-authentication required.'
      };
    }
    const inelig = authResult.ineligible;
    if (inelig && !inelig.verification_url && !inelig.verificationUrl) {
      return {
        authStatus: 'revoked',
        errorCode: String(inelig.reason || 'INELIGIBLE_ACCOUNT').toUpperCase(),
        errorMessage: topMsg || 'Account is ineligible for Antigravity.'
      };
    }

    // 4. Explicit reason/message regex checks
    const combinedText = [topMsg, grpcMessage, rawErrorText].filter(Boolean).join(' ');
    const reasonMatch = combinedText.match(GOOGLE_TERMINAL_REASON_RE);
    if (reasonMatch) {
      return {
        authStatus: 'revoked',
        errorCode: reasonMatch[1].toUpperCase(),
        errorMessage: topMsg || grpcMessage || undefined
      };
    }
    if (combinedText && GOOGLE_TERMINAL_MSG_RE.test(combinedText)) {
      return {
        authStatus: 'revoked',
        errorCode: /invalid.?grant|expired or revoked/i.test(combinedText) ? 'invalid_grant' : 'reauth_required',
        errorMessage: topMsg || grpcMessage || undefined
      };
    }

    // 5. gRPC UNAUTHENTICATED (16) or HTTP 401 -> always terminal auth failure.
    //    For HTTP 403 / PERMISSION_DENIED (7), require explicit auth/eligibility text so a bare
    //    proxy/WAF/CDN 403 does not falsely turn a healthy profile red (RE-AUTH).
    if (grpcStatus === '16' || errStatusStr === 'UNAUTHENTICATED' || status === 401 || errCodeNum === 401) {
      return {
        authStatus: 'revoked',
        errorCode: grpcStatus === '16' || errStatusStr === 'UNAUTHENTICATED' ? 'UNAUTHENTICATED' : 'http_401',
        errorMessage: topMsg || 'Session unauthenticated or expired.'
      };
    }
    if (
      (grpcStatus === '7' || errStatusStr === 'PERMISSION_DENIED' || status === 403 || errCodeNum === 403) &&
      combinedText &&
      /access denied|not authorized|re-?auth|unauthenticat|account.*(?:restrict|suspend|disabl|inelig|revok|terminat)|eligib/i.test(
        combinedText
      )
    ) {
      return {
        authStatus: 'revoked',
        errorCode: errStatusStr === 'PERMISSION_DENIED' || grpcStatus === '7' ? 'PERMISSION_DENIED' : 'http_403',
        errorMessage: topMsg || 'Account access restricted or re-authentication required.'
      };
    }
  } else if (status === 401) {
    return {
      authStatus: 'revoked',
      errorCode: 'http_401',
      errorMessage: 'Session unauthenticated or expired.'
    };
  }

  return null;
}

const OAUTH_CLIENT_ID =
  '1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com';
const OAUTH_CLIENT_SECRET = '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';
const CLOUDCODE_HOST = 'daily-cloudcode-pa.googleapis.com';

type OAuthMintResult =
  | { ok: true; access_token: string; expires_in: number }
  | { ok: false; revoked: boolean; errorCode?: string; errorMessage?: string };

function isGoogleRevokedError(status: number, errorCode?: string, errorMsg?: string): boolean {
  const c = (errorCode || '').toLowerCase();
  const m = (errorMsg || '').toLowerCase();
  if (
    c === 'invalid_grant' ||
    c === 'unauthorized_client' ||
    c === 'token_revoked' ||
    c === 'invalid_scope' ||
    c === 'rapt_required' ||
    c === 'reauth_required' ||
    m.includes('token has been expired or revoked') ||
    m.includes('invalid grant') ||
    m.includes('invalid_scope') ||
    m.includes('rapt') ||
    m.includes('account has been disabled') ||
    m.includes('reauth')
  ) {
    return true;
  }
  return status === 400 || status === 401;
}

export function renderCompactBar(percent: number, length = 5): string {
  const safePct = Number.isFinite(percent) ? percent : 0;
  const clamped = Math.max(0, Math.min(1, safePct / 100));
  const filled = Math.round(clamped * length);
  const empty = Math.max(0, length - filled);
  return '▓'.repeat(filled) + '░'.repeat(empty);
}

const FIVE_HOUR_MAX_HORIZON_MS = 6 * 3600 * 1000;

export function healExpiredAntigravityMetric(
  metric: CachedQuotaMetric | null | undefined,
  planOverride?: string | null
): CachedQuotaMetric | undefined {
  return healExpiredAntigravityMetricCore(metric, planOverride);
}

export function formatTimeAgo(timestamp?: number): string {
  if (!timestamp || !Number.isFinite(timestamp)) return 'never';
  const diff = Date.now() - timestamp;
  if (diff < 60000) return 'just now';
  const mins = Math.floor(diff / 60000);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

export class QuotaService {
  private cachedSummary: QuotaSummary | null = null;
  private cachedClientModelConfigs: ReadonlyArray<{
    label?: string;
    modelOrAlias?: { model?: string; alias?: string };
  }> | null = null;
  private cachedHasStandaloneCarbonPool = false;
  private lastDropdownModelId: string | null = null;
  private lastDropdownModelPool: AntigravityModelPool | null | undefined = undefined;
  private liveModelPoolEmail: string | null = null;
  private activeRunningModelPoolOverride: {
    active: boolean;
    pool: AntigravityModelPool | null;
  } | null = null;
  private cascadeTurnModelCache = new Map<string, AntigravityModelPool | null>();
  private stateStreamReq: http.ClientRequest | null = null;
  private stateStreamKey: string | null = null;
  private lastConnectedStreamKey: string | null = null;
  private stateStreamConnectedAt = 0;
  private stateStreamReconnectTimer: NodeJS.Timeout | null = null;
  private stateStreamBackoffMs = 1500;
  private stateStreamEverConnected = false;
  private stateStreamMissingDaemonAttempts = 0;
  private stateStreamUnsupported = false;
  private stateStreamUnsupportedKey: string | null = null;
  private stateStreamDisposed = false;
  private stateStreamListener: ((pool: AntigravityModelPool | null | undefined) => void) | null = null;
  private stateStreamSeq = 0;
  private modelPoolMutationSeq = 0;
  private lastColdConfigHydrateAt = 0;
  private runningLockSettleTimer: NodeJS.Timeout | null = null;
  private runningLockReconcileInFlight = false;
  private runningLockReconcilePending = false;
  private runningLockMissingModelMisses = new Map<string, number>();
  private cacheTtlMs = 15000;
  private inFlightPromise: Promise<QuotaSummary | null> | null = null;
  private inFlightEpoch = -1;
  private inactiveRefreshInFlight = new Map<string, Promise<CachedQuotaMetric | null>>();
  private lastInactiveRefreshTime = new Map<string, number>();
  private lastInactiveErrorAt = new Map<string, number>();
  private cloudCodeBackoffUntil = 0;
  private cacheEpoch = 0;
  private loggingOutEmail: string | null = null;
  private loggingOutUntil = 0;
  private loggingOutStartedAt = 0;
  private surgicalRespawnTimestamps: number[] = [];
  private lastRespawnAt = 0;
  private respawnInFlight = false;
  private claimedProfileIdsProvider: (() => ReadonlySet<string>) | null = null;
  private readonly RESPAWN_WINDOW_MS = 600_000;
  private readonly SAFE_MAX_SURGICAL_RESPAWNS = 2;
  private readonly RESPAWN_COOLDOWN_MS = 4500;
  private activeAuthHealth: {
    email: string;
    authStatus: AuthHealthStatus;
    authErrorCode?: string;
    authErrorMessage?: string;
    validationUrl?: string;
    checkedAt: number;
  } | null = null;
  private cloudCodeVerifiedOk: { email: string; at: number } | null = null;

  public setClaimedProfileIdsProvider(
    provider: (() => ReadonlySet<string>) | null
  ): void {
    this.claimedProfileIdsProvider = provider;
  }

  public getActiveAuthHealth(email?: string | null): {
    authStatus: AuthHealthStatus;
    authErrorCode?: string;
    authErrorMessage?: string;
    validationUrl?: string;
    checkedAt: number;
  } | null {
    if (!this.activeAuthHealth) return null;
    if (email && this.activeAuthHealth.email.toLowerCase() !== email.toLowerCase()) {
      return null;
    }
    return this.activeAuthHealth;
  }

  public markLoggingOut(previousEmail?: string | null, durationMs = 10000): void {
    this.hydrateSeq++;
    this.loggingOutEmail = previousEmail ? previousEmail.trim().toLowerCase() : '';
    this.loggingOutStartedAt = Date.now();
    this.loggingOutUntil = this.loggingOutStartedAt + durationMs;
    this.invalidate();
  }

  public clearLoggingOut(): void {
    this.loggingOutEmail = null;
    this.loggingOutUntil = 0;
    this.loggingOutStartedAt = 0;
  }

  public isLoggingOutPending(): boolean {
    return Date.now() < this.loggingOutUntil;
  }

  public invalidate(): void {
    this.cachedSummary = null;
    this.cachedClientModelConfigs = null;
    this.cachedHasStandaloneCarbonPool = false;
    this.lastDropdownModelId = null;
    this.lastDropdownModelPool = undefined;
    this.liveModelPoolEmail = null;
    this.activeRunningModelPoolOverride = null;
    this.cascadeTurnModelCache.clear();
    this.runningLockMissingModelMisses.clear();
    this.clearRunningLockSettleWatch();
    this.modelPoolMutationSeq++;
    this.cacheEpoch++;
    this.inFlightPromise = null;
    this.activeAuthHealth = null;
  }

  public getCachedSummary(): QuotaSummary | null {
    return this.cachedSummary;
  }

  public getLiveActiveModelPool(activeEmail?: string | null): AntigravityModelPool | null | undefined {
    if (activeEmail) {
      if (this.liveModelPoolEmail && !quotaMatchesIdentity(this.liveModelPoolEmail, activeEmail)) {
        return undefined;
      }
      if (!this.liveModelPoolEmail && !this.cachedClientModelConfigs) {
        return undefined;
      }
    }
    if (this.activeRunningModelPoolOverride?.active) {
      return this.activeRunningModelPoolOverride.pool;
    }
    if (this.lastDropdownModelId !== null && this.lastDropdownModelPool !== undefined) {
      return this.lastDropdownModelPool;
    }
    return undefined;
  }

  public startStateStream(
    onActiveModelPoolChanged: (pool: AntigravityModelPool | null | undefined) => void
  ): void {
    this.stateStreamListener = onActiveModelPoolChanged;
    this.stateStreamDisposed = false;
    this.stateStreamUnsupported = false;
    this.stateStreamUnsupportedKey = null;
    this.stateStreamBackoffMs = 1500;
    this.stateStreamMissingDaemonAttempts = 0;
    this.ensureStateStreamConnected();
  }

  public ensureStateStreamConnected(): void {
    if (this.stateStreamDisposed || !this.stateStreamListener) {
      return;
    }
    const resolveDaemon =
      typeof (this as any).resolveLocalWindowDaemonAsync === 'function'
        ? (this as any).resolveLocalWindowDaemonAsync().catch(() => null)
        : Promise.resolve(this.findActiveDaemon());
    const seq = ++this.stateStreamSeq;
    void resolveDaemon.then((daemon: DaemonInfo | null) => {
      if (seq !== this.stateStreamSeq || this.stateStreamDisposed || !this.stateStreamListener) {
        return;
      }
      if (!daemon) {
        this.destroyStateStreamSocket();
        // Keep Codex-only VS Code windows completely silent (zero timers). If we were previously
        // connected (e.g. agy restarting/respawning >1.5s) or running inside Antigravity IDE host
        // during cold boot, retry with bounded backoff up to ~60s then stop cleanly.
        const isAgyHost = (vscode.env?.appName || '').toLowerCase().includes('antigravity');
        if ((this.stateStreamEverConnected || isAgyHost) && this.stateStreamMissingDaemonAttempts < 6) {
          this.stateStreamMissingDaemonAttempts++;
          this.scheduleStateStreamReconnect(seq);
        }
        return;
      }
      this.stateStreamMissingDaemonAttempts = 0;
      const key = `${daemon.httpPort}:${daemon.csrfToken}`;
      if (this.stateStreamUnsupported && this.stateStreamUnsupportedKey === key) {
        return;
      }
      if (this.stateStreamUnsupported && this.stateStreamUnsupportedKey !== key) {
        // Daemon port/token changed (e.g. live upgrade from agy <= 1.5.25): re-probe cleanly.
        this.stateStreamUnsupported = false;
        this.stateStreamUnsupportedKey = null;
      }
      if (this.stateStreamReq && this.stateStreamKey === key) {
        return;
      }
      if (this.lastConnectedStreamKey !== null && this.lastConnectedStreamKey !== key) {
        this.stateStreamBackoffMs = 1500;
      }
      this.openPersistentStateStream(daemon, key, seq);
    });
  }

  public stopStateStream(): void {
    this.stateStreamDisposed = true;
    this.stateStreamSeq++;
    this.stateStreamListener = null;
    if (this.stateStreamReconnectTimer) {
      clearTimeout(this.stateStreamReconnectTimer);
      this.stateStreamReconnectTimer = null;
    }
    this.clearRunningLockSettleWatch();
    this.destroyStateStreamSocket();
  }

  public dispose(): void {
    this.stopStateStream();
    this.activeRunningModelPoolOverride = null;
    this.cascadeTurnModelCache.clear();
  }

  private destroyStateStreamSocket(): void {
    const req = this.stateStreamReq;
    this.stateStreamReq = null;
    this.stateStreamKey = null;
    if (req) {
      try {
        req.destroy();
      } catch {}
    }
  }

  private clearRunningLockSettleWatch(): void {
    if (this.runningLockSettleTimer) {
      clearTimeout(this.runningLockSettleTimer);
      this.runningLockSettleTimer = null;
    }
  }

  private scheduleStateStreamReconnect(expectedSeq: number): void {
    if (
      this.stateStreamDisposed ||
      this.stateStreamUnsupported ||
      !this.stateStreamListener ||
      expectedSeq !== this.stateStreamSeq
    ) {
      return;
    }
    if (this.stateStreamReconnectTimer) return;
    const delay = this.stateStreamBackoffMs;
    this.stateStreamBackoffMs = Math.min(30_000, Math.round(this.stateStreamBackoffMs * 2));
    this.stateStreamReconnectTimer = setTimeout(() => {
      this.stateStreamReconnectTimer = null;
      if (
        this.stateStreamDisposed ||
        this.stateStreamUnsupported ||
        !this.stateStreamListener
      ) {
        return;
      }
      this.ensureStateStreamConnected();
    }, delay);
    (this.stateStreamReconnectTimer as any)?.unref?.();
  }

  private openPersistentStateStream(
    daemon: DaemonInfo,
    streamKey: string,
    expectedSeq: number,
    hostname: '127.0.0.1' | '::1' = '127.0.0.1'
  ): void {
    this.destroyStateStreamSocket();
    if (this.stateStreamReconnectTimer) {
      clearTimeout(this.stateStreamReconnectTimer);
      this.stateStreamReconnectTimer = null;
    }
    const reqPayload = Buffer.from('{}', 'utf8');
    const frame = Buffer.alloc(5 + reqPayload.length);
    frame[0] = 0x00;
    frame.writeUInt32BE(reqPayload.length, 1);
    reqPayload.copy(frame, 5);

    const MAX_FRAME_BYTES = 8 * 1024 * 1024;
    let gotHttpResponse = false;
    let fallbackTriggered = false;
    let closed = false;

    let req: http.ClientRequest;
    try {
      req = http.request(
        {
          hostname,
          port: daemon.httpPort,
          path: '/exa.language_server_pb.LanguageServerService/JetboxSubscribeToState',
          method: 'POST',
          agent: false,
          headers: {
            'Content-Type': 'application/connect+json',
            'Connect-Protocol-Version': '1',
            'Connect-Accept-Encoding': 'identity',
            'x-codeium-csrf-token': daemon.csrfToken,
            'Content-Length': frame.length
          }
        },
        (res) => {
          gotHttpResponse = true;
          if (this.stateStreamReq !== req) {
            res.resume();
            return;
          }
          if (
            res.statusCode === 404 ||
            res.statusCode === 405 ||
            res.statusCode === 415 ||
            res.statusCode === 501
          ) {
            res.resume();
            this.stateStreamUnsupported = true;
            this.stateStreamUnsupportedKey = streamKey;
            this.destroyStateStreamSocket();
            return;
          }
          if (res.statusCode !== 200) {
            res.resume();
            if (!closed) {
              closed = true;
              this.destroyStateStreamSocket();
              this.scheduleStateStreamReconnect(expectedSeq);
            }
            return;
          }

          this.stateStreamConnectedAt = Date.now();
          this.stateStreamEverConnected = true;
          this.lastConnectedStreamKey = streamKey;
          let acc: Buffer = Buffer.alloc(0);
          res.on('data', (chunk: Buffer) => {
            if (closed || this.stateStreamDisposed || this.stateStreamReq !== req) return;
            const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            if (acc.length + bufChunk.length > MAX_FRAME_BYTES) {
              closed = true;
              this.destroyStateStreamSocket();
              this.scheduleStateStreamReconnect(expectedSeq);
              return;
            }
            acc = acc.length === 0 ? bufChunk : Buffer.concat([acc, bufChunk]);
            while (acc.length >= 5) {
              const flags = acc[0];
              const frameLen = acc.readUInt32BE(1);
              if (frameLen > MAX_FRAME_BYTES - 5) {
                closed = true;
                this.destroyStateStreamSocket();
                this.scheduleStateStreamReconnect(expectedSeq);
                return;
              }
              if (acc.length < 5 + frameLen) break;
              let payload = acc.subarray(5, 5 + frameLen);
              const nextOffset = 5 + frameLen;
              acc = nextOffset >= acc.length ? Buffer.alloc(0) : acc.subarray(nextOffset);
              if ((flags & 0x02) !== 0) {
                try {
                  const trailerBuf =
                    (flags & 0x01) !== 0
                      ? zlib.gunzipSync(payload, { maxOutputLength: MAX_FRAME_BYTES })
                      : payload;
                  const trailer = JSON.parse(trailerBuf.toString('utf8'));
                  if (trailer?.error?.code === 'unimplemented') {
                    this.stateStreamUnsupported = true;
                    this.stateStreamUnsupportedKey = streamKey;
                  }
                } catch {}
                closed = true;
                this.destroyStateStreamSocket();
                if (!this.stateStreamUnsupported) {
                  this.scheduleStateStreamReconnect(expectedSeq);
                }
                return;
              }
              try {
                if ((flags & 0x01) !== 0) {
                  payload = zlib.gunzipSync(payload, { maxOutputLength: MAX_FRAME_BYTES });
                }
                const parsed = JSON.parse(payload.toString('utf8'));
                if (this.stateStreamConnectedAt && Date.now() - this.stateStreamConnectedAt >= 10_000) {
                  this.stateStreamBackoffMs = 1500;
                }
                const modelId =
                  parsed?.appState?.lastSelectedAgentModel ||
                  parsed?.appState?.last_selected_agent_model ||
                  null;
                if (typeof modelId === 'string' && modelId.trim()) {
                  void this.handleStateStreamModelId(modelId.trim(), daemon);
                }
              } catch {}
            }
          });
          const onStreamClosed = () => {
            if (closed) return;
            closed = true;
            if (this.stateStreamReq === req) {
              if (this.stateStreamConnectedAt && Date.now() - this.stateStreamConnectedAt >= 10_000) {
                this.stateStreamBackoffMs = 1500;
              }
              this.destroyStateStreamSocket();
              this.scheduleStateStreamReconnect(expectedSeq);
            }
          };
          res.on('end', onStreamClosed);
          res.on('close', onStreamClosed);
          res.on('error', onStreamClosed);
        }
      );
    } catch {
      if (hostname === '127.0.0.1') {
        this.openPersistentStateStream(daemon, streamKey, expectedSeq, '::1');
      } else {
        this.scheduleStateStreamReconnect(expectedSeq);
      }
      return;
    }

    this.stateStreamReq = req;
    this.stateStreamKey = streamKey;
    req.on('socket', (sock) => {
      try {
        sock.setKeepAlive?.(true, 30_000);
        (sock as any)?.unref?.();
      } catch {}
    });
    req.on('error', () => {
      if (closed) return;
      closed = true;
      if (this.stateStreamReq !== req) return;
      if (!gotHttpResponse && hostname === '127.0.0.1' && !fallbackTriggered) {
        fallbackTriggered = true;
        this.openPersistentStateStream(daemon, streamKey, expectedSeq, '::1');
        return;
      }
      this.destroyStateStreamSocket();
      this.scheduleStateStreamReconnect(expectedSeq);
    });
    req.write(frame);
    req.end();
  }

  private resolveDropdownPoolForModelId(modelId: string): AntigravityModelPool | null | undefined {
    const resolved = resolveAntigravityModelPool(modelId, this.cachedClientModelConfigs, {
      hasStandaloneCarbonPool: this.cachedHasStandaloneCarbonPool
    });
    if (resolved !== null) {
      return resolved;
    }
    // Only return explicit pool-neutral `null` when clientModelConfigs is loaded (e.g. standalone Carbon).
    // When clientModelConfigs is absent (cold start / GetUserStatus failure), leave undefined so
    // lastBurnedAntigravityPool / defaultModelPool fallbacks remain intact.
    return this.cachedClientModelConfigs ? null : undefined;
  }

  private async resolveRunningLocalCascadeModelLock(
    daemon: DaemonInfo,
    fallbackDropdownPool?: AntigravityModelPool | null,
    budgetMs = 700
  ): Promise<{ active: boolean; pool: AntigravityModelPool | null } | null> {
    const deadline = Date.now() + Math.max(80, budgetMs);
    const trajRes = await this.queryDaemonRpcWithMeta<any>(
      daemon,
      '/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories',
      {},
      Math.max(80, deadline - Date.now())
    ).catch(() => null);
    const summaries = trajRes?.data?.trajectorySummaries;
    if (!summaries || typeof summaries !== 'object') {
      return null;
    }

    const runningEntries: Array<[string, any]> = [];
    for (const [cid, sum] of Object.entries<any>(summaries)) {
      if (!sum || typeof sum !== 'object') continue;
      const status = String(sum.status || '').toUpperCase();
      if (status.includes('RUNNING') || status.includes('GENERATING')) {
        runningEntries.push([cid, sum]);
      }
    }
    if (runningEntries.length === 0) {
      return null;
    }

    runningEntries.sort((a, b) => {
      const ta = Date.parse(String(a[1]?.lastModifiedTime || '')) || 0;
      const tb = Date.parse(String(b[1]?.lastModifiedTime || '')) || 0;
      return tb - ta;
    });

    const topRunning = runningEntries.slice(0, 4);
    const gmBudgetMs = Math.max(80, deadline - Date.now());
    const resolvedPerCascade = await Promise.all(
      topRunning.map(
        async ([cascadeId, sum]): Promise<{
          pool: AntigravityModelPool | null;
          explicitNull: boolean;
        }> => {
          const userStepIdx =
            typeof sum.lastUserInputStepIndex === 'number' ? sum.lastUserInputStepIndex : -1;
          const canCacheTurn = userStepIdx >= 0;
          const cacheKey = `${cascadeId}:${userStepIdx}`;
          if (canCacheTurn && this.cascadeTurnModelCache.has(cacheKey)) {
            const cached = this.cascadeTurnModelCache.get(cacheKey) ?? null;
            return { pool: cached, explicitNull: cached === null };
          }
          if (canCacheTurn && (this.runningLockMissingModelMisses.get(cacheKey) || 0) >= 3) {
            return { pool: fallbackDropdownPool ?? null, explicitNull: false };
          }

          const gmRes = await this.queryDaemonRpcWithMeta<any>(
            daemon,
            '/exa.language_server_pb.LanguageServerService/GetCascadeTrajectoryGeneratorMetadata',
            { cascadeId },
            gmBudgetMs,
            8 * 1024 * 1024
          ).catch(() => null);
          if (!gmRes || gmRes.status !== 200) {
            return { pool: fallbackDropdownPool ?? null, explicitNull: false };
          }
          const gmList = Array.isArray(gmRes?.data?.generatorMetadata)
            ? gmRes.data.generatorMetadata
            : [];
          let chosenEntry: any = null;
          if (gmList.length > 0) {
            if (userStepIdx >= 0) {
              for (let i = gmList.length - 1; i >= 0; i--) {
                const entry = gmList[i];
                const indices = Array.isArray(entry?.stepIndices) ? entry.stepIndices : [];
                if (indices.some((idx: any) => typeof idx === 'number' && idx > userStepIdx)) {
                  chosenEntry = entry;
                  break;
                }
              }
            } else {
              chosenEntry = gmList[gmList.length - 1];
            }
          }

          const rawModel =
            chosenEntry?.chatModel?.model ||
            chosenEntry?.chatModel?.modelOrAlias?.model ||
            chosenEntry?.model ||
            null;
          if (rawModel) {
            this.runningLockMissingModelMisses.delete(cacheKey);
            const resolved = resolveAntigravityModelPool(rawModel, this.cachedClientModelConfigs, {
              hasStandaloneCarbonPool: this.cachedHasStandaloneCarbonPool
            });
            const explicitNull = resolved === null && Boolean(this.cachedClientModelConfigs);
            // Cache explicit null (e.g. standalone Carbon) when clientModelConfigs is loaded so
            // we do not re-download generatorMetadata every 2.5s or misattribute Carbon to fallback.
            if (canCacheTurn && (resolved !== null || explicitNull)) {
              this.cascadeTurnModelCache.set(cacheKey, resolved);
              if (this.cascadeTurnModelCache.size > 24) {
                const oldestKey = this.cascadeTurnModelCache.keys().next().value;
                if (oldestKey !== undefined) {
                  this.cascadeTurnModelCache.delete(oldestKey);
                }
              }
            }
            return { pool: resolved, explicitNull };
          }

          // Brand-new turn before its first generatorMetadata step lands (~200ms window):
          // honor the fallback dropdown model and cap retries after 3 misses (~7.5s).
          if (canCacheTurn) {
            const misses = (this.runningLockMissingModelMisses.get(cacheKey) || 0) + 1;
            this.runningLockMissingModelMisses.set(cacheKey, misses);
            if (this.runningLockMissingModelMisses.size > 24) {
              const oldestMiss = this.runningLockMissingModelMisses.keys().next().value;
              if (oldestMiss !== undefined) this.runningLockMissingModelMisses.delete(oldestMiss);
            }
          }
          return { pool: fallbackDropdownPool ?? null, explicitNull: false };
        }
      )
    );

    const pools = new Set<AntigravityModelPool>();
    let hasExplicitNull = false;
    for (const entry of resolvedPerCascade) {
      if (entry.pool) pools.add(entry.pool);
      else if (entry.explicitNull) hasExplicitNull = true;
    }

    if (pools.size >= 2 || hasExplicitNull) {
      // Parallel local tabs running mixed pools, or standalone Carbon: stay pool-neutral.
      return { active: true, pool: null };
    }
    if (pools.size === 1) {
      return { active: true, pool: Array.from(pools)[0] };
    }
    return null;
  }

  private armRunningLockSettleWatch(daemon: DaemonInfo): void {
    if (this.stateStreamDisposed || this.runningLockSettleTimer) return;
    this.runningLockSettleTimer = setTimeout(() => {
      this.runningLockSettleTimer = null;
      void this.reconcileRunningModelLockForDaemon(daemon, false);
    }, 2500);
    (this.runningLockSettleTimer as any)?.unref?.();
  }

  private async reconcileRunningModelLockForDaemon(
    daemon: DaemonInfo,
    allowEngage = false
  ): Promise<void> {
    if (this.stateStreamDisposed) {
      return;
    }
    if (this.runningLockReconcileInFlight) {
      if (allowEngage) {
        this.runningLockReconcilePending = true;
      }
      return;
    }
    if (!allowEngage && !this.activeRunningModelPoolOverride?.active) {
      return;
    }
    this.clearRunningLockSettleWatch();
    this.runningLockReconcileInFlight = true;
    const epochAtStart = this.cacheEpoch;
    const mutSeqAtStart = this.modelPoolMutationSeq;
    try {
      const nextLock = await this.resolveRunningLocalCascadeModelLock(
        daemon,
        this.activeRunningModelPoolOverride?.pool ?? this.lastDropdownModelPool ?? null
      );
      if (
        epochAtStart !== this.cacheEpoch ||
        mutSeqAtStart !== this.modelPoolMutationSeq ||
        this.stateStreamDisposed
      ) {
        if (!this.stateStreamDisposed && this.activeRunningModelPoolOverride?.active) {
          this.armRunningLockSettleWatch(daemon);
        }
        return;
      }

      const prevEffective =
        this.cachedSummary?.activeModelPool !== undefined
          ? this.cachedSummary.activeModelPool
          : this.getLiveActiveModelPool();
      if (nextLock) {
        this.activeRunningModelPoolOverride = nextLock;
        if (this.cachedSummary) {
          this.cachedSummary = { ...this.cachedSummary, activeModelPool: nextLock.pool };
        }
        if (nextLock.pool !== prevEffective) {
          this.stateStreamListener?.(nextLock.pool);
        }
        this.armRunningLockSettleWatch(daemon);
      } else {
        const hadLock = Boolean(this.activeRunningModelPoolOverride?.active);
        this.activeRunningModelPoolOverride = null;
        this.clearRunningLockSettleWatch();
        if (hadLock) {
          const snapped = this.lastDropdownModelPool;
          if (this.cachedSummary && this.lastDropdownModelId !== null && snapped !== undefined) {
            this.cachedSummary = { ...this.cachedSummary, activeModelPool: snapped };
            if (snapped !== prevEffective) {
              this.stateStreamListener?.(snapped);
            }
          } else if (this.cachedSummary && this.cachedSummary.activeModelPool !== undefined) {
            const { activeModelPool: _cleared, ...rest } = this.cachedSummary;
            this.cachedSummary = rest;
            this.stateStreamListener?.(undefined);
          }
        }
      }
    } finally {
      this.runningLockReconcileInFlight = false;
      if (this.runningLockReconcilePending && !this.stateStreamDisposed) {
        this.runningLockReconcilePending = false;
        void this.reconcileRunningModelLockForDaemon(daemon, true);
      }
    }
  }

  public async reconcileRunningModelLockNow(): Promise<void> {
    if (this.stateStreamDisposed) return;
    const daemon =
      typeof (this as any).resolveLocalWindowDaemonAsync === 'function'
        ? await (this as any).resolveLocalWindowDaemonAsync().catch(() => null)
        : this.findActiveDaemon();
    if (!daemon) return;
    if (this.stateStreamListener && !this.stateStreamReq && !this.stateStreamUnsupported) {
      this.ensureStateStreamConnected();
    }
    await this.reconcileRunningModelLockForDaemon(daemon, true);
  }

  private async handleStateStreamModelId(
    modelId: string,
    daemon: DaemonInfo
  ): Promise<void> {
    if (this.stateStreamDisposed) return;
    const epochAtStart = this.cacheEpoch;
    const mutSeq = ++this.modelPoolMutationSeq;
    const prevDropdown = this.lastDropdownModelPool;

    if (
      !this.cachedClientModelConfigs &&
      /^MODEL_PLACEHOLDER_/i.test(modelId) &&
      Date.now() - this.lastColdConfigHydrateAt >= 15_000
    ) {
      // Cold start before first GetUserStatus cached clientModelConfigs: hydrate once (15s cooldown).
      this.lastColdConfigHydrateAt = Date.now();
      await this.getQuotaSummary(false).catch(() => null);
      if (
        epochAtStart !== this.cacheEpoch ||
        mutSeq !== this.modelPoolMutationSeq ||
        this.stateStreamDisposed
      ) {
        return;
      }
    }

    const nextDropdown = this.resolveDropdownPoolForModelId(modelId);
    const unchangedDropdown =
      modelId === this.lastDropdownModelId &&
      nextDropdown === prevDropdown &&
      !this.activeRunningModelPoolOverride?.active;

    this.lastDropdownModelId = modelId;
    this.lastDropdownModelPool = nextDropdown;
    if (unchangedDropdown && this.cachedSummary?.activeModelPool === nextDropdown) {
      return;
    }

    const lock = await this.resolveRunningLocalCascadeModelLock(
      daemon,
      prevDropdown ?? nextDropdown ?? null
    );
    if (
      epochAtStart !== this.cacheEpoch ||
      mutSeq !== this.modelPoolMutationSeq ||
      this.stateStreamDisposed
    ) {
      return;
    }

    const prevEffective =
      this.cachedSummary?.activeModelPool !== undefined
        ? this.cachedSummary.activeModelPool
        : this.getLiveActiveModelPool();
    let effectivePool: AntigravityModelPool | null | undefined;
    if (lock) {
      this.activeRunningModelPoolOverride = lock;
      effectivePool = lock.pool;
      this.armRunningLockSettleWatch(daemon);
    } else {
      this.activeRunningModelPoolOverride = null;
      this.clearRunningLockSettleWatch();
      effectivePool = nextDropdown;
    }

    if (effectivePool !== undefined && this.cachedSummary) {
      this.cachedSummary = { ...this.cachedSummary, activeModelPool: effectivePool };
    } else if (!lock && effectivePool === undefined && this.cachedSummary && this.cachedSummary.activeModelPool !== undefined) {
      const { activeModelPool: _cleared, ...rest } = this.cachedSummary;
      this.cachedSummary = rest;
    }
    if (effectivePool !== undefined && effectivePool !== prevEffective) {
      this.stateStreamListener?.(effectivePool);
    }
  }

  /**
   * Lightweight `<5ms` on-demand active model family refresh (`JetboxSubscribeToState`) so
   * clicking `+ Relay` or running `Test Autopilot Relay Cut` right after flipping Gemini <-> Claude
   * in the Antigravity model dropdown reflects the newly selected pool without waiting for the 15s quota TTL,
   * while still honoring any active local running chat's locked model family.
   */
  public async refreshActiveModelPoolFast(timeoutMs = 200): Promise<AntigravityModelPool | null> {
    if (!this.cachedSummary) return null;
    const daemon =
      typeof (this as any).resolveLocalWindowDaemonAsync === 'function'
        ? await (this as any).resolveLocalWindowDaemonAsync().catch(() => null)
        : this.findActiveDaemon();
    if (!daemon) return this.cachedSummary.activeModelPool ?? null;
    const deadline = Date.now() + Math.max(100, timeoutMs);
    const epochAtStart = this.cacheEpoch;
    const mutSeqAtStart = this.modelPoolMutationSeq;
    const liveState = await this.fetchLiveStateForDaemon(daemon, timeoutMs).catch(() => null);
    if (
      epochAtStart !== this.cacheEpoch ||
      mutSeqAtStart !== this.modelPoolMutationSeq ||
      !this.cachedSummary
    ) {
      return null;
    }
    const selectedAgentModelId =
      liveState?.appState?.lastSelectedAgentModel ||
      liveState?.appState?.last_selected_agent_model ||
      null;
    if (!selectedAgentModelId) {
      return this.cachedSummary.activeModelPool ?? null;
    }
    const mutSeq = ++this.modelPoolMutationSeq;
    const prevDropdown = this.lastDropdownModelPool;
    const nextDropdown = this.resolveDropdownPoolForModelId(selectedAgentModelId);
    this.lastDropdownModelId = selectedAgentModelId;
    this.lastDropdownModelPool = nextDropdown;

    const remainingBudgetMs = Math.max(100, deadline - Date.now());
    const lock = await this.resolveRunningLocalCascadeModelLock(
      daemon,
      this.activeRunningModelPoolOverride?.pool ?? prevDropdown ?? nextDropdown ?? null,
      remainingBudgetMs
    );
    if (
      epochAtStart !== this.cacheEpoch ||
      mutSeq !== this.modelPoolMutationSeq ||
      !this.cachedSummary
    ) {
      return null;
    }

    const effectivePool = lock ? lock.pool : nextDropdown;
    if (lock) {
      this.activeRunningModelPoolOverride = lock;
      this.armRunningLockSettleWatch(daemon);
    } else {
      this.activeRunningModelPoolOverride = null;
      this.clearRunningLockSettleWatch();
    }
    if (effectivePool !== undefined) {
      this.cachedSummary = { ...this.cachedSummary, activeModelPool: effectivePool };
      return effectivePool;
    }
    return this.cachedSummary.activeModelPool ?? null;
  }

  public invalidateSummaryIfOlderThan(updatedAt: number): boolean {
    if (this.cachedSummary && (this.cachedSummary.fetchedAt || 0) < updatedAt) {
      this.cachedSummary = null;
      return true;
    }
    return false;
  }

  public async getQuotaSummary(forceRefresh = false): Promise<QuotaSummary | null> {
    const now = Date.now();
    if (
      !forceRefresh &&
      this.cachedSummary &&
      now - this.cachedSummary.fetchedAt < this.cacheTtlMs
    ) {
      return this.cachedSummary;
    }

    if (this.inFlightPromise && this.inFlightEpoch === this.cacheEpoch) {
      return this.inFlightPromise;
    }

    const epochAtStart = this.cacheEpoch;
    const mutSeqAtStart = this.modelPoolMutationSeq;
    this.inFlightEpoch = epochAtStart;
    const promise = this.fetchFromDaemon(forceRefresh, epochAtStart)
      .then((summary) => {
        // A switch or invalidate() happened mid-flight: this answer belongs to the previous account.
        if (epochAtStart !== this.cacheEpoch) {
          return null;
        }
        if (summary) {
          const isAuthGateSummary = isAntigravityAuthGateStatus(summary.authStatus);
          const isTransientEmpty =
            summary.groups.length === 0 &&
            !isAuthGateSummary &&
            Boolean(this.cachedSummary && this.cachedSummary.groups.length > 0) &&
            (!summary.email ||
              !this.cachedSummary?.email ||
              summary.email.toLowerCase() === this.cachedSummary.email.toLowerCase());
          if (isTransientEmpty) {
            return this.cachedSummary;
          }
          let mergedSummary = summary;
          if (this.modelPoolMutationSeq !== mutSeqAtStart || summary.activeModelPool === undefined) {
            // A real-time dropdown push updated activeModelPool while fetchFromDaemon was in flight,
            // OR fetchLiveStateForDaemon timed out on a busy daemon: preserve the known live pool.
            const fresherPool = this.getLiveActiveModelPool(summary.email);
            if (fresherPool !== undefined) {
              mergedSummary = { ...summary, activeModelPool: fresherPool };
            }
          }
          this.cachedSummary = mergedSummary;
          if (summary.email && summary.authStatus === 'unverified') {
            this.activeAuthHealth = {
              email: summary.email,
              authStatus: 'unverified',
              authErrorCode: summary.authErrorCode || 'VALIDATION_REQUIRED',
              authErrorMessage: summary.authErrorMessage,
              validationUrl: summary.validationUrl,
              checkedAt: Date.now()
            };
          } else if (
            summary.email &&
            (summary.authStatus === 'revoked' || summary.authStatus === 'expired')
          ) {
            this.activeAuthHealth = {
              email: summary.email,
              authStatus: summary.authStatus,
              authErrorCode: summary.authErrorCode,
              authErrorMessage: summary.authErrorMessage,
              checkedAt: Date.now()
            };
          } else if (summary.email && summary.groups.length > 0) {
            this.activeAuthHealth = {
              email: summary.email,
              authStatus: 'ok',
              checkedAt: Date.now()
            };
          }
        }
        return summary || this.cachedSummary;
      })
      .catch((err) => {
        console.warn('[Charlier] Could not query Antigravity daemon:', err);
        return this.cachedSummary;
      })
      .finally(() => {
        if (this.inFlightPromise === promise) {
          this.inFlightPromise = null;
        }
      });

    this.inFlightPromise = promise;
    return promise;
  }

  private findAllLiveDaemons(): Array<DaemonInfo & { mtime: number; filePath?: string }> {
    const dirs = getDaemonSearchDirs();
    const candidates: Array<DaemonInfo & { mtime: number; filePath: string }> = [];

    for (const dir of dirs) {
      if (!fs.existsSync(dir)) continue;
      try {
        const files = fs.readdirSync(dir);
        for (const file of files) {
          if (file.startsWith('hub_') && file.endsWith('.json')) {
            const fullPath = path.join(dir, file);
            try {
              const stat = fs.statSync(fullPath);
              const content = fs.readFileSync(fullPath, 'utf8');
              const parsed = JSON.parse(content);
              if (parsed.httpPort && parsed.csrfToken) {
                candidates.push({
                  filePath: fullPath,
                  mtime: stat.mtimeMs,
                  pid: parsed.pid,
                  httpPort: parsed.httpPort,
                  csrfToken: parsed.csrfToken
                });
              }
            } catch {}
          }
        }
      } catch {}
    }

    if (candidates.length === 0) return [];
    candidates.sort((a, b) => b.mtime - a.mtime);

    const live: Array<DaemonInfo & { mtime: number; filePath?: string }> = [];
    const seenPids = new Set<number>();
    for (const cand of candidates) {
      if (!cand.pid || typeof cand.pid !== 'number') {
        continue;
      }
      if (seenPids.has(cand.pid)) continue;
      if (isPidAliveCrossOs(cand.pid)) {
        seenPids.add(cand.pid);
        live.push(cand);
      } else {
        // Purge stale hub_*.json files left by dead daemon processes so recycled PIDs cannot match
        if (cand.filePath && Date.now() - cand.mtime > 3000) {
          try {
            fs.unlinkSync(cand.filePath);
          } catch {}
        }
      }
    }

    return live;
  }

  private findActiveDaemon(): DaemonInfo | null {
    const live = this.findAllLiveDaemons();
    if (live.length === 0) return null;

    const localPids = this.findLocalHubPids();
    if (localPids.size > 0) {
      const localMatch = live.find((d) => typeof d.pid === 'number' && localPids.has(d.pid));
      if (localMatch) return localMatch;
    }

    const targetDirs = new Set(
      this.resolveHostScopedDaemonDirs().map((dir) => path.resolve(dir).toLowerCase())
    );
    const hostMatch = live.find((d) =>
      d.filePath ? targetDirs.has(path.resolve(path.dirname(d.filePath)).toLowerCase()) : false
    );
    if (hostMatch) return hostMatch;

    return live[0];
  }

  private localTrajectoriesCache: {
    port: number;
    fetchedAt: number;
    summaries: Record<string, any>;
  } | null = null;
  private foreignConvCache = new Map<string, number>();

  public hasLiveDaemons(): boolean {
    return this.findAllLiveDaemons().length > 0;
  }

  public getLocalHubPids(): Set<number> {
    return this.findLocalHubPids();
  }

  /**
   * Resolves THIS window's own `agy --hub` daemon without cross-matching sibling IDE windows:
   * 1. Direct Extension Host child handle PID (`findLocalHubPids`, exact in VS Code).
   * 2. Host-scoped daemon dir + workspace-URI trajectory matching (Antigravity IDE multi-window,
   *    where Electron main spawns `agy` outside the Extension Host).
   * Returns `null` when this window has no active Antigravity daemon (e.g. a Codex-only VS Code window).
   */
  public async resolveLocalWindowDaemonAsync(): Promise<
    (DaemonInfo & { mtime: number; filePath?: string }) | null
  > {
    const live = this.findAllLiveDaemons();
    if (live.length === 0) return null;

    const directLocal = this.findLocalWindowDaemon(live);
    if (directLocal) return directLocal;

    const isAntigravityIdeHost = (vscode.env?.appName || '')
      .toLowerCase()
      .includes('antigravity');
    if (!isAntigravityIdeHost) {
      // In standard VS Code, `google.google-antigravity` runs inside THIS Extension Host so
      // `directLocal` (`findLocalHubPids()`) always matches when active. Returning `null` when
      // `directLocal` is absent prevents a Codex-only or idle VS Code window from latching onto
      // a sibling VS Code window's `agy --hub` daemon.
      return null;
    }

    const targetDirs = new Set(
      this.resolveHostScopedDaemonDirs().map((dir) => path.resolve(dir).toLowerCase())
    );
    const hostCandidates = live.filter((d) =>
      d.filePath ? targetDirs.has(path.resolve(path.dirname(d.filePath)).toLowerCase()) : false
    );
    if (hostCandidates.length === 0) {
      return isAntigravityIdeHost ? live[0] : null;
    }
    if (hostCandidates.length === 1) {
      return hostCandidates[0];
    }

    const localWorkspacePaths = this.getLocalWorkspacePaths();
    let unclaimedCandidate: (DaemonInfo & { mtime: number; filePath?: string }) | null = null;
    for (const cand of hostCandidates) {
      const summaries = await this.fetchCascadeTrajectoriesForDaemon(cand, true);
      if (!summaries) continue;
      const entries = Object.values(summaries);
      if (
        localWorkspacePaths.size > 0 &&
        entries.some((entry) => this.trajectoryMatchesLocalWorkspaces(entry, localWorkspacePaths))
      ) {
        return cand;
      }
      const belongsToForeignWorkspace = entries.some((entry) => {
        const wsList = [
          ...(Array.isArray(entry?.workspaces) ? entry.workspaces : []),
          ...(Array.isArray(entry?.trajectoryMetadata?.workspaces)
            ? entry.trajectoryMetadata.workspaces
            : [])
        ];
        return wsList.some(
          (ws: any) =>
            (typeof ws?.workspaceFolderAbsoluteUri === 'string' && ws.workspaceFolderAbsoluteUri.trim()) ||
            (typeof ws?.gitRootAbsoluteUri === 'string' && ws.gitRootAbsoluteUri.trim())
        );
      });
      if (!belongsToForeignWorkspace && !unclaimedCandidate) {
        unclaimedCandidate = cand;
      }
    }
    if (unclaimedCandidate) {
      return unclaimedCandidate;
    }
    return hostCandidates[0];
  }

  private findLocalWindowDaemon(
    liveDaemons?: Array<DaemonInfo & { mtime: number; filePath?: string }>
  ): (DaemonInfo & { mtime: number; filePath?: string }) | null {
    const localPids = this.findLocalHubPids();
    if (localPids.size === 0) return null;
    const live = liveDaemons ?? this.findAllLiveDaemons();
    return live.find((d) => typeof d.pid === 'number' && localPids.has(d.pid)) || null;
  }

  private normalizeWorkspacePathForMatch(rawUriOrPath: string): string {
    const trimmed = String(rawUriOrPath || '').trim();
    if (!trimmed) return '';
    let fsPath = trimmed;
    if (/^file:\/\//i.test(trimmed)) {
      try {
        fsPath = vscode.Uri.parse(trimmed).fsPath || trimmed;
      } catch {
        fsPath = decodeURIComponent(trimmed.replace(/^file:\/\//i, ''));
      }
      if (process.platform === 'win32' && /^\/[a-zA-Z]:/.test(fsPath)) {
        fsPath = fsPath.slice(1);
      }
    }
    const resolved = path.resolve(fsPath).replace(/[\\/]+$/, '');
    return process.platform === 'win32' || process.platform === 'darwin'
      ? resolved.toLowerCase()
      : resolved;
  }

  private getLocalWorkspacePaths(): Set<string> {
    const out = new Set<string>();
    const folders = vscode.workspace?.workspaceFolders || [];
    for (const folder of folders) {
      const p = folder?.uri?.fsPath || folder?.uri?.path || '';
      if (p) {
        const norm = this.normalizeWorkspacePathForMatch(p);
        if (norm) out.add(norm);
      }
    }
    return out;
  }

  private trajectoryMatchesLocalWorkspaces(
    summary: any,
    localWorkspacePaths: Set<string>
  ): boolean {
    if (localWorkspacePaths.size === 0) return false;
    const workspaces = [
      ...(Array.isArray(summary?.workspaces) ? summary.workspaces : []),
      ...(Array.isArray(summary?.trajectoryMetadata?.workspaces)
        ? summary.trajectoryMetadata.workspaces
        : [])
    ];
    for (const ws of workspaces) {
      for (const raw of [ws?.workspaceFolderAbsoluteUri, ws?.gitRootAbsoluteUri]) {
        if (typeof raw === 'string' && raw.trim()) {
          const norm = this.normalizeWorkspacePathForMatch(raw);
          if (norm && localWorkspacePaths.has(norm)) {
            return true;
          }
        }
      }
    }
    return false;
  }

  private async fetchCascadeTrajectoriesForDaemon(
    daemon: DaemonInfo,
    bypassCache = false
  ): Promise<Record<string, any> | null> {
    const now = Date.now();
    if (
      !bypassCache &&
      this.localTrajectoriesCache &&
      this.localTrajectoriesCache.port === daemon.httpPort &&
      now - this.localTrajectoriesCache.fetchedAt < 1500
    ) {
      return this.localTrajectoriesCache.summaries;
    }

    const res = await this.queryDaemonRpcWithMeta<any>(
      daemon,
      '/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories',
      {},
      bypassCache ? 1200 : 400
    );
    const hasGrpcError = Boolean(res.grpcStatus && res.grpcStatus !== '0');
    if (
      res.status !== 200 ||
      hasGrpcError ||
      !res.data ||
      typeof res.data.trajectorySummaries !== 'object'
    ) {
      return null;
    }

    const summaries = res.data.trajectorySummaries || {};
    this.localTrajectoriesCache = {
      port: daemon.httpPort,
      fetchedAt: Date.now(),
      summaries
    };
    return summaries;
  }

  /**
   * Verifies that a filesystem event under `~/.gemini/antigravity*{conversations,annotations}`
   * actually belongs to THIS IDE window's own Antigravity daemon/workspace rather than a
   * sibling VS Code / Antigravity window sharing the global `~/.gemini` directory.
   */
  public async isAntigravityActivityOwnedByWindow(info?: {
    dirKind: 'conversations' | 'annotations';
    appDataDir?: 'antigravity' | 'antigravity-ide';
    conversationIds: string[];
  }): Promise<boolean> {
    const res = await this.classifyAntigravityActivityForWindow(info);
    return res.owned;
  }

  /**
   * Classifies a filesystem activity event under `~/.gemini/(antigravity|antigravity-ide)/`
   * strictly for THIS window:
   * - `owned`: safe to trigger live usage/Relay refresh for this window's daemon.
   * - `activeForFocus`: genuinely active (`RUNNING` or `< 4s` modified) owned turn, safe
   *   to auto-flip Cockpit focus. Fails closed (`false`) on IDLE conversation flushes,
   *   background compactions, or RPC timeouts so idle Antigravity touches never hijack Codex.
   */
  public async classifyAntigravityActivityForWindow(info?: {
    dirKind: 'conversations' | 'annotations';
    appDataDir?: 'antigravity' | 'antigravity-ide';
    conversationIds: string[];
  }): Promise<{ owned: boolean; activeForFocus: boolean }> {
    const dirKind = info?.dirKind || 'conversations';
    const convIds = Array.isArray(info?.conversationIds)
      ? info!.conversationIds.filter(Boolean)
      : [];

    const liveDaemons = this.findAllLiveDaemons();
    const localDaemon = this.findLocalWindowDaemon(liveDaemons);

    const isAntigravityIdeHost = (vscode.env?.appName || '')
      .toLowerCase()
      .includes('antigravity');
    const agConfig = vscode.workspace?.getConfiguration?.('antigravity');
    const agServerArgs = agConfig?.get<string[]>('serverArgs', []);
    const explicitIdeAppData =
      Boolean(agConfig?.get<boolean>('isAntigravityIde', false)) ||
      (Array.isArray(agServerArgs) &&
        agServerArgs.some((arg) => String(arg || '').includes('antigravity-ide')));

    // No daemons running anywhere on disk (standalone CLI or unit harness):
    // ignore annotations-only metadata noise and keep standard VS Code isolated from
    // `antigravity-ide/` unless configured or running inside Antigravity IDE.
    if (liveDaemons.length === 0 && !localDaemon) {
      if (
        info?.appDataDir === 'antigravity-ide' &&
        !isAntigravityIdeHost &&
        !explicitIdeAppData
      ) {
        return { owned: false, activeForFocus: false };
      }
      const isConv = dirKind === 'conversations';
      return { owned: isConv, activeForFocus: isConv };
    }

    const evaluateSummaries = (
      summaries: Record<string, any>,
      requireWorkspaceMatch: boolean,
      localWorkspacePaths: Set<string>
    ): { owned: boolean; activeForFocus: boolean } => {
      const now = Date.now();
      const isActiveOrFresh = (entry: any): boolean => {
        if (!entry || typeof entry !== 'object') return false;
        if (String(entry.status || '').toUpperCase().includes('RUNNING')) {
          return true;
        }
        const modMs = entry.lastModifiedTime ? Date.parse(entry.lastModifiedTime) : NaN;
        return Number.isFinite(modMs) && now - modMs <= 4000;
      };

      if (convIds.length > 0) {
        let matchedOwned = false;
        for (const id of convIds) {
          const entry = summaries[id];
          if (!entry) continue;
          if (
            requireWorkspaceMatch &&
            !this.trajectoryMatchesLocalWorkspaces(entry, localWorkspacePaths)
          ) {
            continue;
          }
          const activeNow = isActiveOrFresh(entry);
          // Annotations-only touches (e.g. background indexing on window startup) only count
          // if the trajectory is actively running or just modified in this window.
          if (dirKind === 'annotations' && !activeNow) {
            continue;
          }
          matchedOwned = true;
          if (activeNow) {
            return { owned: true, activeForFocus: true };
          }
        }
        return { owned: matchedOwned, activeForFocus: false };
      }

      // OS watcher omitted filename (macOS/Linux edge case): only claim ownership when
      // THIS window has a running or freshly modified trajectory.
      for (const entry of Object.values(summaries)) {
        if (
          requireWorkspaceMatch &&
          !this.trajectoryMatchesLocalWorkspaces(entry, localWorkspacePaths)
        ) {
          continue;
        }
        if (isActiveOrFresh(entry)) {
          return { owned: true, activeForFocus: true };
        }
      }
      return { owned: false, activeForFocus: false };
    };

    if (localDaemon) {
      const now = Date.now();
      if (convIds.length > 0) {
        const allRecentlyForeign = convIds.every((id) => {
          const seenAt = this.foreignConvCache.get(`${localDaemon.httpPort}:${id}`);
          return typeof seenAt === 'number' && now - seenAt < 1500;
        });
        if (allRecentlyForeign) {
          return { owned: false, activeForFocus: false };
        }
      }
      // Bypass short cache if an unknown UUID arrives or if the cached entry was IDLE
      // so an IDLE -> RUNNING turn transition registers immediately on loopback RPC.
      const cachedSummaries =
        this.localTrajectoriesCache?.port === localDaemon.httpPort
          ? this.localTrajectoriesCache.summaries
          : null;
      const cachedHasActiveMatch = Boolean(
        cachedSummaries &&
          convIds.length > 0 &&
          convIds.some((id) => {
            const entry = cachedSummaries[id];
            if (!entry || typeof entry !== 'object') return false;
            if (String(entry.status || '').toUpperCase().includes('RUNNING')) {
              return true;
            }
            const modMs = entry.lastModifiedTime ? Date.parse(entry.lastModifiedTime) : NaN;
            return Number.isFinite(modMs) && now - modMs <= 4000;
          })
      );
      const summaries = await this.fetchCascadeTrajectoriesForDaemon(
        localDaemon,
        !cachedHasActiveMatch || dirKind === 'annotations'
      );
      if (summaries) {
        const res = evaluateSummaries(summaries, false, new Set());
        if (!res.owned && convIds.length > 0) {
          for (const id of convIds) {
            if (!summaries[id]) {
              this.foreignConvCache.set(`${localDaemon.httpPort}:${id}`, Date.now());
            }
          }
          if (this.foreignConvCache.size > 64) {
            this.foreignConvCache.clear();
          }
        }
        return res;
      }
      // Graceful usage-sync fallback for older/busy `agy` binaries, but fail CLOSED for focus
      // flipping so transient daemon timeouts never steal focus from Codex.
      return { owned: dirKind === 'conversations', activeForFocus: false };
    }

    // Live Antigravity daemons exist on disk, but THIS Extension Host owns NONE of them.
    // In standard VS Code (`google.google-antigravity` spawns `agy` inside the Extension Host),
    // that proves the file write came from another window or CLI.
    if (!isAntigravityIdeHost) {
      return { owned: false, activeForFocus: false };
    }

    // In Antigravity IDE, if the host spawned `agy` outside the Extension Host process,
    // verify ownership via workspace URI matching against host-scoped daemons.
    const localWorkspacePaths = this.getLocalWorkspacePaths();
    if (localWorkspacePaths.size === 0) {
      return { owned: false, activeForFocus: false };
    }
    const targetDirs = new Set(
      this.resolveHostScopedDaemonDirs().map((dir) => path.resolve(dir).toLowerCase())
    );
    const hostDaemons = liveDaemons.filter((d) =>
      d.filePath ? targetDirs.has(path.resolve(path.dirname(d.filePath)).toLowerCase()) : false
    );
    let ownedAny = false;
    for (const daemon of hostDaemons) {
      const summaries = await this.fetchCascadeTrajectoriesForDaemon(daemon, true);
      if (summaries) {
        const res = evaluateSummaries(summaries, true, localWorkspacePaths);
        if (res.activeForFocus) {
          return { owned: true, activeForFocus: true };
        }
        if (res.owned) {
          ownedAny = true;
        }
      }
    }
    return { owned: ownedAny, activeForFocus: false };
  }

  /**
   * Cross-OS loopback Connect+JSON first-frame stream reader (`127.0.0.1` -> `::1` fallback,
   * bounded gunzip, immediate socket teardown). Shared by `JetboxSubscribeToSummaries` and
   * `JetboxSubscribeToState` so neither touches disk files (`antigravity_state.pbtxt`).
   */
  private async fetchConnectStreamFirstFrameForDaemon(
    daemon: DaemonInfo,
    rpcPath: string,
    timeoutMs = 700
  ): Promise<any | null> {
    const jsonBody = Buffer.from('{}', 'utf8');
    const frame = Buffer.alloc(5 + jsonBody.length);
    frame[0] = 0;
    frame.writeUInt32BE(jsonBody.length, 1);
    jsonBody.copy(frame, 5);

    const attemptHost = (
      hostname: '127.0.0.1' | '::1',
      hostTimeoutMs: number
    ): Promise<{ parsed: any | null; connError?: boolean }> =>
      new Promise((resolve) => {
        let settled = false;
        const done = (
          val: { parsed: any | null; connError?: boolean },
          req?: http.ClientRequest
        ) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          if (req) {
            try {
              req.destroy();
            } catch {}
          }
          resolve(val);
        };

        let req: http.ClientRequest | undefined;
        let gotHttpResponse = false;
        const timer = setTimeout(() => done({ parsed: null }, req), hostTimeoutMs);
        (timer as any)?.unref?.();

        try {
          req = http.request(
            {
              hostname,
              port: daemon.httpPort,
              path: rpcPath,
              method: 'POST',
              agent: false,
              headers: {
                'Content-Type': 'application/connect+json',
                'Connect-Protocol-Version': '1',
                'Connect-Accept-Encoding': 'identity',
                'x-codeium-csrf-token': daemon.csrfToken,
                'Content-Length': frame.length
              },
              timeout: hostTimeoutMs
            },
            (res) => {
              gotHttpResponse = true;
              if (res.statusCode !== 200) {
                res.resume();
                done({ parsed: null }, req);
                return;
              }
              const MAX_BUFFER_BYTES = 8 * 1024 * 1024;
              const chunks: Buffer[] = [];
              let totalBytes = 0;
              let frameFlags = -1;
              let frameLen = -1;
              res.on('data', (chunk: Buffer) => {
                if (settled) return;
                const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                totalBytes += bufChunk.length;
                if (totalBytes > MAX_BUFFER_BYTES) {
                  done({ parsed: null }, req);
                  return;
                }
                chunks.push(bufChunk);
                if (frameLen < 0) {
                  if (totalBytes < 5) return;
                  // Extract the 5-byte Connect envelope header once without O(N^2) re-concatenation.
                  const header = Buffer.allocUnsafe(5);
                  let copied = 0;
                  for (let i = 0; i < chunks.length && copied < 5; i++) {
                    const take = Math.min(5 - copied, chunks[i].length);
                    chunks[i].copy(header, copied, 0, take);
                    copied += take;
                  }
                  frameFlags = header[0];
                  frameLen = header.readUInt32BE(1);
                  if (frameLen > MAX_BUFFER_BYTES - 5) {
                    done({ parsed: null }, req);
                    return;
                  }
                }
                if (totalBytes < 5 + frameLen) return;
                if ((frameFlags & 0x02) !== 0) {
                  // Connect end-of-stream error/trailer frame
                  done({ parsed: null }, req);
                  return;
                }
                try {
                  const combined = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalBytes);
                  let payload = combined.subarray(5, 5 + frameLen);
                  if ((frameFlags & 0x01) !== 0) {
                    payload = zlib.gunzipSync(payload, { maxOutputLength: MAX_BUFFER_BYTES });
                  }
                  const parsed = JSON.parse(payload.toString('utf8'));
                  done({ parsed }, req);
                } catch {
                  done({ parsed: null }, req);
                }
              });
              res.on('end', () => done({ parsed: null }, req));
              res.on('close', () => done({ parsed: null }, req));
              res.on('error', () => done({ parsed: null }, req));
            }
          );
          req.on('error', () => done({ parsed: null, connError: !gotHttpResponse }, req));
          req.on('timeout', () => done({ parsed: null }, req));
          req.write(frame);
          req.end();
        } catch {
          done({ parsed: null, connError: true }, req);
        }
      });

    const deadline = Date.now() + timeoutMs;
    const first = await attemptHost('127.0.0.1', timeoutMs);
    if (first.connError) {
      const remainingMs = deadline - Date.now();
      const fallbackTimeoutMs = Math.max(remainingMs, Math.min(timeoutMs, 250));
      const fallback = await attemptHost('::1', fallbackTimeoutMs);
      return fallback.parsed;
    }
    return first.parsed;
  }

  /**
   * Reads the initial Connect+JSON snapshot frame from `JetboxSubscribeToSummaries` and
   * closes the stream immediately. Unlike `GetAllCascadeTrajectories` (which computes raw
   * summaries without `ActivitySnapshot`), `JetboxSubscribeToSummaries` exposes `agy`'s
   * authoritative per-hub `notFullyIdle` (`Running || HasRunningSubagents || NonDaemonBgTasks
   * || HasPendingMessages`, cleanly excluding indefinite `isDaemon` servers) and
   * `hasRunningSubagents` flags, catching idle parents during subagent handoff gaps too.
   */
  private async fetchLiveSummariesForDaemon(
    daemon: DaemonInfo,
    timeoutMs = 700
  ): Promise<Record<string, any> | null> {
    const parsed = await this.fetchConnectStreamFirstFrameForDaemon(
      daemon,
      '/exa.language_server_pb.LanguageServerService/JetboxSubscribeToSummaries',
      timeoutMs
    );
    return parsed && typeof parsed.updates === 'object' && parsed.updates !== null
      ? parsed.updates
      : null;
  }

  /**
   * Reads the initial Connect+JSON snapshot frame from `JetboxSubscribeToState` to inspect
   * `appState.lastSelectedAgentModel` over loopback RPC (zero disk reads on
   * `antigravity_state.pbtxt`, safe across Windows, macOS, and Linux; returns null cleanly on
   * legacy `agy <= 1.5.25` hubs without `JetboxSubscribeToState`).
   */
  private async fetchLiveStateForDaemon(
    daemon: DaemonInfo,
    timeoutMs = 500
  ): Promise<any | null> {
    return this.fetchConnectStreamFirstFrameForDaemon(
      daemon,
      '/exa.language_server_pb.LanguageServerService/JetboxSubscribeToState',
      timeoutMs
    );
  }

  private async fetchBackgroundTasksForDaemon(
    daemon: DaemonInfo
  ): Promise<Array<{ conversationId?: string; task?: { taskId?: string; isDaemon?: boolean; toolName?: string } }> | null> {
    const res = await this.queryDaemonRpcWithMeta<any>(
      daemon,
      '/exa.language_server_pb.LanguageServerService/ListBackgroundTasks',
      {},
      700
    ).catch(() => null);
    if (!res || res.status !== 200 || (res.grpcStatus && res.grpcStatus !== '0')) {
      return null;
    }
    return Array.isArray(res.data?.tasks) ? res.data.tasks : [];
  }

  private mergeCascadeSummaryEntry(loaded: any, live: any): any {
    if (!loaded) return live;
    if (!live) return loaded;
    const loadedCls = classifyAntigravityCascadeEntry(loaded);
    const liveCls = classifyAntigravityCascadeEntry(live);
    const mergedWaiting =
      Array.isArray(live.waitingSteps) && live.waitingSteps.length > 0
        ? live.waitingSteps
        : Array.isArray(loaded.waitingSteps) && loaded.waitingSteps.length > 0
          ? loaded.waitingSteps
          : undefined;
    const mergedStatus = liveCls.isRunningStatus
      ? live.status
      : loadedCls.isRunningStatus
        ? loaded.status
        : live.status || loaded.status;
    return {
      ...loaded,
      ...live,
      status: mergedStatus,
      ...(mergedWaiting ? { waitingSteps: mergedWaiting } : {}),
      ...(loaded.notFullyIdle === true || live.notFullyIdle === true ? { notFullyIdle: true } : {}),
      ...(loaded.fullyIdle === false || live.fullyIdle === false ? { fullyIdle: false } : {}),
      ...(loaded.hasRunningSubagents === true || live.hasRunningSubagents === true
        ? { hasRunningSubagents: true }
        : {}),
      ...(loaded.hasActiveChildren === true || live.hasActiveChildren === true
        ? { hasActiveChildren: true }
        : {}),
      backgroundTaskCount: Math.max(
        typeof loaded.backgroundTaskCount === 'number' ? loaded.backgroundTaskCount : 0,
        typeof live.backgroundTaskCount === 'number' ? live.backgroundTaskCount : 0
      ),
      trajectoryMetadata:
        loaded.trajectoryMetadata || live.trajectoryMetadata
          ? { ...(loaded.trajectoryMetadata || {}), ...(live.trajectoryMetadata || {}) }
          : undefined
    };
  }

  private daemonIdentityKey(daemon: DaemonInfo): string {
    return typeof daemon.pid === 'number' ? `pid:${daemon.pid}` : `port:${daemon.httpPort}`;
  }

  private async inspectDaemonsForCascades(
    ordered: DaemonInfo[],
    localDaemonKeys?: Set<string>
  ): Promise<AntigravityCascadeInspection> {
    const blockingCascades: AntigravityActiveCascadeEntry[] = [];
    const resumeCandidates: AntigravityActiveCascadeEntry[] = [];
    const subagentParentCandidates: AntigravityActiveCascadeEntry[] = [];
    const errorTerminatedRoots: AntigravityActiveCascadeEntry[] = [];
    const userCanceledEntries: AntigravityActiveCascadeEntry[] = [];
    const busyDaemonPids = new Set<number>();
    const siblingBusyDaemonKeys = new Set<string>();
    const blockingByCascadeId = new Set<string>();
    const resumeByCascadeId = new Set<string>();
    const subagentParentByCascadeId = new Set<string>();
    const errorRootByCascadeId = new Set<string>();
    const userCanceledByCascadeId = new Set<string>();
    let idleDaemonTaskCount = 0;
    let daemonsQueried = 0;
    let localBlockingCount = 0;
    let siblingBlockingCount = 0;

    // Fetch RPCs across all daemons concurrently, then classify deterministically in `ordered`
    // order (local daemon first) so a faster sibling returning IDLE for a shared conversation ID
    // can NEVER shadow a local/other daemon where that conversation is actively RUNNING.
    const perDaemonPayloads = await Promise.all(
      ordered.map(async (daemon) => {
        const [loadedSummaries, liveSummaries, bgTasks] = await Promise.all([
          this.fetchCascadeTrajectoriesForDaemon(daemon, true),
          this.fetchLiveSummariesForDaemon(daemon),
          this.fetchBackgroundTasksForDaemon(daemon)
        ]);
        return { daemon, loadedSummaries, liveSummaries, bgTasks };
      })
    );

    // Prepare per-daemon merged maps and find which daemon genuinely owns each actively
    // executing cascade (Pass 1) BEFORE attributing passive/waiting/error/canceled entries
    // (Pass 2), so a shared disk summary on daemon 0 never steals ownership from daemon 1.
    const preparedDaemons: Array<{
      daemonIdx: number;
      daemon: DaemonInfo;
      bgTasks: Array<{ conversationId?: string; task?: { taskId?: string; isDaemon?: boolean; toolName?: string } }> | null;
      bgTasksKnown: boolean;
      dKey: string;
      isSiblingDaemon: boolean;
      finiteBgTaskConvIds: Set<string>;
      daemonOnlyBgTaskConvIds: Set<string>;
      mergedEntries: Map<string, { raw: any; isLoadedOnDaemon: boolean }>;
    }> = [];
    const activeInMemoryOwner = new Map<string, number>();

    for (let daemonIdx = 0; daemonIdx < perDaemonPayloads.length; daemonIdx++) {
      const { daemon, loadedSummaries, liveSummaries, bgTasks } = perDaemonPayloads[daemonIdx];
      if (!loadedSummaries && !liveSummaries && bgTasks === null) continue;
      daemonsQueried++;
      const bgTasksKnown = bgTasks !== null;
      const dKey = this.daemonIdentityKey(daemon);
      // Treat daemons outside `localDaemonKeys` as siblings EVEN when `localDaemonKeys` is an
      // empty Set (e.g. a Codex-only or Antigravity-unused VS Code window owning no local hub).
      const isSiblingDaemon = Boolean(localDaemonKeys && !localDaemonKeys.has(dKey));

      const finiteBgTaskConvIds = new Set<string>();
      const daemonOnlyBgTaskConvIds = new Set<string>();
      if (bgTasks && bgTasks.length > 0) {
        for (const item of bgTasks) {
          const convId =
            typeof item?.conversationId === 'string' && item.conversationId.trim()
              ? item.conversationId.trim()
              : '';
          if (!convId) continue;
          if (item?.task?.isDaemon === true) {
            daemonOnlyBgTaskConvIds.add(convId);
          } else {
            finiteBgTaskConvIds.add(convId);
          }
        }
        for (const cid of finiteBgTaskConvIds) {
          daemonOnlyBgTaskConvIds.delete(cid);
        }
      }

      // Merge loaded `GetAllCascadeTrajectories` summaries with per-hub live `ActivitySnapshot`
      // flags (`notFullyIdle`, `hasRunningSubagents`) from `JetboxSubscribeToSummaries`.
      // For unloaded entries only present in the 100-item `JetboxSubscribeToSummaries` feed,
      // require active in-memory signals (`isRunningStatus || notFullyIdle || hasRunningSubagents`)
      // so stale disk trajectories from sibling windows never bleed into this hub.
      const mergedEntries = new Map<string, { raw: any; isLoadedOnDaemon: boolean }>();
      if (loadedSummaries) {
        for (const [cascadeId, rawLoaded] of Object.entries(loadedSummaries)) {
          if (!cascadeId) continue;
          const rawLive = liveSummaries ? liveSummaries[cascadeId] : undefined;
          mergedEntries.set(cascadeId, {
            raw: this.mergeCascadeSummaryEntry(rawLoaded, rawLive),
            isLoadedOnDaemon: true
          });
        }
      }
      if (liveSummaries) {
        for (const [cascadeId, rawLive] of Object.entries(liveSummaries)) {
          if (!cascadeId || mergedEntries.has(cascadeId)) continue;
          const liveCls = classifyAntigravityCascadeEntry(rawLive);
          const hasLiveInMemoryActivity =
            liveCls.isRunningStatus || liveCls.notFullyIdle || liveCls.hasRunningSubagents;
          if (hasLiveInMemoryActivity || (!loadedSummaries && liveCls.isWaitingOnUser)) {
            mergedEntries.set(cascadeId, {
              raw: rawLive,
              isLoadedOnDaemon: !loadedSummaries
            });
          }
        }
      }

      for (const [cascadeId, { raw }] of mergedEntries.entries()) {
        if (activeInMemoryOwner.has(cascadeId)) continue;
        const cls = classifyAntigravityCascadeEntry(raw);
        const daemonOnly =
          bgTasksKnown &&
          !cls.isRunningStatus &&
          !cls.hasRunningSubagents &&
          !cls.isWaitingOnUser &&
          cls.notFullyIdle &&
          daemonOnlyBgTaskConvIds.has(cascadeId) &&
          !finiteBgTaskConvIds.has(cascadeId);
        if (!cls.isKilled && !daemonOnly && (cls.isRunningStatus || cls.notFullyIdle || cls.hasRunningSubagents)) {
          activeInMemoryOwner.set(cascadeId, daemonIdx);
        }
      }

      preparedDaemons.push({
        daemonIdx,
        daemon,
        bgTasks,
        bgTasksKnown,
        dKey,
        isSiblingDaemon,
        finiteBgTaskConvIds,
        daemonOnlyBgTaskConvIds,
        mergedEntries
      });
    }

    for (const {
      daemonIdx,
      daemon,
      bgTasks,
      bgTasksKnown,
      dKey,
      isSiblingDaemon,
      finiteBgTaskConvIds,
      daemonOnlyBgTaskConvIds,
      mergedEntries
    } of preparedDaemons) {

      const recordBlocking = (entry: AntigravityActiveCascadeEntry) => {
        if (blockingByCascadeId.has(entry.cascadeId)) {
          if (typeof daemon.pid === 'number') {
            busyDaemonPids.add(daemon.pid);
          }
          if (isSiblingDaemon) {
            siblingBusyDaemonKeys.add(dKey);
          }
          return;
        }
        blockingCascades.push(entry);
        blockingByCascadeId.add(entry.cascadeId);
        if (isSiblingDaemon) {
          siblingBlockingCount++;
          siblingBusyDaemonKeys.add(dKey);
        } else {
          localBlockingCount++;
        }
        if (typeof daemon.pid === 'number') {
          busyDaemonPids.add(daemon.pid);
        }
      };

      const daemonSubagentParentIds = new Set<string>();
      const daemonEntriesById = new Map<string, { raw: any; cls: ReturnType<typeof classifyAntigravityCascadeEntry>; modMs: number }>();

      for (const [cascadeId, { raw: rawEntry, isLoadedOnDaemon }] of mergedEntries.entries()) {
        if (!cascadeId) continue;
        const trueActiveOwner = activeInMemoryOwner.get(cascadeId);
        if (trueActiveOwner !== undefined && trueActiveOwner !== daemonIdx) {
          // Another hub actively owns this conversation in memory; do not attribute stale
          // waitingSteps/error/cancel summaries from this hub to it.
          continue;
        }
        const cls = classifyAntigravityCascadeEntry(rawEntry);
        if (cls.isKilled) continue;
        const modMs = rawEntry?.lastModifiedTime ? Date.parse(rawEntry.lastModifiedTime) : NaN;
        const safeModMs = Number.isFinite(modMs) ? modMs : 0;
        daemonEntriesById.set(cascadeId, { raw: rawEntry, cls, modMs: safeModMs });

        // Guard against a future agy build setting `notFullyIdle` on a cascade that ONLY has
        // an indefinite daemon server (`isDaemon === true`) and no running turn/subagent/finite task.
        const isIndefiniteDaemonOnlyNotIdle =
          bgTasksKnown &&
          !cls.isRunningStatus &&
          !cls.hasRunningSubagents &&
          !cls.isWaitingOnUser &&
          cls.notFullyIdle &&
          daemonOnlyBgTaskConvIds.has(cascadeId) &&
          !finiteBgTaskConvIds.has(cascadeId);
        const effectiveBlocking = cls.isBlockingDrain && !isIndefiniteDaemonOnlyNotIdle;
        const effectiveRunning = cls.isRunning && !isIndefiniteDaemonOnlyNotIdle;
        const parentRootCascadeId = cls.isSubagent
          ? cls.rootConversationId || cls.parentConversationId
          : undefined;
        const isDetachedSubagentParent =
          effectiveBlocking && !cls.isWaitingOnUser && !cls.isResumeCandidate;

        const entry: AntigravityActiveCascadeEntry = {
          cascadeId,
          daemon,
          isWaitingOnUser: cls.isWaitingOnUser,
          isRunning: effectiveRunning,
          isSubagent: cls.isSubagent,
          isBackgroundTask: isDetachedSubagentParent || undefined,
          isFiniteBackgroundTask: finiteBgTaskConvIds.has(cascadeId),
          isSiblingDaemon: isSiblingDaemon || undefined,
          ...(parentRootCascadeId ? { parentRootCascadeId } : {}),
          hasDaemonTasks: cls.hasDaemonTasks,
          terminatedWithError: cls.terminatedWithError,
          terminatedByUserCancel: cls.terminatedByUserCancel || undefined,
          lastModifiedMs: safeModMs
        };

        if (effectiveBlocking) {
          recordBlocking(entry);
          if (cls.isSubagent && parentRootCascadeId) {
            daemonSubagentParentIds.add(parentRootCascadeId);
          }
          if (
            !cls.isSubagent &&
            !cls.isWaitingOnUser &&
            !cls.isRunningStatus &&
            (cls.hasRunningSubagents ||
              (cls.notFullyIdle && !finiteBgTaskConvIds.has(cascadeId)))
          ) {
            // Parent root cascade waiting on active subagent(s) or pending subagent handoff
            // messages (e.g. during the multi-second gap before a browser/research subagent starts).
            daemonSubagentParentIds.add(cascadeId);
          }
        } else if (cls.hasDaemonTasks && !bgTasksKnown) {
          // Older `agy` without `ListBackgroundTasks`: keep legacy non-blocking cue.
          const rawBgCount =
            typeof (rawEntry as any)?.backgroundTaskCount === 'number' &&
            Number.isFinite((rawEntry as any).backgroundTaskCount) &&
            (rawEntry as any).backgroundTaskCount > 0
              ? Math.floor((rawEntry as any).backgroundTaskCount)
              : 1;
          idleDaemonTaskCount += rawBgCount;
        }
        if (cls.isResumeCandidate && !resumeByCascadeId.has(cascadeId)) {
          resumeCandidates.push(entry);
          resumeByCascadeId.add(cascadeId);
        }
        if (
          isLoadedOnDaemon &&
          !cls.isSubagent &&
          !effectiveBlocking &&
          cls.terminatedWithError &&
          !errorRootByCascadeId.has(cascadeId)
        ) {
          errorTerminatedRoots.push(entry);
          errorRootByCascadeId.add(cascadeId);
        }
        if (
          isLoadedOnDaemon &&
          !effectiveBlocking &&
          cls.terminatedByUserCancel &&
          !userCanceledByCascadeId.has(cascadeId)
        ) {
          userCanceledEntries.push(entry);
          userCanceledByCascadeId.add(cascadeId);
        }
      }

      // Record root parent cascades waiting on running/spawning subagents so a forced Cut Now,
      // hard 0% cut, or external `main.js` focus hijack can restore and wake the parent chat
      // instead of leaving it stranded waiting on a canceled subagent.
      for (const parentId of daemonSubagentParentIds) {
        if (!parentId || resumeByCascadeId.has(parentId) || subagentParentByCascadeId.has(parentId)) {
          continue;
        }
        const parentInfo = daemonEntriesById.get(parentId);
        if (parentInfo && (parentInfo.cls.isKilled || parentInfo.cls.isSubagent || parentInfo.cls.isWaitingOnUser)) {
          continue;
        }
        subagentParentByCascadeId.add(parentId);
        subagentParentCandidates.push({
          cascadeId: parentId,
          daemon,
          isWaitingOnUser: false,
          isRunning: true,
          isSubagent: false,
          isSubagentParent: true,
          isSiblingDaemon: isSiblingDaemon || undefined,
          hasDaemonTasks: parentInfo?.cls.hasDaemonTasks ?? false,
          terminatedWithError: parentInfo?.cls.terminatedWithError ?? false,
          lastModifiedMs: parentInfo?.modMs ?? Date.now()
        });
      }

      // Cross-OS finite background script / subagent protection via `ListBackgroundTasks`:
      // - `task.isDaemon !== true` (finite terminal scripts, builds, tests, background subagents)
      //   blocks draining until completion (never added to `resumeCandidates` so Cut Now on an
      //   idle parent chat does not inject an unexpected prompt).
      // - `task.isDaemon === true` (indefinite dev servers, file watchers, tunnels) stays non-blocking
      //   and surfaces the `resets bg tasks` cue so switching never deadlocks.
      if (bgTasks && bgTasks.length > 0) {
        const seenFiniteTaskKeys = new Set<string>();
        for (let i = 0; i < bgTasks.length; i++) {
          const item = bgTasks[i];
          const isIndefiniteDaemon = item?.task?.isDaemon === true;
          if (isIndefiniteDaemon) {
            idleDaemonTaskCount++;
            continue;
          }
          const convId =
            typeof item?.conversationId === 'string' && item.conversationId.trim()
              ? item.conversationId.trim()
              : '';
          const taskId =
            typeof item?.task?.taskId === 'string' && item.task.taskId.trim()
              ? item.task.taskId.trim()
              : `idx-${i}`;
          const blockKey = convId || `bg-task:${daemon.httpPort}:${taskId}`;
          if (blockingByCascadeId.has(blockKey) || seenFiniteTaskKeys.has(blockKey)) {
            if (typeof daemon.pid === 'number') {
              busyDaemonPids.add(daemon.pid);
            }
            if (isSiblingDaemon) {
              siblingBusyDaemonKeys.add(dKey);
            }
            continue;
          }
          seenFiniteTaskKeys.add(blockKey);
          recordBlocking({
            cascadeId: blockKey,
            daemon,
            isWaitingOnUser: false,
            isRunning: true,
            isSubagent: false,
            isBackgroundTask: true,
            isFiniteBackgroundTask: true,
            isSiblingDaemon: isSiblingDaemon || undefined,
            hasDaemonTasks: false,
            terminatedWithError: false,
            lastModifiedMs: Date.now()
          });
        }
      }
    }

    return {
      daemonsQueried,
      blockingCascades,
      resumeCandidates,
      subagentParentCandidates,
      errorTerminatedRoots,
      userCanceledEntries,
      busyDaemonPids,
      localBlockingCount,
      siblingBlockingCount,
      siblingWindowCount: siblingBusyDaemonKeys.size,
      idleDaemonTaskCount
    };
  }

  /**
   * Cross-OS live inspection of all running/waiting/subagent/finite-task cascades across
   * every live `agy --hub` daemon on this machine via `JetboxSubscribeToSummaries` +
   * `GetAllCascadeTrajectories` + `ListBackgroundTasks`.
   * Because `agy >= 1.5.26` shares one OS Keyring (`gemini:antigravity`) and `~/.gemini/oauth_creds.json`
   * across every running hub (and every webview's `focus`/`visibilitychange` probe calls
   * `HasAuthToken` -> `syncWithStoredToken` -> `CancelAllActive`), mutating shared credentials
   * must check ALL live hubs first so sibling windows' chats, subagents, and finite scripts stay safe.
   */
  public async inspectAllActiveAntigravityCascades(): Promise<AntigravityCascadeInspection> {
    const liveDaemons = this.findAllLiveDaemons();
    const localPids = this.findLocalHubPids();
    const localKeys = new Set<string>();
    for (const d of liveDaemons) {
      if (typeof d.pid === 'number' && localPids.has(d.pid)) {
        localKeys.add(this.daemonIdentityKey(d));
      }
    }
    if (localKeys.size === 0 && liveDaemons.length > 0) {
      const resolvedLocal = await this.resolveLocalWindowDaemonAsync().catch(() => null);
      if (resolvedLocal) {
        localKeys.add(this.daemonIdentityKey(resolvedLocal));
      }
    }
    // Put local window daemon first so duplicate cascade IDs resolve to the local daemon.
    const ordered = [...liveDaemons].sort((a, b) => {
      const aLocal = localKeys.has(this.daemonIdentityKey(a)) ? 1 : 0;
      const bLocal = localKeys.has(this.daemonIdentityKey(b)) ? 1 : 0;
      return bLocal - aLocal;
    });
    return this.inspectDaemonsForCascades(ordered, localKeys);
  }

  /**
   * Live inspection scoped strictly to THIS window's own `agy --hub` daemon.
   * Used by dual-window external auth sync so Window B checks only its own active turns,
   * subagents, finite scripts, and waiting prompts without touching or colliding with Window A.
   */
  public async inspectLocalAntigravityCascades(
    daemonHint?: DaemonInfo | null
  ): Promise<AntigravityCascadeInspection> {
    const daemon = daemonHint ?? (await this.resolveLocalWindowDaemonAsync());
    if (!daemon) {
      return {
        daemonsQueried: 0,
        blockingCascades: [],
        resumeCandidates: [],
        subagentParentCandidates: [],
        errorTerminatedRoots: [],
        userCanceledEntries: [],
        busyDaemonPids: new Set<number>(),
        localBlockingCount: 0,
        siblingBlockingCount: 0,
        siblingWindowCount: 0,
        idleDaemonTaskCount: 0
      };
    }
    const localKeys = new Set<string>([this.daemonIdentityKey(daemon)]);
    return this.inspectDaemonsForCascades([daemon], localKeys);
  }

  private cachedAgyVersionInfo: {
    binPath: string;
    mtimeMs: number;
    version: string | null;
    forcesSessionEpochReload: boolean;
    cachedAt: number;
  } | null = null;

  /**
   * Resolves the active `agy` binary path (preferring the live local `--hub` handle's
   * `spawnfile`, then `resolveCliBinary('antigravity')`) and caches its `--version`
   * keyed by `(binPath, mtimeMs)` so upgrades/downgrades adapt automatically without reload.
   */
  public async detectAgyVersionAsync(): Promise<{
    version: string | null;
    forcesSessionEpochReload: boolean;
  }> {
    const candidates: string[] = [];
    const getHandles = (process as any)._getActiveHandles;
    if (typeof getHandles === 'function') {
      try {
        const handles: any[] = getHandles.call(process) || [];
        for (const h of handles) {
          if (isAntigravityHubProcess(h) && typeof h?.spawnfile === 'string' && h.spawnfile.trim()) {
            const candidate = h.spawnfile.trim();
            if (fs.existsSync(candidate) && !candidates.includes(candidate)) {
              candidates.push(candidate);
              break;
            }
          }
        }
      } catch {}
    }
    try {
      const resolved = resolveCliBinary('agy');
      if (
        resolved?.executablePath &&
        fs.existsSync(resolved.executablePath) &&
        !candidates.includes(resolved.executablePath)
      ) {
        candidates.push(resolved.executablePath);
      }
    } catch {}
    if (candidates.length === 0) {
      // Fail safe on unknown agy version: assume session-epoch reload semantics (`>= 1.5.26`).
      return { version: null, forcesSessionEpochReload: true };
    }

    const probeVersion = (targetPath: string): Promise<string | null> =>
      new Promise<string | null>((resolve) => {
        try {
          if (process.platform === 'win32' && /\.ps1$/i.test(targetPath)) {
            resolve(null);
            return;
          }
          const isWinBatch = process.platform === 'win32' && /\.(cmd|bat)$/i.test(targetPath);
          const cmd = isWinBatch ? process.env.ComSpec || 'cmd.exe' : targetPath;
          const args = isWinBatch
            ? ['/d', '/s', '/c', `"\"${targetPath.replace(/"/g, '""')}\" --version"`]
            : ['--version'];
          execFile(
            cmd,
            args,
            {
              timeout: 1000,
              windowsHide: true,
              ...(isWinBatch ? { windowsVerbatimArguments: true } : {})
            },
            (err, stdout, stderr) => {
              if (err && !stdout && !stderr) {
                resolve(null);
                return;
              }
              const combined = `${stdout || ''} ${stderr || ''}`.trim();
              const match = combined.match(/\b(\d+\.\d+\.\d+)\b/);
              resolve(match ? match[1] : null);
            }
          );
        } catch {
          resolve(null);
        }
      });

    let lastBinPath: string | null = null;
    let lastMtimeMs = 0;
    for (const binPath of candidates) {
      let mtimeMs = 0;
      try {
        mtimeMs = fs.statSync(binPath).mtimeMs;
      } catch {
        continue;
      }
      lastBinPath = binPath;
      lastMtimeMs = mtimeMs;
      if (
        this.cachedAgyVersionInfo &&
        this.cachedAgyVersionInfo.binPath === binPath &&
        this.cachedAgyVersionInfo.mtimeMs === mtimeMs
      ) {
        // Never cache transient `version: null` timeouts forever (e.g. cold AV scan on boot):
        // expire negative probe results after 15s while keeping verified versions cached by mtime.
        const isFreshNegative =
          this.cachedAgyVersionInfo.version === null &&
          candidates.length === 1 &&
          Date.now() - this.cachedAgyVersionInfo.cachedAt < 15_000;
        if (this.cachedAgyVersionInfo.version !== null || isFreshNegative) {
          return {
            version: this.cachedAgyVersionInfo.version,
            forcesSessionEpochReload: this.cachedAgyVersionInfo.forcesSessionEpochReload
          };
        }
      }

      const version = await probeVersion(binPath);
      if (version !== null) {
        const destructive = isAgyVersionSessionEpochDestructive(version);
        const forcesSessionEpochReload = destructive === true;
        this.cachedAgyVersionInfo = {
          binPath,
          mtimeMs,
          version,
          forcesSessionEpochReload,
          cachedAt: Date.now()
        };
        return { version, forcesSessionEpochReload };
      }
    }

    if (lastBinPath) {
      this.cachedAgyVersionInfo = {
        binPath: lastBinPath,
        mtimeMs: lastMtimeMs,
        version: null,
        forcesSessionEpochReload: true,
        cachedAt: Date.now()
      };
    }
    return { version: null, forcesSessionEpochReload: true };
  }

  /**
   * Captures the pre-switch MCP server count so `waitForMcpServersReady` can distinguish
   * `agy`'s premature empty `newMcpSession()` window (`states: [], isLoading: false` right
   * after `HasAuthToken` before `mcpSessionReloader.run` reaches `LoadFromSpecs`) from a
   * setup that genuinely has zero MCP servers configured.
   */
  public async getMcpServerCountSnapshot(daemons?: DaemonInfo[]): Promise<number> {
    const targets =
      daemons && daemons.length > 0
        ? daemons
        : (() => {
            const d = this.findActiveDaemon();
            return d ? [d] : [];
          })();
    if (targets.length === 0) return 0;
    let maxCount = 0;
    await Promise.all(
      targets.map(async (daemon) => {
        const res = await this.queryDaemonRpcWithMeta<any>(
          daemon,
          '/exa.language_server_pb.LanguageServerService/GetMcpServerStates',
          {},
          600
        ).catch(() => null);
        if (!res || res.status !== 200 || (res.grpcStatus && res.grpcStatus !== '0')) return;
        const states = Array.isArray(res.data?.states) ? res.data.states : [];
        if (states.length > maxCount) maxCount = states.length;
      })
    );
    return maxCount;
  }

  /**
   * Captures the active window's most relevant root conversation `cascadeId` BEFORE
   * `HasAuthToken` / `antigravity.reconnect` so VS Code can restore the exact chat via
   * `antigravity.openConversation(cascadeId)` instead of landing on a blank New Chat page.
   */
  public async getMostRecentWorkspaceCascadeId(
    daemonHint?: DaemonInfo
  ): Promise<string | null> {
    const liveDaemons = this.findAllLiveDaemons();
    const daemon =
      daemonHint ||
      this.findLocalWindowDaemon(liveDaemons) ||
      (liveDaemons.length > 1 ? await this.resolveLocalWindowDaemonAsync() : null) ||
      this.findActiveDaemon();
    if (!daemon) return null;

    const summaries = await this.fetchCascadeTrajectoriesForDaemon(daemon, true);
    if (!summaries) return null;

    const localWorkspacePaths = this.getLocalWorkspacePaths();
    let bestMatchedRunning: { id: string; modMs: number } | null = null;
    let bestMatchedAny: { id: string; modMs: number } | null = null;
    let bestFallbackRunning: { id: string; modMs: number } | null = null;
    let bestFallbackAny: { id: string; modMs: number } | null = null;

    const entryHasAnyWorkspace = (entry: any): boolean => {
      const workspaces = [
        ...(Array.isArray(entry?.workspaces) ? entry.workspaces : []),
        ...(Array.isArray(entry?.trajectoryMetadata?.workspaces)
          ? entry.trajectoryMetadata.workspaces
          : [])
      ];
      return workspaces.some(
        (ws: any) =>
          (typeof ws?.workspaceFolderAbsoluteUri === 'string' &&
            ws.workspaceFolderAbsoluteUri.trim().length > 0) ||
          (typeof ws?.gitRootAbsoluteUri === 'string' && ws.gitRootAbsoluteUri.trim().length > 0)
      );
    };

    for (const [cascadeId, rawEntry] of Object.entries(summaries)) {
      if (!cascadeId) continue;
      const cls = classifyAntigravityCascadeEntry(rawEntry);
      if (cls.isKilled || cls.isSubagent) continue;
      const modMs = rawEntry?.lastModifiedTime ? Date.parse(rawEntry.lastModifiedTime) : 0;
      const safeMod = Number.isFinite(modMs) ? modMs : 0;
      const hasAnyWs = entryHasAnyWorkspace(rawEntry);
      const matchesWs =
        localWorkspacePaths.size > 0 &&
        this.trajectoryMatchesLocalWorkspaces(rawEntry, localWorkspacePaths);

      // Treat both workspace-matching chats AND non-project scratch chats (`workspaces: []`)
      // as local-window candidates competing by recency, while still excluding chats bound to
      // a different project workspace so sibling IDE windows never bleed across.
      if (matchesWs || (localWorkspacePaths.size > 0 && !hasAnyWs)) {
        if (cls.isRunning && (!bestMatchedRunning || safeMod > bestMatchedRunning.modMs)) {
          bestMatchedRunning = { id: cascadeId, modMs: safeMod };
        }
        if (!bestMatchedAny || safeMod > bestMatchedAny.modMs) {
          bestMatchedAny = { id: cascadeId, modMs: safeMod };
        }
      } else if (localWorkspacePaths.size === 0) {
        if (cls.isRunning && (!bestFallbackRunning || safeMod > bestFallbackRunning.modMs)) {
          bestFallbackRunning = { id: cascadeId, modMs: safeMod };
        }
        if (!bestFallbackAny || safeMod > bestFallbackAny.modMs) {
          bestFallbackAny = { id: cascadeId, modMs: safeMod };
        }
      }
    }

    return (
      bestMatchedRunning?.id ||
      bestMatchedAny?.id ||
      bestFallbackRunning?.id ||
      bestFallbackAny?.id ||
      null
    );
  }

  /**
   * Waits (bounded) for `agy`'s async `mcpSessionReloader.run` (`McpManager.ResetForSession`
   * -> `LoadFromSpecs`) to finish after an account switch by polling `GetMcpServerStates`
   * until every daemon responds HTTP 200 / gRPC 0, `isLoading !== true`, zero servers are
   * `MCP_SERVER_STATUS_PENDING`, and any pre-switch MCP servers (`expectedMinServers > 0`)
   * have re-populated beyond `newMcpSession()`'s initial empty state.
   */
  public async waitForMcpServersReady(
    daemons?: DaemonInfo[],
    maxWaitMs = 8000,
    expectedMinServers = 0
  ): Promise<boolean> {
    const targets =
      daemons && daemons.length > 0
        ? daemons
        : (() => {
            const d = this.findActiveDaemon();
            return d ? [d] : [];
          })();
    if (targets.length === 0) return true;

    const start = Date.now();
    const effectiveWaitMs = Math.max(500, maxWaitMs);
    const deadline = start + effectiveWaitMs;
    // Wait up to 65% of maxWaitMs (capped at 4500ms) for async `mcpSessionReloader.run`
    // to move past `newMcpSession()`'s initial empty `{ states: [], isLoading: false }`.
    const emptyGraceDeadline =
      expectedMinServers > 0
        ? start + Math.min(4500, Math.max(400, Math.floor(effectiveWaitMs * 0.65)))
        : 0;
    let sawReloadActivity = false;

    while (Date.now() < deadline) {
      let allReady = true;
      for (const daemon of targets) {
        const res = await this.queryDaemonRpcWithMeta<any>(
          daemon,
          '/exa.language_server_pb.LanguageServerService/GetMcpServerStates',
          {},
          800
        );
        if (res.status !== 200 || (res.grpcStatus && res.grpcStatus !== '0')) {
          allReady = false;
          break;
        }
        const data = res.data || {};
        if (data.isLoading === true) {
          sawReloadActivity = true;
          allReady = false;
          break;
        }
        const states = Array.isArray(data.states) ? data.states : [];
        if (states.length > 0) {
          sawReloadActivity = true;
        }
        if (
          expectedMinServers > 0 &&
          states.length === 0 &&
          !sawReloadActivity &&
          Date.now() < emptyGraceDeadline
        ) {
          allReady = false;
          break;
        }
        const stillPending = states.some((st: any) => {
          const s = String(st?.status || '').toUpperCase();
          return (
            s.includes('PENDING') ||
            s.includes('STARTING') ||
            s.includes('INITIALIZING') ||
            s.includes('CONNECTING') ||
            s.includes('LOADING')
          );
        });
        if (stillPending) {
          sawReloadActivity = true;
          allReady = false;
          break;
        }
      }
      if (allReady) return true;
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 80);
        (t as any)?.unref?.();
      });
    }
    return false;
  }

  /**
   * Wakes a quota-stopped or Cut-Now-interrupted root Antigravity chat / `/goal` on Account B.
   * Prefers `SendAgentMessage` (system handoff with zero fake user bubble), verifies that
   * `MaybeReviveAgent` actually transitioned the cascade to `RUNNING` (since `SendAgentMessage`
   * returns `200 OK` even if `MaybeReviveAgent` silently fails on a closed/unloaded executor),
   * and falls back cleanly to `SendUserCascadeMessage` if it did not wake.
   */
  public async resumeAntigravityCascade(
    cascadeId: string,
    reason: 'usage_limit' | 'cut_now' | 'autopilot' | 'subagent_cut',
    daemonHint?: DaemonInfo,
    options?: { skipIfAlreadyRunning?: boolean }
  ): Promise<'agent-message' | 'user-message' | 'already-running' | 'failed'> {
    if (!cascadeId || !cascadeId.trim()) return 'failed';
    const live = this.findAllLiveDaemons();
    const daemon =
      (daemonHint &&
        live.find(
          (d) =>
            (typeof daemonHint.pid === 'number' && d.pid === daemonHint.pid) ||
            d.httpPort === daemonHint.httpPort
        )) ||
      this.findLocalWindowDaemon(live) ||
      this.findActiveDaemon() ||
      daemonHint;
    if (!daemon) return 'failed';

    // After a daemon respawn (`agy`'s own `server.go` restart recovery can already auto-resume
    // interrupted conversations across Windows, macOS, and Linux), skip sending a duplicate
    // handoff prompt if the cascade is already actively RUNNING (never skipping CANCELING/IDLE).
    if (options?.skipIfAlreadyRunning) {
      const isActivelyRunningNotCanceling = (cls: ReturnType<typeof classifyAntigravityCascadeEntry>): boolean =>
        !cls.isKilled &&
        !cls.isWaitingOnUser &&
        Boolean(cls.status) &&
        !cls.status.includes('CANCELING') &&
        (cls.status === 'CASCADE_RUN_STATUS_RUNNING' ||
          cls.status === 'CASCADE_RUN_STATUS_BUSY' ||
          cls.status.includes('RUNNING') ||
          cls.status.includes('BUSY'));

      for (const settleMs of [100, 150, 0]) {
        const preSummaries = await this.fetchCascadeTrajectoriesForDaemon(daemon, true);
        if (!preSummaries || !(cascadeId in preSummaries)) break;
        const preCls = classifyAntigravityCascadeEntry(preSummaries[cascadeId]);
        if (isActivelyRunningNotCanceling(preCls)) {
          return 'already-running';
        }
        if (!preCls.status.includes('CANCELING') || settleMs === 0) {
          break;
        }
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, settleMs);
          (t as any)?.unref?.();
        });
      }
    }

    const handoffNote =
      reason === 'usage_limit'
        ? '[Charlier] Switched Antigravity account after the previous account hit 0% quota. Continue from where you stopped without repeating completed work.'
        : reason === 'subagent_cut'
          ? '[Charlier] Switched Antigravity account while a subagent or background task was running (stopped by the session reset). Re-launch or verify the interrupted subagent/task and continue seamlessly from where you left off without repeating completed work.'
          : '[Charlier] Switched Antigravity account mid-run. Continue from where you left off without repeating completed work.';

    const agentRes = await this.queryDaemonRpcWithMeta<any>(
      daemon,
      '/exa.language_server_pb.LanguageServerService/SendAgentMessage',
      {
        recipient: cascadeId,
        senderId: 'system',
        content: handoffNote
      },
      2500
    );
    if (agentRes.status === 200 && (!agentRes.grpcStatus || agentRes.grpcStatus === '0')) {
      // `SendAgentMessage` ignores `MaybeReviveAgent`'s return boolean and still returns 200 OK
      // if the executor is CLOSED or unloaded. Verify wake-up if trajectories are readable.
      let verifiedRunning: boolean | null = null;
      for (const waitMs of [80, 180, 0]) {
        const summaries = await this.fetchCascadeTrajectoriesForDaemon(daemon, true);
        if (!summaries || !(cascadeId in summaries)) {
          break;
        }
        const cls = classifyAntigravityCascadeEntry(summaries[cascadeId]);
        if (cls.isRunning && !cls.status.includes('CANCELING')) {
          verifiedRunning = true;
          break;
        }
        verifiedRunning = false;
        if (waitMs > 0) {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, waitMs);
            (t as any)?.unref?.();
          });
        }
      }
      if (verifiedRunning !== false) {
        return 'agent-message';
      }
    }

    const userRes = await this.queryDaemonRpcWithMeta<any>(
      daemon,
      '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage',
      {
        cascadeId,
        items: [
          {
            text:
              reason === 'usage_limit'
                ? 'Account quota switched cleanly - please continue from where you stopped without repeating completed steps.'
                : reason === 'subagent_cut'
                  ? 'Account switched cleanly while a subagent/task was running (stopped by the session reset) - please re-launch or verify it and continue seamlessly without repeating completed steps.'
                  : 'Account switched cleanly - please continue from where you left off without repeating completed steps.'
          }
        ],
        blocking: false
      },
      2500
    );
    if (userRes.status === 200 && (!userRes.grpcStatus || userRes.grpcStatus === '0')) {
      return 'user-message';
    }
    return 'failed';
  }

  private findLocalHubPids(): Set<number> {
    const pids = new Set<number>();
    const getHandles = (process as any)._getActiveHandles;
    if (typeof getHandles !== 'function') return pids;
    try {
      const handles: any[] = getHandles.call(process) || [];
      for (const h of handles) {
        const pid = isAntigravityHubProcess(h);
        if (pid) pids.add(pid);
      }
    } catch {}
    return pids;
  }

  private resolveHostScopedDaemonDirs(): string[] {
    const allDirs = getDaemonSearchDirs();
    const isAntigravityIdeHost = (vscode.env?.appName || '')
      .toLowerCase()
      .includes('antigravity');
    const agConfig = vscode.workspace?.getConfiguration?.('antigravity');
    const agServerArgs = agConfig?.get<string[]>('serverArgs', []);
    const explicitIdeAppData =
      Boolean(agConfig?.get<boolean>('isAntigravityIde', false)) ||
      (Array.isArray(agServerArgs) &&
        agServerArgs.some((arg) => String(arg || '').includes('antigravity-ide')));
    if (isAntigravityIdeHost || explicitIdeAppData) {
      return allDirs;
    }
    return allDirs.filter(
      (dir) => path.basename(path.dirname(dir)).toLowerCase() !== 'antigravity-ide'
    );
  }

  /**
   * Surgical Provider-Isolated Antigravity Reload:
   * Terminates only the active window's `agy` language server PID when safe within
   * AntigravityServerManager's 3-restarts-per-10-min auto-recovery budget (`<=2` kills and
   * outside the 4.5s startup cooldown), avoiding the 9s backoff stall and permanent
   * `process_exit_nonzero` backend crash screen across Windows, macOS, and Linux.
   * Returns `'budget-exhausted'` before touching the daemon once the safe budget or cooldown
   * is reached so callers can route to a clean ~200ms Extension Host restart instead.
   */
  private hydrateSeq = 0;

  public async respawnActiveDaemon(
    onNewDaemonReady?: () => void,
    restoreCascadeId?: string | null,
    daemonHint?: DaemonInfo
  ): Promise<'respawned' | 'not-running' | 'budget-exhausted' | 'failed'> {
    const respawnSeq = ++this.hydrateSeq;
    const liveDaemons = this.findAllLiveDaemons().filter(
      (d): d is DaemonInfo & { mtime: number; pid: number; filePath?: string } => Boolean(d.pid)
    );
    if (liveDaemons.length === 0) {
      this.invalidate();
      return 'not-running';
    }

    const hintedDaemon = daemonHint?.pid
      ? liveDaemons.find((d) => d.pid === daemonHint.pid)
      : daemonHint?.httpPort
        ? liveDaemons.find((d) => d.httpPort === daemonHint.httpPort)
        : undefined;
    const targetDirs = new Set(
      this.resolveHostScopedDaemonDirs().map((dir) => path.resolve(dir).toLowerCase())
    );
    const localPids = this.findLocalHubPids();
    let targetDaemons = hintedDaemon
      ? [hintedDaemon]
      : localPids.size > 0
        ? liveDaemons.filter((d) => localPids.has(d.pid))
        : [];
    if (targetDaemons.length === 0) {
      const hostCandidates = liveDaemons.filter((d) =>
        d.filePath ? targetDirs.has(path.resolve(path.dirname(d.filePath)).toLowerCase()) : false
      );
      if (hostCandidates.length <= 1) {
        targetDaemons = hostCandidates;
      } else {
        // When `findLocalHubPids()` is empty (e.g. Antigravity IDE Electron main spawns `agy`
        // outside Extension Host), never broadcast SIGTERM to every open window. Match the
        // current window's workspace URI first, falling back to at most 1 daemon.
        const localWorkspacePaths = this.getLocalWorkspacePaths();
        let matched: (DaemonInfo & { mtime: number; pid: number; filePath?: string }) | null = null;
        let unclaimedCandidate: (DaemonInfo & { mtime: number; pid: number; filePath?: string }) | null = null;
        if (hostCandidates.length > 1) {
          for (const cand of hostCandidates) {
            const summaries = await this.fetchCascadeTrajectoriesForDaemon(cand, true);
            if (!summaries) continue;
            const entries = Object.values(summaries);
            if (
              localWorkspacePaths.size > 0 &&
              entries.some((entry) =>
                this.trajectoryMatchesLocalWorkspaces(entry, localWorkspacePaths)
              )
            ) {
              matched = cand;
              break;
            }
            const belongsToForeignWorkspace = entries.some((entry: any) => {
              const wsList = [
                ...(Array.isArray(entry?.workspaces) ? entry.workspaces : []),
                ...(Array.isArray(entry?.trajectoryMetadata?.workspaces)
                  ? entry.trajectoryMetadata.workspaces
                  : [])
              ];
              return wsList.some(
                (ws: any) =>
                  (typeof ws?.workspaceFolderAbsoluteUri === 'string' && ws.workspaceFolderAbsoluteUri.trim()) ||
                  (typeof ws?.gitRootAbsoluteUri === 'string' && ws.gitRootAbsoluteUri.trim())
              );
            });
            if (!belongsToForeignWorkspace && !unclaimedCandidate) {
              unclaimedCandidate = cand;
            }
          }
        }
        targetDaemons = [matched || unclaimedCandidate || hostCandidates[0]];
      }
    }
    if (targetDaemons.length === 0) {
      this.invalidate();
      return 'not-running';
    }

    const now = Date.now();
    this.surgicalRespawnTimestamps = this.surgicalRespawnTimestamps.filter(
      (t) => now - t < this.RESPAWN_WINDOW_MS
    );
    if (
      this.respawnInFlight ||
      now - this.lastRespawnAt < this.RESPAWN_COOLDOWN_MS ||
      this.surgicalRespawnTimestamps.length >= this.SAFE_MAX_SURGICAL_RESPAWNS
    ) {
      return 'budget-exhausted';
    }

    const oldPids = new Set<number>(targetDaemons.map((d) => d.pid));
    const hadLocalHandles = localPids.size > 0;
    this.surgicalRespawnTimestamps.push(now);
    this.lastRespawnAt = now;
    this.respawnInFlight = true;

    let killedAny = false;
    for (const d of targetDaemons) {
      if (d.pid === process.pid) continue;
      try {
        process.kill(d.pid, 'SIGTERM');
        killedAny = true;
        if (d.filePath) {
          try {
            fs.unlinkSync(d.filePath);
          } catch {}
        }
      } catch {}
    }

    if (!killedAny) {
      this.respawnInFlight = false;
      this.surgicalRespawnTimestamps.pop();
      return 'failed';
    }

    this.invalidate();

    // Poll in the background for up to 8s so as soon as AntigravityServerManager's
    // recovery backoff spawns the new `agy --hub` and binds its gRPC port, we pull live quota.
    (async () => {
      try {
        const start = Date.now();
        while (Date.now() - start < 8000) {
          await new Promise((r) => setTimeout(r, 220));
          const updatedLocalPids = hadLocalHandles ? this.findLocalHubPids() : new Set<number>();
          const candidates = this.findAllLiveDaemons().filter((d) => {
            if (!d.pid || oldPids.has(d.pid)) return false;
            if (hadLocalHandles) {
              return updatedLocalPids.has(d.pid);
            }
            return d.filePath
              ? targetDirs.has(path.resolve(path.dirname(d.filePath)).toLowerCase())
              : false;
          });
          if (candidates.length > 0) {
            this.invalidate();
            this.triggerAntigravityReconnectAndRestore(restoreCascadeId, respawnSeq);
            onNewDaemonReady?.();
            return;
          }
        }
        this.invalidate();
        this.triggerAntigravityReconnectAndRestore(restoreCascadeId, respawnSeq);
        onNewDaemonReady?.();
      } finally {
        this.respawnInFlight = false;
      }
    })().catch(() => {
      this.respawnInFlight = false;
    });

    return 'respawned';
  }

  /**
   * Fires `antigravity.reconnect` immediately (zero daemon kill, immediately swapping the
   * VS Code webview onto its loading bridge with zero 3-4s stale interactive window) and,
   * when `restoreCascadeId` is present, re-opens the exact active conversation via
   * `antigravity.openConversation(cascadeId)` once the iframe mounts so users land straight
   * back inside the chat they switched from instead of a blank New Chat page.
   */
  public triggerAntigravityReconnectAndRestore(
    restoreCascadeId?: string | null,
    expectedSeq?: number
  ): void {
    const seq = expectedSeq ?? this.hydrateSeq;
    let reconnectPromise: Promise<unknown> = Promise.resolve();
    try {
      reconnectPromise = Promise.resolve(
        vscode.commands?.executeCommand?.('antigravity.reconnect')
      ).catch(() => {});
    } catch {}
    const cid = typeof restoreCascadeId === 'string' ? restoreCascadeId.trim() : '';
    if (!cid) return;
    // Wait for `antigravity.reconnect` (bounded 1200ms race) + a brief 200ms frame settle,
    // then invoke `antigravity.openConversation(cid)` ONCE (`extension.js` awaits
    // `ensureMainInstance()` internally), retrying once after 900ms ONLY if the first call
    // rejects so a user navigating to a new chat is never yanked back by a blind timer.
    const waitMs = (ms: number) =>
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, ms);
        (t as any)?.unref?.();
      });
    void (async () => {
      await Promise.race([reconnectPromise, waitMs(1200)]);
      await waitMs(200);
      if (seq !== this.hydrateSeq) return;
      try {
        await Promise.resolve(
          vscode.commands?.executeCommand?.('antigravity.openConversation', cid)
        );
      } catch {
        await waitMs(900);
        if (seq !== this.hydrateSeq) return;
        try {
          await Promise.resolve(
            vscode.commands?.executeCommand?.('antigravity.openConversation', cid)
          );
        } catch {}
      }
    })().catch(() => {});
  }

  /**
   * Zero-Kill In-Place Antigravity Session Hydration:
   * Invokes `LanguageServerService/HasAuthToken` (~15ms) on the running `agy --hub`
   * daemon(s) after OS Keyring / disk credentials are swapped. Inside `agy`, `HasAuthToken`
   * has no cache lookup and synchronously triggers `(*AuthClient).syncWithStoredToken()` ->
   * `applyStoredToken()` -> `(*CodeAssistClient).TokenChanged()` + `ResetCaches()` in place
   * with zero `SIGTERM` kills, zero 10-minute `AUTO_RECOVER_MAX_ATTEMPTS` budget burn, and
   * zero Extension Host restarts. Fans out `HasAuthToken` in parallel to sibling live IDE
   * `agy --hub` daemons (never touching isolated `CLI Only` homes), triggers
   * `antigravity.reconnect` (+ `antigravity.openConversation` restore) immediately when
   * requested (`options.reconnect === true`), then verifies identity on THIS window's daemon
   * via `GetUserStatus` and falls back to `respawnActiveDaemon()` only on `HasAuthToken`
   * failure or explicit email mismatch.
   */
  public async hydrateActiveDaemonInPlace(
    expectedEmail: string,
    onHydrated?: () => void,
    options?: {
      reconnect?: boolean;
      restoreCascadeId?: string | null;
      onMismatch?: () => void;
      onVerifiedMatch?: () => void;
      skipSiblingPids?: ReadonlySet<number>;
      localOnly?: boolean;
      fanOutSiblings?: boolean;
      daemonHint?: DaemonInfo;
    }
  ): Promise<'hydrated' | 'not-running' | 'needs-respawn'> {
    const seq = ++this.hydrateSeq;
    const allLive =
      typeof this.findAllLiveDaemons === 'function' ? this.findAllLiveDaemons() : [];
    const daemon =
      options?.daemonHint ||
      (options?.localOnly
        ? await this.resolveLocalWindowDaemonAsync()
        : allLive.length > 1 && this.findLocalHubPids().size === 0
          ? (await this.resolveLocalWindowDaemonAsync()) || this.findActiveDaemon()
          : this.findActiveDaemon());
    if (!daemon) {
      this.invalidate();
      return 'not-running';
    }
    const targetCanonical = canonicalizeGoogleEmail(expectedEmail);
    if (!targetCanonical || targetCanonical === 'unknown') {
      return 'needs-respawn';
    }

    const shouldReconnect = options?.reconnect === true;

    // Strict per-window isolation by default (`fanOutSiblings !== true`):
    // Switching in Window A only hydrates Window A's own local `agy --hub` daemon.
    // Every sibling window (2, 3, ... N) reacts independently via its credential watcher
    // (syncing cleanly if idle, or draining in RAM behind `Syncing -> B` if mid-turn)
    // so Window A never kills a sibling window's active run or MCPs.
    if (options?.fanOutSiblings === true && !options?.localOnly) {
      const skipSiblingPids = options?.skipSiblingPids;
      const siblingDaemons = allLive.filter((d) => {
        const isSame =
          typeof d.pid === 'number' && typeof daemon.pid === 'number'
            ? d.pid === daemon.pid
            : d.httpPort === daemon.httpPort;
        if (isSame) return false;
        if (skipSiblingPids && typeof d.pid === 'number' && skipSiblingPids.has(d.pid)) {
          return false;
        }
        return true;
      });
      for (const sibling of siblingDaemons) {
        this.queryDaemonRpcWithMeta<any>(
          sibling,
          '/exa.language_server_pb.LanguageServerService/HasAuthToken',
          {},
          1000
        ).catch(() => {});
      }
    }

    const hasTokenRes = await this.queryDaemonRpcWithMeta<any>(
      daemon,
      '/exa.language_server_pb.LanguageServerService/HasAuthToken',
      {},
      1500
    );
    if (seq !== this.hydrateSeq) {
      return 'hydrated';
    }
    const grpcOk = !hasTokenRes.grpcStatus || hasTokenRes.grpcStatus === '0';
    // Proto3 JSON omits default `false` booleans (`{}`), so require explicit `hasToken === true`
    // rather than checking `=== false` which would falsely pass `{}` as hydrated.
    if (
      hasTokenRes.status !== 200 ||
      !grpcOk ||
      !hasTokenRes.data ||
      hasTokenRes.data.hasToken !== true
    ) {
      return 'needs-respawn';
    }

    // `HasAuthToken` completes `syncWithStoredToken()` + `ResetCaches()` before returning 200.
    // Return `'hydrated'` right away (~15-25ms) so Cockpit Hero, LIVE CUT pulse, toast, and
    // status bar fire immediately without stalling on outbound Google `GetUserStatus` (~700-2900ms).
    this.invalidate();
    if (shouldReconnect) {
      this.triggerAntigravityReconnectAndRestore(options?.restoreCascadeId, seq);
    }

    void this.verifyHydrationInBackground(
      daemon,
      targetCanonical,
      seq,
      onHydrated,
      options?.onMismatch,
      options?.onVerifiedMatch
    );

    return 'hydrated';
  }

  private async verifyHydrationInBackground(
    daemon: DaemonInfo,
    targetCanonical: string,
    seq: number,
    onHydrated?: () => void,
    onMismatch?: () => void,
    onVerifiedMatch?: () => void
  ): Promise<void> {
    try {
      const attempts = [
        { waitMs: 0, timeoutMs: 4000 },
        { waitMs: 250, timeoutMs: 3500 }
      ];
      let finalResponseExplicitMismatch = false;
      for (const { waitMs, timeoutMs } of attempts) {
        if (seq !== this.hydrateSeq) return;
        if (waitMs > 0) {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, waitMs);
            t.unref?.();
          });
          if (seq !== this.hydrateSeq) return;
        }
        const startedAt = Date.now();
        const statusMeta = await this.queryDaemonRpcWithMeta<any>(
          daemon,
          '/exa.language_server_pb.LanguageServerService/GetUserStatus',
          {},
          timeoutMs
        );
        if (seq !== this.hydrateSeq) return;
        if (statusMeta.status !== 200) {
          // A timeout or transient error on retry must never inherit a stale attempt-1 mismatch
          // and fire a delayed SIGTERM against a live hydrated daemon.
          finalResponseExplicitMismatch = false;
          if (statusMeta.status === 0 && Date.now() - startedAt >= timeoutMs - 200) {
            break;
          }
          continue;
        }
        const reportedEmail = canonicalizeGoogleEmail(statusMeta.data?.userStatus?.email);
        const valInfo = extractGoogleValidationInfo(statusMeta.data || statusMeta);
        const valEmail = canonicalizeGoogleEmail(valInfo.emailFromUrl);
        if (reportedEmail === targetCanonical || (valEmail && valEmail === targetCanonical)) {
          onVerifiedMatch?.();
          onHydrated?.();
          return;
        }
        finalResponseExplicitMismatch = Boolean(
          (reportedEmail && reportedEmail !== targetCanonical) ||
            (valEmail && valEmail !== targetCanonical)
        );
      }

      if (seq !== this.hydrateSeq) return;
      if (!finalResponseExplicitMismatch) {
        // HasAuthToken succeeded (200 OK, hasToken === true). Only fall back to killing the
        // daemon when the final completed GetUserStatus explicitly reports a wrong account,
        // so slow upstream Google calls never burn the 3-restarts-in-10m crash budget.
        onVerifiedMatch?.();
        onHydrated?.();
        return;
      }

      onMismatch?.();
    } catch {}
  }

  private queryDaemonRpcWithMeta<T>(
    daemon: DaemonInfo,
    rpcPath: string,
    payload: any,
    timeoutMs = 2500,
    maxResponseBytes?: number
  ): Promise<DaemonRpcResult<T>> {
    const jsonPayload = JSON.stringify(payload);
    const payloadBuf = Buffer.from(jsonPayload, 'utf8');
    const frame = Buffer.alloc(5 + payloadBuf.length);
    frame.writeUInt8(0, 0);
    frame.writeUInt32BE(payloadBuf.length, 1);
    payloadBuf.copy(frame, 5);

    const attemptHost = (hostname: string): Promise<DaemonRpcResult<T> & { connError?: boolean }> =>
      new Promise((resolve) => {
        const req = http.request(
          {
            hostname,
            port: daemon.httpPort,
            path: rpcPath,
            method: 'POST',
            agent: false,
            headers: {
              'Content-Type': 'application/grpc-web+json',
              'X-Grpc-Web': '1',
              'x-codeium-csrf-token': daemon.csrfToken,
              'Content-Length': frame.length
            },
            timeout: timeoutMs
          },
          (res) => {
            const status = res.statusCode || 0;
            const headerGrpcStatus =
              typeof res.headers['grpc-status'] === 'string'
                ? res.headers['grpc-status']
                : undefined;
            let headerGrpcMessage =
              typeof res.headers['grpc-message'] === 'string'
                ? res.headers['grpc-message']
                : undefined;
            if (headerGrpcMessage) {
              try {
                headerGrpcMessage = decodeURIComponent(headerGrpcMessage);
              } catch {}
            }

            const chunks: Buffer[] = [];
            let totalBytes = 0;
            let overflowed = false;
            res.on('data', (c: Buffer) => {
              if (overflowed) return;
              const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
              totalBytes += buf.length;
              if (maxResponseBytes && totalBytes > maxResponseBytes) {
                overflowed = true;
                chunks.length = 0;
                req.destroy();
                return;
              }
              chunks.push(buf);
            });
            res.on('end', () => {
              if (overflowed) {
                resolve({ data: null, status, grpcStatus: headerGrpcStatus, grpcMessage: headerGrpcMessage });
                return;
              }
              const full = Buffer.concat(chunks);
              let offset = 0;
              let rawJson = '';
              let trailerText = '';

              if (full.length > 0 && (full[0] === 0x7b || status !== 200)) {
                const asText = full.toString('utf8');
                if (status === 200 && full[0] === 0x7b) {
                  rawJson = asText;
                } else {
                  trailerText = asText;
                }
              } else {
                while (offset + 5 <= full.length) {
                  const flags = full.readUInt8(offset);
                  const len = full.readUInt32BE(offset + 1);
                  offset += 5;
                  if (offset + len > full.length) break;
                  const data = full.subarray(offset, offset + len);
                  offset += len;
                  if (flags === 0) {
                    rawJson = data.toString('utf8');
                  } else if ((flags & 0x80) !== 0) {
                    trailerText += data.toString('utf8') + '\n';
                  }
                }
              }

              let grpcStatus = headerGrpcStatus;
              let grpcMessage = headerGrpcMessage;
              if (trailerText) {
                for (const line of trailerText.split(/\r?\n/)) {
                  const lower = line.toLowerCase();
                  if (lower.startsWith('grpc-status:')) {
                    grpcStatus = line.slice('grpc-status:'.length).trim();
                  } else if (lower.startsWith('grpc-message:')) {
                    const rawMsg = line.slice('grpc-message:'.length).trim();
                    try {
                      grpcMessage = decodeURIComponent(rawMsg);
                    } catch {
                      grpcMessage = rawMsg;
                    }
                  }
                }
              }

              if (status !== 200) {
                let parsedErr: any = null;
                try {
                  parsedErr = JSON.parse(trailerText);
                } catch {}
                resolve({
                  status,
                  data: parsedErr,
                  grpcStatus,
                  grpcMessage: grpcMessage || trailerText,
                  rawErrorText: trailerText
                });
                return;
              }

              if (!rawJson) {
                resolve({
                  status,
                  data: null,
                  grpcStatus,
                  grpcMessage,
                  rawErrorText: trailerText || grpcMessage
                });
                return;
              }

              try {
                resolve({
                  status,
                  data: JSON.parse(rawJson),
                  grpcStatus,
                  grpcMessage,
                  rawErrorText: trailerText || undefined
                });
              } catch {
                resolve({
                  status,
                  data: null,
                  grpcStatus,
                  grpcMessage,
                  rawErrorText: rawJson
                });
              }
            });
          }
        );

        req.on('error', () => resolve({ status: 0, data: null, connError: true }));
        req.on('timeout', () => {
          req.destroy();
          resolve({ status: 0, data: null });
        });

        req.write(frame);
        req.end();
      });

    return attemptHost('127.0.0.1').then((first) => {
      if (first.connError) {
        return attemptHost('::1').then(({ connError: _c, ...rest }) => rest);
      }
      const { connError: _c, ...rest } = first;
      return rest;
    });
  }

  private async queryDaemonRpc<T>(
    daemon: DaemonInfo,
    rpcPath: string,
    payload: any
  ): Promise<T | null> {
    const res = await this.queryDaemonRpcWithMeta<T>(daemon, rpcPath, payload);
    return res.status === 200 ? res.data : null;
  }

  public resolvePlanTier(
    userTier: { id?: string; name?: string } | undefined,
    planInfo: { planName?: string; teamsTier?: string } | undefined,
    hasArgonGroup: boolean,
    planOverride?: UserPlanTier
  ): UserPlanTier {
    if (planOverride) {
      return planOverride;
    }

    const userTierId = (userTier?.id || '').toLowerCase().trim();
    const userTierName = (userTier?.name || '').toLowerCase().trim();
    const normTierId = userTierId.replace(/_/g, '-');
    const normTierName = userTierName.replace(/_/g, '-');
    const rawPlanName = (planInfo?.planName || '').toLowerCase().trim();
    const teamsTier = (planInfo?.teamsTier || '').toUpperCase().trim();

    // 1. Authoritative Google userTier / paidTier checks (from LoadCodeAssist / fetchLicenses)
    if (normTierId || normTierName) {
      if (
        normTierId === 'free-tier' ||
        normTierId === 'unlicensed-tier' ||
        normTierId === 'legacy-tier' ||
        normTierId.includes('free') ||
        normTierName.includes('free')
      ) {
        return 'FREE';
      }
      if (
        normTierId === 'g1-ultra-lite-tier' ||
        normTierId.includes('ultra-lite') ||
        normTierName.includes('ultra lite') ||
        normTierName.includes('ultra-lite') ||
        teamsTier.includes('ULTRA_LITE')
      ) {
        return 'ULTRA_LITE';
      }
      if (
        normTierId.includes('ultra') ||
        normTierName.includes('ultra') ||
        teamsTier.includes('ULTRA') ||
        teamsTier.includes('ULTIMATE')
      ) {
        return 'ULTRA';
      }
      if (
        normTierId.includes('enterprise') ||
        normTierName.includes('enterprise') ||
        normTierId.includes('business-agent-platform') ||
        normTierId.includes('business-paygo') ||
        normTierId === 'gcp-ge-paygo-tier' ||
        normTierId === 'googler-tier' ||
        normTierId === 'googler-dogfood-tier' ||
        normTierId === 'aida-tier' ||
        teamsTier.includes('ENTERPRISE')
      ) {
        return 'ENTERPRISE';
      }
      if (
        /(?:^|[-_\s])pro(?:$|[-_\s])/.test(normTierId) ||
        /(?:^|[-_\s])pro(?:$|[-_\s])/.test(normTierName) ||
        normTierId.includes('premium') ||
        normTierName.includes('premium') ||
        normTierId.includes('ai-expanded-access')
      ) {
        return 'PRO';
      }
      if (
        /(?:^|[-_\s])edu(?:$|[-_\s])/.test(normTierId) ||
        /(?:^|[-_\s])edu(?:$|[-_\s])/.test(normTierName)
      ) {
        return 'EDU';
      }
      if (
        /(?:^|[-_\s])plus(?:$|[-_\s])/.test(normTierId) ||
        /(?:^|[-_\s])plus(?:$|[-_\s])/.test(normTierName)
      ) {
        return 'PLUS';
      }
      if (
        normTierId.includes('team') ||
        normTierName.includes('team') ||
        normTierId === 'standard-tier' ||
        normTierId.endsWith('-standard-tier') ||
        normTierId.includes('-standard-') ||
        normTierName === 'standard' ||
        normTierId.startsWith('ws-paygo-') ||
        normTierId.startsWith('ge-business-') ||
        normTierId === 'ge-essentials-tier' ||
        normTierId.startsWith('ge-workspace-business-') ||
        normTierId.startsWith('gcp-ge-frontline-')
      ) {
        return 'TEAM';
      }
      if (
        normTierId === 'go-tier' ||
        /(?:^|[-_\s])go-tier$/.test(normTierId) ||
        normTierName === 'go'
      ) {
        return 'GO';
      }
      if (normTierName.includes('starter')) {
        return 'FREE';
      }
    }

    // 2. Explicit Free / Ultra Lite / Ultra / Enterprise / Pro Premium / Team / Plus checks on planInfo
    if (
      rawPlanName === 'free' ||
      rawPlanName.includes('free') ||
      teamsTier === 'TEAMS_TIER_FREE' ||
      teamsTier.includes('FREE')
    ) {
      return 'FREE';
    }

    if (
      rawPlanName.includes('ultra lite') ||
      rawPlanName.includes('ultra-lite') ||
      rawPlanName.includes('ultra_lite') ||
      teamsTier.includes('ULTRA_LITE')
    ) {
      return 'ULTRA_LITE';
    }

    if (
      rawPlanName.includes('ultra') ||
      teamsTier.includes('ULTRA') ||
      teamsTier.includes('ULTIMATE')
    ) {
      return 'ULTRA';
    }

    if (teamsTier.includes('ENTERPRISE') || rawPlanName.includes('enterprise')) {
      return 'ENTERPRISE';
    }

    if (rawPlanName.includes('premium')) {
      return 'PRO';
    }

    if (
      teamsTier === 'TEAMS_TIER_TEAMS' ||
      teamsTier === 'TEAMS_TIER_HYBRID' ||
      teamsTier === 'TEAMS_TIER_TRIAL' ||
      rawPlanName === 'team' ||
      rawPlanName.includes('team') ||
      rawPlanName === 'standard'
    ) {
      return 'TEAM';
    }

    if (rawPlanName === 'plus' || rawPlanName.includes('plus')) {
      return 'PLUS';
    }

    // 3. Legacy planInfo.teamsTier === 'TEAMS_TIER_PRO' is set on all personal accounts (even Free).
    // Only trust it when userTier wasn't present AND a paid quota bucket is actually provisioned.
    if (hasArgonGroup) {
      return 'PRO';
    }

    return 'FREE';
  }

  private inspectRecentDaemonLogForValidation(expectedEmail?: string): GoogleValidationInfo {
    const daemonDirs = getDaemonSearchDirs();
    const logDirCandidates = new Set<string>();
    for (const d of daemonDirs) {
      logDirCandidates.add(d);
      logDirCandidates.add(path.dirname(d));
      logDirCandidates.add(path.join(path.dirname(d), 'logs'));
    }

    let newestLogPath: string | null = null;
    let newestMtime = 0;
    const now = Date.now();

    for (const dir of logDirCandidates) {
      if (!fs.existsSync(dir)) continue;
      try {
        for (const entry of fs.readdirSync(dir)) {
          if (!entry.endsWith('.log')) continue;
          const full = path.join(dir, entry);
          const st = fs.statSync(full);
          if (st.isFile() && now - st.mtimeMs < 15 * 60 * 1000 && st.mtimeMs > newestMtime) {
            newestMtime = st.mtimeMs;
            newestLogPath = full;
          }
        }
      } catch {}
    }

    if (!newestLogPath) {
      return { isValidationRequired: false };
    }

    try {
      const st = fs.statSync(newestLogPath);
      const readLen = Math.min(st.size, 24576);
      const fd = fs.openSync(newestLogPath, 'r');
      const buf = Buffer.alloc(readLen);
      try {
        fs.readSync(fd, buf, 0, readLen, Math.max(0, st.size - readLen));
      } finally {
        fs.closeSync(fd);
      }
      const tail = buf.toString('utf8');
      const info = extractGoogleValidationInfo(tail);
      if (!info.isValidationRequired) {
        return { isValidationRequired: false };
      }
      if (
        expectedEmail &&
        info.emailFromUrl &&
        info.emailFromUrl.toLowerCase() !== expectedEmail.toLowerCase()
      ) {
        return { isValidationRequired: false };
      }
      return info;
    } catch {
      return { isValidationRequired: false };
    }
  }

  public async peekDaemonIdentityAsync(daemonHint?: DaemonInfo): Promise<{
    email: string;
    authStatus?: AuthHealthStatus;
    validationUrl?: string;
  } | null> {
    const daemon = daemonHint || this.findActiveDaemon();
    if (!daemon) return null;
    const statusMeta = await this.queryDaemonRpcWithMeta<any>(
      daemon,
      '/exa.language_server_pb.LanguageServerService/GetUserStatus',
      {},
      600
    );
    const email = (statusMeta.data?.userStatus?.email || '').trim();
    if (!email) {
      if (this.isLoggingOutPending()) {
        this.clearLoggingOut();
      }
      return null;
    }
    if (this.isLoggingOutPending()) {
      const lower = email.toLowerCase();
      if (this.loggingOutEmail && lower === this.loggingOutEmail) {
        const oauthPath = getActiveOAuthCredsPath();
        const accountsPath = getActiveGoogleAccountsPath();
        let hasFreshDiskCreds = false;
        for (const p of [oauthPath, accountsPath]) {
          try {
            if (fs.existsSync(p) && fs.statSync(p).mtimeMs >= this.loggingOutStartedAt) {
              hasFreshDiskCreds = true;
              break;
            }
          } catch {}
        }
        if (!hasFreshDiskCreds) {
          return null;
        }
      }
      this.clearLoggingOut();
    }
    const valInfo = extractGoogleValidationInfo(statusMeta.data || statusMeta);
    return {
      email,
      ...(valInfo.isValidationRequired
        ? { authStatus: 'unverified', validationUrl: valInfo.validationUrl }
        : {})
    };
  }

  private async fetchFromDaemon(
    forceRefresh: boolean,
    epochAtStart?: number
  ): Promise<QuotaSummary | null> {
    const hasLocalResolver = typeof (this as any).resolveLocalWindowDaemonAsync === 'function';
    const localDaemon = hasLocalResolver
      ? await (this as any).resolveLocalWindowDaemonAsync().catch(() => null)
      : null;
    const daemon = localDaemon || this.findActiveDaemon();
    if (!daemon) return null;
    const ownsLocalModelStream = Boolean(localDaemon) || !hasLocalResolver;
    const shouldForceDaemonRefresh =
      forceRefresh ||
      !this.cachedSummary ||
      Date.now() - this.cachedSummary.fetchedAt >= this.cacheTtlMs;

    const [statusMeta, quotaMeta, liveState] = await Promise.all([
      this.queryDaemonRpcWithMeta<any>(
        daemon,
        '/exa.language_server_pb.LanguageServerService/GetUserStatus',
        {}
      ),
      this.queryDaemonRpcWithMeta<any>(
        daemon,
        '/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary',
        shouldForceDaemonRefresh ? { force_refresh: true } : {}
      ),
      ownsLocalModelStream
        ? this.fetchLiveStateForDaemon(daemon, 250).catch(() => null)
        : Promise.resolve(null)
    ]);

    const statusRes = statusMeta.data;
    const quotaRes = quotaMeta.data;

    const quotaValInfo = extractGoogleValidationInfo(quotaRes || quotaMeta);
    const statusValInfo = extractGoogleValidationInfo(statusRes || statusMeta);
    let validationInfo: GoogleValidationInfo = quotaValInfo.isValidationRequired
      ? quotaValInfo
      : statusValInfo;

    const rawUserEmail = (statusRes?.userStatus?.email || '').trim();
    if (!validationInfo.isValidationRequired && rawUserEmail && (!quotaRes || !quotaRes.response?.groups?.length)) {
      const logValInfo = this.inspectRecentDaemonLogForValidation(rawUserEmail);
      if (logValInfo.isValidationRequired) {
        validationInfo = logValInfo;
      }
    }

    const authFailure: GoogleAuthFailureInfo | null = validationInfo.isValidationRequired
      ? null
      : classifyGoogleAuthFailure(statusRes || statusMeta, statusMeta.status) ||
        classifyGoogleAuthFailure(quotaRes || quotaMeta, quotaMeta.status);

    const userEmail = (rawUserEmail || validationInfo.emailFromUrl || '').trim();

    if (this.isLoggingOutPending()) {
      if (!userEmail) {
        this.clearLoggingOut();
        return null;
      }
      const lower = userEmail.toLowerCase();
      if (this.loggingOutEmail && lower === this.loggingOutEmail) {
        const oauthPath = getActiveOAuthCredsPath();
        const accountsPath = getActiveGoogleAccountsPath();
        let hasFreshDiskCreds = false;
        for (const p of [oauthPath, accountsPath]) {
          try {
            if (fs.existsSync(p) && fs.statSync(p).mtimeMs >= this.loggingOutStartedAt) {
              hasFreshDiskCreds = true;
              break;
            }
          } catch {}
        }
        if (!hasFreshDiskCreds) {
          return null;
        }
      }
      this.clearLoggingOut();
    }

    if (!quotaRes && !statusRes && !validationInfo.isValidationRequired && !authFailure) return null;

    const rawGroups: QuotaGroup[] = quotaRes?.response?.groups || [];
    // Proto3 JSON omits default float `0.0`: if an active non-disabled bucket reports a
    // `resetTime` with `remainingFraction === undefined`, treat it as genuine `0` depletion
    // so Autopilot Relay is never blinded at 0% while absent/unknown buckets stay undefined.
    const groups: QuotaGroup[] = rawGroups.map((g) => ({
      ...g,
      buckets: Array.isArray(g.buckets)
        ? g.buckets.map((b) =>
            !b.disabled &&
            b.remainingFraction === undefined &&
            typeof b.resetTime === 'string' &&
            b.resetTime.trim().length > 0
              ? { ...b, remainingFraction: 0 }
              : b
          )
        : g.buckets
    }));
    const directValidationRequired =
      quotaValInfo.isValidationRequired || statusValInfo.isValidationRequired;
    const planInfo = statusRes?.userStatus?.planStatus?.planInfo;
    const userTier = statusRes?.userStatus?.userTier;
    const hasAuthoritativeUserTier = Boolean(
      userTier &&
        typeof userTier === 'object' &&
        ((typeof userTier.id === 'string' && userTier.id.trim().length > 0) ||
          (typeof userTier.name === 'string' && userTier.name.trim().length > 0))
    );

    const hasGemini5hBucket = groups.some((g) => {
      const lower = (g.displayName || '').toLowerCase();
      return (
        lower.includes('gemini') &&
        !lower.includes('argon') &&
        !lower.includes('carbon') &&
        (g.buckets || []).some((b) => !b.disabled && b.window === '5h')
      );
    });
    const isSubstantiveBucket = (b: any): boolean =>
      Boolean(
        b &&
          !b.disabled &&
          (b.remainingFraction !== undefined ||
            (typeof b.resetTime === 'string' && b.resetTime.trim().length > 0))
      );

    const hasArgonGroup =
      !directValidationRequired &&
      groups.some((g) => g.displayName && g.displayName.toLowerCase().includes('argon'));
    const hasPaidQuotaSignal =
      !directValidationRequired &&
      (hasArgonGroup ||
        groups.some((g) => {
          const lower = (g.displayName || '').toLowerCase();
          if (lower.includes('claude') || lower.includes('gpt')) {
            const activeBuckets = (g.buckets || []).filter(isSubstantiveBucket);
            if (activeBuckets.length === 0) return false;
            if (hasAuthoritativeUserTier || hasGemini5hBucket) {
              return true;
            }
            // When userTier is absent AND Gemini has no 5h bucket (typical unverified/Free
            // weekly-only shape), ignore untimed 100% placeholder Claude buckets so we never
            // falsely infer PRO from legacy `planInfo.teamsTier = TEAMS_TIER_PRO`.
            return activeBuckets.some(
              (b) =>
                (typeof b.remainingFraction === 'number' && b.remainingFraction < 1) ||
                (typeof b.resetTime === 'string' && b.resetTime.trim().length > 0)
            );
          }
          return lower.includes('carbon') && (g.buckets || []).some(isSubstantiveBucket);
        }));

    const effectiveGroups: QuotaGroup[] = directValidationRequired ? [] : groups;
    const isUnverified =
      directValidationRequired ||
      (validationInfo.isValidationRequired && effectiveGroups.length === 0);
    const isAuthFailed = !isUnverified && Boolean(authFailure) && effectiveGroups.length === 0;

    const noTierAndEmptyQuota =
      !hasAuthoritativeUserTier &&
      !planInfo &&
      !hasPaidQuotaSignal &&
      effectiveGroups.length === 0;
    const planTier: UserPlanTier = isUnverified
      ? hasAuthoritativeUserTier
        ? this.resolvePlanTier(userTier, undefined, false)
        : 'UNKNOWN'
      : noTierAndEmptyQuota
        ? 'UNKNOWN'
        : this.resolvePlanTier(userTier, planInfo, hasPaidQuotaSignal);

    const tier: QuotaSummary['tier'] =
      planTier === 'ULTRA'
        ? 'Ultra Plan'
        : planTier === 'ULTRA_LITE'
          ? 'Ultra Lite'
          : planTier === 'PRO_MAX'
            ? 'Pro Max'
            : planTier === 'PRO'
              ? 'Pro Plan'
              : planTier === 'PRO_LITE'
                ? 'Pro Lite'
                : planTier === 'PLUS'
                  ? 'Plus Plan'
                  : planTier === 'GO'
                    ? 'Go Plan'
                    : planTier === 'TEAM'
                      ? 'Team Plan'
                      : planTier === 'ENTERPRISE'
                        ? 'Enterprise'
                        : planTier === 'EDU'
                          ? 'Edu Plan'
                          : planTier === 'API_KEY'
                            ? 'API Key'
                            : planTier === 'UNKNOWN'
                              ? 'Standard'
                              : 'Free Tier';

    const recentlyVerifiedOkByCloudCode = Boolean(
      isUnverified &&
        userEmail &&
        this.cloudCodeVerifiedOk &&
        this.cloudCodeVerifiedOk.email === userEmail.trim().toLowerCase() &&
        Date.now() - this.cloudCodeVerifiedOk.at < 15_000
    );
    const effectiveUnverified = isUnverified && !recentlyVerifiedOkByCloudCode;

    if (effectiveUnverified && userEmail) {
      this.activeAuthHealth = {
        email: userEmail,
        authStatus: 'unverified',
        authErrorCode: 'VALIDATION_REQUIRED',
        authErrorMessage: validationInfo.message || 'Verify your account to continue.',
        validationUrl: validationInfo.validationUrl,
        checkedAt: Date.now()
      };
    } else if (isAuthFailed && authFailure && userEmail) {
      this.activeAuthHealth = {
        email: userEmail,
        authStatus: authFailure.authStatus,
        authErrorCode: authFailure.errorCode,
        authErrorMessage: authFailure.errorMessage,
        checkedAt: Date.now()
      };
    }

    const clientModelConfigs = statusRes?.userStatus?.cascadeModelConfigData?.clientModelConfigs;
    const hasStandaloneCarbonPool = effectiveGroups.some((g) =>
      (g.displayName || '').toLowerCase().includes('carbon')
    );
    const sameEpoch = epochAtStart === undefined || epochAtStart === this.cacheEpoch;
    const effectiveConfigs = Array.isArray(clientModelConfigs)
      ? clientModelConfigs
      : sameEpoch
        ? this.cachedClientModelConfigs
        : null;
    if (sameEpoch) {
      if (Array.isArray(clientModelConfigs)) {
        this.cachedClientModelConfigs = clientModelConfigs;
      }
      this.cachedHasStandaloneCarbonPool = hasStandaloneCarbonPool;
    }
    const selectedAgentModelId =
      liveState?.appState?.lastSelectedAgentModel ||
      liveState?.appState?.last_selected_agent_model ||
      null;
    const defaultOverrideModelId =
      statusRes?.userStatus?.cascadeModelConfigData?.defaultOverrideModelConfig?.modelOrAlias?.model ||
      statusRes?.userStatus?.cascadeModelConfigData?.defaultOverrideModelConfig?.modelOrAlias?.alias ||
      null;
    const dropdownModelPool: AntigravityModelPool | null | undefined = selectedAgentModelId
      ? (() => {
          const resolved = resolveAntigravityModelPool(selectedAgentModelId, effectiveConfigs, {
            hasStandaloneCarbonPool
          });
          if (resolved !== null) return resolved;
          return effectiveConfigs ? null : undefined;
        })()
      : undefined;
    const defaultModelPool = resolveAntigravityModelPool(
      defaultOverrideModelId,
      effectiveConfigs,
      { hasStandaloneCarbonPool }
    );
    let activeModelPool: AntigravityModelPool | null | undefined = dropdownModelPool;
    if (sameEpoch) {
      if (ownsLocalModelStream && userEmail) {
        this.liveModelPoolEmail = userEmail;
      }
      if (ownsLocalModelStream && selectedAgentModelId) {
        const mutSeqAtLockStart = this.modelPoolMutationSeq;
        const prevDropdown = this.lastDropdownModelPool;
        const lock = await this.resolveRunningLocalCascadeModelLock(
          daemon,
          this.activeRunningModelPoolOverride?.pool ?? prevDropdown ?? dropdownModelPool ?? null,
          500
        );
        if (
          (epochAtStart === undefined || epochAtStart === this.cacheEpoch) &&
          mutSeqAtLockStart === this.modelPoolMutationSeq
        ) {
          this.lastDropdownModelId = selectedAgentModelId;
          this.lastDropdownModelPool = dropdownModelPool;
          if (lock) {
            this.activeRunningModelPoolOverride = lock;
            activeModelPool = lock.pool;
            this.armRunningLockSettleWatch(daemon);
          } else {
            this.activeRunningModelPoolOverride = null;
            this.clearRunningLockSettleWatch();
          }
        }
      }
      if (this.stateStreamListener && !this.stateStreamDisposed) {
        this.ensureStateStreamConnected();
      }
    }

    return {
      email: userEmail,
      tier,
      planTier,
      groups: effectiveGroups,
      hasArgonGroup,
      ...(activeModelPool !== undefined ? { activeModelPool } : {}),
      ...(defaultModelPool ? { defaultModelPool } : {}),
      ...(effectiveUnverified
        ? {
            authStatus: 'unverified' as const,
            authErrorCode: 'VALIDATION_REQUIRED',
            authErrorMessage: validationInfo.message || 'Verify your account to continue.',
            validationUrl: validationInfo.validationUrl
          }
        : isAuthFailed && authFailure
          ? {
              authStatus: authFailure.authStatus,
              authErrorCode: authFailure.errorCode,
              authErrorMessage: authFailure.errorMessage
            }
          : {}),
      fetchedAt: Date.now()
    };
  }

  private mintAccessTokenFromRefresh(refreshToken: string): Promise<OAuthMintResult> {
    const postData = new URLSearchParams({
      client_id: OAUTH_CLIENT_ID,
      client_secret: OAUTH_CLIENT_SECRET,
      grant_type: 'refresh_token',
      refresh_token: refreshToken
    }).toString();

    return new Promise((resolve) => {
      const req = https.request(
        {
          hostname: 'oauth2.googleapis.com',
          path: '/token',
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'Content-Length': Buffer.byteLength(postData)
          },
          timeout: 5000
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
          res.on('end', () => {
            const data = Buffer.concat(chunks).toString('utf8');
            const status = res.statusCode || 0;
            if (status !== 200) {
              let errorCode: string | undefined;
              let errorMessage: string | undefined;
              try {
                const parsed = JSON.parse(data);
                errorCode = typeof parsed?.error === 'string' ? parsed.error : undefined;
                errorMessage =
                  typeof parsed?.error_description === 'string'
                    ? parsed.error_description
                    : undefined;
              } catch {}
              resolve({
                ok: false,
                revoked: isGoogleRevokedError(status, errorCode, errorMessage),
                errorCode: errorCode || (status ? `http_${status}` : undefined),
                errorMessage
              });
              return;
            }
            try {
              const parsed = JSON.parse(data);
              if (parsed?.access_token) {
                resolve({
                  ok: true,
                  access_token: String(parsed.access_token),
                  expires_in: Number(parsed.expires_in) || 3599
                });
              } else {
                resolve({ ok: false, revoked: false });
              }
            } catch {
              resolve({ ok: false, revoked: false });
            }
          });
        }
      );

      req.on('error', () => resolve({ ok: false, revoked: false }));
      req.on('timeout', () => {
        req.destroy();
        resolve({ ok: false, revoked: false });
      });
      req.write(postData);
      req.end();
    });
  }

  private getAntigravityHttpUserAgent(): string {
    const osToken =
      process.platform === 'darwin'
        ? 'Macintosh; Intel Mac OS X 10_15_7'
        : process.platform === 'linux'
          ? 'X11; Linux x86_64'
          : 'Windows NT 10.0; Win64; x64';
    return `Mozilla/5.0 (${osToken}) Antigravity/1.14.0`;
  }

  private recordCloudCodeRateLimit(retryAfterHeader: string | string[] | undefined): void {
    let backoffMs = 30_000;
    const raw = Array.isArray(retryAfterHeader) ? retryAfterHeader[0] : retryAfterHeader;
    if (typeof raw === 'string' && raw.trim()) {
      const secs = Number(raw.trim());
      if (Number.isFinite(secs) && secs > 0) {
        backoffMs = Math.min(120_000, Math.max(5_000, secs * 1000));
      } else {
        const untilMs = Date.parse(raw.trim());
        if (Number.isFinite(untilMs) && untilMs > Date.now()) {
          backoffMs = Math.min(120_000, Math.max(5_000, untilMs - Date.now()));
        }
      }
    }
    this.cloudCodeBackoffUntil = Math.max(this.cloudCodeBackoffUntil, Date.now() + backoffMs);
  }

  private postCloudCodeJson<T>(
    accessToken: string,
    endpointPath: string,
    body: Record<string, any> = {}
  ): Promise<{ status: number; data: T | null }> {
    const payload = JSON.stringify(body);
    return new Promise((resolve) => {
      const req = https.request(
        {
          hostname: CLOUDCODE_HOST,
          path: endpointPath,
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
            'User-Agent': this.getAntigravityHttpUserAgent(),
            'Content-Length': Buffer.byteLength(payload)
          },
          timeout: 5000
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            const status = res.statusCode || 0;
            if (status === 429) {
              this.recordCloudCodeRateLimit(res.headers['retry-after']);
            }
            try {
              resolve({ status, data: JSON.parse(raw) as T });
            } catch {
              resolve({ status, data: null });
            }
          });
        }
      );

      req.on('error', () => resolve({ status: 0, data: null }));
      req.on('timeout', () => {
        req.destroy();
        resolve({ status: 0, data: null });
      });
      req.write(payload);
      req.end();
    });
  }

  private getAICodeJson<T>(
    accessToken: string,
    endpointPath: string
  ): Promise<{ status: number; data: T | null }> {
    return new Promise((resolve) => {
      const req = https.request(
        {
          hostname: 'aicode.googleapis.com',
          path: endpointPath,
          method: 'GET',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'User-Agent': this.getAntigravityHttpUserAgent()
          },
          timeout: 5000
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            const status = res.statusCode || 0;
            if (status === 429) {
              this.recordCloudCodeRateLimit(res.headers['retry-after']);
            }
            try {
              resolve({ status, data: JSON.parse(raw) as T });
            } catch {
              resolve({ status, data: null });
            }
          });
        }
      );

      req.on('error', () => resolve({ status: 0, data: null }));
      req.on('timeout', () => {
        req.destroy();
        resolve({ status: 0, data: null });
      });
      req.end();
    });
  }

  private isResetExpired(isoStr?: string): boolean {
    if (!isoStr) return false;
    const resetMs = new Date(isoStr).getTime();
    return Number.isFinite(resetMs) && resetMs <= Date.now();
  }

  private getCloudCodeClientMetadata(): {
    ideType: string;
    platform: string;
    pluginType: string;
  } {
    const platform =
      process.platform === 'darwin'
        ? process.arch === 'arm64'
          ? 'DARWIN_ARM64'
          : 'DARWIN_AMD64'
        : process.platform === 'linux'
          ? process.arch === 'arm64'
            ? 'LINUX_ARM64'
            : 'LINUX_AMD64'
          : process.arch === 'arm64'
            ? 'WINDOWS_ARM64'
            : 'WINDOWS_AMD64';
    return {
      ideType: 'ANTIGRAVITY',
      platform,
      pluginType: 'GEMINI'
    };
  }

  /**
   * Refreshes an inactive profile's OAuth token and live quota directly against Google's
   * Cloud Code APIs in the background without touching active session files or the daemon.
   */
  public async refreshInactiveProfile(
    profile: ProfileMetadata,
    vault: Vault,
    force = false
  ): Promise<CachedQuotaMetric | null> {
    const now = Date.now();
    if (!force && this.cloudCodeBackoffUntil > now) {
      return profile.cachedQuota || null;
    }
    const isBrokenProfile = isAntigravityAuthGateStatus(profile.authStatus);
    const lastTime = Math.max(
      this.lastInactiveRefreshTime.get(profile.id) || 0,
      !isBrokenProfile ? profile.cachedQuota?.updatedAt || 0 : 0
    );
    if (!force && now - lastTime < 45000 && profile.cachedQuota) {
      return profile.cachedQuota;
    }
    const lastErrAt = this.lastInactiveErrorAt.get(profile.id) || 0;
    if (!force && now - lastErrAt < 20000) {
      return profile.cachedQuota || null;
    }

    const existingPromise = this.inactiveRefreshInFlight.get(profile.id);
    if (existingPromise) {
      return existingPromise;
    }

    const prevRecordedRefresh = this.lastInactiveRefreshTime.get(profile.id) || 0;
    const task = (async (): Promise<CachedQuotaMetric | null> => {
      const isClaimed = Boolean(this.claimedProfileIdsProvider?.().has(profile.id));
      if (!isClaimed) {
        try {
          syncAntigravityCliHomeToVault(profile.id);
        } catch {}
      }
      const cliTokenRo = readAntigravityCliHomeTokenReadOnly(profile.id);
      const vaultAccess =
        typeof (vault as any).getProfileAccessToken === 'function'
          ? (vault as any).getProfileAccessToken(profile.id)
          : null;
      const refreshToken = vault.getProfileRefreshToken(profile.id) || cliTokenRo?.refreshToken || null;

      let accessToken: string | null = null;
      let usedMintedToken = false;
      const minFreshExpiry = Date.now() + 120_000;
      const bestCached =
        cliTokenRo?.accessToken && cliTokenRo.expiryMs > (vaultAccess?.expiryMs || 0)
          ? { accessToken: cliTokenRo.accessToken, expiryMs: cliTokenRo.expiryMs }
          : vaultAccess;

      // Google refresh tokens are reusable (non-RTR). Reusing a cached unexpired access_token
      // can hide a revoked refresh_token for up to 58 minutes, so reuse cached access tokens
      // ONLY on non-forced ticks for recently verified healthy profiles (< 5m).
      const isAuthGateProfile = isAntigravityAuthGateStatus(profile.authStatus);
      const canReuseCachedAccess = Boolean(
        !isAuthGateProfile &&
          bestCached?.accessToken &&
          bestCached.expiryMs > minFreshExpiry
      );

      if (canReuseCachedAccess && bestCached?.accessToken) {
        accessToken = bestCached.accessToken;
      }

      const mintFreshToken = async (): Promise<boolean> => {
        if (!refreshToken) {
          if (profile.authStatus === 'unverified') {
            return false;
          }
          if (
            !bestCached?.accessToken ||
            bestCached.expiryMs <= Date.now() ||
            (profile.tokenExpiryDate && profile.tokenExpiryDate < Date.now())
          ) {
            vault.updateProfileAuthHealth(profile.id, {
              authStatus: 'expired',
              authErrorCode: 'missing_refresh_token',
              authErrorMessage: 'Refresh token missing and session expired.',
              authCheckedAt: Date.now()
            });
          }
          return false;
        }
        const tokenRes = await this.mintAccessTokenFromRefresh(refreshToken);
        if (!tokenRes.ok) {
          if (tokenRes.revoked) {
            vault.updateProfileAuthHealth(profile.id, {
              authStatus: 'revoked',
              authErrorCode: tokenRes.errorCode || 'invalid_grant',
              authErrorMessage: tokenRes.errorMessage,
              authCheckedAt: Date.now()
            });
            this.lastInactiveRefreshTime.set(profile.id, Date.now());
          }
          return false;
        }
        accessToken = tokenRes.access_token;
        usedMintedToken = true;
        // Persist fresh access token inside the inactive profile's vault folder only
        // (does NOT flip authStatus to 'ok' until Cloud Code models/quota succeed).
        vault.updateInactiveProfileToken(profile.id, tokenRes.access_token, tokenRes.expires_in);
        return true;
      };

      if (!accessToken) {
        if (refreshToken) {
          const ok = await mintFreshToken();
          if (!ok || !accessToken) {
            return profile.cachedQuota || null;
          }
        } else if (!isAuthGateProfile && bestCached?.accessToken && bestCached.expiryMs > minFreshExpiry) {
          accessToken = bestCached.accessToken;
        } else {
          await mintFreshToken();
          return profile.cachedQuota || null;
        }
      }

      if (!accessToken) {
        return profile.cachedQuota || null;
      }

      const clientMetadata = this.getCloudCodeClientMetadata();
      let [loadRes, licensesRes] = await Promise.all([
        this.postCloudCodeJson<any>(accessToken, '/v1internal:loadCodeAssist', {
          metadata: clientMetadata
        }),
        this.getAICodeJson<any>(accessToken, '/v1alpha:fetchLicenses')
      ]);

      if ((loadRes.status === 401 || licensesRes.status === 401) && !usedMintedToken) {
        const reminted = await mintFreshToken();
        if (!reminted || !accessToken) {
          return profile.cachedQuota || null;
        }
        const refreshedToken: string = accessToken;
        [loadRes, licensesRes] = await Promise.all([
          this.postCloudCodeJson<any>(refreshedToken, '/v1internal:loadCodeAssist', {
            metadata: clientMetadata
          }),
          this.getAICodeJson<any>(refreshedToken, '/v1alpha:fetchLicenses')
        ]);
      }

      if (loadRes.status === 401 || licensesRes.status === 401) {
        vault.updateProfileAuthHealth(profile.id, {
          authStatus: 'revoked',
          authErrorCode: 'http_401',
          authErrorMessage: 'Session unauthorized or revoked.',
          authCheckedAt: Date.now()
        });
        this.lastInactiveRefreshTime.set(profile.id, Date.now());
        return profile.cachedQuota || null;
      }

      const loadValInfo = extractGoogleValidationInfo(loadRes.data);
      if (loadValInfo.isValidationRequired) {
        vault.updateProfileAuthHealth(profile.id, {
          authStatus: 'unverified',
          authErrorCode: 'VALIDATION_REQUIRED',
          authErrorMessage: loadValInfo.message || 'Verify your account to continue.',
          validationUrl: loadValInfo.validationUrl || profile.validationUrl,
          authCheckedAt: Date.now()
        });
        this.lastInactiveRefreshTime.set(profile.id, Date.now());
        return profile.cachedQuota || null;
      }

      const loadAuthFailure = classifyGoogleAuthFailure(loadRes.data, loadRes.status);
      if (loadAuthFailure) {
        vault.updateProfileAuthHealth(profile.id, {
          authStatus: loadAuthFailure.authStatus,
          authErrorCode: loadAuthFailure.errorCode,
          authErrorMessage: loadAuthFailure.errorMessage,
          authCheckedAt: Date.now()
        });
        this.lastInactiveRefreshTime.set(profile.id, Date.now());
        return profile.cachedQuota || null;
      }

      const resolvedProject =
        (typeof loadRes.data?.cloudaicompanionProject === 'string' &&
        loadRes.data.cloudaicompanionProject.trim()
          ? loadRes.data.cloudaicompanionProject.trim()
          : typeof loadRes.data?.cloudaicompanionProject?.id === 'string' &&
              loadRes.data.cloudaicompanionProject.id.trim()
            ? loadRes.data.cloudaicompanionProject.id.trim()
            : null) || 'aicode-consumers';

      // RetrieveUserQuotaSummaryRequest and FetchAvailableModelsRequest protos accept
      // `{ project }` without `metadata` (sending `metadata` triggers HTTP 400 / empty `{}`).
      let [modelsRes, quotaRes] = await Promise.all([
        this.postCloudCodeJson<any>(accessToken, '/v1internal:fetchAvailableModels', {
          project: resolvedProject
        }),
        this.postCloudCodeJson<any>(
          accessToken,
          '/v1internal:retrieveUserQuotaSummary',
          {
            project: resolvedProject
          }
        )
      ]);

      if (
        (quotaRes.status === 401 || modelsRes.status === 401) &&
        !usedMintedToken &&
        refreshToken
      ) {
        const remint = await this.mintAccessTokenFromRefresh(refreshToken);
        if (remint.ok && remint.access_token) {
          accessToken = remint.access_token;
          usedMintedToken = true;
          vault.updateInactiveProfileToken(
            profile.id,
            remint.access_token,
            remint.expires_in || 3599
          );
          [modelsRes, quotaRes] = await Promise.all([
            this.postCloudCodeJson<any>(accessToken, '/v1internal:fetchAvailableModels', {
              project: resolvedProject
            }),
            this.postCloudCodeJson<any>(
              accessToken,
              '/v1internal:retrieveUserQuotaSummary',
              {
                project: resolvedProject
              }
            )
          ]);
        } else if (!remint.ok && remint.revoked) {
          vault.updateProfileAuthHealth(profile.id, {
            authStatus: 'revoked',
            authErrorCode: remint.errorCode || 'invalid_grant',
            authErrorMessage: remint.errorMessage,
            authCheckedAt: Date.now()
          });
          this.lastInactiveRefreshTime.set(profile.id, Date.now());
          return profile.cachedQuota || null;
        }
      }

      const quotaValInfo = extractGoogleValidationInfo(quotaRes.data);
      const modelsValInfo = extractGoogleValidationInfo(modelsRes.data);
      const downstreamValInfo = quotaValInfo.isValidationRequired ? quotaValInfo : modelsValInfo;
      if (downstreamValInfo.isValidationRequired) {
        vault.updateProfileAuthHealth(profile.id, {
          authStatus: 'unverified',
          authErrorCode: 'VALIDATION_REQUIRED',
          authErrorMessage: downstreamValInfo.message || 'Verify your account to continue.',
          validationUrl: downstreamValInfo.validationUrl || profile.validationUrl,
          authCheckedAt: Date.now()
        });
        this.lastInactiveRefreshTime.set(profile.id, Date.now());
        return profile.cachedQuota || null;
      }

      if (quotaRes.status === 401 || modelsRes.status === 401) {
        vault.updateProfileAuthHealth(profile.id, {
          authStatus: 'revoked',
          authErrorCode: 'http_401',
          authErrorMessage: 'Session unauthorized or revoked.',
          authCheckedAt: Date.now()
        });
        this.lastInactiveRefreshTime.set(profile.id, Date.now());
        return profile.cachedQuota || null;
      }

      const downstreamAuthFailure =
        classifyGoogleAuthFailure(quotaRes.data, quotaRes.status) ||
        classifyGoogleAuthFailure(modelsRes.data, modelsRes.status);
      if (downstreamAuthFailure) {
        vault.updateProfileAuthHealth(profile.id, {
          authStatus: downstreamAuthFailure.authStatus,
          authErrorCode: downstreamAuthFailure.errorCode,
          authErrorMessage: downstreamAuthFailure.errorMessage,
          authCheckedAt: Date.now()
        });
        this.lastInactiveRefreshTime.set(profile.id, Date.now());
        return profile.cachedQuota || null;
      }

      // Scan all returned licenses (not only index 0) and pick the highest-ranked active tier.
      const licenseEntries: any[] = Array.isArray(licensesRes.data?.licenses)
        ? licensesRes.data.licenses
        : [];
      let bestLicenseTierObj: { id?: string; name?: string } | undefined;
      let bestLicenseRank = -1;
      for (const entry of licenseEntries) {
        if (!entry || typeof entry !== 'object') continue;
        if (entry.active === false || entry.isActive === false) continue;
        const entryState = String(entry.status || entry.state || '').trim();
        if (
          entryState &&
          /expired|inactive|revoked|cancelled|canceled|suspended/i.test(entryState)
        ) {
          continue;
        }
        const expRaw = entry.expirationTime || entry.expireTime || entry.endTime;
        if (expRaw !== undefined && expRaw !== null && expRaw !== '') {
          const expMs =
            typeof expRaw === 'number'
              ? expRaw > 1e12
                ? expRaw
                : expRaw * 1000
              : Date.parse(String(expRaw));
          if (Number.isFinite(expMs) && expMs <= Date.now()) {
            continue;
          }
        }
        if (entry.userTier || entry.tierDisplayName) {
          const cand = {
            id: entry.userTier ? String(entry.userTier) : undefined,
            name: entry.tierDisplayName ? String(entry.tierDisplayName) : undefined
          };
          const resolved = this.resolvePlanTier(cand, undefined, false);
          const rank = getPlanTierRank(resolved, 'antigravity');
          if (rank > bestLicenseRank) {
            bestLicenseRank = rank;
            bestLicenseTierObj = cand;
          }
        }
      }
      const bestLicenseIsPaid = bestLicenseRank > 10;

      const quotaGroupsArr: any[] =
        quotaRes.status === 200 && Array.isArray(quotaRes.data?.groups) ? quotaRes.data.groups : [];
      const hasUpstreamGemini5h = quotaGroupsArr.some((g: any) => {
        const lower = String(g?.displayName || '').toLowerCase();
        return (
          lower.includes('gemini') &&
          !lower.includes('argon') &&
          !lower.includes('carbon') &&
          Array.isArray(g?.buckets) &&
          g.buckets.some((b: any) => !b?.disabled && b?.window === '5h')
        );
      });
      const hasPaidClaudePool = quotaGroupsArr.some((g: any) => {
        const lower = String(g?.displayName || '').toLowerCase();
        if (!(lower.includes('claude') || lower.includes('gpt')) || !Array.isArray(g?.buckets)) {
          return false;
        }
        const activeBuckets = g.buckets.filter(
          (b: any) =>
            b &&
            !b.disabled &&
            (b.remainingFraction !== undefined ||
              (typeof b.resetTime === 'string' && b.resetTime.trim().length > 0))
        );
        if (activeBuckets.length === 0) return false;
        if (hasUpstreamGemini5h || loadRes.data?.paidTier || bestLicenseIsPaid) {
          return true;
        }
        // Ignore untimed 100% placeholder Claude buckets on weekly-only Free accounts so a
        // stub Claude group never overrides explicit `loadCurrentTier = free-tier`.
        return activeBuckets.some(
          (b: any) =>
            (typeof b.remainingFraction === 'number' && b.remainingFraction < 1) ||
            (typeof b.resetTime === 'string' && b.resetTime.trim().length > 0)
        );
      });

      // Prefer authoritative paidTier, then paid license, then currentTier; never let a
      // stale currentTier='free-tier' mask a freshly upgraded paid license or active Claude pool.
      const loadPaidTier = loadRes.data?.paidTier;
      const loadCurrentTier = loadRes.data?.currentTier;
      const effectiveTierObj =
        loadPaidTier ||
        (bestLicenseIsPaid ? bestLicenseTierObj : undefined) ||
        (hasPaidClaudePool ? undefined : loadCurrentTier || bestLicenseTierObj);

      if (
        loadRes.status !== 200 &&
        licensesRes.status !== 200 &&
        modelsRes.status !== 200 &&
        quotaRes.status !== 200
      ) {
        // Offline, timeout, or transient upstream outage across all Cloud Code endpoints:
        // keep last verified snapshot and auth state intact rather than wiping to FREE / 'ok'.
        return profile.cachedQuota || null;
      }

      // Preserve prior cached plan when loadCodeAssist transiently failed and no paid license
      // or paid quota signal answered (prevents `fetchLicenses 200 {}` from downgrading PRO -> FREE).
      const fallbackCachedPlan =
        !effectiveTierObj &&
        !hasPaidClaudePool &&
        loadRes.status !== 200 &&
        profile.cachedQuota?.plan &&
        profile.cachedQuota.plan !== '--'
          ? (profile.cachedQuota.plan as UserPlanTier)
          : undefined;

      const noTierSignalOnFailure =
        !effectiveTierObj &&
        !hasPaidClaudePool &&
        !profile.planOverride &&
        !fallbackCachedPlan &&
        loadRes.status !== 200 &&
        (!quotaRes.data?.groups || quotaRes.data.groups.length === 0);

      const planTier: UserPlanTier = noTierSignalOnFailure
        ? 'UNKNOWN'
        : this.resolvePlanTier(
            effectiveTierObj,
            undefined,
            hasPaidClaudePool,
            profile.planOverride || fallbackCachedPlan
          );

      // Proto3 JSON omits default float `0.0`: treat missing `remainingFraction` with a
      // non-empty `resetTime` on an active bucket as genuine `0%` depletion.
      const bucketRemainingPct = (bucket: any): number | null => {
        if (!bucket || bucket.disabled) return null;
        const pct = percentFromFraction(bucket.remainingFraction);
        if (pct !== null) return pct;
        if (
          bucket.remainingFraction === undefined &&
          typeof bucket.resetTime === 'string' &&
          bucket.resetTime.trim().length > 0
        ) {
          return 0;
        }
        return null;
      };

      // 1. Heal any expired stored reset windows first (only when profile wasn't busted), then
      // extract Gemini quota from fetchAvailableModels. Google's fetchAvailableModels returns
      // the tighter effective Gemini bucket (`min(5h, 7d)`) along with that tighter bucket's resetTime:
      // - resetTime > 6h away => 7d weekly pool (do NOT overwrite gemini5h or fabricate a fake 5h bar)
      // - resetTime <= 6h away (or absent) => 5h fast pool
      const profileWasBusted = isAntigravityAuthGateStatus(profile.authStatus);
      const healedCached = profileWasBusted
        ? profile.cachedQuota
        : healExpiredAntigravityMetric(profile.cachedQuota, planTier);
      let gemini5h: string | undefined =
        healedCached?.gemini5h && healedCached.gemini5h !== '--'
          ? healedCached.gemini5h
          : undefined;
      let gemini5hReset = gemini5h ? healedCached?.gemini5hReset : undefined;
      let gemini5hCappedBy7d: boolean | undefined = healedCached?.gemini5hCappedBy7d
        ? true
        : undefined;
      let gemini7dReset = healedCached?.gemini7dReset;
      let gemini7d: string | undefined =
        healedCached?.gemini7d && healedCached.gemini7d !== '--'
          ? healedCached.gemini7d
          : undefined;
      let hasLiveGeminiModels = false;
      const hadCachedGemini5h = Boolean(
        healedCached?.gemini5h && healedCached.gemini5h !== '--'
      );

      const modelsDict = modelsRes.status === 200 ? modelsRes.data?.models : null;
      if (modelsDict && typeof modelsDict === 'object') {
        const preferredKeys = [
          'gemini-4-hydrogen-sonar',
          'gemini-4-hydrogen',
          'gemini-4-neon',
          'gemini-4-carbon',
          'gemini-3-flash',
          'gemini-2.5-pro',
          'gemini-2.5-flash',
          'gemini-3.8-flash-tiered',
          'gemini-3.8-flash'
        ];
        let foundQuota: any = null;
        for (const k of preferredKeys) {
          if (modelsDict[k]?.quotaInfo) {
            foundQuota = modelsDict[k].quotaInfo;
            break;
          }
        }
        if (!foundQuota) {
          for (const [k, v] of Object.entries<any>(modelsDict)) {
            const lowerKey = k.toLowerCase();
            if (
              lowerKey.includes('gemini') &&
              !lowerKey.startsWith('tab_') &&
              !lowerKey.includes('image') &&
              !lowerKey.includes('argon') &&
              v?.quotaInfo
            ) {
              foundQuota = v.quotaInfo;
              break;
            }
          }
        }
        const foundPct = foundQuota ? bucketRemainingPct(foundQuota) : null;
        if (foundPct !== null) {
          hasLiveGeminiModels = true;
          const pct = foundPct;
          const resetIso = foundQuota.resetTime ? String(foundQuota.resetTime) : undefined;
          const resetMs = resetIso ? Date.parse(resetIso) : NaN;
          const prev7dResetMs = healedCached?.gemini7dReset
            ? Date.parse(healedCached.gemini7dReset)
            : NaN;
          const matchesKnown7dReset =
            Number.isFinite(resetMs) &&
            Number.isFinite(prev7dResetMs) &&
            Math.abs(resetMs - prev7dResetMs) <= 15 * 60_000;
          const isWeeklyHorizon =
            matchesKnown7dReset ||
            (Number.isFinite(resetMs) && resetMs - Date.now() > FIVE_HOUR_MAX_HORIZON_MS) ||
            ((planTier === 'FREE' || !Number.isFinite(resetMs)) &&
              !hadCachedGemini5h &&
              Boolean(healedCached?.gemini7d) &&
              !healedCached?.gemini5hCappedBy7d);

          if (isWeeklyHorizon) {
            // Effective bucket is the 7-day weekly limit (tighter than 5h, or weekly-only tier).
            gemini7d = `${pct}%`;
            gemini7dReset = resetIso;
            if (planTier === 'FREE') {
              // Free accounts with weekly-only horizon have no 5h cap; drop any stale 5h from prior paid state.
              gemini5h = undefined;
              gemini5hReset = undefined;
              gemini5hCappedBy7d = undefined;
            } else if (pct === 100) {
              gemini5hCappedBy7d = undefined;
              if (hadCachedGemini5h) {
                gemini5h = '100%';
                gemini5hReset = undefined;
              } else {
                // Single-window paid account with no observed 5h cap: do not fabricate a 5h bar.
                gemini5h = undefined;
                gemini5hReset = undefined;
              }
            } else if (pct === 0) {
              // Weekly limit is depleted (0%): clear any stale 5h countdown; dual-window accounts
              // are pinned to `0% (7d cap)` below once Claude/account dual-window capability is known.
              gemini5h = undefined;
              gemini5hReset = undefined;
              gemini5hCappedBy7d = undefined;
            } else {
              // Preserve previously observed 5h bucket if still valid and >= weekly floor;
              // never write a 7-day countdown onto gemini5hReset or fabricate a fake 5h cap.
              gemini5hCappedBy7d = undefined;
              const prev5hPct = percentFromText(healedCached?.gemini5h);
              if (
                !healedCached?.gemini5hCappedBy7d &&
                prev5hPct !== null &&
                prev5hPct >= pct &&
                (!resetIso || healedCached?.gemini5hReset !== resetIso)
              ) {
                gemini5h = `${prev5hPct}%`;
                gemini5hReset = healedCached?.gemini5hReset;
              } else {
                gemini5h = undefined;
                gemini5hReset = undefined;
              }
            }
          } else if (pct === 100 && !resetIso && !hadCachedGemini5h) {
            // Resetless 100% response on a profile with no observed 5h bucket: avoid fabricating
            // a fake 5h bar on single-window plans while always recording full capacity on 7d
            // (overwriting any stale cached 0% from before an admin/early reset).
            gemini5hCappedBy7d = undefined;
            gemini7d = '100%';
            gemini7dReset = undefined;
          } else {
            // Effective bucket is the 5-hour fast window.
            gemini5h = `${pct}%`;
            gemini5hReset = pct < 100 ? resetIso : undefined;
            gemini5hCappedBy7d = undefined;
            // Live fetchAvailableModels reports min(5h, 7d), so any stale resetless cached
            // gemini7d strictly lower than live pct is outdated and must be cleared so it cannot
            // permanently pin effective Gemini quota at a lower stale number.
            const prevResetless7dPct = !gemini7dReset ? percentFromText(gemini7d) : null;
            if (prevResetless7dPct !== null && pct > prevResetless7dPct) {
              gemini7d = undefined;
            }
          }
        }
      }

      if (this.isResetExpired(gemini7dReset)) {
        gemini7d = '100%';
        gemini7dReset = undefined;
        if (gemini5hCappedBy7d) {
          gemini5h = '100%';
          gemini5hReset = undefined;
          gemini5hCappedBy7d = undefined;
        }
      }

      // 2. Extract Claude & GPT 5h + 7d pools (and optional Gemini / extra groups) from retrieveUserQuotaSummary
      let claude5h: string | undefined =
        healedCached?.claude5h && healedCached.claude5h !== '--'
          ? healedCached.claude5h
          : undefined;
      let claude5hReset = claude5h ? healedCached?.claude5hReset : undefined;
      let claude5hCappedBy7d: boolean | undefined = healedCached?.claude5hCappedBy7d
        ? true
        : undefined;
      let claudeHas5hBucket = false;
      let upstreamGeminiHas5hBucket = false;
      let claude7d: string | undefined =
        healedCached?.claude7d && healedCached.claude7d !== '--'
          ? healedCached.claude7d
          : healedCached?.claudeGpt && healedCached.claudeGpt !== '--'
            ? healedCached.claudeGpt
            : undefined;
      let claude7dReset = claude7d ? healedCached?.claude7dReset || healedCached?.claudeReset : undefined;
      let claudeGpt = claude7d || '--';
      let claudeReset = claude7dReset;
      let upstreamCarbon: string | undefined;
      let upstreamCarbonReset: string | undefined;

      let upstreamGeminiGroupSeen = false;
      let upstreamGemini5h: string | undefined;
      let upstreamGemini5hReset: string | undefined;
      let upstreamGemini7d: string | undefined;
      let upstreamGemini7dReset: string | undefined;
      let hasLiveQuotaGroups = false;

      if (planTier === 'FREE') {
        claude5h = undefined;
        claude5hReset = undefined;
        claude7d = undefined;
        claude7dReset = undefined;
        claudeGpt = '--';
        claudeReset = undefined;
      }

      if (quotaRes.status === 200 && Array.isArray(quotaRes.data?.groups)) {
        if (quotaRes.data.groups.length > 0) {
          hasLiveQuotaGroups = true;
        }
        for (const g of quotaRes.data.groups) {
          const gName = String(g.displayName || '').toLowerCase();
          const buckets: any[] = Array.isArray(g.buckets) ? g.buckets : [];
          if (gName.includes('argon')) {
            continue;
          } else if (gName.includes('carbon')) {
            const b5h = buckets.find((x: any) => x.window === '5h');
            const bWk = buckets.find((x: any) => x.window === 'weekly') || buckets.find((x: any) => x.window !== '5h');
            const p5 = bucketRemainingPct(b5h);
            const pW = bucketRemainingPct(bWk);
            const known = [p5, pW].filter((x): x is number => x !== null);
            if (known.length > 0) {
              upstreamCarbon = `${Math.min(...known)}%`;
              upstreamCarbonReset =
                p5 !== null && (pW === null || p5 < pW)
                  ? b5h?.resetTime
                  : bWk?.resetTime || b5h?.resetTime;
            }
          } else if (planTier !== 'FREE' && (gName.includes('claude') || gName.includes('gpt'))) {
            const b5h = buckets.find((x: any) => x.window === '5h');
            if (b5h) claudeHas5hBucket = true;
            const bWk = buckets.find((x: any) => x.window === 'weekly') || buckets.find((x: any) => x.window !== '5h');

            const pctWk = bucketRemainingPct(bWk);
            const pct5h = bucketRemainingPct(b5h);

            if (pctWk !== null) {
              claude7d = `${pctWk}%`;
              claude7dReset = bWk?.resetTime ? String(bWk.resetTime) : undefined;
            } else if (!bWk || bWk.disabled) {
              claude7d = undefined;
              claude7dReset = undefined;
            }

            if (b5h && !b5h.disabled && pct5h !== null) {
              claude5h = `${pct5h}%`;
              claude5hReset = b5h.resetTime ? String(b5h.resetTime) : undefined;
              claude5hCappedBy7d = undefined;
            } else {
              // Do not fabricate a 5h bar when Claude has no active 5h bucket
              claude5h = undefined;
              claude5hReset = undefined;
              claude5hCappedBy7d = undefined;
            }

            const knownClaude = [pct5h, pctWk].filter((x): x is number => x !== null);
            if (knownClaude.length > 0) {
              claudeGpt = `${Math.min(...knownClaude)}%`;
              claudeReset =
                pct5h !== null && (pctWk === null || pct5h < pctWk)
                  ? claude5hReset || claude7dReset
                  : claude7dReset || claude5hReset;
            }
          } else if (gName.includes('gemini')) {
            upstreamGeminiGroupSeen = true;
            const b5h = buckets.find((x: any) => x.window === '5h');
            if (b5h) upstreamGeminiHas5hBucket = true;
            const bWk = buckets.find((x: any) => x.window === 'weekly') || buckets.find((x: any) => x.window !== '5h');
            const pctWk = bucketRemainingPct(bWk);
            const pct5h = bucketRemainingPct(b5h);
            if (pct5h !== null) {
              upstreamGemini5h = `${pct5h}%`;
              upstreamGemini5hReset = b5h?.resetTime ? String(b5h.resetTime) : undefined;
            }
            if (pctWk !== null) {
              upstreamGemini7d = `${pctWk}%`;
              upstreamGemini7dReset = bWk?.resetTime ? String(bWk.resetTime) : undefined;
            }
          } else if (planTier !== 'FREE' && !upstreamCarbon) {
            const b5h = buckets.find((x: any) => x.window === '5h');
            const bWk = buckets.find((x: any) => x.window === 'weekly') || buckets.find((x: any) => x.window !== '5h');
            const p5 = bucketRemainingPct(b5h);
            const pW = bucketRemainingPct(bWk);
            const known = [p5, pW].filter((x): x is number => x !== null);
            if (known.length > 0) {
              upstreamCarbon = `${Math.min(...known)}%`;
              upstreamCarbonReset =
                p5 !== null && (pW === null || p5 < pW)
                  ? b5h?.resetTime
                  : bWk?.resetTime || b5h?.resetTime;
            }
          }
        }
      }

      // Critical auth-health gate: NEVER clear a busted authStatus ('unverified'/'revoked'/'expired')
      // or stamp `authStatus: 'ok'` unless Cloud Code actually returned live models or quota groups.
      // (Prevents `fetchLicenses 200 {}` or `loadCodeAssist 200` alone from erasing busted status!)
      const hasLiveQuotaData = hasLiveGeminiModels || hasLiveQuotaGroups;
      if (!hasLiveQuotaData) {
        return profile.cachedQuota || null;
      }

      if (upstreamGeminiGroupSeen) {
        gemini5h = upstreamGemini5h;
        gemini5hReset = upstreamGemini5hReset;
        gemini5hCappedBy7d = undefined;
        if (upstreamGemini7d !== undefined) {
          gemini7d = upstreamGemini7d;
          gemini7dReset = upstreamGemini7dReset;
        } else if (!upstreamGemini5h) {
          gemini7d = undefined;
          gemini7dReset = undefined;
        }
      }

      // Pin 5h bar at `0% (7d cap)` on dual-window plans when 7d weekly is depleted (0%)
      // and upstream omits/disables 5h, without ever fabricating 5h on genuine single-window plans.
      const accountHasDualWindow =
        hadCachedGemini5h ||
        upstreamGeminiHas5hBucket ||
        claudeHas5hBucket ||
        Boolean(claude5h && claude5h !== '--') ||
        Boolean(healedCached?.claude5h && healedCached.claude5h !== '--') ||
        Boolean(gemini5h && gemini5h !== '--');
      if (
        gemini7d === '0%' &&
        (!gemini5h || gemini5h === '--') &&
        (upstreamGeminiHas5hBucket || (planTier !== 'FREE' && accountHasDualWindow))
      ) {
        gemini5h = '0%';
        gemini5hReset = undefined;
        gemini5hCappedBy7d = true;
      } else if (gemini7d !== '0%') {
        gemini5hCappedBy7d = undefined;
      }
      if (
        planTier !== 'FREE' &&
        claude7d === '0%' &&
        (!claude5h || claude5h === '--') &&
        (claudeHas5hBucket || accountHasDualWindow)
      ) {
        claude5h = '0%';
        claude5hReset = undefined;
        claude5hCappedBy7d = true;
      } else if (claude7d !== '0%') {
        claude5hCappedBy7d = undefined;
      }

      if (planTier === 'FREE' && !hasUpstreamGemini5h) {
        // Free accounts downgraded from a prior paid tier have no 5h cap unless upstream
        // explicitly returns one; drop stale cached 5h windows cleanly.
        gemini5h = undefined;
        gemini5hReset = undefined;
        gemini5hCappedBy7d = undefined;
      }

      const p5hFinal = percentFromText(gemini5h);
      const p7dFinal = percentFromText(gemini7d);
      let gemini = '--';
      let geminiReset: string | undefined;
      if (p5hFinal !== null && p7dFinal !== null) {
        if (p7dFinal < p5hFinal) {
          gemini = `${p7dFinal}%`;
          geminiReset = gemini7dReset || gemini5hReset;
        } else if (p5hFinal < p7dFinal) {
          gemini = `${p5hFinal}%`;
          geminiReset = gemini5hReset || gemini7dReset;
        } else {
          gemini = `${p5hFinal}%`;
          geminiReset = gemini7dReset || gemini5hReset;
        }
      } else if (p5hFinal !== null) {
        gemini = `${p5hFinal}%`;
        geminiReset = gemini5hReset;
      } else if (p7dFinal !== null) {
        gemini = `${p7dFinal}%`;
        geminiReset = gemini7dReset;
      } else if (healedCached?.gemini && healedCached.gemini !== '--') {
        gemini = healedCached.gemini;
        geminiReset = healedCached.geminiReset;
      }

      // 3. Clean 2-pool persistence: Argon is retired & Carbon is unified inside Gemini;
      // surface standalone `carbon` only if Google explicitly returns a separate group upstream.
      const argon = '--';
      const carbon: string | undefined =
        planTier !== 'FREE' && upstreamCarbon ? upstreamCarbon : undefined;
      const carbonReset: string | undefined =
        carbon && upstreamCarbonReset ? upstreamCarbonReset : undefined;

      const metric: CachedQuotaMetric = {
        plan: planTier,
        gemini,
        claudeGpt,
        argon,
        ...(carbon ? { carbon } : {}),
        ...(gemini5h && gemini5h !== '--' ? { gemini5h } : {}),
        ...(gemini5h && gemini5hReset ? { gemini5hReset } : {}),
        ...(gemini5h && gemini5hCappedBy7d ? { gemini5hCappedBy7d: true } : {}),
        ...(gemini7d && gemini7d !== '--' ? { gemini7d } : {}),
        ...(gemini7d && gemini7dReset ? { gemini7dReset } : {}),
        ...(claude5h && claude5h !== '--' ? { claude5h } : {}),
        ...(claude5h && claude5hReset ? { claude5hReset } : {}),
        ...(claude5h && claude5hCappedBy7d ? { claude5hCappedBy7d: true } : {}),
        ...(claude7d && claude7d !== '--' ? { claude7d } : {}),
        ...(claude7d && claude7dReset ? { claude7dReset } : {}),
        ...(geminiReset ? { geminiReset } : {}),
        ...(claudeReset ? { claudeReset } : {}),
        ...(carbonReset ? { carbonReset } : {}),
        updatedAt: Date.now()
      };

      vault.updateProfileAuthHealth(profile.id, {
        authStatus: 'ok',
        authCheckedAt: Date.now()
      });
      vault.updateProfileCachedQuota(profile.id, metric);
      this.lastInactiveRefreshTime.set(profile.id, Date.now());
      this.lastInactiveErrorAt.delete(profile.id);
      return metric;
    })().finally(() => {
      this.inactiveRefreshInFlight.delete(profile.id);
      if ((this.lastInactiveRefreshTime.get(profile.id) || 0) === prevRecordedRefresh) {
        this.lastInactiveErrorAt.set(profile.id, Date.now());
      }
    });

    this.inactiveRefreshInFlight.set(profile.id, task);
    return task;
  }

  /**
   * Direct OAuth + Cloud Code auth-health probe for the active Antigravity account.
   * Used both during startup heartbeat and on active Refresh whenever the local `agy`
   * daemon returns empty/error so busted/unverified active sessions surface on click #1
   * and persist to vault metadata.json instead of taking two clicks or vanishing on switch.
   */
  public async probeActiveAccountHealth(
    vault: Vault,
    activeEmail: string | null,
    activeProfileId: string | null
  ): Promise<AuthHealthStatus | null> {
    const profiles = vault.listProfiles();
    const diskLiveEmail = vault.getLiveSessionInfo?.()?.email || null;
    const effectiveActiveEmail =
      activeEmail ||
      (diskLiveEmail && diskLiveEmail !== 'Unknown' ? diskLiveEmail : null);
    const activeProfile = effectiveActiveEmail
      ? profiles.find((p) => p.email.toLowerCase() === effectiveActiveEmail.toLowerCase()) || null
      : activeProfileId
        ? profiles.find((p) => p.id === activeProfileId) || null
        : null;
    if (!activeProfile && !effectiveActiveEmail) return null;

    const liveRt =
      typeof vault.getActiveSessionRefreshTokenAsync === 'function'
        ? await vault.getActiveSessionRefreshTokenAsync()
        : null;
    const storedRt = activeProfile ? vault.getProfileRefreshToken(activeProfile.id) : null;
    const rt = liveRt || storedRt;
    const targetEmail = activeProfile?.email || effectiveActiveEmail || '';

    if (!rt) {
      if (
        activeProfile?.authStatus === 'unverified' ||
        this.activeAuthHealth?.authStatus === 'unverified'
      ) {
        return 'unverified';
      }
      if (activeProfile?.tokenExpiryDate && activeProfile.tokenExpiryDate < Date.now()) {
        this.activeAuthHealth = {
          email: targetEmail,
          authStatus: 'expired',
          authErrorCode: 'missing_refresh_token',
          authErrorMessage: 'Refresh token missing and session expired.',
          checkedAt: Date.now()
        };
        vault.updateProfileAuthHealth(activeProfile.id, {
          authStatus: 'expired',
          authErrorCode: 'missing_refresh_token',
          authErrorMessage: 'Refresh token missing and session expired.',
          authCheckedAt: Date.now()
        });
        return 'expired';
      }
      return null;
    }

    const res = await this.mintAccessTokenFromRefresh(rt);
    if (!res.ok) {
      if (res.revoked) {
        this.activeAuthHealth = {
          email: targetEmail,
          authStatus: 'revoked',
          authErrorCode: res.errorCode || 'invalid_grant',
          authErrorMessage: res.errorMessage,
          checkedAt: Date.now()
        };
        if (activeProfile) {
          vault.updateProfileAuthHealth(activeProfile.id, {
            authStatus: 'revoked',
            authErrorCode: res.errorCode || 'invalid_grant',
            authErrorMessage: res.errorMessage,
            authCheckedAt: Date.now()
          });
        }
        return 'revoked';
      }
      return null;
    }

    const clientMetadata = this.getCloudCodeClientMetadata();
    const loadRes = await this.postCloudCodeJson<any>(
      res.access_token,
      '/v1internal:loadCodeAssist',
      { metadata: clientMetadata }
    );
    const loadValInfo = extractGoogleValidationInfo(loadRes.data);
    if (loadValInfo.isValidationRequired) {
      this.activeAuthHealth = {
        email: targetEmail,
        authStatus: 'unverified',
        authErrorCode: 'VALIDATION_REQUIRED',
        authErrorMessage: loadValInfo.message || 'Verify your account to continue.',
        validationUrl: loadValInfo.validationUrl || activeProfile?.validationUrl,
        checkedAt: Date.now()
      };
      if (activeProfile) {
        vault.updateProfileAuthHealth(activeProfile.id, {
          authStatus: 'unverified',
          authErrorCode: 'VALIDATION_REQUIRED',
          authErrorMessage: loadValInfo.message || 'Verify your account to continue.',
          validationUrl: loadValInfo.validationUrl || activeProfile.validationUrl,
          authCheckedAt: Date.now()
        });
      }
      return 'unverified';
    }
    const loadAuthFailure = classifyGoogleAuthFailure(loadRes.data, loadRes.status);
    if (loadAuthFailure) {
      this.activeAuthHealth = {
        email: targetEmail,
        authStatus: loadAuthFailure.authStatus,
        authErrorCode: loadAuthFailure.errorCode,
        authErrorMessage: loadAuthFailure.errorMessage,
        checkedAt: Date.now()
      };
      if (activeProfile) {
        vault.updateProfileAuthHealth(activeProfile.id, {
          authStatus: loadAuthFailure.authStatus,
          authErrorCode: loadAuthFailure.errorCode,
          authErrorMessage: loadAuthFailure.errorMessage,
          authCheckedAt: Date.now()
        });
      }
      return loadAuthFailure.authStatus;
    }

    // Google gates quota/models endpoints separately from loadCodeAssist, so verify
    // downstream quota/models endpoints before declaring an account healthy.
    const resolvedProject =
      (typeof loadRes.data?.cloudaicompanionProject === 'string' &&
      loadRes.data.cloudaicompanionProject.trim()
        ? loadRes.data.cloudaicompanionProject.trim()
        : typeof loadRes.data?.cloudaicompanionProject?.id === 'string' &&
            loadRes.data.cloudaicompanionProject.id.trim()
          ? loadRes.data.cloudaicompanionProject.id.trim()
          : null) || 'aicode-consumers';
    const [modelsRes, quotaRes] = await Promise.all([
      this.postCloudCodeJson<any>(res.access_token, '/v1internal:fetchAvailableModels', {
        project: resolvedProject
      }),
      this.postCloudCodeJson<any>(res.access_token, '/v1internal:retrieveUserQuotaSummary', {
        project: resolvedProject
      })
    ]);
    const downstreamVal =
      extractGoogleValidationInfo(quotaRes.data).isValidationRequired
        ? extractGoogleValidationInfo(quotaRes.data)
        : extractGoogleValidationInfo(modelsRes.data);
    if (downstreamVal.isValidationRequired) {
      this.activeAuthHealth = {
        email: targetEmail,
        authStatus: 'unverified',
        authErrorCode: 'VALIDATION_REQUIRED',
        authErrorMessage: downstreamVal.message || 'Verify your account to continue.',
        validationUrl: downstreamVal.validationUrl || activeProfile?.validationUrl,
        checkedAt: Date.now()
      };
      if (activeProfile) {
        vault.updateProfileAuthHealth(activeProfile.id, {
          authStatus: 'unverified',
          authErrorCode: 'VALIDATION_REQUIRED',
          authErrorMessage: downstreamVal.message || 'Verify your account to continue.',
          validationUrl: downstreamVal.validationUrl || activeProfile.validationUrl,
          authCheckedAt: Date.now()
        });
      }
      return 'unverified';
    }
    const downstreamFail =
      classifyGoogleAuthFailure(quotaRes.data, quotaRes.status) ||
      classifyGoogleAuthFailure(modelsRes.data, modelsRes.status);
    if (downstreamFail) {
      this.activeAuthHealth = {
        email: targetEmail,
        authStatus: downstreamFail.authStatus,
        authErrorCode: downstreamFail.errorCode,
        authErrorMessage: downstreamFail.errorMessage,
        checkedAt: Date.now()
      };
      if (activeProfile) {
        vault.updateProfileAuthHealth(activeProfile.id, {
          authStatus: downstreamFail.authStatus,
          authErrorCode: downstreamFail.errorCode,
          authErrorMessage: downstreamFail.errorMessage,
          authCheckedAt: Date.now()
        });
      }
      return downstreamFail.authStatus;
    }

    const hasLiveModels =
      modelsRes.status === 200 &&
      Boolean(modelsRes.data?.models && Object.keys(modelsRes.data.models).length > 0);
    const hasLiveGroups =
      quotaRes.status === 200 &&
      Array.isArray(quotaRes.data?.groups) &&
      quotaRes.data.groups.length > 0;
    if (!hasLiveModels && !hasLiveGroups) {
      return activeProfile?.authStatus || this.activeAuthHealth?.authStatus || null;
    }

    this.activeAuthHealth = {
      email: targetEmail,
      authStatus: 'ok',
      checkedAt: Date.now()
    };
    if (targetEmail) {
      this.cloudCodeVerifiedOk = {
        email: targetEmail.toLowerCase(),
        at: Date.now()
      };
    }
    if (
      this.cachedSummary &&
      (isAntigravityAuthGateStatus(this.cachedSummary.authStatus) ||
        !this.cachedSummary.groups?.length)
    ) {
      this.cachedSummary = null;
    }
    if (activeProfile) {
      const needsCredentialSync =
        (liveRt && liveRt !== storedRt) ||
        activeProfile.authStatus === 'revoked' ||
        activeProfile.authStatus === 'expired';
      if (needsCredentialSync && liveRt) {
        await vault.syncActiveCredentialsToProfileAsync(activeProfile.id);
      }
      vault.updateProfileAuthHealth(activeProfile.id, {
        authStatus: 'ok',
        authCheckedAt: Date.now()
      });
    }
    return 'ok';
  }

  public async probeAllAuthHealth(
    vault: Vault,
    activeEmail: string | null,
    activeProfileId: string | null
  ): Promise<boolean> {
    const now = Date.now();
    const profiles = vault.listProfiles();
    const diskLiveEmail = vault.getLiveSessionInfo().email;
    const effectiveActiveEmail =
      activeEmail ||
      (diskLiveEmail && diskLiveEmail !== 'Unknown' ? diskLiveEmail : null);
    const activeProfile = effectiveActiveEmail
      ? profiles.find((p) => p.email.toLowerCase() === effectiveActiveEmail.toLowerCase()) || null
      : activeProfileId
        ? profiles.find((p) => p.id === activeProfileId) || null
        : null;

    const staleProfiles = profiles.filter((p) => {
      const recentCheck = Math.max(p.authCheckedAt || 0, p.cachedQuota?.updatedAt || 0);
      return now - recentCheck >= 30_000;
    });

    const tasks: Array<Promise<unknown>> = [
      this.refreshAllInactiveProfiles(
        staleProfiles,
        effectiveActiveEmail,
        activeProfile?.id || activeProfileId,
        vault,
        true
      )
    ];

    const activeRecentCheck = Math.max(
      this.activeAuthHealth?.checkedAt || 0,
      activeProfile?.authCheckedAt || 0
    );
    if ((activeProfile || effectiveActiveEmail) && now - activeRecentCheck >= 30_000) {
      tasks.push(
        this.probeActiveAccountHealth(vault, effectiveActiveEmail, activeProfile?.id || activeProfileId)
      );
    }

    await Promise.allSettled(tasks);
    const updated = vault.listProfiles();
    const activeHealth = this.getActiveAuthHealth(activeEmail);
    return Boolean(
      updated.some((p) => isAntigravityAuthGateStatus(p.authStatus)) ||
        isAntigravityAuthGateStatus(activeHealth?.authStatus)
    );
  }

  public async refreshAllInactiveProfiles(
    profiles: ProfileMetadata[],
    activeEmail: string | null,
    activeProfileId: string | null,
    vault: Vault,
    force = false
  ): Promise<void> {
    const inactive = profiles.filter((p) => {
      const isAct =
        (activeEmail && p.email.toLowerCase() === activeEmail.toLowerCase()) ||
        (!activeEmail && p.id === activeProfileId);
      return !isAct;
    });

    if (inactive.length === 0) return;
    await Promise.allSettled(
      inactive.map((p) => this.refreshInactiveProfile(p, vault, force))
    );
  }

  public async refreshProfileIds(
    profiles: ProfileMetadata[],
    profileIds: ReadonlySet<string>,
    vault: Vault,
    force = false
  ): Promise<number> {
    if (!profileIds.size) return 0;
    const targets = profiles.filter((p) => profileIds.has(p.id));
    if (targets.length === 0) return 0;
    const settled = await Promise.allSettled(
      targets.map((p) => this.refreshInactiveProfile(p, vault, force))
    );
    return settled.filter((r) => r.status === 'fulfilled' && r.value).length;
  }

  public renderLinenMeter(fraction: number, length = 5): string {
    const safeFrac = Number.isFinite(fraction) ? fraction : 0;
    const clamped = Math.max(0, Math.min(1, safeFrac));
    const filled = Math.round(clamped * length);
    const empty = Math.max(0, length - filled);
    return '▓'.repeat(filled) + '░'.repeat(empty);
  }

  public formatResetCompact(isoStr?: string): string {
    if (!isoStr) return '';
    const diff = new Date(isoStr).getTime() - Date.now();
    if (!Number.isFinite(diff) || diff <= 0) return 'now';
    const mins = Math.floor(diff / 60000);
    if (mins < 60) return `${mins}m`;
    const hours = Math.floor(mins / 60);
    const remMins = mins % 60;
    if (hours < 24) return `${hours}h ${remMins}m`;
    const days = Math.floor(hours / 24);
    const remHours = hours % 24;
    return `${days}d ${remHours}h`;
  }

  public formatTimeAgo(timestamp?: number): string {
    if (!timestamp || !Number.isFinite(timestamp)) return 'never';
    const diff = Date.now() - timestamp;
    if (diff < 60000) return 'just now';
    const mins = Math.floor(diff / 60000);
    if (mins < 60) return `${mins}m ago`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours}h ago`;
    const days = Math.floor(hours / 24);
    return `${days}d ago`;
  }

  public sanitizeMetric(val: string | undefined): string {
    if (
      !val ||
      val === '—' ||
      val === 'â€”' ||
      val === '--' ||
      val === '-' ||
      val.includes('NaN') ||
      val.includes('null') ||
      val.includes('undefined')
    ) {
      return '--';
    }
    return val;
  }

  public parseMetrics(
    quota: QuotaSummary | null,
    planOverride?: UserPlanTier
  ): CachedQuotaMetric {
    if (!quota || !quota.groups || quota.groups.length === 0) {
      return {
        plan: planOverride || quota?.planTier || '--',
        gemini: '--',
        claudeGpt: '--',
        argon: '--',
        updatedAt: Date.now()
      };
    }

    const plan = planOverride || quota.planTier || 'FREE';
    let gemini = '--';
    let claudeGpt = '--';
    const argon = '--';
    let carbon: string | undefined;
    let gemini5h: string | undefined;
    let gemini5hReset: string | undefined;
    let gemini5hCappedBy7d: boolean | undefined;
    let gemini7d: string | undefined;
    let gemini7dReset: string | undefined;
    let claude5h: string | undefined;
    let claude5hReset: string | undefined;
    let claude5hCappedBy7d: boolean | undefined;
    let claude7d: string | undefined;
    let claude7dReset: string | undefined;
    let geminiHas5hBucket = false;
    let claudeHas5hBucket = false;
    let geminiReset: string | undefined;
    let claudeReset: string | undefined;
    let carbonReset: string | undefined;

    for (const group of quota.groups) {
      const name = group.displayName.toLowerCase();
      if (name.includes('argon')) {
        // Gemini 4 Argon is retired and merged into the unified Gemini pool.
        continue;
      } else if (name.includes('carbon')) {
        const b5h = group.buckets.find((b) => b.window === '5h');
        const bWk =
          group.buckets.find((b) => b.window === 'weekly') ||
          group.buckets.find((b) => b.window !== '5h');
        const p5 = b5h && !b5h.disabled ? percentFromFraction(b5h.remainingFraction) : null;
        const pW = bWk && !bWk.disabled ? percentFromFraction(bWk.remainingFraction) : null;
        const knownCarbon = [p5, pW].filter((p): p is number => p !== null);
        if (knownCarbon.length > 0 && plan !== 'FREE') {
          carbon = `${Math.min(...knownCarbon)}%`;
          carbonReset =
            p5 !== null && (pW === null || p5 < pW)
              ? b5h?.resetTime || bWk?.resetTime
              : bWk?.resetTime || b5h?.resetTime;
        }
      } else if (name.includes('claude') || name.includes('gpt')) {
        if (plan === 'FREE') {
          claudeGpt = '--';
          claude5h = undefined;
          claude7d = undefined;
          claudeReset = undefined;
        } else {
          const b5h = group.buckets.find((b) => b.window === '5h');
          if (b5h) claudeHas5hBucket = true;
          const weekly =
            group.buckets.find((b) => b.window === 'weekly') ||
            group.buckets.find((b) => b.window !== '5h');
          const pctWk = weekly && !weekly.disabled ? percentFromFraction(weekly.remainingFraction) : null;
          const pct5h = b5h && !b5h.disabled ? percentFromFraction(b5h.remainingFraction) : null;

          if (pctWk !== null) {
            claude7d = `${pctWk}%`;
            if (weekly?.resetTime) {
              claude7dReset = weekly.resetTime;
            }
          }
          if (b5h && !b5h.disabled && pct5h !== null) {
            claude5h = `${pct5h}%`;
            if (b5h.resetTime) claude5hReset = b5h.resetTime;
          } else if (b5h?.disabled) {
            claude5h = '--';
            claude5hReset = undefined;
          } else {
            claude5h = undefined;
            claude5hReset = undefined;
          }

          const knownClaude = [pct5h, pctWk].filter((p): p is number => p !== null);
          if (knownClaude.length > 0) {
            claudeGpt = `${Math.min(...knownClaude)}%`;
            claudeReset =
              pct5h !== null && (pctWk === null || pct5h < pctWk)
                ? claude5hReset || claude7dReset
                : claude7dReset || claude5hReset;
          }
        }
      } else if (name.includes('gemini')) {
        const b5h = group.buckets.find((b) => b.window === '5h');
        if (b5h) geminiHas5hBucket = true;
        const bWeekly =
          group.buckets.find((b) => b.window === 'weekly') ||
          group.buckets.find((b) => b.window !== '5h');
        const p5h = b5h && !b5h.disabled ? percentFromFraction(b5h.remainingFraction) : null;
        const pWk = bWeekly && !bWeekly.disabled ? percentFromFraction(bWeekly.remainingFraction) : null;

        if (b5h && !b5h.disabled && p5h !== null) {
          gemini5h = `${p5h}%`;
          if (b5h.resetTime) gemini5hReset = b5h.resetTime;
        }
        if (bWeekly && !bWeekly.disabled && pWk !== null) {
          gemini7d = `${pWk}%`;
          if (bWeekly.resetTime) gemini7dReset = bWeekly.resetTime;
        }

        const known = [p5h, pWk].filter((p): p is number => p !== null);
        if (known.length > 0) {
          gemini = `${Math.min(...known)}%`;
          geminiReset = p5h !== null && (pWk === null || p5h < pWk)
            ? b5h?.resetTime || bWeekly?.resetTime
            : bWeekly?.resetTime || b5h?.resetTime;
        }
      } else if (plan !== 'FREE' && !carbon) {
        const b5h = group.buckets.find((b) => b.window === '5h');
        const bWk =
          group.buckets.find((b) => b.window === 'weekly') ||
          group.buckets.find((b) => b.window !== '5h');
        const p5 = b5h && !b5h.disabled ? percentFromFraction(b5h.remainingFraction) : null;
        const pW = bWk && !bWk.disabled ? percentFromFraction(bWk.remainingFraction) : null;
        const knownExtra = [p5, pW].filter((p): p is number => p !== null);
        if (knownExtra.length > 0) {
          carbon = `${Math.min(...knownExtra)}%`;
          carbonReset =
            p5 !== null && (pW === null || p5 < pW)
              ? b5h?.resetTime || bWk?.resetTime
              : bWk?.resetTime || b5h?.resetTime;
        }
      }
    }

    const accountHasDualWindow =
      geminiHas5hBucket ||
      claudeHas5hBucket ||
      Boolean(gemini5h && gemini5h !== '--') ||
      Boolean(claude5h && claude5h !== '--');

    if (
      (!gemini5h || gemini5h === '--') &&
      gemini7d === '0%' &&
      (geminiHas5hBucket || (plan !== 'FREE' && accountHasDualWindow))
    ) {
      gemini5h = '0%';
      gemini5hReset = undefined;
      gemini5hCappedBy7d = true;
    }
    if (
      plan !== 'FREE' &&
      (!claude5h || claude5h === '--') &&
      claude7d === '0%' &&
      (claudeHas5hBucket || accountHasDualWindow)
    ) {
      claude5h = '0%';
      claude5hReset = undefined;
      claude5hCappedBy7d = true;
    }

    return {
      plan,
      gemini,
      claudeGpt,
      argon,
      ...(carbon ? { carbon } : {}),
      ...(gemini5h ? { gemini5h } : {}),
      ...(gemini5hReset ? { gemini5hReset } : {}),
      ...(gemini5hCappedBy7d ? { gemini5hCappedBy7d: true } : {}),
      ...(gemini7d ? { gemini7d } : {}),
      ...(gemini7dReset ? { gemini7dReset } : {}),
      ...(claude5h ? { claude5h } : {}),
      ...(claude5hReset ? { claude5hReset } : {}),
      ...(claude5hCappedBy7d ? { claude5hCappedBy7d: true } : {}),
      ...(claude7d ? { claude7d } : {}),
      ...(claude7dReset ? { claude7dReset } : {}),
      ...(geminiReset ? { geminiReset } : {}),
      ...(claudeReset ? { claudeReset } : {}),
      ...(carbonReset ? { carbonReset } : {}),
      updatedAt: quota.fetchedAt || Date.now()
    };
  }

  public getQuickSummaryLine(quota: QuotaSummary | null): string {
    const m = this.parseMetrics(quota);
    if (m.plan === '--') return '';
    const parts = [`Gemini: ${m.gemini}`, `Claude: ${m.claudeGpt}`];
    if (m.carbon && m.carbon !== 'incl.' && m.carbon !== '--') {
      parts.push(`Carbon: ${m.carbon}`);
    }
    return parts.join(' · ');
  }

  private padTableCell(content: string): string {
    return `&nbsp;${content}&nbsp;`;
  }

  private escapeMarkdownLabel(text: string): string {
    return text.replace(/([\\[\]|<>`*_])/g, '\\$1').replace(/ /g, '&nbsp;');
  }

  public buildAccountsHoverTooltip(
    profiles: ProfileMetadata[],
    activeProfileId: string | null,
    liveEmail: string | null,
    liveQuota: QuotaSummary | null,
    claimedProfileIds?: ReadonlySet<string> | readonly string[],
    failoverRail?: FailoverRailConfig,
    failoverThresholdPct: number = FAILOVER_DEFAULT_THRESHOLD_PCT,
    activeModelPoolOverride?: AntigravityModelPool | null
  ): vscode.MarkdownString {
    const md = new vscode.MarkdownString();
    md.supportThemeIcons = true;
    md.supportHtml = true;
    md.isTrusted = {
      enabledCommands: [
        'charlier.switchProfileDirect',
        'charlier.switchProfile',
        'charlier.refreshQuota',
        'charlier.addAccount',
        'charlier.saveProfile',
        'charlier.verifyAccount',
        'charlier.openCockpit',
        'charlier.switchProvider'
      ]
    };
    const claimedSet =
      claimedProfileIds instanceof Set
        ? claimedProfileIds
        : new Set(claimedProfileIds || []);

    const matchedByEmail = liveEmail
      ? profiles.find((p) => p.email.toLowerCase() === liveEmail.toLowerCase()) || null
      : null;

    const activeProfile = matchedByEmail
      ? matchedByEmail
      : !liveEmail && activeProfileId
        ? profiles.find((p) => p.id === activeProfileId) || null
        : null;

    const isUnsavedActive = Boolean(liveEmail && !matchedByEmail);

    const displayName = activeProfile?.name
      ? activeProfile.name
      : liveEmail
        ? liveEmail.split('@')[0]
        : 'Ready for login';
    const safeDisplayName = this.escapeMarkdownLabel(displayName);
    const emailDisplay = activeProfile?.email || liveEmail || 'No account active';

    // Strict account isolation: only treat liveQuota as valid if its email matches the active session
    const quotaMatchesActive = Boolean(
      liveQuota &&
        liveQuota.email &&
        emailDisplay &&
        emailDisplay !== 'No account active' &&
        liveQuota.email.toLowerCase() === emailDisplay.toLowerCase()
    );
    const effectiveLiveQuota = quotaMatchesActive ? liveQuota : null;
    const planBadge = (
      pickKnownPlan(
        activeProfile?.planOverride,
        effectiveLiveQuota?.planTier,
        activeProfile?.cachedQuota?.plan
      ) || 'UNKNOWN'
    ).toUpperCase();

    const themeKind = (vscode.window as any)?.activeColorTheme?.kind;
    const isLight = themeKind === 1 || themeKind === 4;
    const pal = getHoverPalette(isLight);
    const heroPlanPill =
      planBadge !== 'UNKNOWN' && planBadge !== '--'
        ? ` &nbsp;${renderHoverPill(formatPlanBadgeLabel(planBadge), 'plan', isLight)}`
        : '';

    const activeAuthStatus = resolveEffectiveAuthStatus(
      activeProfile?.authStatus,
      effectiveLiveQuota?.authStatus,
      this.getActiveAuthHealth(liveEmail)?.authStatus
    );
    const activeValidationUrl =
      activeProfile?.validationUrl ||
      effectiveLiveQuota?.validationUrl ||
      this.getActiveAuthHealth(liveEmail)?.validationUrl;
    const activeNeedsReauth =
      activeAuthStatus === 'revoked' || activeAuthStatus === 'expired';
    const activeNeedsVerify = activeAuthStatus === 'unverified';
    const activeHeroMuted = activeNeedsReauth || activeNeedsVerify;
    const nbspText = (t: string): string => t.replace(/ /g, '&nbsp;');
    const activeStaleAgo = activeProfile?.cachedQuota?.updatedAt
      ? ` (${this.formatTimeAgo(activeProfile.cachedQuota.updatedAt)})`
      : '';
    const reauthPills = `${renderHoverPill('RE-AUTH', 'danger', isLight)} &nbsp;${renderHoverPill('STALE', 'danger', isLight)}`;
    const verifyPill = renderHoverPill('VERIFY NEEDED', 'warn', isLight);
    const verifyActionLink = activeValidationUrl
      ? `[$(shield)&nbsp;Verify&nbsp;Account](command:charlier.verifyAccount "Open Google verification for this account")`
      : `[$(shield)&nbsp;Verify&nbsp;in&nbsp;Antigravity](command:charlier.verifyAccount "Complete Google verification in Antigravity")`;

    const activeCliPill =
      activeProfile && claimedSet.has(activeProfile.id)
        ? ` &nbsp;${renderHoverPill('CLI', 'warn', isLight)}`
        : '';
    const headerIcon = getHoverProviderIconHtml('antigravity', isLight);

    // 1. Hero Instrument Card
    if (isUnsavedActive) {
      md.appendMarkdown(
        `### ${headerIcon} Charlier &nbsp;·&nbsp; **${safeDisplayName}**${heroPlanPill} &nbsp;${activeNeedsReauth ? reauthPills : activeNeedsVerify ? `${verifyPill} &nbsp;${renderHoverPill('UNSAVED', 'warn', isLight)}` : renderHoverPill('ACTIVE · UNSAVED', 'warn', isLight)}\n\n`
      );
      if (activeNeedsReauth) {
        md.appendMarkdown(
          `\`${emailDisplay}\` &nbsp;·&nbsp; [$(add)&nbsp;Save&nbsp;to&nbsp;Vault](command:charlier.saveProfile "Save this active account as a named profile in your vault")\n\n` +
            `<span style="color:${pal.crimson};">**$(warning) Stale snapshot${this.escapeMarkdownLabel(activeStaleAgo)}** · Session revoked / signed out</span> · [$(key)&nbsp;Re-Login](command:charlier.addAccount "Back up vault & sign in again")\n\n`
        );
      } else if (activeNeedsVerify) {
        md.appendMarkdown(
          `\`${emailDisplay}\` &nbsp;·&nbsp; [$(add)&nbsp;Save&nbsp;to&nbsp;Vault](command:charlier.saveProfile "Save this active account as a named profile in your vault")\n\n` +
            `<span style="color:${pal.amber};">**$(shield) Verification needed** · Complete Google check</span> · ${verifyActionLink}\n\n`
        );
      } else {
        md.appendMarkdown(
          `\`${emailDisplay}\` &nbsp;·&nbsp; [$(add)&nbsp;Save&nbsp;to&nbsp;Vault](command:charlier.saveProfile "Save this active account as a named profile in your vault")\n\n`
        );
      }
    } else if (activeProfile || liveEmail) {
      md.appendMarkdown(
        `### ${headerIcon} Charlier &nbsp;·&nbsp; **${safeDisplayName}**${heroPlanPill} &nbsp;${activeNeedsReauth ? reauthPills : activeNeedsVerify ? verifyPill : renderHoverPill('ACTIVE', 'active', isLight)}${activeCliPill}\n\n`
      );
      if (activeNeedsReauth) {
        md.appendMarkdown(
          `\`${emailDisplay}\`\n\n` +
            `<span style="color:${pal.crimson};">**$(warning) Stale snapshot${this.escapeMarkdownLabel(activeStaleAgo)}** · Session revoked / signed out</span> · [$(key)&nbsp;Re-Login](command:charlier.addAccount "Back up vault & sign in again")\n\n`
        );
      } else if (activeNeedsVerify) {
        md.appendMarkdown(
          `\`${emailDisplay}\`\n\n` +
            `<span style="color:${pal.amber};">**$(shield) Verification needed** · Complete Google check</span> · ${verifyActionLink}\n\n`
        );
      } else {
        md.appendMarkdown(
          `\`${emailDisplay}\` &nbsp;·&nbsp; <span style="color:${pal.emerald};">**● Active Session**</span>\n\n`
        );
      }
    } else {
      md.appendMarkdown(`### ${headerIcon} Charlier &nbsp;·&nbsp; **Ready for Login**\n\n`);
      md.appendMarkdown(
        `*No active session loaded.* &nbsp;·&nbsp; [Sign in to Antigravity](command:charlier.addAccount)\n\n`
      );
    }

    if (
      effectiveLiveQuota &&
      effectiveLiveQuota.groups &&
      effectiveLiveQuota.groups.length > 0
    ) {
      let geminiGroup: QuotaGroup | undefined;
      let claudeGroup: QuotaGroup | undefined;
      let carbonGroup: QuotaGroup | undefined;

      for (const g of effectiveLiveQuota.groups) {
        const n = g.displayName.toLowerCase();
        if (n.includes('argon')) {
          continue;
        } else if (n.includes('carbon')) {
          carbonGroup = g;
        } else if (n.includes('claude') || n.includes('gpt')) {
          claudeGroup = g;
        } else if (n.includes('gemini')) {
          geminiGroup = g;
        } else if (!carbonGroup) {
          carbonGroup = g;
        }
      }

      const heroHeaders = [
        this.padTableCell('Model Pool'),
        this.padTableCell('Gauge'),
        this.padTableCell('Capacity & Reset Window')
      ];
      const heroSeparators = [':---', ':---:', ':---'];

      md.appendMarkdown(`| ${heroHeaders.join(' | ')} |\n`);
      md.appendMarkdown(`|${heroSeparators.join('|')}|\n`);

      const liveAccountHasDualWindow = Boolean(
        effectiveLiveQuota.groups.some((g) => (g.buckets || []).some((b) => b.window === '5h'))
      );

      if (geminiGroup) {
        const b5h = geminiGroup.buckets.find((b) => b.window === '5h');
        const bWk =
          geminiGroup.buckets.find((b) => b.window === 'weekly') ||
          geminiGroup.buckets.find((b) => b.window !== '5h');
        const p5h = b5h && !b5h.disabled ? percentFromFraction(b5h.remainingFraction) : null;
        const pWk = bWk && !bWk.disabled ? percentFromFraction(bWk.remainingFraction) : null;
        const known = [p5h, pWk].filter((p): p is number => p !== null);
        const pMin = known.length ? Math.min(...known) : null;
        const r5h = b5h?.resetTime ? this.formatResetCompact(b5h.resetTime) : '';
        const rWk = bWk?.resetTime ? this.formatResetCompact(bWk.resetTime) : '';
        const g5hCappedBy7d =
          p5h === null &&
          pWk === 0 &&
          (Boolean(b5h) || (planBadge !== 'FREE' && liveAccountHasDualWindow));

        const detailParts: string[] = [];
        if (p5h !== null) {
          detailParts.push(
            `5h: ${renderHoverPct(p5h, true, isLight, activeNeedsReauth)}${r5h && p5h < 100 ? ` *(${r5h})*` : ''}`
          );
        } else if (g5hCappedBy7d) {
          detailParts.push(
            `5h: ${renderHoverPct(0, true, isLight, activeNeedsReauth)} *(7d cap)*`
          );
        }
        if (pWk !== null) {
          detailParts.push(
            `7d: ${renderHoverPct(pWk, true, isLight, activeNeedsReauth)}${rWk && pWk < 100 ? ` *(${rWk})*` : ''}`
          );
        }
        if (detailParts.length === 0) {
          detailParts.push('Usage unavailable');
        }

        const geminiSub =
          planBadge === 'FREE' ? '*(Hydrogen, Flash, Pro)*' : '*(Hydrogen, Neon, Carbon)*';
        const row = [
          this.padTableCell(`**Gemini** ${geminiSub}`),
          this.padTableCell(renderHoverGaugeCell(pMin, true, isLight, activeNeedsReauth)),
          this.padTableCell(detailParts.join(' &nbsp;·&nbsp; '))
        ];
        md.appendMarkdown(`| ${row.join(' | ')} |\n`);
      }

      if (claudeGroup && planBadge !== 'FREE') {
        const b5h = claudeGroup.buckets.find((b) => b.window === '5h');
        const bWk =
          claudeGroup.buckets.find((b) => b.window === 'weekly') ||
          claudeGroup.buckets.find((b) => b.window !== '5h');
        const p5h = b5h && !b5h.disabled ? percentFromFraction(b5h.remainingFraction) : null;
        const pWk = bWk && !bWk.disabled ? percentFromFraction(bWk.remainingFraction) : null;
        const known = [p5h, pWk].filter((p): p is number => p !== null);
        const p = known.length ? Math.min(...known) : null;
        const r5h = b5h?.resetTime ? this.formatResetCompact(b5h.resetTime) : '';
        const rWk = bWk?.resetTime ? this.formatResetCompact(bWk.resetTime) : '';

        const c5hCappedBy7d =
          p5h === null &&
          pWk === 0 &&
          (Boolean(b5h) || liveAccountHasDualWindow);

        let detailCell: string;
        if (p5h !== null && pWk !== null) {
          detailCell = `5h: ${renderHoverPct(p5h, true, isLight, activeHeroMuted)}${r5h && p5h < 100 ? ` *(${r5h})*` : ''} &nbsp;·&nbsp; 7d: ${renderHoverPct(pWk, true, isLight, activeHeroMuted)}${rWk && pWk < 100 ? ` *(${rWk})*` : ''}`;
        } else if (c5hCappedBy7d) {
          detailCell = `5h: ${renderHoverPct(0, true, isLight, activeHeroMuted)} *(7d cap)* &nbsp;·&nbsp; 7d: ${renderHoverPct(0, true, isLight, activeHeroMuted)}${rWk ? ` *(${rWk})*` : ''}`;
        } else if (pWk !== null) {
          detailCell = `7d: ${renderHoverPct(pWk, true, isLight, activeHeroMuted)}${rWk && pWk < 100 ? ` *(${rWk})*` : ''}`;
        } else if (p5h !== null) {
          detailCell = `5h: ${renderHoverPct(p5h, true, isLight, activeHeroMuted)}${r5h && p5h < 100 ? ` *(${r5h})*` : ''}`;
        } else {
          detailCell = 'Usage unavailable';
        }

        const row = [
          this.padTableCell('**Claude & GPT** *(Opus, Sonnet)*'),
          this.padTableCell(renderHoverGaugeCell(p, true, isLight, activeHeroMuted)),
          this.padTableCell(detailCell)
        ];
        md.appendMarkdown(`| ${row.join(' | ')} |\n`);
      } else {
        const row = [
          this.padTableCell('**Claude & GPT** *(Opus, Sonnet)*'),
          this.padTableCell(
            planBadge === 'FREE' ? '`--`' : renderHoverGaugeCell(null, true, isLight, activeNeedsReauth)
          ),
          this.padTableCell(
            planBadge === 'FREE' ? 'Not included in Free tier' : 'Usage unavailable'
          )
        ];
        md.appendMarkdown(`| ${row.join(' | ')} |\n`);
      }

      // Dynamic extra pool row: renders only if Google provisions a separate upstream group
      if (carbonGroup && planBadge !== 'FREE') {
        const b5h = carbonGroup.buckets.find((b) => b.window === '5h');
        const bWk =
          carbonGroup.buckets.find((b) => b.window === 'weekly') ||
          carbonGroup.buckets[0];
        const p5 = b5h && !b5h.disabled ? percentFromFraction(b5h.remainingFraction) : null;
        const pW = bWk && !bWk.disabled ? percentFromFraction(bWk.remainingFraction) : null;
        const known = [p5, pW].filter((x): x is number => x !== null);
        const p = known.length ? Math.min(...known) : null;
        const r =
          p5 !== null && (pW === null || p5 < pW)
            ? b5h?.resetTime
              ? this.formatResetCompact(b5h.resetTime)
              : ''
            : bWk?.resetTime
              ? this.formatResetCompact(bWk.resetTime)
              : '';
        if (p !== null) {
          const extraTitle = this.escapeMarkdownLabel(carbonGroup.displayName || 'Extra Pool');
          const statusNote =
            p === 0
              ? `<span style="color:${pal.crimson};">**Depleted**</span>`
              : `${planBadge === 'ULTRA' ? 'Ultra' : 'Pro'} allowance`;
          const row = [
            this.padTableCell(`**${extraTitle}**`),
            this.padTableCell(renderHoverGaugeCell(p, true, isLight, activeNeedsReauth)),
            this.padTableCell(
              `${statusNote}${r && p < 100 ? ` &nbsp;·&nbsp; resets in **${r}**` : ''}`
            )
          ];
          md.appendMarkdown(`| ${row.join(' | ')} |\n`);
        }
      }
      md.appendMarkdown(`\n`);
    } else if (activeProfile?.cachedQuota) {
      const cq =
        (activeHeroMuted
          ? activeProfile.cachedQuota
          : healExpiredAntigravityMetric(activeProfile.cachedQuota, planBadge)) ||
        activeProfile.cachedQuota;
      const gWin = resolveAntigravityPoolWindows(cq, 'gemini');
      const g5h = gWin.pct5h;
      const gWk = gWin.pct7d;
      const gMin = gWin.effectivePct;
      const r5h = gWin.reset5h ? this.formatResetCompact(gWin.reset5h) : '';
      const rWk = gWin.reset7d ? this.formatResetCompact(gWin.reset7d) : '';

      const heroHeaders = [
        this.padTableCell('Model Pool'),
        this.padTableCell('Gauge'),
        this.padTableCell('Capacity & Reset Window')
      ];
      md.appendMarkdown(`| ${heroHeaders.join(' | ')} |\n`);
      md.appendMarkdown(`|:---|:---:|:---|\n`);

      const geminiSub =
        planBadge === 'FREE' ? '*(Hydrogen, Flash, Pro)*' : '*(Hydrogen, Neon, Carbon)*';
      const gParts: string[] = [];
      if (gWin.is5hCappedBy7d) {
        gParts.push(
          `5h: ${renderHoverPct(0, true, isLight, activeHeroMuted)} *(7d cap)*`
        );
      } else if (g5h !== null) {
        gParts.push(
          `5h: ${renderHoverPct(g5h, true, isLight, activeHeroMuted)}${r5h && g5h < 100 ? ` *(${r5h})*` : ''}`
        );
      }
      if (gWk !== null) {
        gParts.push(
          `7d: ${renderHoverPct(gWk, true, isLight, activeHeroMuted)}${rWk && gWk < 100 ? ` *(${rWk})*` : ''}`
        );
      }
      if (gParts.length === 0) {
        gParts.push(
          gMin !== null
            ? `${renderHoverPct(gMin, true, isLight, activeHeroMuted)}`
            : 'Usage unavailable'
        );
      }
      md.appendMarkdown(
        `| ${this.padTableCell(`**Gemini** ${geminiSub}`)} | ${this.padTableCell(renderHoverGaugeCell(gMin, true, isLight, activeHeroMuted))} | ${this.padTableCell(gParts.join(' &nbsp;·&nbsp; '))} |\n`
      );

      if (planBadge !== 'FREE') {
        const cWin = resolveAntigravityPoolWindows(cq, 'claude');
        const c5h = cWin.pct5h;
        const cWk = cWin.pct7d;
        const cMin = cWin.effectivePct;
        const c5hRst = cWin.reset5h ? this.formatResetCompact(cWin.reset5h) : '';
        const cWkRst = cWin.reset7d ? this.formatResetCompact(cWin.reset7d) : '';
        const cParts: string[] = [];
        if (cWin.is5hCappedBy7d) {
          cParts.push(
            `5h: ${renderHoverPct(0, true, isLight, activeHeroMuted)} *(7d cap)*`
          );
        } else if (c5h !== null) {
          cParts.push(
            `5h: ${renderHoverPct(c5h, true, isLight, activeHeroMuted)}${c5hRst && c5h < 100 ? ` *(${c5hRst})*` : ''}`
          );
        }
        if (cWk !== null) {
          cParts.push(
            `7d: ${renderHoverPct(cWk, true, isLight, activeHeroMuted)}${cWkRst && cWk < 100 ? ` *(${cWkRst})*` : ''}`
          );
        }
        if (cParts.length === 0) {
          cParts.push(
            cMin !== null
              ? `${renderHoverPct(cMin, true, isLight, activeHeroMuted)}`
              : 'Usage unavailable'
          );
        }
        md.appendMarkdown(
          `| ${this.padTableCell('**Claude & GPT** *(Opus, Sonnet)*')} | ${this.padTableCell(renderHoverGaugeCell(cMin, true, isLight, activeHeroMuted))} | ${this.padTableCell(cParts.join(' &nbsp;·&nbsp; '))} |\n`
        );
        const cbPct =
          cq.carbon && cq.carbon !== 'incl.' ? percentFromText(cq.carbon) : null;
        if (cbPct !== null) {
          const cbRst = cq.carbonReset ? this.formatResetCompact(cq.carbonReset) : '';
          const cbNote =
            cbPct === 0
              ? `<span style="color:${pal.crimson};">**Depleted**</span>`
              : `${planBadge === 'ULTRA' ? 'Ultra' : 'Pro'} allowance`;
          md.appendMarkdown(
            `| ${this.padTableCell('**Carbon** *(Extra Pool)*')} | ${this.padTableCell(renderHoverGaugeCell(cbPct, true, isLight, activeHeroMuted))} | ${this.padTableCell(`${cbNote}${cbRst && cbPct < 100 ? ` &nbsp;·&nbsp; resets in **${cbRst}**` : ''}`)} |\n`
          );
        }
      } else {
        md.appendMarkdown(
          `| ${this.padTableCell('**Claude & GPT** *(Opus, Sonnet)*')} | ${this.padTableCell('`--`')} | ${this.padTableCell('Not included in Free tier')} |\n`
        );
      }
      md.appendMarkdown(`\n`);
    }

    // 2. Multi-Profile Rotation Matrix
    const showMatrix =
      profiles.length > 0 || isUnsavedActive;

    if (showMatrix) {
      md.appendMarkdown(`---\n\n`);

      const showClaudeColumn = Boolean(
        effectiveLiveQuota?.groups?.some(
          (g) =>
            g.displayName.toLowerCase().includes('claude') ||
            g.displayName.toLowerCase().includes('gpt')
        ) ||
          profiles.some(
            (p) =>
              p.cachedQuota?.claudeGpt &&
              p.cachedQuota.claudeGpt !== '--' &&
              p.cachedQuota.claudeGpt !== '—'
          )
      );

      const liveMetrics = effectiveLiveQuota
        ? this.parseMetrics(effectiveLiveQuota, activeProfile?.planOverride)
        : null;

      const showExtraCarbonColumn = Boolean(
        (liveMetrics?.carbon &&
          liveMetrics.carbon !== '--' &&
          liveMetrics.carbon !== 'incl.') ||
          profiles.some((p) => {
            const pPlan = String(p.planOverride || p.cachedQuota?.plan || 'FREE').toUpperCase();
            return (
              pPlan !== 'FREE' &&
              p.cachedQuota?.carbon &&
              p.cachedQuota.carbon !== '--' &&
              p.cachedQuota.carbon !== 'incl.'
            );
          })
      );

      const sortedProfiles = sortProfilesForDisplay(
        profiles,
        activeProfile?.id || activeProfileId,
        claimedSet,
        liveEmail,
        'antigravity'
      );

      const maxHoverDisplay = isUnsavedActive ? 3 : 4;
      const displayProfiles = sortedProfiles.slice(0, maxHoverDisplay);
      const hiddenProfiles = sortedProfiles.slice(maxHoverDisplay);
      const overflowCount = hiddenProfiles.length;
      const hiddenClaimedCount = hiddenProfiles.filter((p) =>
        claimedSet.has(p.id)
      ).length;

      const resolvedRowMetrics = displayProfiles.map((p) => {
        const isActive =
          (liveEmail && p.email.toLowerCase() === liveEmail.toLowerCase()) ||
          (!liveEmail && p.id === (activeProfile?.id || activeProfileId));
        const pNeedsReauth =
          p.authStatus === 'revoked' ||
          p.authStatus === 'expired' ||
          (isActive && activeNeedsReauth);
        const pNeedsVerify =
          !pNeedsReauth &&
          (p.authStatus === 'unverified' || (isActive && activeNeedsVerify));
        const rowPlanHint = p.planOverride || p.cachedQuota?.plan || undefined;
        const rawMetrics =
          isActive && liveMetrics
            ? liveMetrics
            : (pNeedsReauth || pNeedsVerify
                ? p.cachedQuota
                : healExpiredAntigravityMetric(p.cachedQuota, rowPlanHint)) || {
                plan: p.planOverride || 'FREE',
                gemini: '--',
                claudeGpt: '--',
                argon: '--',
                updatedAt: 0
              };
        const sPlan = String(
          p.planOverride || this.sanitizeMetric(rawMetrics.plan) || 'FREE'
        ).toUpperCase();
        return { p, isActive, pNeedsReauth, pNeedsVerify, rawMetrics, sPlan };
      });

      const showDualWindow = Boolean(
        (isUnsavedActive &&
          liveMetrics &&
          (resolveAntigravityPoolWindows(liveMetrics, 'gemini').has5h ||
            (planBadge !== 'FREE' &&
              resolveAntigravityPoolWindows(liveMetrics, 'claude').has5h))) ||
          resolvedRowMetrics.some(({ rawMetrics, sPlan }) => {
            if (resolveAntigravityPoolWindows(rawMetrics, 'gemini').has5h) return true;
            if (sPlan !== 'FREE' && resolveAntigravityPoolWindows(rawMetrics, 'claude').has5h) {
              return true;
            }
            return false;
          })
      );

      const headers = [
        this.padTableCell(''),
        this.padTableCell('Profile'),
        this.padTableCell('Plan')
      ];
      const separators = [':---:', ':---', ':---:'];

      if (showDualWindow) {
        headers.push(this.padTableCell('G&nbsp;5h'), this.padTableCell('G&nbsp;7d'));
        separators.push(':---:', ':---:');
      } else {
        headers.push(this.padTableCell('Gemini'));
        separators.push(':---:');
      }

      if (showClaudeColumn) {
        if (showDualWindow) {
          headers.push(this.padTableCell('C&nbsp;5h'), this.padTableCell('C&nbsp;7d'));
          separators.push(':---:', ':---:');
        } else {
          headers.push(this.padTableCell('Claude'));
          separators.push(':---:');
        }
      }

      if (showExtraCarbonColumn) {
        headers.push(this.padTableCell('Carbon'));
        separators.push(':---:');
      }

      headers.push(this.padTableCell('Snap'));
      separators.push(':---:');

      md.appendMarkdown(`| ${headers.join(' | ')} |\n`);
      md.appendMarkdown(`|${separators.join('|')}|\n`);

      // If an unsaved account is currently active, pin it as row 0 in the matrix
      if (isUnsavedActive && liveEmail) {
        const uPlan =
          liveMetrics?.plan && liveMetrics.plan !== '--'
            ? liveMetrics.plan.toUpperCase()
            : planBadge;
        const uCarbon = this.sanitizeMetric(liveMetrics?.carbon);
        const uRowMuted = activeNeedsReauth || activeNeedsVerify;

        const safeSaveTitle = `Save ${escapeHoverLinkTitle(liveEmail || '')} to vault`;
        const uGeminiCells = renderAntigravityMatrixWindowCells({
          metric: liveMetrics,
          pool: 'gemini',
          showDualWindow,
          bold: true,
          isLight,
          isStale: uRowMuted
        }).map((c) => this.padTableCell(c));
        const uCells = [
          this.padTableCell(`<span style="color:${pal.warnFg};">$(sparkle)</span>`),
          this.padTableCell(
            `**${safeDisplayName}** &nbsp;${activeNeedsReauth ? reauthPills : activeNeedsVerify ? `${verifyPill} &nbsp;${renderHoverPill('UNSAVED', 'warn', isLight)}` : renderHoverPill('UNSAVED', 'warn', isLight)} · [Save](command:charlier.saveProfile "${safeSaveTitle}")`
          ),
          this.padTableCell(
            uPlan === 'UNKNOWN' || uPlan === '--'
              ? `<span style="color:${pal.muted};">--</span>`
              : renderHoverPill(formatPlanBadgeLabel(uPlan), 'plan', isLight)
          ),
          ...uGeminiCells
        ];
        if (showClaudeColumn) {
          const uClaudeCells = renderAntigravityMatrixWindowCells({
            metric: liveMetrics,
            pool: 'claude',
            showDualWindow,
            isUnavailable: uPlan === 'FREE',
            bold: true,
            isLight,
            isStale: uRowMuted
          }).map((c) => this.padTableCell(c));
          uCells.push(...uClaudeCells);
        }
        if (showExtraCarbonColumn) {
          uCells.push(this.padTableCell(renderHoverPct(uCarbon, true, isLight, uRowMuted)));
        }
        uCells.push(
          this.padTableCell(
            activeNeedsReauth
              ? `<span style="color:${pal.crimson};">*stale*</span>`
              : activeNeedsVerify
                ? `<span style="color:${pal.amber};">*verify needed*</span>`
                : '*live*'
          )
        );
        md.appendMarkdown(`| ${uCells.join(' | ')} |\n`);
      }

      const activePools = resolveAntigravityPrimaryPools(
        activeProfile,
        liveMetrics,
        effectiveLiveQuota,
        liveEmail
      );
      const bestStandby: BestStandbyRecommendation | null = resolveBestStandbyProfile({
        provider: 'antigravity',
        profiles,
        activeProfileId: activeProfile?.id || activeProfileId,
        activePlan: planBadge,
        activeMinPct: activePools.minPct,
        activeNeedsAction:
          activeNeedsReauth || activeNeedsVerify || (!activeProfile && !liveEmail),
        activePrimaryPools: { gemini: activePools.gPct, claude: activePools.cPct },
        claimedProfileIds: claimedSet
      });

      const armedRailQueue =
        failoverRail?.enabled && Array.isArray(failoverRail.queue)
          ? sanitizeFailoverRailQueue({
              rawQueue: failoverRail.queue,
              profiles,
              activeProfileId: activeProfile?.id || activeProfileId
            })
          : [];
      const activePlanForRail = pickKnownPlan(
        activeProfile?.planOverride,
        effectiveLiveQuota?.planTier,
        liveMetrics?.plan,
        activeProfile?.cachedQuota?.plan
      );

      const activePoolForHover: AntigravityModelPool | null =
        activeModelPoolOverride !== undefined
          ? activeModelPoolOverride
          : activePlanForRail?.toUpperCase() === 'FREE'
            ? 'gemini'
            : effectiveLiveQuota?.activeModelPool ?? effectiveLiveQuota?.defaultModelPool ?? null;

      for (const { p, isActive, pNeedsReauth, pNeedsVerify, rawMetrics, sPlan } of resolvedRowMetrics) {
        const isClaimed = claimedSet.has(p.id);
        const isNextUp = Boolean(bestStandby && bestStandby.profile.id === p.id);
        const railIdx = !isActive ? armedRailQueue.indexOf(p.id) : -1;
        const railElig =
          railIdx >= 0
            ? isProfileEligibleForFailoverRail({
                provider: 'antigravity',
                activeProfile,
                activePlan: activePlanForRail,
                candidate: p,
                claimedProfileIds: claimedSet
              })
            : null;
        const railReadiness =
          railIdx >= 0 && railElig?.eligible
            ? assessStandbyFailoverReadiness({
                provider: 'antigravity',
                candidate: p,
                thresholdPct: failoverThresholdPct,
                activeModelPool: activePoolForHover
              })
            : null;
        const railPill =
          railIdx >= 0 && railElig?.eligible && railReadiness
            ? ` &nbsp;${renderFailoverHoverPill(railIdx + 1, railReadiness, isLight)}`
            : '';

        const marker = isActive
          ? `<span style="color:${pal.accent};">$(check)</span>`
          : isClaimed
            ? `<span style="color:${pal.warnFg};">$(terminal)</span>`
            : isNextUp
              ? `<span style="color:${pal.emerald};">$(zap)</span>`
              : '&nbsp;';
        const switchUri = `command:charlier.switchProfileDirect?${encodeURIComponent(
          JSON.stringify(p.id)
        )}`;
        const linkTitle = p.email
          ? isClaimed
            ? `CLI claimed (${escapeHoverLinkTitle(p.email)}) - Click to focus terminal or switch IDE`
            : `Switch to ${escapeHoverLinkTitle(p.email)}`
          : '';
        const safeName = this.escapeMarkdownLabel(p.name);
        const cliPill = isClaimed ? ` &nbsp;${renderHoverPill('CLI', 'warn', isLight)}` : '';
        const nextPill = isNextUp ? ` &nbsp;${renderHoverPill('NEXT', 'active', isLight)}` : '';
        const statusPillSuffix = pNeedsReauth
          ? ` &nbsp;${reauthPills}${cliPill}`
          : pNeedsVerify
            ? ` &nbsp;${verifyPill}${cliPill}`
            : `${railPill}${cliPill}${nextPill}`;
        const linkedName = isActive
          ? `**${safeName}** &nbsp;${pNeedsReauth ? reauthPills : pNeedsVerify ? verifyPill : renderHoverPill('ACTIVE', 'active', isLight)}${cliPill}`
          : `[${safeName}](${switchUri} "${linkTitle}")${statusPillSuffix}`;

        const rawCarbon = this.sanitizeMetric(rawMetrics.carbon);
        const sCarbon =
          sPlan === 'FREE' || rawCarbon === 'incl.'
            ? '--'
            : rawCarbon;
        const snapLabel = rawMetrics.updatedAt
          ? `stale · ${this.formatTimeAgo(rawMetrics.updatedAt)}`
          : 'stale';
        const snapText = pNeedsReauth
          ? `<span style="color:${pal.crimson};">*${nbspText(snapLabel)}*</span>`
          : pNeedsVerify
            ? `<span style="color:${pal.amber};">*verify needed*</span>`
            : isActive
              ? `<span style="color:${pal.emerald};">*live*</span>`
              : rawMetrics.updatedAt
                ? `*${nbspText(this.formatTimeAgo(rawMetrics.updatedAt))}*`
                : '*--*';

        const planText =
          sPlan === 'UNKNOWN' || sPlan === '--'
            ? `<span style="color:${pal.muted};">--</span>`
            : renderHoverPill(formatPlanBadgeLabel(sPlan), 'plan', isLight);
        const rowMuted = pNeedsReauth || pNeedsVerify;
        const geminiCells = renderAntigravityMatrixWindowCells({
          metric: rawMetrics,
          pool: 'gemini',
          showDualWindow,
          bold: isActive,
          isLight,
          isStale: rowMuted
        }).map((c) => this.padTableCell(c));
        const claudeCells = renderAntigravityMatrixWindowCells({
          metric: rawMetrics,
          pool: 'claude',
          showDualWindow,
          isUnavailable: sPlan === 'FREE',
          bold: isActive,
          isLight,
          isStale: rowMuted
        }).map((c) => this.padTableCell(c));
        const carbonText = renderHoverPct(sCarbon, isActive, isLight, rowMuted);

        const cells = [
          this.padTableCell(marker),
          this.padTableCell(linkedName),
          this.padTableCell(planText),
          ...geminiCells
        ];

        if (showClaudeColumn) {
          cells.push(...claudeCells);
        }

        if (showExtraCarbonColumn) {
          cells.push(this.padTableCell(carbonText));
        }
        cells.push(this.padTableCell(snapText));

        md.appendMarkdown(`| ${cells.join(' | ')} |\n`);
      }

      if (bestStandby) {
        const bestName = this.escapeMarkdownLabel(bestStandby.profile.name);
        const bestArg = encodeURIComponent(JSON.stringify(bestStandby.profile.id));
        const scoreLabel = bestStandby.isFreeFallback
          ? `Free · ${bestStandby.scorePct}% headroom`
          : `${bestStandby.scorePct}% headroom`;
        md.appendMarkdown(
          `\n<span style="color:${pal.emerald};">$(zap)</span> **Best Standby:** [${bestName}](command:charlier.switchProfileDirect?${bestArg} "Switch Antigravity immediately to ${escapeHoverLinkTitle(bestStandby.profile.name)} (${bestStandby.scorePct}%)") &nbsp;*(${scoreLabel})*\n`
        );
      }

      if (overflowCount > 0) {
        const claimedNote =
          hiddenClaimedCount > 0 ? ` (${hiddenClaimedCount} CLI claimed)` : '';
        md.appendMarkdown(
          `\n*+ ${overflowCount} more account${
            overflowCount > 1 ? 's' : ''
          }${claimedNote} in Cockpit* &nbsp;·&nbsp; [Open Cockpit](command:charlier.openCockpit) &nbsp;·&nbsp; [View all in menu](command:charlier.switchProfile)\n`
        );
      }
    }

    // 3. Footer Links with Provider Switcheroo at the extreme right of Add Account
    md.appendMarkdown(`\n---\n\n`);
    const nbsp = (t: string): string => t.replace(/ /g, '&nbsp;');
    md.appendMarkdown(
      `[$(layout-sidebar-left) ${nbsp('Cockpit')}](command:charlier.openCockpit "Open Charlier Sidebar Cockpit") &nbsp;·&nbsp; ` +
        `[$(arrow-swap) ${nbsp('Switch')}](command:charlier.switchProfile "Open QuickPick switcher") &nbsp;·&nbsp; ` +
        `[$(sync) ${nbsp('Refresh')}](command:charlier.refreshQuota "Refresh all Antigravity accounts") &nbsp;·&nbsp; ` +
        `[$(add) ${nbsp('Add Account')}](command:charlier.addAccount "Add another Antigravity account") &nbsp;&nbsp;│&nbsp;&nbsp; ` +
        `[◀](command:charlier.switchProvider "Flip deck to OpenAI Codex") <span style="color:${pal.accent};">$(charlier-antigravity-star)&nbsp;**Antigravity**</span> &nbsp;·&nbsp; [$(charlier-codex-prompt)&nbsp;${nbsp('Codex')}&nbsp;▶](command:charlier.switchProvider "Flip deck to OpenAI Codex (view only - does not restart extensions)")\n`
    );

    return md;
  }
}
