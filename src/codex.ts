import * as fs from 'fs';
import * as path from 'path';
import * as https from 'https';
import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { execFile, spawn } from 'child_process';
import {
  getActiveCodexAuthPath,
  getActiveCodexConfigPath,
  getCharlierDir,
  getCodexHomeDir,
  getCodexProfilesDir,
  getStateFilePath
} from './constants';
import {
  getProfileCliHomeDir,
  readCodexCliHomeAuthReadOnly,
  syncCodexCliHomeToVault
} from './cli-isolation';
import { KeyringManager, hasLinuxDbusSession } from './keyring';
import { isPidAliveCrossOs } from './vault';
import {
  ActiveProviderId,
  AuthHealthStatus,
  CachedQuotaMetric,
  FailoverRailConfig,
  LiveSessionInfo,
  PrepareNewLoginResult,
  ProfileMetadata,
  QuotaGroup,
  QuotaSummary,
  UserPlanTier
} from './types';
import { formatTimeAgo, renderCompactBar } from './quota';
import {
  assessStandbyFailoverReadiness,
  BestStandbyRecommendation,
  codexMetricForDisplay,
  escapeHoverLinkTitle,
  FAILOVER_DEFAULT_THRESHOLD_PCT,
  formatPlanBadgeLabel,
  getHoverPalette,
  getHoverProviderIconHtml,
  isCodexAppServerProcess,
  isProfileEligibleForFailoverRail,
  percentFromText,
  pickKnownPlan,
  remainingFromUsedPercent,
  renderFailoverHoverPill,
  renderHoverGaugeCell,
  renderHoverPct,
  renderHoverPill,
  resolveBestStandbyProfile,
  resolveCodexForcedCutAutoContinue,
  resolveCodexMidTurnAutoContinue,
  resolveCodexRemountNeeded,
  resolveCodexWindowLayout,
  resolveEffectiveAuthStatus,
  sanitizeFailoverRailQueue,
  sortProfilesForDisplay
} from './quota-values';

const CODEX_OAUTH_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const CODEX_OAUTH_TOKEN_URL = 'https://auth.openai.com/oauth/token';
const CODEX_WHAM_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';

export function readTopLevelCodexCredentialsStore(configText: string): string | null {
  let inSection = false;
  for (const rawLine of configText.split(/\r?\n/)) {
    const stripped = rawLine.replace(/#.*$/, '').trim();
    if (!stripped) continue;
    if (/^\[/.test(stripped)) {
      inSection = true;
      continue;
    }
    if (inSection) continue;
    const match = /^cli_auth_credentials_store\s*=\s*["']([^"']+)["']/.exec(stripped);
    if (match) {
      return match[1].trim().toLowerCase();
    }
  }
  return null;
}

function formatCodexCreditsBalance(rawBalance: unknown): string | undefined {
  if (rawBalance === null || rawBalance === undefined) return undefined;
  const str = String(rawBalance).trim();
  if (!str) return undefined;
  const numeric = Number(str.replace(/^\$+/, '').replace(/,/g, ''));
  if (!Number.isFinite(numeric) || numeric <= 0) return undefined;
  return str.startsWith('$') ? str : `$${str}`;
}

export function parseCodexErrorBody(raw: string): { code?: string; message?: string } {
  try {
    const parsed = JSON.parse(raw);
    const detailObj = parsed?.detail && typeof parsed.detail === 'object' ? parsed.detail : null;
    const detailStr = typeof parsed?.detail === 'string' ? parsed.detail : undefined;
    const code =
      parsed?.error?.code ||
      parsed?.error_code ||
      (typeof parsed?.error === 'string' ? parsed.error : undefined) ||
      detailObj?.code ||
      detailObj?.error_code ||
      parsed?.code;
    const message =
      parsed?.error?.message ||
      parsed?.error_description ||
      detailObj?.message ||
      detailObj?.error_description ||
      detailStr ||
      parsed?.message;
    return {
      code: typeof code === 'string' && code.trim() ? code.trim() : undefined,
      message: typeof message === 'string' && message.trim() ? message.trim() : undefined
    };
  } catch {
    return {};
  }
}

export function isTerminalCodexError(statusCode?: number, code?: string, message?: string): boolean {
  const c = (code || '').toLowerCase();
  const m = (message || '').toLowerCase();
  if (
    c === 'token_revoked' ||
    c === 'token_invalidated' ||
    c === 'invalid_grant' ||
    c === 'invalid_client' ||
    c === 'refresh_token_reused' ||
    c === 'refresh_token_expired' ||
    c === 'account_deactivated' ||
    c === 'workspace_deactivated' ||
    c === 'deactivated_workspace' ||
    c === 'account_suspended' ||
    c === 'user_deactivated' ||
    c === 'signed_out' ||
    c === 'unauthorized'
  ) {
    return true;
  }
  if (
    m.includes('invalidated oauth token') ||
    m.includes('token has been revoked') ||
    m.includes('refresh token has already been used') ||
    m.includes('account has been deactivated') ||
    m.includes('workspace has been deactivated') ||
    m.includes('account suspended') ||
    (m.includes('refresh token') && (m.includes('invalid') || m.includes('expired')))
  ) {
    return true;
  }
  return statusCode === 401 && c !== 'rate_limit_exceeded';
}

export function classifyCodexAuthFailure(
  whamErr: any,
  refreshErr: any,
  skipPlain401Revoke = false
): { authStatus: AuthHealthStatus; code?: string; message?: string } | null {
  const refreshStatus = refreshErr?.statusCode as number | undefined;
  const refreshCode = refreshErr?.code as string | undefined;
  const refreshMsg = (refreshErr?.detailMessage || refreshErr?.message) as string | undefined;

  if (
    refreshStatus === 401 ||
    isTerminalCodexError(refreshStatus, refreshCode, refreshMsg)
  ) {
    return {
      authStatus: 'revoked',
      code: refreshCode || whamErr?.code || `http_${refreshStatus || 401}`,
      message: refreshMsg || whamErr?.detailMessage || whamErr?.message
    };
  }

  const whamStatus = whamErr?.statusCode as number | undefined;
  const whamCode = whamErr?.code as string | undefined;
  const whamMsg = (whamErr?.detailMessage || whamErr?.message) as string | undefined;
  const isTerminalWhamCodeOrMsg = isTerminalCodexError(undefined, whamCode, whamMsg);

  if (isTerminalWhamCodeOrMsg) {
    return {
      authStatus: 'revoked',
      code: whamCode || (whamStatus ? `http_${whamStatus}` : 'token_revoked'),
      message: whamMsg
    };
  }

  if (
    whamStatus === 403 &&
    /deactivat|suspend|revok|ban|sign.?in|account.*disabled|workspace.*disabled/i.test(
      `${whamCode || ''} ${whamMsg || ''}`
    )
  ) {
    return {
      authStatus: 'revoked',
      code: whamCode || 'http_403',
      message: whamMsg || 'Workspace or account access denied.'
    };
  }

  if (!skipPlain401Revoke && whamStatus === 401 && !refreshErr) {
    return {
      authStatus: 'revoked',
      code: whamCode || 'http_401',
      message: whamMsg
    };
  }

  return null;
}

export interface DecodedCodexAuth {
  authMode: 'chatgpt' | 'apikey';
  email: string | null;
  name: string | null;
  accountId: string | null;
  organizationId: string | null;
  userId: string | null;
  planTier: UserPlanTier;
  accessToken: string | null;
  refreshToken: string | null;
  idToken: string | null;
  tokenExpiryDate: number | null;
  isExpired: boolean;
  rawAuthJson: any;
}

function decodeJwtPayload(jwtStr: string | undefined | null): any | null {
  if (!jwtStr || typeof jwtStr !== 'string') return null;
  const parts = jwtStr.split('.');
  if (parts.length < 2) return null;
  try {
    let base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    while (base64.length % 4 !== 0) {
      base64 += '=';
    }
    const jsonStr = Buffer.from(base64, 'base64').toString('utf8');
    return JSON.parse(jsonStr);
  } catch {
    return null;
  }
}

function sleepSyncBackoffCodex(ms: number): void {
  if (ms <= 0) return;
  try {
    if (typeof SharedArrayBuffer === 'function' && typeof Atomics?.wait === 'function') {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    }
  } catch {}
}

const INTERACTIVE_DYNAMIC_QUESTION_TOOLS = new Set([
  'request_option_picker',
  'request_onboarding_input',
  'request_environment_input',
  'setup_codex_step'
]);

function classifyInteractiveServerRequest(
  method: string,
  params?: any
): 'question' | 'approval' | null {
  if (!method) return null;
  if (
    method === 'item/tool/requestUserInput' ||
    method === 'item/tool/requestOptionPicker' ||
    method.endsWith('/requestUserInput') ||
    method.endsWith('/requestOptionPicker')
  ) {
    return 'question';
  }
  if (method === 'item/tool/call') {
    const toolName =
      typeof params?.tool === 'string'
        ? params.tool.trim()
        : typeof params?.name === 'string'
          ? params.name.trim()
          : '';
    if (toolName && INTERACTIVE_DYNAMIC_QUESTION_TOOLS.has(toolName)) {
      if (toolName === 'setup_codex_step' && params?.arguments?.step === 'complete') {
        return null;
      }
      return 'question';
    }
    return null;
  }
  if (
    method === 'mcpServer/elicitation/request' ||
    method === 'execCommandApproval' ||
    method === 'applyPatchApproval' ||
    method.endsWith('/requestApproval') ||
    method.endsWith('/elicitation/request')
  ) {
    return 'approval';
  }
  return null;
}

function isInteractiveServerRequestMethod(method: string, params?: any): boolean {
  return classifyInteractiveServerRequest(method, params) !== null;
}

export function normalizeCodexPlanTier(rawPlan: string | undefined | null, authMode?: string): UserPlanTier {
  if (authMode === 'apikey') return 'API_KEY';
  const p = String(rawPlan || '').toLowerCase().trim();
  if (!p || p === 'unknown' || p === '--') return 'UNKNOWN';
  if (
    p === 'free' ||
    p === 'free_workspace' ||
    p === 'family_basic_free' ||
    p === 'guest' ||
    p.endsWith('_free')
  ) {
    return 'FREE';
  }
  if (p === 'go' || p.startsWith('go_') || p.endsWith('_go')) {
    return 'GO';
  }
  if (
    p === 'plus' ||
    p === 'edu_plus' ||
    p === 'sci_plus' ||
    p === 'family_plus' ||
    p === 'family_basic' ||
    p === 'family_premium' ||
    p.startsWith('plus_') ||
    p.endsWith('_plus')
  ) {
    return 'PLUS';
  }
  if (
    p === 'promax' ||
    p === 'pro_max' ||
    p === 'sci_promax' ||
    p.startsWith('promax_') ||
    p.startsWith('pro_max_') ||
    p.endsWith('_promax') ||
    p.endsWith('_pro_max')
  ) {
    return 'PRO_MAX';
  }
  if (
    p === 'prolite' ||
    p === 'pro_lite' ||
    p === 'self_serve_business_prolite' ||
    p === 'sci_prolite' ||
    p === 'rosalind_academic_prolite' ||
    p.startsWith('prolite_') ||
    p.startsWith('pro_lite_') ||
    p.endsWith('_prolite') ||
    p.endsWith('_pro_lite')
  ) {
    return 'PRO_LITE';
  }
  if (
    p === 'pro' ||
    p === 'edu_pro' ||
    p.startsWith('pro_') ||
    p.endsWith('_pro')
  ) {
    return 'PRO';
  }
  if (
    p === 'team' ||
    p === 'business' ||
    p === 'self_serve_business_usage_based' ||
    p === 'self_serve_business' ||
    p.startsWith('team_') ||
    p.endsWith('_team') ||
    p.startsWith('business_') ||
    p.endsWith('_business')
  ) {
    return 'TEAM';
  }
  if (
    p === 'enterprise' ||
    p === 'hc' ||
    p === 'hc26' ||
    p === 'hc_consumption' ||
    p === 'ent26' ||
    p === 'finserv' ||
    p === 'law' ||
    p === 'quorum' ||
    p === 'deprecated_enterprise' ||
    p.startsWith('enterprise_') ||
    p.endsWith('_enterprise')
  ) {
    return 'ENTERPRISE';
  }
  if (
    p === 'edu' ||
    p === 'education' ||
    p === 'sci' ||
    p === 'rosalind_academic' ||
    p === 'k12' ||
    p === 'deprecated_edu' ||
    p.startsWith('edu_') ||
    p.endsWith('_edu') ||
    p.startsWith('k12_')
  ) {
    return 'EDU';
  }
  if (p.includes('free')) return 'FREE';
  return 'UNKNOWN';
}

export function formatCodexTierLabel(planTier: UserPlanTier): QuotaSummary['tier'] {
  switch (planTier) {
    case 'FREE':
      return 'Free Tier';
    case 'GO':
      return 'Go Plan';
    case 'PLUS':
      return 'Plus Plan';
    case 'PRO_LITE':
      return 'Pro Lite';
    case 'PRO':
      return 'Pro Plan';
    case 'PRO_MAX':
      return 'Pro Max';
    case 'ULTRA_LITE':
      return 'Ultra Lite';
    case 'ULTRA':
      return 'Ultra Plan';
    case 'TEAM':
      return 'Team Plan';
    case 'ENTERPRISE':
      return 'Enterprise';
    case 'EDU':
      return 'Edu Plan';
    case 'API_KEY':
      return 'API Key';
    case 'UNKNOWN':
      return 'Standard';
    default:
      return 'Plus Plan';
  }
}

export function parseCodexAuthObject(raw: any): DecodedCodexAuth | null {
  if (!raw || typeof raw !== 'object') return null;

  const authMode: 'chatgpt' | 'apikey' =
    raw.auth_mode === 'apikey' || (!raw.tokens && typeof raw.OPENAI_API_KEY === 'string')
      ? 'apikey'
      : 'chatgpt';

  if (authMode === 'apikey') {
    const rawKey = typeof raw.OPENAI_API_KEY === 'string' ? raw.OPENAI_API_KEY.trim() : '';
    const keyHash = rawKey
      ? crypto.createHash('sha256').update(rawKey, 'utf8').digest('hex').slice(0, 16)
      : '';
    const keyPreview =
      rawKey.length > 8
        ? `${rawKey.slice(0, 7)}...${rawKey.slice(-4)}`
        : rawKey
          ? `apikey-${keyHash.slice(0, 6)}@openai.com`
          : 'apikey@openai.com';
    return {
      authMode: 'apikey',
      email: keyPreview,
      name: 'OpenAI API Key',
      accountId: keyHash ? `apikey:${keyHash}` : null,
      organizationId: null,
      userId: null,
      planTier: 'API_KEY',
      accessToken: raw.OPENAI_API_KEY || null,
      refreshToken: null,
      idToken: null,
      tokenExpiryDate: null,
      isExpired: false,
      rawAuthJson: raw
    };
  }

  const tokens = raw.tokens;
  if (!tokens || typeof tokens !== 'object') return null;

  const accessToken = typeof tokens.access_token === 'string' ? tokens.access_token : null;
  const refreshToken = typeof tokens.refresh_token === 'string' ? tokens.refresh_token : null;
  const idToken = typeof tokens.id_token === 'string' ? tokens.id_token : null;

  const accessClaims = decodeJwtPayload(accessToken);
  const idClaims = decodeJwtPayload(idToken);

  const accessAuth = accessClaims?.['https://api.openai.com/auth'] || {};
  const accessProfile = accessClaims?.['https://api.openai.com/profile'] || {};
  const idAuth = idClaims?.['https://api.openai.com/auth'] || {};

  const email =
    accessProfile.email ||
    idClaims?.email ||
    accessClaims?.email ||
    null;

  const name =
    accessProfile.name ||
    idClaims?.name ||
    null;

  const accountId =
    tokens.account_id ||
    accessAuth.chatgpt_account_id ||
    idAuth.chatgpt_account_id ||
    null;

  const organizationId =
    accessAuth.poid ||
    idAuth.poid ||
    null;

  const userId =
    accessAuth.chatgpt_user_id ||
    idAuth.chatgpt_user_id ||
    accessAuth.user_id ||
    idAuth.user_id ||
    null;

  const rawPlanType =
    accessAuth.chatgpt_plan_type ||
    idAuth.chatgpt_plan_type ||
    null;

  const planTier = normalizeCodexPlanTier(rawPlanType, authMode);

  const expSeconds = typeof accessClaims?.exp === 'number' ? accessClaims.exp : null;
  const tokenExpiryDate = expSeconds ? expSeconds * 1000 : null;
  const hasRefreshToken = Boolean(refreshToken && refreshToken.trim().length > 0);
  const isExpired = !hasRefreshToken && tokenExpiryDate !== null && tokenExpiryDate < Date.now();

  return {
    authMode,
    email,
    name,
    accountId,
    organizationId,
    userId,
    planTier,
    accessToken,
    refreshToken,
    idToken,
    tokenExpiryDate,
    isExpired,
    rawAuthJson: raw
  };
}

export function formatSecondsCountdown(seconds: number | undefined | null): string {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) {
    return '';
  }
  const totalMins = Math.max(1, Math.floor(seconds / 60));
  const days = Math.floor(totalMins / (60 * 24));
  const hours = Math.floor((totalMins % (60 * 24)) / 60);
  const mins = totalMins % 60;

  if (days > 0) {
    return `${days}d ${hours}h`;
  }
  if (hours > 0) {
    return `${hours}h ${mins}m`;
  }
  return `${mins}m`;
}

export function healExpiredCodexMetric(metric: CachedQuotaMetric | undefined): CachedQuotaMetric | undefined {
  if (!metric) return undefined;
  const now = Date.now();
  const existingPreHeal = (metric as any).__codexPreHeal as
    | { pct5h: number | null; pct7d: number | null }
    | undefined;
  const preHeal = existingPreHeal ?? {
    pct5h: percentFromText(metric.codex5h),
    pct7d: percentFromText(metric.codex7d)
  };
  const healed = { ...metric };
  let didHealPrimary = Boolean(existingPreHeal);

  if (typeof healed.codex5hResetAtMs === 'number' && healed.codex5hResetAtMs > 0) {
    if (healed.codex5hResetAtMs <= now) {
      healed.codex5h = '100%';
      healed.codex5hReset = undefined;
      didHealPrimary = true;
    } else if (percentFromText(healed.codex5h) === 100) {
      healed.codex5hReset = undefined;
    } else {
      healed.codex5hReset = formatSecondsCountdown((healed.codex5hResetAtMs - now) / 1000);
    }
  }

  if (typeof healed.codex7dResetAtMs === 'number' && healed.codex7dResetAtMs > 0) {
    if (healed.codex7dResetAtMs <= now) {
      healed.codex7d = '100%';
      healed.codex7dReset = undefined;
      didHealPrimary = true;
    } else if (percentFromText(healed.codex7d) === 100) {
      healed.codex7dReset = undefined;
    } else {
      healed.codex7dReset = formatSecondsCountdown((healed.codex7dResetAtMs - now) / 1000);
    }
  }

  if (typeof healed.codexCodeReviewResetAtMs === 'number' && healed.codexCodeReviewResetAtMs > 0) {
    if (healed.codexCodeReviewResetAtMs <= now) {
      healed.codexCodeReview = '100%';
      healed.codexCodeReviewReset = undefined;
    } else if (percentFromText(healed.codexCodeReview) === 100) {
      healed.codexCodeReviewReset = undefined;
    } else {
      healed.codexCodeReviewReset = formatSecondsCountdown(
        (healed.codexCodeReviewResetAtMs - now) / 1000
      );
    }
  }

  if (healed.codex5h) healed.gemini = healed.codex5h;
  if (healed.codex7d) healed.claudeGpt = healed.codex7d;
  if (healed.codexCodeReview) healed.argon = healed.codexCodeReview;

  if (didHealPrimary) {
    Object.defineProperty(healed, '__codexPreHeal', {
      value: preHeal,
      enumerable: false,
      configurable: true
    });
  }

  return healed;
}

export class CodexVault {
  private liveSessionCache: {
    info: LiveSessionInfo;
    decoded: DecodedCodexAuth | null;
    timestamp: number;
    statKey: string;
  } | null = null;
  private readonly CACHE_TTL_MS = 4000;

  constructor() {
    this.ensureDirectories();
  }

  private ensureDirectories(): void {
    const profilesDir = getCodexProfilesDir();
    if (!fs.existsSync(profilesDir)) {
      fs.mkdirSync(profilesDir, { recursive: true, mode: 0o700 });
    }
  }

  public invalidateLiveSessionCache(): void {
    this.liveSessionCache = null;
  }

  private getActiveAuthStatKey(): string {
    const authPath = getActiveCodexAuthPath();
    const configPath = getActiveCodexConfigPath();
    let authKey = 'missing';
    try {
      const st = fs.statSync(authPath);
      authKey = `${st.mtimeMs}:${st.size}`;
    } catch {}
    let cfgKey = 'nocfg';
    try {
      const cst = fs.statSync(configPath);
      cfgKey = `${cst.mtimeMs}:${cst.size}`;
    } catch {}
    return `${authKey}|${cfgKey}`;
  }

  private writeFileAtomic(targetPath: string, content: string | Buffer): void {
    const dir = path.dirname(targetPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const unique = `${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
    const tmpPath = `${targetPath}.${unique}.tmp`;
    fs.writeFileSync(tmpPath, content, { mode: 0o600 });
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
            sleepSyncBackoffCodex(retryDelays[attempt]);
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

  public resolveCodexKeyringAccounts(): { storeMode: string | null; hashes: string[]; primaryAccount: string } {
    const configPath = getActiveCodexConfigPath();
    if (!fs.existsSync(configPath)) {
      return { storeMode: null, hashes: [], primaryAccount: '' };
    }
    let storeMode: string | null = null;
    try {
      storeMode = readTopLevelCodexCredentialsStore(fs.readFileSync(configPath, 'utf8'));
    } catch {
      return { storeMode: null, hashes: [], primaryAccount: '' };
    }
    if (storeMode !== 'keyring' && storeMode !== 'auto') {
      return { storeMode, hashes: [], primaryAccount: '' };
    }
    const codexHome = getCodexHomeDir();
    const canonical = fs.existsSync(codexHome)
      ? typeof fs.realpathSync.native === 'function'
        ? fs.realpathSync.native(codexHome)
        : fs.realpathSync(codexHome)
      : codexHome;
    const candidatePaths = new Set<string>([canonical]);
    if (process.platform === 'win32') {
      const normalizedDrive = /^[a-z]:/.test(canonical)
        ? canonical[0].toUpperCase() + canonical.slice(1)
        : canonical;
      candidatePaths.add(normalizedDrive);
      for (const p of Array.from(candidatePaths)) {
        if (!p.startsWith('\\\\?\\')) {
          if (p.startsWith('\\\\')) {
            candidatePaths.add(`\\\\?\\UNC\\${p.slice(2)}`);
          } else {
            candidatePaths.add(`\\\\?\\${p}`);
          }
        }
      }
    }
    const orderedPaths = Array.from(candidatePaths);
    const primaryPath =
      process.platform === 'win32'
        ? orderedPaths.find((p) => p.startsWith('\\\\?\\') && /^\\\\\?\\[A-Z]:/.test(p)) ||
          orderedPaths.find((p) => p.startsWith('\\\\?\\')) ||
          orderedPaths[0]
        : orderedPaths[0];
    const hashes = orderedPaths.map((p) =>
      crypto.createHash('sha256').update(p, 'utf8').digest('hex').slice(0, 16)
    );
    const primaryHash = crypto
      .createHash('sha256')
      .update(primaryPath, 'utf8')
      .digest('hex')
      .slice(0, 16);
    return { storeMode, hashes, primaryAccount: `cli|${primaryHash}` };
  }

  public readDecodedActiveAuth(): DecodedCodexAuth | null {
    const authPath = getActiveCodexAuthPath();
    const readFromDisk = (): DecodedCodexAuth | null => {
      if (!fs.existsSync(authPath)) return null;
      try {
        const raw = JSON.parse(fs.readFileSync(authPath, 'utf8'));
        return parseCodexAuthObject(raw);
      } catch {
        return null;
      }
    };
    const readFromKeyring = (kr: {
      storeMode: string | null;
      hashes: string[];
      primaryAccount: string;
    }): DecodedCodexAuth | null => {
      try {
        const km = new KeyringManager();
        const accountsToTry = Array.from(
          new Set([kr.primaryAccount, ...kr.hashes.map((h) => `cli|${h}`)])
        ).filter(Boolean);
        for (const acct of accountsToTry) {
          const secret = km.readGenericEntry('Codex Auth', acct);
          if (secret) {
            try {
              const parsed = JSON.parse(secret);
              const decoded = parseCodexAuthObject(parsed);
              if (decoded) return decoded;
            } catch {}
          }
        }
      } catch {}
      return null;
    };

    // Cross-OS parity: when `~/.codex/config.toml` sets `cli_auth_credentials_store = "keyring"`,
    // the OS keyring (`Codex Auth` / `cli|<h16>`) is authoritative ahead of any stale `auth.json` on disk.
    let kr: { storeMode: string | null; hashes: string[]; primaryAccount: string } = {
      storeMode: null,
      hashes: [],
      primaryAccount: ''
    };
    try {
      kr = this.resolveCodexKeyringAccounts();
    } catch {}

    if (kr.storeMode === 'keyring') {
      const fromKeyring = readFromKeyring(kr);
      if (fromKeyring) return fromKeyring;
      return readFromDisk();
    }

    const fromDisk = readFromDisk();
    if (fromDisk) return fromDisk;

    if (kr.storeMode === 'auto') {
      return readFromKeyring(kr);
    }
    return null;
  }

  public getLiveSessionInfo(forceRefresh = false): LiveSessionInfo {
    const statKey = this.getActiveAuthStatKey();
    if (
      !forceRefresh &&
      this.liveSessionCache &&
      this.liveSessionCache.statKey === statKey &&
      Date.now() - this.liveSessionCache.timestamp < this.CACHE_TTL_MS
    ) {
      return this.liveSessionCache.info;
    }

    const decoded = this.readDecodedActiveAuth();
    const info: LiveSessionInfo = decoded
      ? {
          email: decoded.email,
          accountId: decoded.accountId,
          organizationId: decoded.organizationId,
          userId: decoded.userId,
          planTier: decoded.planTier,
          authMode: decoded.authMode,
          hasOAuthCreds: Boolean(decoded.accessToken),
          tokenExpiryDate: decoded.tokenExpiryDate,
          isExpired: decoded.isExpired
        }
      : {
          email: null,
          accountId: null,
          organizationId: null,
          userId: null,
          planTier: undefined,
          authMode: undefined,
          hasOAuthCreds: false,
          tokenExpiryDate: null,
          isExpired: false
        };

    this.liveSessionCache = { info, decoded, timestamp: Date.now(), statKey };
    return info;
  }

  public listProfiles(): ProfileMetadata[] {
    this.ensureDirectories();
    const profilesDir = getCodexProfilesDir();
    const entries = fs.readdirSync(profilesDir, { withFileTypes: true });
    const profiles: ProfileMetadata[] = [];

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const folderPath = path.join(profilesDir, entry.name);
      const metaPath = path.join(folderPath, 'metadata.json');
      const authPath = path.join(folderPath, 'auth.json');
      if (!fs.existsSync(metaPath)) continue;
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as ProfileMetadata;
        const emailNorm = (meta.email || '').trim();
        if ((!emailNorm || emailNorm === 'Unknown') && !fs.existsSync(authPath)) {
          try {
            fs.rmSync(folderPath, { recursive: true, force: true });
          } catch {}
          continue;
        }
        meta.provider = 'codex';
        const isBusted = meta.authStatus === 'revoked' || meta.authStatus === 'expired';
        if (meta.cachedQuota && !isBusted) {
          meta.cachedQuota = healExpiredCodexMetric(meta.cachedQuota);
        }
        profiles.push(meta);
      } catch {}
    }

    const hasAuthCredentials = (profId: string): boolean => {
      try {
        const authFile = path.join(profilesDir, profId, 'auth.json');
        if (!fs.existsSync(authFile)) return false;
        const parsed = JSON.parse(fs.readFileSync(authFile, 'utf8'));
        return Boolean(
          parsed?.tokens?.refresh_token ||
            parsed?.tokens?.access_token ||
            (typeof parsed?.OPENAI_API_KEY === 'string' && parsed.OPENAI_API_KEY.trim())
        );
      } catch {
        return false;
      }
    };

    profiles.sort((a, b) => {
      const aCred = hasAuthCredentials(a.id) ? 1 : 0;
      const bCred = hasAuthCredentials(b.id) ? 1 : 0;
      if (bCred !== aCred) return bCred - aCred;
      return b.updatedAt - a.updatedAt;
    });

    const seenKeys = new Map<string, string>();
    const deduped: ProfileMetadata[] = [];
    const prunedMap = new Map<string, string>();
    for (const p of profiles) {
      const key = p.accountId
        ? `acc:${p.accountId}`
        : `email:${(p.email || '').trim().toLowerCase()}`;
      if (key === 'email:' || key === 'email:unknown') {
        deduped.push(p);
        continue;
      }
      const winnerId = seenKeys.get(key);
      if (!winnerId) {
        seenKeys.set(key, p.id);
        deduped.push(p);
      } else if (!fs.existsSync(getProfileCliHomeDir('codex', p.id))) {
        try {
          fs.rmSync(path.join(profilesDir, p.id), { recursive: true, force: true });
          prunedMap.set(p.id, winnerId);
        } catch {}
      }
    }

    if (prunedMap.size > 0) {
      try {
        const statePath = getStateFilePath();
        if (fs.existsSync(statePath)) {
          const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
          let changed = false;
          if (state?.activeCodexProfileId && prunedMap.has(state.activeCodexProfileId)) {
            state.activeCodexProfileId = prunedMap.get(state.activeCodexProfileId);
            changed = true;
          }
          const rail = state?.failoverRail?.codex;
          if (rail && Array.isArray(rail.queue) && rail.queue.some((id: string) => prunedMap.has(id))) {
            const seenQ = new Set<string>();
            const nextQueue: string[] = [];
            for (const id of rail.queue) {
              const mapped = prunedMap.get(id) ?? id;
              if (!seenQ.has(mapped)) {
                seenQ.add(mapped);
                nextQueue.push(mapped);
              }
            }
            state.failoverRail.codex = { ...rail, queue: nextQueue };
            changed = true;
          }
          if (changed) {
            this.writeFileAtomic(statePath, JSON.stringify(state, null, 2));
          }
        }
      } catch {}
    }

    return deduped;
  }

  /**
   * Disambiguates multi-workspace Codex sessions by matching `accountId` first,
   * falling back to canonical email when `accountId` is absent.
   */
  public findMatchingProfile(session: { accountId?: string | null; email?: string | null }): ProfileMetadata | null {
    const profiles = this.listProfiles();
    if (session.accountId) {
      const byAcc = profiles.find(p => p.accountId && p.accountId === session.accountId);
      if (byAcc) return byAcc;
    }
    if (session.email) {
      const targetEmail = session.email.toLowerCase().trim();
      // Only match by email if neither has a conflicting accountId
      const byEmail = profiles.find(
        p =>
          p.email.toLowerCase().trim() === targetEmail &&
          (!session.accountId || !p.accountId || p.accountId === session.accountId)
      );
      if (byEmail) return byEmail;
    }
    return null;
  }

  private slugify(name: string): string {
    const base = name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
    return base || `codex-${Date.now()}`;
  }

  public saveAuthObjectAsProfile(
    rawAuthJson: any,
    customLabel?: string,
    existingId?: string,
    preservedQuota?: CachedQuotaMetric,
    authHealthHint?: {
      authStatus?: AuthHealthStatus;
      authErrorCode?: string;
      authErrorMessage?: string;
    }
  ): ProfileMetadata {
    this.ensureDirectories();
    const decoded = parseCodexAuthObject(rawAuthJson);
    if (!decoded || (!decoded.email && !decoded.accountId)) {
      throw new Error('No active OpenAI Codex session found in ~/.codex/auth.json.');
    }
    const effectiveEmail = decoded.email || `${decoded.accountId}@codex.local`;

    const existing = existingId
      ? this.listProfiles().find(p => p.id === existingId) || null
      : this.findMatchingProfile({ accountId: decoded.accountId, email: effectiveEmail });

    const now = Date.now();
    const fallbackLabel = decoded.email ? decoded.email.split('@')[0] : decoded.accountId || 'codex';
    const id = existing ? existing.id : this.generateUniqueId(customLabel || fallbackLabel);
    const name = customLabel?.trim() || existing?.name || fallbackLabel;

    const profileDir = path.join(getCodexProfilesDir(), id);
    if (!fs.existsSync(profileDir)) {
      fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    }

    const authFilePath = path.join(profileDir, 'auth.json');
    let sameStoredTokens = false;
    let sameRefreshOrKey = false;
    if (existing && fs.existsSync(authFilePath)) {
      try {
        const prevRaw = JSON.parse(fs.readFileSync(authFilePath, 'utf8'));
        const prevKey =
          typeof prevRaw?.OPENAI_API_KEY === 'string' ? prevRaw.OPENAI_API_KEY.trim() : '';
        const nextKey =
          typeof rawAuthJson?.OPENAI_API_KEY === 'string' ? rawAuthJson.OPENAI_API_KEY.trim() : '';
        const prevRt =
          typeof prevRaw?.tokens?.refresh_token === 'string' ? prevRaw.tokens.refresh_token.trim() : '';
        const nextRt =
          typeof rawAuthJson?.tokens?.refresh_token === 'string' ? rawAuthJson.tokens.refresh_token.trim() : '';
        sameStoredTokens = Boolean(
          (prevRaw?.tokens?.access_token &&
            prevRaw.tokens.access_token === rawAuthJson?.tokens?.access_token &&
            prevRt === nextRt) ||
            (prevKey && prevKey === nextKey)
        );
        sameRefreshOrKey = Boolean(
          (prevRt && nextRt && prevRt === nextRt) ||
            (!prevRt && !nextRt && decoded.authMode !== 'apikey') ||
            (prevKey && prevKey === nextKey)
        );
      } catch {}
    }

    this.writeFileAtomic(authFilePath, JSON.stringify(rawAuthJson, null, 2));

    const defaultQuota: CachedQuotaMetric = preservedQuota ||
      existing?.cachedQuota || {
        plan: decoded.planTier,
        gemini: '--',
        claudeGpt: '--',
        argon: '--',
        codex5h: '--',
        codex7d: '--',
        updatedAt: 0
      };

    const hintBroken =
      authHealthHint?.authStatus === 'revoked' || authHealthHint?.authStatus === 'expired';
    const existingBroken =
      existing?.authStatus === 'revoked' || existing?.authStatus === 'expired';
    const keepExistingBroken = Boolean(
      !hintBroken && existingBroken && (sameStoredTokens || sameRefreshOrKey)
    );
    const preservedAuthStatus: AuthHealthStatus = hintBroken
      ? authHealthHint!.authStatus!
      : keepExistingBroken
        ? existing!.authStatus!
        : decoded.isExpired
          ? 'expired'
          : sameStoredTokens && existing?.authStatus
            ? existing.authStatus
            : 'ok';
    const resolvedErrCode = hintBroken
      ? authHealthHint?.authErrorCode || existing?.authErrorCode
      : keepExistingBroken || sameStoredTokens
        ? existing?.authErrorCode
        : decoded.isExpired
          ? 'missing_refresh_token'
          : undefined;
    const resolvedErrMsg = hintBroken
      ? authHealthHint?.authErrorMessage || existing?.authErrorMessage
      : keepExistingBroken || sameStoredTokens
        ? existing?.authErrorMessage
        : decoded.isExpired
          ? 'Access token expired and no refresh token is stored.'
          : undefined;

    const metadata: ProfileMetadata = {
      id,
      provider: 'codex',
      name,
      email: effectiveEmail,
      accountId: decoded.accountId || undefined,
      organizationId: decoded.organizationId || undefined,
      userId: decoded.userId || undefined,
      authMode: decoded.authMode,
      createdAt: existing ? existing.createdAt : now,
      updatedAt: now,
      tokenExpiryDate: decoded.tokenExpiryDate || undefined,
      planOverride: existing?.planOverride,
      cachedQuota: defaultQuota,
      authStatus: preservedAuthStatus,
      authCheckedAt:
        keepExistingBroken || sameStoredTokens ? existing?.authCheckedAt || now : now,
      ...(resolvedErrCode ? { authErrorCode: resolvedErrCode } : {}),
      ...(resolvedErrMsg ? { authErrorMessage: resolvedErrMsg } : {})
    };

    this.writeFileAtomic(path.join(profileDir, 'metadata.json'), JSON.stringify(metadata, null, 2));
    this.invalidateLiveSessionCache();
    return metadata;
  }

  private generateUniqueId(baseLabel: string): string {
    const baseSlug = this.slugify(baseLabel);
    let candidate = baseSlug;
    let counter = 2;
    while (fs.existsSync(path.join(getCodexProfilesDir(), candidate))) {
      candidate = `${baseSlug}-${counter}`;
      counter++;
    }
    return candidate;
  }

  public saveCurrentAsProfile(
    customLabel?: string,
    liveMetric?: CachedQuotaMetric | null,
    authHealthHint?: {
      authStatus?: AuthHealthStatus;
      authErrorCode?: string;
      authErrorMessage?: string;
    }
  ): ProfileMetadata {
    const decoded = this.readDecodedActiveAuth();
    if (!decoded || !decoded.rawAuthJson) {
      throw new Error(
        'No active Codex session found in ~/.codex/auth.json or OS keyring. Please sign in to Codex first.'
      );
    }
    return this.saveAuthObjectAsProfile(
      decoded.rawAuthJson,
      customLabel,
      undefined,
      liveMetric || undefined,
      authHealthHint
    );
  }

  /**
   * Automatically saves the active `~/.codex/auth.json` into the vault when it belongs to an
   * account not yet tracked in the vault (so Switch / CLI Only never clobbers an unsaved session).
   * If it matches an existing vault profile, syncs fresh active tokens into it instead and returns null.
   */
  public autoSaveUnsavedActiveSession(
    liveMetric?: CachedQuotaMetric | null,
    authHealthHint?: {
      authStatus?: AuthHealthStatus;
      authErrorCode?: string;
      authErrorMessage?: string;
    }
  ): ProfileMetadata | null {
    const currentDecoded = this.readDecodedActiveAuth();
    if (!currentDecoded || (!currentDecoded.email && !currentDecoded.accountId)) {
      return null;
    }
    const existing = this.findMatchingProfile({
      accountId: currentDecoded.accountId,
      email: currentDecoded.email
    });
    if (existing) {
      this.syncActiveCredentialsToProfile(
        existing.id,
        currentDecoded.rawAuthJson,
        currentDecoded,
        authHealthHint
      );
      if (liveMetric && liveMetric.updatedAt > (existing.cachedQuota?.updatedAt || 0)) {
        this.updateProfileCachedQuota(existing.id, liveMetric);
      }
      return null;
    }
    if (!currentDecoded.email) {
      return null;
    }
    return this.saveAuthObjectAsProfile(
      currentDecoded.rawAuthJson,
      undefined,
      undefined,
      liveMetric || undefined,
      authHealthHint
    );
  }

  public updateProfileCachedQuota(profileId: string, quota: CachedQuotaMetric): void {
    const profileDir = path.join(getCodexProfilesDir(), profileId);
    const metaPath = path.join(profileDir, 'metadata.json');
    if (!fs.existsSync(metaPath)) return;
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as ProfileMetadata;
      const existingUpdatedAt = meta.cachedQuota?.updatedAt ?? 0;
      const incomingUpdatedAt = quota.updatedAt ?? 0;
      if (existingUpdatedAt > 0 && incomingUpdatedAt > 0 && incomingUpdatedAt < existingUpdatedAt) {
        return;
      }
      meta.cachedQuota = {
        ...quota,
        plan: meta.planOverride || quota.plan
      };
      this.writeFileAtomic(metaPath, JSON.stringify(meta, null, 2));
    } catch {}
  }

  public updateProfileAuthHealth(
    profileId: string,
    health: {
      authStatus: AuthHealthStatus;
      authErrorCode?: string;
      authErrorMessage?: string;
      authCheckedAt?: number;
    }
  ): boolean {
    const profileDir = path.join(getCodexProfilesDir(), profileId);
    const metaPath = path.join(profileDir, 'metadata.json');
    if (!fs.existsSync(metaPath)) return false;
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as ProfileMetadata;
      const nextCode = health.authStatus === 'ok' ? undefined : health.authErrorCode;
      const nextMsg = health.authStatus === 'ok' ? undefined : health.authErrorMessage;
      const changed =
        meta.authStatus !== health.authStatus ||
        meta.authErrorCode !== nextCode ||
        meta.authErrorMessage !== nextMsg;

      meta.authStatus = health.authStatus;
      meta.authCheckedAt = health.authCheckedAt || Date.now();
      if (nextCode) meta.authErrorCode = nextCode;
      else delete meta.authErrorCode;
      if (nextMsg) meta.authErrorMessage = nextMsg;
      else delete meta.authErrorMessage;

      this.writeFileAtomic(metaPath, JSON.stringify(meta, null, 2));
      return changed;
    } catch {
      return false;
    }
  }

  public syncProfileAuthMode(
    profileId: string,
    decoded: DecodedCodexAuth
  ): boolean {
    const profileDir = path.join(getCodexProfilesDir(), profileId);
    const metaPath = path.join(profileDir, 'metadata.json');
    if (!fs.existsSync(metaPath)) return false;
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as ProfileMetadata;
      const nextMode = decoded.authMode;
      let changed = false;
      if (meta.authMode !== nextMode) {
        meta.authMode = nextMode;
        changed = true;
      }
      if (decoded.email && meta.email !== decoded.email) {
        meta.email = decoded.email;
        changed = true;
      }
      if (decoded.accountId && meta.accountId !== decoded.accountId) {
        meta.accountId = decoded.accountId;
        changed = true;
      }
      if (nextMode === 'apikey') {
        if (meta.authStatus && meta.authStatus !== 'ok') {
          meta.authStatus = 'ok';
          delete meta.authErrorCode;
          delete meta.authErrorMessage;
          changed = true;
        }
        if (meta.cachedQuota?.plan !== 'API_KEY') {
          meta.cachedQuota = {
            plan: 'API_KEY',
            gemini: '--',
            claudeGpt: '--',
            argon: '--',
            codex5h: '--',
            codex7d: '--',
            updatedAt: Date.now()
          };
          changed = true;
        }
      } else if (meta.cachedQuota?.plan === 'API_KEY') {
        meta.cachedQuota = {
          ...meta.cachedQuota,
          plan: decoded.planTier || 'PLUS',
          updatedAt: Date.now()
        };
        changed = true;
      }
      if (changed) {
        meta.updatedAt = Date.now();
        this.writeFileAtomic(metaPath, JSON.stringify(meta, null, 2));
      }
      return changed;
    } catch {
      return false;
    }
  }

  public syncActiveCredentialsToProfile(
    profileId: string,
    rawAuthJson: any,
    decoded: DecodedCodexAuth,
    authHealthHint?: {
      authStatus?: AuthHealthStatus;
      authErrorCode?: string;
      authErrorMessage?: string;
    }
  ): boolean {
    const profileDir = path.join(getCodexProfilesDir(), profileId);
    const metaPath = path.join(profileDir, 'metadata.json');
    const authPath = path.join(profileDir, 'auth.json');
    if (!fs.existsSync(metaPath)) return false;
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as ProfileMetadata;
      if (
        meta.accountId &&
        decoded.accountId &&
        meta.accountId !== decoded.accountId
      ) {
        return false;
      }
      if (
        !meta.accountId &&
        meta.email &&
        decoded.email &&
        meta.email.toLowerCase().trim() !== decoded.email.toLowerCase().trim()
      ) {
        return false;
      }

      let sameStoredTokens = false;
      let prevRt = '';
      let prevKey = '';
      if (fs.existsSync(authPath)) {
        try {
          const prevRaw = JSON.parse(fs.readFileSync(authPath, 'utf8'));
          prevRt =
            typeof prevRaw?.tokens?.refresh_token === 'string'
              ? prevRaw.tokens.refresh_token.trim()
              : '';
          prevKey =
            typeof prevRaw?.OPENAI_API_KEY === 'string'
              ? prevRaw.OPENAI_API_KEY.trim()
              : '';
          sameStoredTokens =
            prevRaw?.tokens?.access_token === rawAuthJson?.tokens?.access_token &&
            prevRaw?.tokens?.refresh_token === rawAuthJson?.tokens?.refresh_token &&
            prevRaw?.OPENAI_API_KEY === rawAuthJson?.OPENAI_API_KEY;
        } catch {}
      }

      const nextRt =
        typeof rawAuthJson?.tokens?.refresh_token === 'string'
          ? rawAuthJson.tokens.refresh_token.trim()
          : '';
      const nextKey =
        typeof rawAuthJson?.OPENAI_API_KEY === 'string'
          ? rawAuthJson.OPENAI_API_KEY.trim()
          : '';
      const refreshOrKeyRotated = Boolean(
        (nextRt && nextRt !== prevRt) || (nextKey && nextKey !== prevKey)
      );

      if (!sameStoredTokens && rawAuthJson) {
        this.writeFileAtomic(authPath, JSON.stringify(rawAuthJson, null, 2));
      }

      const hintBroken =
        authHealthHint?.authStatus === 'revoked' || authHealthHint?.authStatus === 'expired';
      if (hintBroken) {
        meta.updatedAt = Date.now();
        if (decoded.tokenExpiryDate) meta.tokenExpiryDate = decoded.tokenExpiryDate;
        meta.authStatus = authHealthHint!.authStatus!;
        meta.authCheckedAt = Date.now();
        if (authHealthHint?.authErrorCode) meta.authErrorCode = authHealthHint.authErrorCode;
        if (authHealthHint?.authErrorMessage) meta.authErrorMessage = authHealthHint.authErrorMessage;
        this.writeFileAtomic(metaPath, JSON.stringify(meta, null, 2));
        return false;
      }

      if (!sameStoredTokens) {
        meta.updatedAt = Date.now();
        if (decoded.tokenExpiryDate) meta.tokenExpiryDate = decoded.tokenExpiryDate;
        const wasBroken = meta.authStatus === 'revoked' || meta.authStatus === 'expired';
        if (decoded.isExpired) {
          meta.authStatus = 'expired';
          meta.authCheckedAt = Date.now();
          meta.authErrorCode = 'missing_refresh_token';
          meta.authErrorMessage = 'Access token expired and no refresh token is stored.';
          this.writeFileAtomic(metaPath, JSON.stringify(meta, null, 2));
          return false;
        }
        // Only heal a previously revoked/expired Codex profile when refresh_token (or API key)
        // actually rotated to a new credential, not on access-token-only churn.
        if (!wasBroken || refreshOrKeyRotated) {
          meta.authStatus = 'ok';
          meta.authCheckedAt = Date.now();
          delete meta.authErrorCode;
          delete meta.authErrorMessage;
          this.writeFileAtomic(metaPath, JSON.stringify(meta, null, 2));
          return true;
        }
        this.writeFileAtomic(metaPath, JSON.stringify(meta, null, 2));
        return false;
      }
      return false;
    } catch {
      return false;
    }
  }

  public renameProfile(profileId: string, newName: string): ProfileMetadata {
    const profileDir = path.join(getCodexProfilesDir(), profileId);
    const metaPath = path.join(profileDir, 'metadata.json');
    if (!fs.existsSync(metaPath)) {
      throw new Error(`Codex profile "${profileId}" not found.`);
    }
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as ProfileMetadata;
    meta.name = newName.trim();
    meta.updatedAt = Date.now();
    this.writeFileAtomic(metaPath, JSON.stringify(meta, null, 2));
    return meta;
  }

  public deleteProfile(profileId: string): void {
    const profileDir = path.join(getCodexProfilesDir(), profileId);
    if (fs.existsSync(profileDir)) {
      fs.rmSync(profileDir, { recursive: true, force: true });
    }
  }

  /**
   * Checks if ~/.codex/config.toml explicitly configures `cli_auth_credentials_store = "keyring"` or `"auto"`.
   * - In `"auto"` mode: clears stale OS keyring entries so Codex reads the freshly written `~/.codex/auth.json`.
   * - In strict `"keyring"` mode: clears stale entries and, when `targetRawAuth` is provided, writes the new
   *   `auth.json` payload into `Codex Auth` / `cli|<h16>` across Windows (`wincred`), macOS, and Linux.
   */
  private async clearOptionalCodexKeyringIfConfigured(
    targetRawAuth?: string | null
  ): Promise<void> {
    const configPath = getActiveCodexConfigPath();
    if (!fs.existsSync(configPath)) return;
    try {
      const kr = this.resolveCodexKeyringAccounts();
      if (kr.storeMode !== 'keyring' && kr.storeMode !== 'auto') {
        return;
      }
      const storeMode = kr.storeMode;
      const primaryHash = kr.primaryAccount.startsWith('cli|')
        ? kr.primaryAccount.slice(4)
        : kr.hashes[0] || '';
      const allHashes = Array.from(new Set([primaryHash, ...kr.hashes].filter(Boolean)));
      const directAccount = kr.primaryAccount || (primaryHash ? `cli|${primaryHash}` : '');

      if (process.platform === 'win32') {
        const tasks: Array<Promise<void>> = [];
        for (const h16 of allHashes) {
          const winTargets = [
            `Codex Auth:cli|${h16}`,
            `cli|${h16}.Codex Auth`,
            `codex:secrets|${h16}`,
            `secrets|${h16}.codex`
          ];
          for (const target of winTargets) {
            tasks.push(
              new Promise<void>((resolve) => {
                execFile(
                  'cmdkey.exe',
                  [`/delete:${target}`],
                  { timeout: 2500, windowsHide: true },
                  () => resolve()
                );
              })
            );
          }
        }
        await Promise.all(tasks);
      } else if (process.platform === 'darwin') {
        const tasks: Array<Promise<void>> = [];
        for (const h16 of allHashes) {
          tasks.push(
            new Promise<void>((resolve) => {
              execFile(
                '/usr/bin/security',
                ['delete-generic-password', '-s', 'Codex Auth', '-a', `cli|${h16}`],
                { timeout: 2500 },
                () => resolve()
              );
            }),
            new Promise<void>((resolve) => {
              execFile(
                '/usr/bin/security',
                ['delete-generic-password', '-s', 'codex', '-a', `secrets|${h16}`],
                { timeout: 2500 },
                () => resolve()
              );
            })
          );
        }
        await Promise.all(tasks);
      } else if (process.platform === 'linux') {
        if (!hasLinuxDbusSession()) return;
        const tasks: Array<Promise<void>> = [];
        for (const h16 of allHashes) {
          for (const [service, acct] of [
            ['Codex Auth', `cli|${h16}`],
            ['codex', `secrets|${h16}`]
          ]) {
            for (const attr of ['username', 'account']) {
              tasks.push(
                new Promise<void>((resolve) => {
                  execFile(
                    'secret-tool',
                    ['clear', 'service', service, attr, acct],
                    { timeout: 2500 },
                    () => resolve()
                  );
                })
              );
            }
          }
        }
        await Promise.all(tasks);
      }

      if (storeMode === 'keyring' && targetRawAuth && targetRawAuth.trim()) {
        const km = new KeyringManager();
        // Write compact single-line JSON so macOS `/usr/bin/security` never hex-encodes newlines
        // and Windows CredWriteW stays well under the 2560-byte generic credential limit.
        let compactPayload = targetRawAuth.trim();
        try {
          compactPayload = JSON.stringify(JSON.parse(compactPayload));
        } catch {}
        await km.writeGenericEntryAsync('Codex Auth', directAccount, compactPayload).catch(() => {});
      }
    } catch {}
  }

  /**
   * Atomically switches `~/.codex/auth.json` to the target profile's credentials.
   * Before overwriting, snapshots the outgoing active session's tokens into its vault profile.
   */
  public async switchProfile(
    profileId: string,
    outgoingLiveMetric?: CachedQuotaMetric | null
  ): Promise<ProfileMetadata> {
    try {
      syncCodexCliHomeToVault(profileId);
    } catch {}
    const profileDir = path.join(getCodexProfilesDir(), profileId);
    const metaPath = path.join(profileDir, 'metadata.json');
    const sourceAuthPath = path.join(profileDir, 'auth.json');

    if (!fs.existsSync(metaPath) || !fs.existsSync(sourceAuthPath)) {
      throw new Error(`Codex profile "${profileId}" is missing its credential store.`);
    }

    // Back up outgoing active session if it matches an existing profile in the vault
    try {
      const currentDecoded = this.readDecodedActiveAuth();
      if (currentDecoded && currentDecoded.email) {
        const outgoingMatch = this.findMatchingProfile({
          accountId: currentDecoded.accountId,
          email: currentDecoded.email
        });
        if (outgoingMatch && outgoingMatch.id !== profileId) {
          const outgoingQuota =
            outgoingLiveMetric &&
            outgoingLiveMetric.updatedAt >= (outgoingMatch.cachedQuota?.updatedAt || 0)
              ? outgoingLiveMetric
              : outgoingMatch.cachedQuota;
          this.saveAuthObjectAsProfile(
            currentDecoded.rawAuthJson,
            outgoingMatch.name,
            outgoingMatch.id,
            outgoingQuota
          );
        }
      }
    } catch {}

    const targetRawAuth = fs.readFileSync(sourceAuthPath, 'utf8');
    const activeAuthPath = getActiveCodexAuthPath();
    this.writeFileAtomic(activeAuthPath, targetRawAuth);
    await this.clearOptionalCodexKeyringIfConfigured(targetRawAuth);

    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as ProfileMetadata;
    meta.updatedAt = Date.now();
    this.writeFileAtomic(metaPath, JSON.stringify(meta, null, 2));

    this.invalidateLiveSessionCache();
    return meta;
  }

  /**
   * Backs up the active `~/.codex/auth.json` into the vault and clears the active login slot
   * so the user can sign into a new ChatGPT/Codex account cleanly without server-side token revocation.
   */
  public async prepareNewLoginAsync(options?: {
    deferFileUnlink?: boolean;
    liveMetric?: CachedQuotaMetric | null;
    authHealthHint?: {
      authStatus?: AuthHealthStatus;
      authErrorCode?: string;
      authErrorMessage?: string;
    };
  }): Promise<PrepareNewLoginResult> {
    let backedUpProfile: ProfileMetadata | null = null;
    let wasExisting = false;

    const currentDecoded = this.readDecodedActiveAuth();
    if (currentDecoded && currentDecoded.email) {
      const existing = this.findMatchingProfile({
        accountId: currentDecoded.accountId,
        email: currentDecoded.email
      });
      wasExisting = Boolean(existing);
      const quotaToPreserve =
        options?.liveMetric &&
        (!existing?.cachedQuota ||
          options.liveMetric.updatedAt >= (existing.cachedQuota.updatedAt || 0))
          ? options.liveMetric
          : existing?.cachedQuota;
      backedUpProfile = this.saveAuthObjectAsProfile(
        currentDecoded.rawAuthJson,
        existing?.name,
        existing?.id,
        quotaToPreserve,
        options?.authHealthHint
      );
    }

    if (!options?.deferFileUnlink) {
      this.unlinkActiveAuthFileIfPresent();
    }
    await this.clearOptionalCodexKeyringIfConfigured();
    this.invalidateLiveSessionCache();

    return { backedUpProfile, wasExisting };
  }

  public unlinkActiveAuthFileIfPresent(): void {
    const activeAuthPath = getActiveCodexAuthPath();
    if (fs.existsSync(activeAuthPath)) {
      try {
        fs.unlinkSync(activeAuthPath);
      } catch {}
    }
    this.invalidateLiveSessionCache();
  }
}

export interface CodexTurnLifecycleEvent {
  type: 'turn_started' | 'turn_settled' | 'usage_limit' | 'goal_usage_limited' | 'process_exited';
  threadId?: string;
  remainingActiveCount: number;
  goalStatus?: string | null;
}

export interface CodexHotSwapOptions {
  continueActiveChats?: boolean;
  skipStreamingProseChats?: boolean;
  skipRegularChatInterrupt?: boolean;
  remountUi?: boolean;
  resumeGoalThreadIds?: readonly string[];
  retryUsageLimitChatThreadIds?: readonly string[];
  isUsageLimitRecovery?: boolean;
}

export interface CodexActiveWorkSummary {
  totalBlockingCount: number;
  activeRootThreadIds: string[];
  activeSubagentThreadIds: string[];
  activeBackgroundProcessCount: number;
  waitingThreadIds: string[];
  hasBackgroundOnly: boolean;
}

export class CodexQuotaService {
  private cachedSummary: QuotaSummary | null = null;
  private cachedMetric: CachedQuotaMetric | null = null;
  private cachedMetricAccountKey: string | null = null;
  private lastFetchTime = 0;
  private readonly CACHE_TTL_MS = 15000;
  private inFlightActiveFetch: Promise<{
    summary: QuotaSummary | null;
    metric: CachedQuotaMetric | null;
  }> | null = null;
  private inFlightActiveFetchKey: string | null = null;
  private graftedRootProc: any = null;
  private graftedCurrentChild: any = null;
  private graftedParser: any = null;
  private lastSyncedAccountKey: string | null = null;
  private lastSyncedAuthMode: 'chatgpt' | 'apikey' | null = null;
  private lastSyncedPlanTier: string | null = null;
  private lastSyncedEmail: string | null = null;
  private lastSyncedAccountId: string | null = null;
  private pendingSyncedAccountKey: string | null = null;
  private lastNativeLoginAt = 0;
  private isHotSwapping = false;
  private pendingHotSwapMode: 'chatgpt' | 'apikey' | null | undefined = undefined;
  private observedStdoutProcs = new WeakSet<object>();
  private observedStdinProcs = new WeakSet<object>();
  private exitedProcs = new WeakSet<object>();
  private observedThreadIds = new Set<string>();
  private activeTurnByThread = new Map<
    string,
    { turnId: string; rootTurnId: string | null; startedAtSec: number | null }
  >();
  private streamingAgentMessageByThread = new Map<
    string,
    { itemId: string; isCommentary: boolean }
  >();
  private pendingUserInputByThread = new Map<
    string,
    Map<string, { id: string | number; method: string; kind: 'question' | 'approval'; tool?: string }>
  >();
  private threadRuntimeSettings = new Map<string, Record<string, any>>();
  private threadResumeSettings = new Map<string, Record<string, any>>();
  private pendingThreadStartSettings = new Map<
    string,
    { at: number; rt: Record<string, any> | null; resumeRt?: Record<string, any> | null; isEphemeral?: boolean }
  >();
  private ignoredBackgroundThreadIds = new Set<string>();
  private subagentThreadIds = new Set<string>();
  private activeBackgroundProcesses = new Map<
    string,
    { startedAt: number; kind: 'process' | 'command' }
  >();
  private pendingProcessSpawnIds = new Map<string, string>();
  private pendingCommandExecIds = new Map<
    string,
    { procKey: string; hasExplicitPid: boolean }
  >();
  private recentlySettledTurnIds = new Map<string, { turnId: string; at: number }>();
  private probeRpcResolvers = new Map<string, (msg: any | null) => void>();
  private probeRpcSeq = 1;
  private externalAuthSyncSeq = 0;
  private activeFlagsByThread = new Map<string, Set<string>>();
  private observedPrimaryProc: any = null;
  private lastHotSwapAt = 0;
  private observedGoalStatusByThread = new Map<string, { status: string; updatedAt: number }>();
  private recentUsageLimitThreads = new Map<string, { at: number; emitted: boolean }>();
  private pendingExternalAuthSync: {
    targetKey: string;
    targetMode: 'chatgpt' | 'apikey' | null;
    targetPlan: string | null;
    prevPlan: string | null;
    prevAuthMode: 'chatgpt' | 'apikey' | null;
    prevEmail: string | null;
    prevAccountId: string | null;
    wasBroken: boolean;
    remountUi: boolean;
    targetName: string;
    codexVault: CodexVault;
    boundaryTimer: NodeJS.Timeout | null;
    reconcileTimer: NodeJS.Timeout | null;
    reconcileInFlight: boolean;
    drainedThreadIds: Set<string>;
  } | null = null;
  private externalAuthSyncListeners = new Set<() => void>();
  private capturedInitializeParams: Record<string, any> | null = null;
  private inFlightProfileRefresh = new Map<string, Promise<CachedQuotaMetric | null>>();
  private inFlightOAuthRefresh = new Map<string, Promise<DecodedCodexAuth | null>>();
  private lastProfileRefreshAt = new Map<string, number>();
  private whamBackoffUntil = 0;
  private activityListeners = new Set<(event: string) => void>();
  private rateLimitsUpdateListeners = new Set<(rateLimits: any) => void>();
  private processExitListeners = new Set<() => void>();
  private turnLifecycleListeners = new Set<(event: CodexTurnLifecycleEvent) => void>();
  private claimedProfileIdsProvider: (() => ReadonlySet<string>) | null = null;
  private activeAuthHealth: {
    accountKey: string;
    authStatus: AuthHealthStatus;
    authErrorCode?: string;
    authErrorMessage?: string;
    checkedAt: number;
  } | null = null;

  public setClaimedProfileIdsProvider(
    provider: (() => ReadonlySet<string>) | null
  ): void {
    this.claimedProfileIdsProvider = provider;
  }

  public onActivity(listener: (event: string) => void): () => void {
    this.activityListeners.add(listener);
    return () => {
      this.activityListeners.delete(listener);
    };
  }

  public onRateLimitsUpdated(listener: (rateLimits: any) => void): () => void {
    this.rateLimitsUpdateListeners.add(listener);
    return () => {
      this.rateLimitsUpdateListeners.delete(listener);
    };
  }

  public onProcessExited(listener: () => void): () => void {
    this.processExitListeners.add(listener);
    return () => {
      this.processExitListeners.delete(listener);
    };
  }

  public onTurnLifecycleEvent(listener: (event: CodexTurnLifecycleEvent) => void): () => void {
    this.turnLifecycleListeners.add(listener);
    return () => {
      this.turnLifecycleListeners.delete(listener);
    };
  }

  public onExternalAuthSyncStateChange(listener: () => void): () => void {
    this.externalAuthSyncListeners.add(listener);
    return () => {
      this.externalAuthSyncListeners.delete(listener);
    };
  }

  private emitExternalAuthSyncStateChange(): void {
    for (const listener of this.externalAuthSyncListeners) {
      try {
        listener();
      } catch {}
    }
  }

  public getPendingExternalAuthSync(): {
    targetName: string;
    targetMode: 'chatgpt' | 'apikey' | null;
    prevEmail?: string | null;
    prevAccountId?: string | null;
  } | null {
    if (!this.pendingExternalAuthSync) return null;
    return {
      targetName: this.pendingExternalAuthSync.targetName,
      targetMode: this.pendingExternalAuthSync.targetMode,
      prevEmail: this.pendingExternalAuthSync.prevEmail,
      prevAccountId: this.pendingExternalAuthSync.prevAccountId
    };
  }

  public clearPendingExternalAuthSync(notify = true): void {
    if (!this.pendingExternalAuthSync) return;
    if (this.pendingExternalAuthSync.boundaryTimer) {
      clearTimeout(this.pendingExternalAuthSync.boundaryTimer);
      this.pendingExternalAuthSync.boundaryTimer = null;
    }
    if (this.pendingExternalAuthSync.reconcileTimer) {
      clearTimeout(this.pendingExternalAuthSync.reconcileTimer);
      this.pendingExternalAuthSync.reconcileTimer = null;
    }
    this.pendingExternalAuthSync = null;
    if (notify) {
      this.emitExternalAuthSyncStateChange();
    }
  }

  /**
   * Shared hot-swap option builder used by BOTH single-window `UIController.performSwitch()`
   * and multi-window `CodexQuotaService.flushPendingExternalAuthSync()` / `syncExternalAuthChange()`
   * so regular switches and sibling-window syncs share identical policy for Goals, Plans,
   * `/grill-me` question cards, web search, and Autopilot Relay while keeping boundary flushes
   * strictly non-interrupting for already-finished regular chats.
   */
  public buildCodexHotSwapOptions(params: {
    triggerKind: 'immediate' | 'boundary' | 'cut_now' | 'usage_limit' | 'process_exited';
    targetMode: 'chatgpt' | 'apikey' | null;
    prevPlan?: string | null;
    targetPlan?: string | null;
    prevAuthMode?: 'chatgpt' | 'apikey' | null;
    prevAuthStatus?: AuthHealthStatus | string | null;
    targetAuthStatus?: AuthHealthStatus | string | null;
    wasSignedOut?: boolean;
    isAutoFailover?: boolean;
    forceRemount?: boolean;
    drainedThreadIds?: Iterable<string>;
    usageLimitChatIds?: Iterable<string>;
    usageLimitGoalIds?: Iterable<string>;
  }): CodexHotSwapOptions {
    const charlierCfg = vscode.workspace?.getConfiguration?.('charlier');
    const midTurnMode = charlierCfg?.get<string>('codexMidTurnBehavior', 'smart') || 'smart';
    const codexSwitchMode = charlierCfg?.get<string>('codexSwitchMode', 'smart') || 'smart';
    const isUsageLimitRecovery = params.triggerKind === 'usage_limit';
    const isBoundaryDrain =
      params.triggerKind === 'boundary' || params.triggerKind === 'process_exited';
    const isAutoFailover = Boolean(params.isAutoFailover);

    // On a clean turn-boundary flush (turns finished naturally), NEVER auto-continue or
    // interrupt finished regular chats; only confirmed active Goals continue at boundaries.
    const continueActiveChats =
      params.targetMode !== null &&
      !isBoundaryDrain &&
      resolveCodexForcedCutAutoContinue(
        midTurnMode,
        params.prevPlan ?? null,
        params.targetPlan ?? null,
        isUsageLimitRecovery,
        false
      );
    const skipStreamingProseChats =
      String(midTurnMode || 'smart').trim().toLowerCase() === 'smart' &&
      !(isAutoFailover && !isUsageLimitRecovery);
    const remountUi =
      params.targetMode === null ||
      Boolean(params.forceRemount) ||
      resolveCodexRemountNeeded(
        codexSwitchMode,
        params.prevPlan ?? null,
        params.targetPlan ?? null,
        params.targetAuthStatus ?? null,
        params.prevAuthStatus ?? null,
        params.prevAuthMode ?? null,
        params.targetMode,
        Boolean(params.wasSignedOut)
      );
    const resumeGoalThreadIds = Array.from(
      new Set([
        ...(params.drainedThreadIds || []),
        ...(params.usageLimitChatIds || []),
        ...(params.usageLimitGoalIds || []),
        ...this.getObservedGoalThreadIds()
      ])
    );
    const retryUsageLimitChatThreadIds = isUsageLimitRecovery
      ? Array.from(new Set([...(params.usageLimitChatIds || [])]))
      : [];

    return {
      continueActiveChats,
      skipStreamingProseChats,
      skipRegularChatInterrupt: isBoundaryDrain,
      remountUi,
      resumeGoalThreadIds: resumeGoalThreadIds.length > 0 ? resumeGoalThreadIds : undefined,
      retryUsageLimitChatThreadIds:
        retryUsageLimitChatThreadIds.length > 0 ? retryUsageLimitChatThreadIds : undefined,
      isUsageLimitRecovery
    };
  }

  private schedulePendingExternalSyncReconcile(delayMs = 1500): void {
    const pending = this.pendingExternalAuthSync;
    if (!pending) return;
    if (pending.reconcileTimer) {
      clearTimeout(pending.reconcileTimer);
    }
    const timer = setTimeout(() => {
      if (this.pendingExternalAuthSync !== pending) return;
      pending.reconcileTimer = null;
      void this.reconcilePendingExternalSyncOnce(pending).catch(() => {});
    }, delayMs);
    (timer as any)?.unref?.();
    pending.reconcileTimer = timer;
  }

  private async reconcilePendingExternalSyncOnce(
    pending: NonNullable<CodexQuotaService['pendingExternalAuthSync']>
  ): Promise<void> {
    if (this.pendingExternalAuthSync !== pending || pending.reconcileInFlight || this.isHotSwapping) {
      return;
    }
    pending.reconcileInFlight = true;
    try {
      const liveProc = this.graftedCurrentChild || this.graftedRootProc || this.observedPrimaryProc;
      if (!this.isProcAlive(liveProc)) {
        await this.flushPendingExternalAuthSync('process_exited');
        return;
      }
      const rec = await this.reconcileActiveCodexWorkAsync(400);
      if (this.pendingExternalAuthSync !== pending) return;
      if (rec.totalBlockingCount === 0) {
        await this.flushPendingExternalAuthSync('boundary', { skipPreReconcile: true });
        return;
      }
      if (rec.prunedThreadIds.length > 0 || rec.discoveredThreadIds.length > 0) {
        this.emitExternalAuthSyncStateChange();
      }
      this.schedulePendingExternalSyncReconcile(1500);
    } finally {
      if (this.pendingExternalAuthSync === pending) {
        pending.reconcileInFlight = false;
      }
    }
  }

  public async flushPendingExternalAuthSync(
    reason: 'boundary' | 'usage_limit' | 'cut_now' | 'process_exited',
    usageLimitOpts?: { chatIds?: string[]; goalIds?: string[]; skipPreReconcile?: boolean }
  ): Promise<boolean> {
    const pending = this.pendingExternalAuthSync;
    if (!pending) return false;

    // On a clean boundary flush, verify live ground truth right before tearing down `oldPid`:
    // if a brand-new user turn, subagent, or background script started in the debounce window,
    // re-defer cleanly instead of interrupting fresh work.
    if (reason === 'boundary' && !usageLimitOpts?.skipPreReconcile) {
      const rec = await this.reconcileActiveCodexWorkAsync(180);
      if (this.pendingExternalAuthSync !== pending) {
        return false;
      }
      if (rec.totalBlockingCount > 0) {
        this.emitExternalAuthSyncStateChange();
        this.schedulePendingExternalSyncReconcile(1500);
        return false;
      }
    }

    // Clear state silently before hotSwap so Window B does not flash an intermediate repaint
    // before the replacement process is grafted; emit once on early return or right after swap.
    this.clearPendingExternalAuthSync(false);

    // Re-read current active auth so if another switch occurred while draining, we sync to the latest.
    const decoded = pending.codexVault.readDecodedActiveAuth();
    const currentKey = this.computeAuthFingerprint(decoded);
    if (this.lastSyncedAccountKey !== null && this.lastSyncedAccountKey === currentKey) {
      this.emitExternalAuthSyncStateChange();
      return false;
    }
    const matchedTarget = decoded
      ? pending.codexVault.findMatchingProfile({ accountId: decoded.accountId, email: decoded.email })
      : null;
    const targetMode: 'chatgpt' | 'apikey' | null = decoded ? decoded.authMode : null;
    const targetPlan =
      matchedTarget?.planOverride || matchedTarget?.cachedQuota?.plan || decoded?.planTier || pending.targetPlan;
    const swapOpts = this.buildCodexHotSwapOptions({
      triggerKind: reason,
      targetMode,
      prevPlan: pending.prevPlan,
      targetPlan,
      prevAuthMode: pending.prevAuthMode,
      prevAuthStatus: pending.wasBroken ? 'revoked' : this.activeAuthHealth?.authStatus,
      targetAuthStatus: matchedTarget?.authStatus,
      wasSignedOut: this.lastSyncedAccountKey === 'none',
      forceRemount: pending.remountUi,
      drainedThreadIds: pending.drainedThreadIds,
      usageLimitChatIds: usageLimitOpts?.chatIds,
      usageLimitGoalIds: usageLimitOpts?.goalIds
    });

    if (this.isHotSwapping) {
      this.pendingSyncedAccountKey = currentKey;
      const prevOpts = this.pendingHotSwapOptions;
      const mergedGoals = Array.from(
        new Set([...(prevOpts?.resumeGoalThreadIds || []), ...(swapOpts.resumeGoalThreadIds || [])])
      );
      const mergedUsageChats = Array.from(
        new Set([
          ...(prevOpts?.retryUsageLimitChatThreadIds || []),
          ...(swapOpts.retryUsageLimitChatThreadIds || [])
        ])
      );
      this.pendingHotSwapMode = targetMode;
      this.pendingHotSwapOptions = {
        continueActiveChats: Boolean(prevOpts?.continueActiveChats || swapOpts.continueActiveChats),
        skipStreamingProseChats:
          prevOpts?.skipStreamingProseChats !== undefined
            ? prevOpts.skipStreamingProseChats
            : swapOpts.skipStreamingProseChats,
        skipRegularChatInterrupt: Boolean(
          prevOpts?.skipRegularChatInterrupt && swapOpts.skipRegularChatInterrupt
        ),
        remountUi: Boolean(prevOpts?.remountUi || swapOpts.remountUi),
        resumeGoalThreadIds: mergedGoals.length > 0 ? mergedGoals : undefined,
        retryUsageLimitChatThreadIds: mergedUsageChats.length > 0 ? mergedUsageChats : undefined,
        isUsageLimitRecovery: Boolean(prevOpts?.isUsageLimitRecovery || swapOpts.isUsageLimitRecovery)
      };
      this.emitExternalAuthSyncStateChange();
      return true;
    }

    this.lastSyncedAccountKey = currentKey;
    this.lastSyncedAuthMode = targetMode;
    this.lastSyncedPlanTier = targetPlan || decoded?.planTier || null;
    this.lastSyncedEmail = decoded?.email || null;
    this.lastSyncedAccountId = decoded?.accountId || null;
    this.pendingSyncedAccountKey = null;
    try {
      await this.hotSwapCodexAppServer(targetMode, swapOpts);
    } finally {
      this.invalidateCache();
      this.emitExternalAuthSyncStateChange();
    }
    return true;
  }

  private emitTurnLifecycle(event: CodexTurnLifecycleEvent): void {
    const pendingExt = this.pendingExternalAuthSync;
    if (pendingExt) {
      if (event.threadId) {
        pendingExt.drainedThreadIds.add(event.threadId);
      }
      if (event.type === 'usage_limit' || event.type === 'goal_usage_limited') {
        if (pendingExt.boundaryTimer) {
          clearTimeout(pendingExt.boundaryTimer);
          pendingExt.boundaryTimer = null;
        }
        const chatIds =
          event.type === 'usage_limit' && event.threadId ? [event.threadId] : [];
        const goalIds =
          event.type === 'goal_usage_limited' && event.threadId ? [event.threadId] : [];
        void this.flushPendingExternalAuthSync('usage_limit', { chatIds, goalIds }).catch(
          () => {}
        );
        // Handled locally by flushing onto the already-switched account on disk; never forward
        // stale Account A `usage_limit` to UIController or it would read Account B and double-failover B -> C.
        return;
      } else if (event.type === 'turn_started' || event.remainingActiveCount > 0) {
        if (pendingExt.boundaryTimer) {
          clearTimeout(pendingExt.boundaryTimer);
          pendingExt.boundaryTimer = null;
        }
      } else if (
        (event.type === 'turn_settled' || event.type === 'process_exited') &&
        event.remainingActiveCount === 0
      ) {
        if (!pendingExt.boundaryTimer) {
          const timer = setTimeout(() => {
            if (this.pendingExternalAuthSync) {
              this.pendingExternalAuthSync.boundaryTimer = null;
            }
            void this.flushPendingExternalAuthSync(
              event.type === 'process_exited' ? 'process_exited' : 'boundary'
            ).catch(() => {});
          }, 35);
          (timer as any)?.unref?.();
          pendingExt.boundaryTimer = timer;
        }
      }
    }
    for (const listener of this.turnLifecycleListeners) {
      try {
        listener(event);
      } catch {}
    }
  }

  /**
   * Classifies a Codex `Thread` object into:
   * - `'ignored'`: disposable UI prediction/utility forks (`ephemeral: true`,
   *   `experimentalPredictionMode: true`, `compact` / `memory_consolidation`, or non-subagent
   *   `canAcceptDirectInput === false`).
   * - `'subagent'`: real multi-agent subagents (`source.subAgent.thread_spawn` / `parentThreadId`
   *   / `agentRole` with `ephemeral !== true`) - MUST block drains so sibling switches never kill
   *   active subagents, while NEVER receiving direct user `turn/start` injection on `Cut Now`.
   * - `'root'`: normal user-facing conversation thread.
   */
  private classifyCodexThreadRole(
    threadObj: any,
    hintEphemeral = false
  ): 'ignored' | 'subagent' | 'root' {
    if (
      hintEphemeral ||
      threadObj?.ephemeral === true ||
      threadObj?.experimentalPredictionMode === true
    ) {
      return 'ignored';
    }
    const subSource = threadObj?.source?.subAgent;
    if (subSource === 'compact' || subSource === 'memory_consolidation') {
      return 'ignored';
    }
    const isRealSubagent = Boolean(
      threadObj?.parentThreadId ||
        (subSource && typeof subSource === 'object' && subSource.thread_spawn) ||
        threadObj?.agentRole ||
        threadObj?.agentNickname
    );
    if (isRealSubagent) {
      return 'subagent';
    }
    if (threadObj?.canAcceptDirectInput === false) {
      return 'ignored';
    }
    return 'root';
  }

  private markSubagentThread(threadId: string): void {
    const cleanTid = typeof threadId === 'string' ? threadId.trim() : '';
    if (!cleanTid || this.ignoredBackgroundThreadIds.has(cleanTid)) return;
    if (this.subagentThreadIds.size >= 128 && !this.subagentThreadIds.has(cleanTid)) {
      const oldest = this.subagentThreadIds.values().next().value;
      if (oldest) this.subagentThreadIds.delete(oldest);
    }
    this.subagentThreadIds.add(cleanTid);
  }

  private getTrackedActiveTurnCount(): number {
    const ids = new Set<string>();
    for (const tid of this.activeTurnByThread.keys()) {
      if (!this.ignoredBackgroundThreadIds.has(tid)) ids.add(tid);
    }
    for (const [tid, reqs] of this.pendingUserInputByThread.entries()) {
      if (reqs.size > 0 && !this.ignoredBackgroundThreadIds.has(tid)) ids.add(tid);
    }
    return ids.size + this.activeBackgroundProcesses.size;
  }

  public getActiveWorkSummary(): CodexActiveWorkSummary {
    this.ensureStdoutObserver();
    const liveChild = this.graftedCurrentChild || this.graftedRootProc || this.observedPrimaryProc;
    if (liveChild && this.exitedProcs.has(liveChild)) {
      this.activeTurnByThread.clear();
      this.streamingAgentMessageByThread.clear();
      this.pendingUserInputByThread.clear();
      this.activeFlagsByThread.clear();
      this.activeBackgroundProcesses.clear();
      this.pendingCommandExecIds.clear();
      return {
        totalBlockingCount: 0,
        activeRootThreadIds: [],
        activeSubagentThreadIds: [],
        activeBackgroundProcessCount: 0,
        waitingThreadIds: [],
        hasBackgroundOnly: false
      };
    }
    const waitingSet = new Set(this.getWaitingForUserThreadIds());
    const activeIds = new Set<string>();
    for (const tid of this.activeTurnByThread.keys()) {
      if (!this.ignoredBackgroundThreadIds.has(tid)) activeIds.add(tid);
    }
    for (const tid of waitingSet) {
      activeIds.add(tid);
    }
    const activeRootThreadIds: string[] = [];
    const activeSubagentThreadIds: string[] = [];
    for (const tid of activeIds) {
      if (this.subagentThreadIds.has(tid) && !waitingSet.has(tid)) {
        activeSubagentThreadIds.push(tid);
      } else {
        activeRootThreadIds.push(tid);
      }
    }
    const activeBackgroundProcessCount = this.activeBackgroundProcesses.size;
    const totalBlockingCount =
      activeRootThreadIds.length + activeSubagentThreadIds.length + activeBackgroundProcessCount;
    const hasBackgroundOnly =
      totalBlockingCount > 0 &&
      activeRootThreadIds.length === 0 &&
      waitingSet.size === 0 &&
      (activeSubagentThreadIds.length > 0 || activeBackgroundProcessCount > 0);
    return {
      totalBlockingCount,
      activeRootThreadIds,
      activeSubagentThreadIds,
      activeBackgroundProcessCount,
      waitingThreadIds: Array.from(waitingSet),
      hasBackgroundOnly
    };
  }

  private sendLiveProbeRpc(
    child: any,
    method: string,
    params: Record<string, any>,
    timeoutMs: number
  ): Promise<any | null> {
    return new Promise<any | null>((resolve) => {
      if (
        this.isHotSwapping ||
        !child ||
        !this.isProcAlive(child) ||
        !child.stdin ||
        typeof child.stdin.write !== 'function' ||
        child.stdin.destroyed ||
        child.stdin.writableEnded ||
        !this.observedStdoutProcs.has(child)
      ) {
        resolve(null);
        return;
      }
      // `openai.chatgpt` silently ignores JSON-RPC responses whose `id` uses a colon-namespaced
      // non-provider prefix (`charlier-probe:<seq>`), enabling zero-side-effect live ground-truth probes.
      const reqId = `charlier-probe:${this.probeRpcSeq++}`;
      const timer = setTimeout(() => {
        this.probeRpcResolvers.delete(reqId);
        resolve(null);
      }, timeoutMs);
      (timer as any)?.unref?.();
      this.probeRpcResolvers.set(reqId, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      try {
        child.stdin.write(JSON.stringify({ id: reqId, method, params }) + '\n');
      } catch {
        clearTimeout(timer);
        this.probeRpcResolvers.delete(reqId);
        resolve(null);
      }
    });
  }

  /**
   * Reconciles passive Codex turn tracking against live `codex app-server` ground truth
   * (`thread/loaded/list` + `thread/read({ includeTurns: false })`).
   * Prunes any stale/phantom/unloaded threads (preventing stuck "after N turns" states) and
   * discovers any late-attached active turns or running real subagents. Fails soft when the
   * child process does not answer probes (e.g., busy startup or non-RPC mock handles).
   */
  public async reconcileActiveCodexWorkAsync(timeoutMs = 450): Promise<{
    verified: boolean;
    totalBlockingCount: number;
    prunedThreadIds: string[];
    discoveredThreadIds: string[];
  }> {
    this.ensureStdoutObserver();
    const child = this.graftedCurrentChild || this.graftedRootProc || this.observedPrimaryProc;
    const prunedThreadIds: string[] = [];
    const discoveredThreadIds: string[] = [];
    if (this.isHotSwapping || !this.isProcAlive(child)) {
      return {
        verified: false,
        totalBlockingCount: this.getActiveWorkSummary().totalBlockingCount,
        prunedThreadIds,
        discoveredThreadIds
      };
    }

    const listResp = await this.sendLiveProbeRpc(
      child,
      'thread/loaded/list',
      { limit: 50 },
      Math.min(timeoutMs, 350)
    );
    if (!listResp || listResp.error || !Array.isArray(listResp.result?.data)) {
      return {
        verified: false,
        totalBlockingCount: this.getActiveWorkSummary().totalBlockingCount,
        prunedThreadIds,
        discoveredThreadIds
      };
    }

    const loadedIds = new Set<string>(
      listResp.result.data
        .filter((x: unknown): x is string => typeof x === 'string' && x.trim().length > 0)
        .map((x: string) => x.trim())
    );
    const hasMoreLoaded = Boolean(listResp.result?.nextCursor);

    // If `codex app-server` returned the complete loaded list and an observed active thread
    // is no longer loaded at all, prune it immediately.
    if (!hasMoreLoaded) {
      for (const tid of Array.from(this.activeTurnByThread.keys())) {
        if (!loadedIds.has(tid)) {
          this.activeTurnByThread.delete(tid);
          this.pendingUserInputByThread.delete(tid);
          this.streamingAgentMessageByThread.delete(tid);
          this.activeFlagsByThread.delete(tid);
          prunedThreadIds.push(tid);
        }
      }
      for (const tid of Array.from(this.pendingUserInputByThread.keys())) {
        if (!loadedIds.has(tid)) {
          this.pendingUserInputByThread.delete(tid);
          this.activeFlagsByThread.delete(tid);
          if (!prunedThreadIds.includes(tid)) prunedThreadIds.push(tid);
        }
      }
    }

    const candidates = Array.from(
      new Set([
        ...this.activeTurnByThread.keys(),
        ...this.pendingUserInputByThread.keys(),
        ...loadedIds
      ])
    )
      .filter((tid) => !this.ignoredBackgroundThreadIds.has(tid))
      .slice(0, 20);

    const perReadTimeout = Math.max(200, Math.min(timeoutMs, 350));
    for (let i = 0; i < candidates.length; i += 4) {
      if (this.isHotSwapping || !this.isProcAlive(child)) break;
      const batch = candidates.slice(i, i + 4);
      await Promise.allSettled(
        batch.map(async (tid) => {
          const resp = await this.sendLiveProbeRpc(
            child,
            'thread/read',
            { threadId: tid, includeTurns: false },
            perReadTimeout
          );
          if (!resp) return;
          if (resp.error) {
            const msg = String(resp.error?.message || '').toLowerCase();
            if (
              resp.error.code === -32600 ||
              msg.includes('not found') ||
              msg.includes('not loaded')
            ) {
              const wasActive = this.activeTurnByThread.delete(tid);
              const hadPending = this.pendingUserInputByThread.delete(tid);
              this.streamingAgentMessageByThread.delete(tid);
              this.activeFlagsByThread.delete(tid);
              if (wasActive || hadPending) prunedThreadIds.push(tid);
            }
            return;
          }
          const threadObj = resp.result?.thread;
          if (!threadObj || typeof threadObj !== 'object') return;
          const role = this.classifyCodexThreadRole(threadObj);
          if (role === 'ignored') {
            if (this.markIgnoredBackgroundThread(tid)) {
              prunedThreadIds.push(tid);
            }
            return;
          }
          if (role === 'subagent') {
            this.markSubagentThread(tid);
          }
          const statusType = threadObj.status?.type;
          if (statusType === 'active') {
            const rawFlags = Array.isArray(threadObj.status?.activeFlags)
              ? threadObj.status.activeFlags
              : [];
            const cleanFlags = new Set<string>(
              rawFlags.filter((f: unknown): f is string => typeof f === 'string' && f.trim().length > 0)
            );
            if (cleanFlags.size > 0) {
              this.activeFlagsByThread.set(tid, cleanFlags);
            } else {
              this.activeFlagsByThread.delete(tid);
            }
            if (!this.activeTurnByThread.has(tid)) {
              this.activeTurnByThread.set(tid, {
                turnId: '',
                rootTurnId: null,
                startedAtSec: Math.floor(Date.now() / 1000)
              });
              discoveredThreadIds.push(tid);
            }
          } else if (
            statusType === 'idle' ||
            statusType === 'notLoaded' ||
            statusType === 'systemError'
          ) {
            const wasActive = this.activeTurnByThread.delete(tid);
            const hadPending = this.pendingUserInputByThread.delete(tid);
            this.streamingAgentMessageByThread.delete(tid);
            this.activeFlagsByThread.delete(tid);
            if (wasActive || hadPending) {
              prunedThreadIds.push(tid);
            }
          }
        })
      );
    }

    const totalBlockingCount = this.getActiveWorkSummary().totalBlockingCount;
    if (prunedThreadIds.length > 0) {
      this.emitTurnLifecycle({
        type: 'turn_settled',
        threadId: prunedThreadIds[prunedThreadIds.length - 1],
        remainingActiveCount: totalBlockingCount
      });
    } else if (discoveredThreadIds.length > 0) {
      this.emitTurnLifecycle({
        type: 'turn_started',
        threadId: discoveredThreadIds[0],
        remainingActiveCount: totalBlockingCount
      });
    }
    return {
      verified: true,
      totalBlockingCount,
      prunedThreadIds,
      discoveredThreadIds
    };
  }

  private markIgnoredBackgroundThread(threadId: string): boolean {
    const cleanTid = typeof threadId === 'string' ? threadId.trim() : '';
    if (!cleanTid) return false;
    if (this.ignoredBackgroundThreadIds.size >= 128 && !this.ignoredBackgroundThreadIds.has(cleanTid)) {
      const oldest = this.ignoredBackgroundThreadIds.values().next().value;
      if (oldest) this.ignoredBackgroundThreadIds.delete(oldest);
    }
    this.ignoredBackgroundThreadIds.add(cleanTid);
    this.subagentThreadIds.delete(cleanTid);
    this.removeObservedThreadId(cleanTid);
    const wasActive = this.activeTurnByThread.delete(cleanTid);
    const hadPending = this.pendingUserInputByThread.delete(cleanTid);
    this.streamingAgentMessageByThread.delete(cleanTid);
    this.activeFlagsByThread.delete(cleanTid);
    this.threadRuntimeSettings.delete(cleanTid);
    this.threadResumeSettings.delete(cleanTid);
    this.observedGoalStatusByThread.delete(cleanTid);
    this.recentUsageLimitThreads.delete(cleanTid);
    return wasActive || hadPending;
  }

  /**
   * Returns thread IDs currently observed mid-turn on the live `codex app-server`.
   * Returns `[]` when no live `codex app-server` is running or all turns are idle.
   */
  public getActiveTurnThreadIds(): string[] {
    this.ensureStdoutObserver();
    const liveChild = this.graftedCurrentChild || this.graftedRootProc || this.observedPrimaryProc;
    if (liveChild && this.exitedProcs.has(liveChild)) {
      this.activeTurnByThread.clear();
      this.streamingAgentMessageByThread.clear();
      this.pendingUserInputByThread.clear();
      this.activeFlagsByThread.clear();
      return [];
    }
    if (!liveChild && this.activeTurnByThread.size === 0 && this.pendingUserInputByThread.size === 0) {
      return [];
    }
    const ids = new Set<string>();
    for (const tid of this.activeTurnByThread.keys()) {
      if (!this.ignoredBackgroundThreadIds.has(tid)) ids.add(tid);
    }
    for (const [tid, reqs] of this.pendingUserInputByThread.entries()) {
      if (reqs.size > 0 && !this.ignoredBackgroundThreadIds.has(tid)) ids.add(tid);
    }
    return Array.from(ids);
  }

  public getWaitingForUserThreadIds(): string[] {
    const out = new Set<string>();
    for (const [tid, reqs] of this.pendingUserInputByThread.entries()) {
      if (reqs.size > 0 && !this.ignoredBackgroundThreadIds.has(tid)) out.add(tid);
    }
    for (const [tid, flags] of this.activeFlagsByThread.entries()) {
      if (
        !this.ignoredBackgroundThreadIds.has(tid) &&
        (flags.has('waitingOnUserInput') || flags.has('waitingOnApproval'))
      ) {
        out.add(tid);
      }
    }
    return Array.from(out);
  }

  private getConfiguredCodexCliExecutable(): string | undefined {
    try {
      const val = vscode.workspace
        ?.getConfiguration?.('chatgpt')
        ?.get<string>('cliExecutable', '');
      return typeof val === 'string' && val.trim() ? val.trim() : undefined;
    } catch {
      return undefined;
    }
  }

  public getObservedGoalThreadIds(): string[] {
    const out: string[] = [];
    for (const [tid, info] of this.observedGoalStatusByThread.entries()) {
      const s = info.status.toLowerCase();
      if (s === 'active' || s === 'usagelimited' || s === 'usage_limited') {
        out.push(tid);
      }
    }
    return out;
  }

  public dispose(): void {
    this.clearPendingExternalAuthSync(false);
    this.activityListeners.clear();
    this.rateLimitsUpdateListeners.clear();
    this.processExitListeners.clear();
    this.turnLifecycleListeners.clear();
    this.externalAuthSyncListeners.clear();
    this.observedThreadIds.clear();
    this.activeTurnByThread.clear();
    this.streamingAgentMessageByThread.clear();
    this.pendingUserInputByThread.clear();
    this.activeFlagsByThread.clear();
    this.ignoredBackgroundThreadIds.clear();
    this.subagentThreadIds.clear();
    this.activeBackgroundProcesses.clear();
    this.pendingProcessSpawnIds.clear();
    this.pendingCommandExecIds.clear();
    this.recentlySettledTurnIds.clear();
    for (const resolve of this.probeRpcResolvers.values()) {
      try {
        resolve(null);
      } catch {}
    }
    this.probeRpcResolvers.clear();
    this.threadRuntimeSettings.clear();
    this.threadResumeSettings.clear();
    this.pendingThreadStartSettings.clear();
    this.observedGoalStatusByThread.clear();
    this.recentUsageLimitThreads.clear();
    this.observedPrimaryProc = null;
    this.capturedInitializeParams = null;
    this.pendingSyncedAccountKey = null;
    this.pendingHotSwapMode = undefined;
    this.pendingHotSwapOptions = undefined;
  }

  private splitBufferLines(buf: Buffer): { lines: string[]; rest: Buffer } {
    const lines: string[] = [];
    let start = 0;
    let nl = buf.indexOf(0x0a, start);
    while (nl !== -1) {
      lines.push(buf.subarray(start, nl).toString('utf8'));
      start = nl + 1;
      nl = buf.indexOf(0x0a, start);
    }
    const rest =
      start === 0
        ? buf
        : start < buf.length
          ? Buffer.from(buf.subarray(start))
          : Buffer.alloc(0);
    return { lines, rest };
  }

  private chunkToBuffer(chunk: unknown): Buffer {
    if (Buffer.isBuffer(chunk)) return chunk;
    if (typeof chunk === 'string') return Buffer.from(chunk, 'utf8');
    if (ArrayBuffer.isView(chunk)) {
      return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    }
    return Buffer.alloc(0);
  }

  private emitRateLimitsFromLine(line: string): void {
    if (!line.includes('"account/rateLimits/updated"')) return;
    try {
      const parsed = JSON.parse(line);
      if (parsed?.method === 'account/rateLimits/updated' && parsed?.params) {
        const rl = parsed.params.rateLimits ?? parsed.params;
        if (rl && typeof rl === 'object') {
          for (const rlListener of this.rateLimitsUpdateListeners) {
            try {
              rlListener(rl);
            } catch {}
          }
        }
      }
    } catch {}
  }

  private observeStdoutStateLine(line: string): void {
    if (!line) return;
    if (this.probeRpcResolvers.size > 0 && line.includes('"charlier-probe:')) {
      try {
        const parsed = JSON.parse(line);
        const idStr = parsed?.id !== undefined && parsed?.id !== null ? String(parsed.id) : '';
        const resolve = idStr ? this.probeRpcResolvers.get(idStr) : undefined;
        if (resolve) {
          this.probeRpcResolvers.delete(idStr);
          resolve(parsed);
          return;
        }
      } catch {}
    }
    if (line.includes('"id":"charlier-')) return;
    if (line.includes('"account/rateLimits/updated"')) {
      this.emitRateLimitsFromLine(line);
    }
    if (
      (this.pendingCommandExecIds.size > 0 || this.pendingProcessSpawnIds.size > 0) &&
      !line.includes('"method":') &&
      line.includes('"id":') &&
      (line.includes('"result":') || line.includes('"error":'))
    ) {
      try {
        const parsed = JSON.parse(line);
        if (parsed && parsed.method === undefined && parsed.id !== undefined && parsed.id !== null) {
          const reqKey = String(parsed.id);
          const spawnProcKey = this.pendingProcessSpawnIds.get(reqKey);
          if (spawnProcKey) {
            this.pendingProcessSpawnIds.delete(reqKey);
            if (parsed.error) {
              if (this.activeBackgroundProcesses.delete(spawnProcKey)) {
                this.emitTurnLifecycle({
                  type: 'turn_settled',
                  remainingActiveCount: this.getTrackedActiveTurnCount()
                });
              }
            } else {
              const serverHandle =
                typeof parsed?.result?.processHandle === 'string' &&
                parsed.result.processHandle.trim()
                  ? parsed.result.processHandle.trim()
                  : typeof parsed?.result?.process_handle === 'string' &&
                      parsed.result.process_handle.trim()
                    ? parsed.result.process_handle.trim()
                    : '';
              if (serverHandle) {
                const canonicalKey = `proc:${serverHandle}`;
                if (canonicalKey !== spawnProcKey) {
                  const prevEntry = this.activeBackgroundProcesses.get(spawnProcKey);
                  this.activeBackgroundProcesses.delete(spawnProcKey);
                  if (prevEntry && !this.activeBackgroundProcesses.has(canonicalKey)) {
                    this.activeBackgroundProcesses.set(canonicalKey, prevEntry);
                  }
                }
              }
            }
          }
          const cmdEntry = this.pendingCommandExecIds.get(reqKey);
          if (cmdEntry) {
            this.pendingCommandExecIds.delete(reqKey);
            if (this.activeBackgroundProcesses.delete(cmdEntry.procKey)) {
              this.emitTurnLifecycle({
                type: 'turn_settled',
                remainingActiveCount: this.getTrackedActiveTurnCount()
              });
            }
          }
        }
      } catch {}
    }
    if (
      this.pendingThreadStartSettings.size > 0 &&
      !line.includes('"method":') &&
      line.includes('"result":') &&
      line.includes('"thread":')
    ) {
      try {
        const parsed = JSON.parse(line);
        if (parsed && parsed.method === undefined && parsed.id !== undefined && parsed.id !== null) {
          const reqKey = String(parsed.id);
          const pending = this.pendingThreadStartSettings.get(reqKey);
          if (pending) {
            this.pendingThreadStartSettings.delete(reqKey);
            const startedThread = parsed?.result?.thread;
            const startedTid =
              typeof startedThread?.id === 'string'
                ? startedThread.id.trim()
                : '';
            if (startedTid) {
              const role = this.classifyCodexThreadRole(startedThread, Boolean(pending.isEphemeral));
              if (role === 'ignored') {
                if (this.markIgnoredBackgroundThread(startedTid)) {
                  this.emitTurnLifecycle({
                    type: 'turn_settled',
                    threadId: startedTid,
                    remainingActiveCount: this.getTrackedActiveTurnCount()
                  });
                }
              } else {
                if (role === 'subagent') {
                  this.markSubagentThread(startedTid);
                }
                const resRt = this.extractRuntimeSettingsFromObject(parsed.result, false) || {};
                const merged = { ...(pending.rt || {}), ...resRt };
                if (Object.keys(merged).length > 0) {
                  this.setThreadRuntimeSettings(startedTid, merged);
                }
                const resResumeRt = this.extractResumeSettingsFromObject(parsed.result) || {};
                const mergedResume = { ...(pending.resumeRt || {}), ...resResumeRt };
                if (Object.keys(mergedResume).length > 0) {
                  this.setThreadResumeSettings(startedTid, mergedResume);
                }
              }
            }
          }
        }
      } catch {}
    }
    if (
      !line.includes('"method":"turn/started"') &&
      !line.includes('"method":"turn/completed"') &&
      !line.includes('"method":"turn/plan/updated"') &&
      !line.includes('"method":"turn/diff/updated"') &&
      !line.includes('"method":"error"') &&
      !line.includes('"method":"item/started"') &&
      !line.includes('"method":"item/completed"') &&
      !line.includes('"method":"item/agentMessage/delta"') &&
      !line.includes('"method":"item/reasoning/summaryTextDelta"') &&
      !line.includes('"method":"item/reasoning/summaryPartAdded"') &&
      !line.includes('"method":"item/reasoning/textDelta"') &&
      !line.includes('"method":"item/commandExecution/outputDelta"') &&
      !line.includes('"method":"item/commandExecution/terminalInteraction"') &&
      !line.includes('"method":"item/fileChange/outputDelta"') &&
      !line.includes('"method":"item/fileChange/patchUpdated"') &&
      !line.includes('"method":"item/mcpToolCall/progress"') &&
      !line.includes('"method":"item/autoApprovalReview/started"') &&
      !line.includes('"method":"item/autoApprovalReview/completed"') &&
      !line.includes('"method":"item/plan/delta"') &&
      !line.includes('"method":"hook/started"') &&
      !line.includes('"method":"hook/completed"') &&
      !line.includes('"method":"thread/search/partial"') &&
      !line.includes('"method":"process/outputDelta"') &&
      !line.includes('"method":"process/exited"') &&
      !line.includes('"method":"command/exec/outputDelta"') &&
      !line.includes('"method":"serverRequest/resolved"') &&
      !line.includes('"method":"item/tool/call"') &&
      !line.includes('requestUserInput') &&
      !line.includes('requestOptionPicker') &&
      !line.includes('elicitation/request') &&
      !line.includes('requestApproval') &&
      !line.includes('Approval"') &&
      !line.includes('"method":"thread/tokenUsage/updated"') &&
      !line.includes('"method":"thread/started"') &&
      !line.includes('"method":"thread/resumed"') &&
      !line.includes('"method":"thread/goal/updated"') &&
      !line.includes('"method":"thread/goal/cleared"') &&
      !line.includes('"method":"thread/status/changed"') &&
      !line.includes('"method":"thread/closed"') &&
      !line.includes('"method":"thread/archived"') &&
      !line.includes('"method":"thread/deleted"')
    ) {
      return;
    }
    try {
      const parsed = JSON.parse(line);
      const method = parsed?.method;
      if (method === 'process/exited') {
        const handle =
          typeof parsed?.params?.processHandle === 'string'
            ? parsed.params.processHandle.trim()
            : '';
        if (handle && this.activeBackgroundProcesses.delete(`proc:${handle}`)) {
          this.emitTurnLifecycle({
            type: 'turn_settled',
            remainingActiveCount: this.getTrackedActiveTurnCount()
          });
        }
        return;
      }
      if (method === 'process/outputDelta') {
        const handle =
          typeof parsed?.params?.processHandle === 'string'
            ? parsed.params.processHandle.trim()
            : '';
        if (handle && !this.activeBackgroundProcesses.has(`proc:${handle}`)) {
          this.activeBackgroundProcesses.set(`proc:${handle}`, {
            startedAt: Date.now(),
            kind: 'process'
          });
          this.emitTurnLifecycle({
            type: 'turn_started',
            remainingActiveCount: this.getTrackedActiveTurnCount()
          });
        }
        return;
      }
      if (method === 'command/exec/outputDelta') {
        const pid =
          typeof parsed?.params?.processId === 'string' ? parsed.params.processId.trim() : '';
        if (pid) {
          const canonicalKey = `cmd:${pid}`;
          if (!this.activeBackgroundProcesses.has(canonicalKey)) {
            // If an anonymous `command/exec` request (no client processId) is in flight,
            // re-key its provisional entry instead of creating a second orphaned key.
            let remapped = false;
            for (const [reqKey, info] of this.pendingCommandExecIds.entries()) {
              if (!info.hasExplicitPid) {
                const prevEntry = this.activeBackgroundProcesses.get(info.procKey);
                this.activeBackgroundProcesses.delete(info.procKey);
                this.activeBackgroundProcesses.set(
                  canonicalKey,
                  prevEntry || { startedAt: Date.now(), kind: 'command' }
                );
                this.pendingCommandExecIds.set(reqKey, {
                  procKey: canonicalKey,
                  hasExplicitPid: true
                });
                remapped = true;
                break;
              }
            }
            if (!remapped && this.pendingCommandExecIds.size === 0) {
              this.activeBackgroundProcesses.set(canonicalKey, {
                startedAt: Date.now(),
                kind: 'command'
              });
              this.emitTurnLifecycle({
                type: 'turn_started',
                remainingActiveCount: this.getTrackedActiveTurnCount()
              });
            }
          }
        }
        return;
      }
      if (method === 'serverRequest/resolved') {
        const reqId = parsed?.params?.requestId ?? parsed?.params?.id;
        const reqKey = reqId !== undefined && reqId !== null ? String(reqId) : '';
        const resolvedTid =
          typeof parsed?.params?.threadId === 'string' ? parsed.params.threadId.trim() : '';
        const clearedWaitingOnly: string[] = [];
        if (resolvedTid && reqKey) {
          const map = this.pendingUserInputByThread.get(resolvedTid);
          if (map) {
            map.delete(reqKey);
            if (map.size === 0) {
              this.pendingUserInputByThread.delete(resolvedTid);
              this.activeFlagsByThread.delete(resolvedTid);
              if (!this.activeTurnByThread.has(resolvedTid)) {
                clearedWaitingOnly.push(resolvedTid);
              }
            }
          }
        } else if (reqKey) {
          for (const [tKey, map] of this.pendingUserInputByThread.entries()) {
            if (map.delete(reqKey) && map.size === 0) {
              this.pendingUserInputByThread.delete(tKey);
              this.activeFlagsByThread.delete(tKey);
              if (!this.activeTurnByThread.has(tKey)) {
                clearedWaitingOnly.push(tKey);
              }
            }
          }
        }
        for (const tKey of clearedWaitingOnly) {
          this.emitTurnLifecycle({
            type: 'turn_settled',
            threadId: tKey,
            remainingActiveCount: this.getTrackedActiveTurnCount()
          });
        }
        return;
      }
      const tid = parsed?.params?.threadId ?? parsed?.params?.thread?.id ?? parsed?.params?.conversationId;
      if (typeof tid !== 'string' || !tid.trim()) return;
      const threadId = tid.trim();
      if (
        method === 'thread/closed' ||
        method === 'thread/archived' ||
        method === 'thread/deleted'
      ) {
        this.ignoredBackgroundThreadIds.delete(threadId);
        this.removeObservedThreadId(threadId);
        const wasActive = this.activeTurnByThread.delete(threadId);
        const hadPending = this.pendingUserInputByThread.delete(threadId);
        this.streamingAgentMessageByThread.delete(threadId);
        this.activeFlagsByThread.delete(threadId);
        this.threadRuntimeSettings.delete(threadId);
        this.threadResumeSettings.delete(threadId);
        this.observedGoalStatusByThread.delete(threadId);
        this.recentUsageLimitThreads.delete(threadId);
        if (wasActive || hadPending) {
          this.emitTurnLifecycle({
            type: 'turn_settled',
            threadId,
            remainingActiveCount: this.getTrackedActiveTurnCount()
          });
        }
        return;
      }
      if (method === 'thread/started' || method === 'thread/resumed') {
        const threadObj = parsed?.params?.thread;
        const role = this.classifyCodexThreadRole(threadObj);
        if (role === 'ignored') {
          if (this.markIgnoredBackgroundThread(threadId)) {
            this.emitTurnLifecycle({
              type: 'turn_settled',
              threadId,
              remainingActiveCount: this.getTrackedActiveTurnCount()
            });
          }
          return;
        }
        if (role === 'subagent') {
          this.markSubagentThread(threadId);
        }
      }
      if (this.ignoredBackgroundThreadIds.has(threadId)) {
        return;
      }
      const reqKind =
        typeof method === 'string' && parsed?.id !== undefined && parsed?.id !== null
          ? classifyInteractiveServerRequest(method, parsed?.params)
          : null;
      if (reqKind) {
        this.trackObservedThreadId(threadId);
        let reqMap = this.pendingUserInputByThread.get(threadId);
        if (!reqMap) {
          reqMap = new Map();
          this.pendingUserInputByThread.set(threadId, reqMap);
        }
        const toolName =
          typeof parsed?.params?.tool === 'string' ? parsed.params.tool.trim() : undefined;
        reqMap.set(String(parsed.id), {
          id: parsed.id,
          method,
          kind: reqKind,
          ...(toolName ? { tool: toolName } : {})
        });
        if (!this.activeTurnByThread.has(threadId)) {
          const turnId = typeof parsed?.params?.turnId === 'string' ? parsed.params.turnId.trim() : '';
          this.activeTurnByThread.set(threadId, {
            turnId,
            rootTurnId: null,
            startedAtSec: Math.floor(Date.now() / 1000)
          });
          this.emitTurnLifecycle({
            type: 'turn_started',
            threadId,
            remainingActiveCount: this.getTrackedActiveTurnCount()
          });
        }
        return;
      }
      this.trackObservedThreadId(threadId);
      if (method === 'turn/started') {
        const turn = parsed?.params?.turn;
        const turnId = typeof turn?.id === 'string' ? turn.id.trim() : '';
        this.recentUsageLimitThreads.delete(threadId);
        this.recentlySettledTurnIds.delete(threadId);
        this.streamingAgentMessageByThread.delete(threadId);
        this.pendingUserInputByThread.delete(threadId);
        this.activeFlagsByThread.delete(threadId);
        if (turnId) {
          this.activeTurnByThread.set(threadId, {
            turnId,
            rootTurnId: typeof turn?.rootTurnId === 'string' ? turn.rootTurnId : null,
            startedAtSec: typeof turn?.startedAt === 'number' ? turn.startedAt : null
          });
          this.emitTurnLifecycle({
            type: 'turn_started',
            threadId,
            remainingActiveCount: this.getTrackedActiveTurnCount()
          });
        }
      } else if (
        method === 'item/completed' ||
        method === 'hook/completed' ||
        method === 'item/autoApprovalReview/completed' ||
        method === 'thread/search/partial' ||
        method === 'item/commandExecution/terminalInteraction'
      ) {
        // Completion and trailing post-turn events clear streaming prose when relevant,
        // but NEVER fabricate a new `activeTurnByThread` entry (prevents stuck phantom turns).
        if (method !== 'item/completed' || parsed?.params?.item?.type === 'agentMessage') {
          this.streamingAgentMessageByThread.delete(threadId);
        }
      } else if (
        method === 'item/started' ||
        method === 'item/agentMessage/delta' ||
        method === 'item/reasoning/summaryTextDelta' ||
        method === 'item/reasoning/summaryPartAdded' ||
        method === 'item/reasoning/textDelta' ||
        method === 'item/commandExecution/outputDelta' ||
        method === 'item/fileChange/outputDelta' ||
        method === 'item/fileChange/patchUpdated' ||
        method === 'item/mcpToolCall/progress' ||
        method === 'item/autoApprovalReview/started' ||
        method === 'item/plan/delta' ||
        method === 'hook/started'
      ) {
        if (method === 'item/started' && parsed?.params?.item?.type === 'agentMessage') {
          const itemId =
            typeof parsed?.params?.item?.id === 'string' && parsed.params.item.id.trim()
              ? parsed.params.item.id.trim()
              : '__active__';
          const phase =
            typeof parsed?.params?.item?.phase === 'string'
              ? parsed.params.item.phase.trim().toLowerCase()
              : '';
          this.streamingAgentMessageByThread.set(threadId, {
            itemId,
            isCommentary: phase === 'commentary'
          });
        } else if (method === 'item/agentMessage/delta') {
          const itemId =
            typeof parsed?.params?.itemId === 'string' && parsed.params.itemId.trim()
              ? parsed.params.itemId.trim()
              : '__active__';
          const prev = this.streamingAgentMessageByThread.get(threadId);
          if (prev && prev.isCommentary && prev.itemId === '__active__' && itemId !== '__active__') {
            prev.itemId = itemId;
          } else if (!prev || prev.itemId !== itemId) {
            this.streamingAgentMessageByThread.set(threadId, {
              itemId,
              isCommentary: false
            });
          }
        } else if (
          method !== 'item/started' ||
          (typeof parsed?.params?.item?.type === 'string' &&
            parsed.params.item.type !== 'agentMessage')
        ) {
          // Tool call, web search, reasoning, hook, review, or plan activity means the turn
          // is in working phase, never streaming terminal prose (guards against missed item/completed).
          this.streamingAgentMessageByThread.delete(threadId);
        }
        const turnId = typeof parsed?.params?.turnId === 'string' ? parsed.params.turnId.trim() : '';
        if (!this.activeTurnByThread.has(threadId)) {
          // Guard against out-of-order late deltas arriving right after `turn/completed` / `idle`:
          // never resurrect a just-settled turn as a phantom active turn.
          const recentSettled = this.recentlySettledTurnIds.get(threadId);
          const isStalePostSettlement = Boolean(
            recentSettled &&
              Date.now() - recentSettled.at < 2000 &&
              ((turnId && recentSettled.turnId && turnId === recentSettled.turnId) ||
                (!turnId && Date.now() - recentSettled.at < 500))
          );
          if (!isStalePostSettlement) {
            this.activeTurnByThread.set(threadId, {
              turnId,
              rootTurnId: null,
              startedAtSec: Math.floor(Date.now() / 1000)
            });
            this.emitTurnLifecycle({
              type: 'turn_started',
              threadId,
              remainingActiveCount: this.getTrackedActiveTurnCount()
            });
          }
        } else {
          const existing = this.activeTurnByThread.get(threadId);
          if (existing && !existing.turnId && turnId) {
            existing.turnId = turnId;
          }
        }
      } else if (
        method === 'turn/plan/updated' ||
        method === 'turn/diff/updated' ||
        method === 'thread/tokenUsage/updated'
      ) {
        // These notifications can arrive outside an active turn (e.g. post-idle tokenUsage
        // reconciliation in openai.chatgpt); never fabricate a new active turn from them.
        const existing = this.activeTurnByThread.get(threadId);
        const turnId = typeof parsed?.params?.turnId === 'string' ? parsed.params.turnId.trim() : '';
        if (existing && !existing.turnId && turnId) {
          existing.turnId = turnId;
        }
      } else if (method === 'error') {
        const errInfo =
          parsed?.params?.error?.codexErrorInfo ??
          parsed?.params?.codexErrorInfo ??
          '';
        const willRetry = parsed?.params?.willRetry;
        if (errInfo === 'usageLimitExceeded') {
          const alreadyEmitted = willRetry === false;
          this.recentUsageLimitThreads.set(threadId, {
            at: Date.now(),
            emitted: alreadyEmitted
          });
          if (alreadyEmitted) {
            this.activeTurnByThread.delete(threadId);
            this.streamingAgentMessageByThread.delete(threadId);
            this.pendingUserInputByThread.delete(threadId);
            this.activeFlagsByThread.delete(threadId);
            this.emitTurnLifecycle({
              type: 'usage_limit',
              threadId,
              remainingActiveCount: this.getTrackedActiveTurnCount()
            });
          }
        } else if (willRetry === false) {
          const removed = this.activeTurnByThread.delete(threadId);
          const hadPending = this.pendingUserInputByThread.delete(threadId);
          this.streamingAgentMessageByThread.delete(threadId);
          this.activeFlagsByThread.delete(threadId);
          if (removed || hadPending) {
            this.emitTurnLifecycle({
              type: 'turn_settled',
              threadId,
              remainingActiveCount: this.getTrackedActiveTurnCount()
            });
          }
        }
      } else if (method === 'thread/goal/cleared') {
        this.observedGoalStatusByThread.delete(threadId);
      } else if (method === 'thread/goal/updated') {
        const goalStatus =
          typeof parsed?.params?.goal?.status === 'string'
            ? parsed.params.goal.status.trim()
            : typeof parsed?.params?.status === 'string'
              ? parsed.params.status.trim()
              : '';
        if (goalStatus) {
          this.observedGoalStatusByThread.set(threadId, {
            status: goalStatus,
            updatedAt: Date.now()
          });
          const normGoal = goalStatus.toLowerCase();
          if (normGoal === 'usagelimited' || normGoal === 'usage_limited') {
            this.activeTurnByThread.delete(threadId);
            this.streamingAgentMessageByThread.delete(threadId);
            this.pendingUserInputByThread.delete(threadId);
            this.activeFlagsByThread.delete(threadId);
            this.emitTurnLifecycle({
              type: 'goal_usage_limited',
              threadId,
              remainingActiveCount: this.getTrackedActiveTurnCount(),
              goalStatus
            });
          }
        }
      } else if (method === 'turn/completed') {
        const turnObj = parsed?.params?.turn;
        const turnId = typeof turnObj?.id === 'string' ? turnObj.id : '';
        const turnStatus = typeof turnObj?.status === 'string' ? turnObj.status : '';
        const errInfo =
          turnObj?.error?.codexErrorInfo ??
          parsed?.params?.error?.codexErrorInfo ??
          '';
        const errMsg = String(turnObj?.error?.message || parsed?.params?.error?.message || '');
        const existing = this.activeTurnByThread.get(threadId);
        let removed = false;
        let hadPending = false;
        const matchesCurrentTurn =
          !existing || !turnId || !existing.turnId || existing.turnId === turnId;
        if (matchesCurrentTurn) {
          removed = this.activeTurnByThread.delete(threadId);
          this.streamingAgentMessageByThread.delete(threadId);
          hadPending = this.pendingUserInputByThread.delete(threadId);
          this.activeFlagsByThread.delete(threadId);
          this.recentlySettledTurnIds.set(threadId, { turnId: turnId || existing?.turnId || '', at: Date.now() });
        }
        const recentLimit = this.recentUsageLimitThreads.get(threadId);
        const recentLimitAt = recentLimit?.at || 0;
        const isUsageLimit =
          errInfo === 'usageLimitExceeded' ||
          (turnStatus === 'failed' &&
            (Date.now() - recentLimitAt < 10_000 || /usage.?limit/i.test(errMsg)));
        if (isUsageLimit) {
          const alreadyEmitted = Boolean(recentLimit?.emitted && Date.now() - recentLimitAt < 10_000);
          this.recentUsageLimitThreads.delete(threadId);
          if (!alreadyEmitted) {
            this.emitTurnLifecycle({
              type: 'usage_limit',
              threadId,
              remainingActiveCount: this.getTrackedActiveTurnCount()
            });
          }
        } else if (removed || hadPending) {
          this.emitTurnLifecycle({
            type: 'turn_settled',
            threadId,
            remainingActiveCount: this.getTrackedActiveTurnCount()
          });
        }
      } else if (method === 'thread/status/changed') {
        const statusObj = parsed?.params?.status;
        const statusType = statusObj?.type;
        if (statusType === 'active') {
          const rawFlags = Array.isArray(statusObj?.activeFlags) ? statusObj.activeFlags : [];
          const cleanFlags = new Set<string>(
            rawFlags.filter((f: unknown): f is string => typeof f === 'string' && f.trim().length > 0)
          );
          if (cleanFlags.size > 0) {
            this.activeFlagsByThread.set(threadId, cleanFlags);
          } else {
            this.activeFlagsByThread.delete(threadId);
          }
          if (!this.activeTurnByThread.has(threadId)) {
            this.activeTurnByThread.set(threadId, {
              turnId: '',
              rootTurnId: null,
              startedAtSec: Math.floor(Date.now() / 1000)
            });
            this.emitTurnLifecycle({
              type: 'turn_started',
              threadId,
              remainingActiveCount: this.getTrackedActiveTurnCount()
            });
          }
        } else if (
          statusType === 'idle' ||
          statusType === 'notLoaded' ||
          statusType === 'systemError'
        ) {
          const prevTurnId = this.activeTurnByThread.get(threadId)?.turnId || '';
          const removed = this.activeTurnByThread.delete(threadId);
          const hadPending = this.pendingUserInputByThread.delete(threadId);
          this.streamingAgentMessageByThread.delete(threadId);
          this.activeFlagsByThread.delete(threadId);
          if (removed || hadPending) {
            this.recentlySettledTurnIds.set(threadId, { turnId: prevTurnId, at: Date.now() });
          }
          const recentLimit = this.recentUsageLimitThreads.get(threadId);
          const recentLimitAt = recentLimit?.at || 0;
          if (Date.now() - recentLimitAt < 10_000) {
            const alreadyEmitted = Boolean(recentLimit?.emitted);
            this.recentUsageLimitThreads.delete(threadId);
            if (!alreadyEmitted) {
              // A retryable usageLimitExceeded error was just observed before idle;
              // emit usage_limit directly rather than turn_settled so Autopilot never drops recovery.
              this.emitTurnLifecycle({
                type: 'usage_limit',
                threadId,
                remainingActiveCount: this.getTrackedActiveTurnCount()
              });
            }
          } else if (removed || hadPending) {
            this.emitTurnLifecycle({
              type: 'turn_settled',
              threadId,
              remainingActiveCount: this.getTrackedActiveTurnCount()
            });
          }
        }
      }
    } catch {}
  }

  private buildSyntheticInterruptedTurnLines(
    threadId: string,
    turnInfo: { turnId: string; rootTurnId: string | null; startedAtSec: number | null }
  ): string[] {
    const nowSec = Math.floor(Date.now() / 1000);
    return [
      JSON.stringify({
        method: 'turn/completed',
        params: {
          threadId,
          turn: {
            id: turnInfo.turnId,
            rootTurnId: turnInfo.rootTurnId,
            items: [],
            itemsView: 'notLoaded',
            status: 'interrupted',
            error: null,
            startedAt: turnInfo.startedAtSec,
            completedAt: nowSec,
            durationMs:
              turnInfo.startedAtSec !== null
                ? Math.max(0, (nowSec - turnInfo.startedAtSec) * 1000)
                : null
          }
        }
      }),
      JSON.stringify({
        method: 'thread/status/changed',
        params: {
          threadId,
          status: { type: 'idle' }
        }
      })
    ];
  }

  private trackObservedThreadId(rawId: unknown): void {
    if (typeof rawId !== 'string') return;
    const threadId = rawId.trim();
    if (!threadId) return;
    // Maintain recency order and cap size so long IDE sessions stay bounded
    if (this.observedThreadIds.has(threadId)) {
      this.observedThreadIds.delete(threadId);
    }
    this.observedThreadIds.add(threadId);
    while (this.observedThreadIds.size > 40) {
      const oldest = this.observedThreadIds.values().next().value;
      if (oldest === undefined) break;
      this.observedThreadIds.delete(oldest);
    }
  }

  private removeObservedThreadId(rawId: unknown): void {
    if (typeof rawId !== 'string') return;
    const threadId = rawId.trim();
    if (threadId) {
      this.observedThreadIds.delete(threadId);
    }
  }

  private buildInitializeParams(): Record<string, any> {
    if (this.capturedInitializeParams) {
      try {
        return JSON.parse(JSON.stringify(this.capturedInitializeParams));
      } catch {}
    }
    let extVersion = '26.1209.41427';
    try {
      const ext = vscode.extensions?.getExtension?.('openai.chatgpt');
      const v = ext?.packageJSON?.version;
      if (typeof v === 'string' && v.trim()) {
        extVersion = v.trim();
      }
    } catch {}
    return {
      clientInfo: {
        name: 'codex_vscode',
        title: 'Codex Extension',
        version: extVersion
      },
      capabilities: {
        experimentalApi: true,
        mcpServerOpenaiFormElicitation: true,
        requestAttestation: false,
        extensions: {
          'openai/elicitation': { form: {} }
        }
      }
    };
  }

  private extractThreadIdsFromQueuedWrites(
    queuedWrites: Array<{ chunk: any }>
  ): string[] {
    const ids: string[] = [];
    const seen = new Set<string>();
    const add = (raw: unknown) => {
      if (typeof raw !== 'string') return;
      const tid = raw.trim();
      if (!tid || seen.has(tid)) return;
      seen.add(tid);
      ids.push(tid);
    };
    const inspectLine = (line: string) => {
      if (
        !line.includes('"threadId"') ||
        (!line.includes('"turn/start"') &&
          !line.includes('"turn/steer"') &&
          !line.includes('"turn/interrupt"') &&
          !line.includes('"turn/addUserMessage"') &&
          !line.includes('"thread/goal/set"') &&
          !line.includes('"thread/read"') &&
          !line.includes('"thread/readState/update"') &&
          !line.includes('"thread/approveGuardianDeniedAction"') &&
          !line.includes('"review/start"'))
      ) {
        return;
      }
      try {
        const parsed = JSON.parse(line);
        add(parsed?.params?.threadId);
      } catch {}
    };
    let rawBuf: Buffer = Buffer.alloc(0);
    for (const item of queuedWrites) {
      const chunkBuf = this.chunkToBuffer(item.chunk);
      if (chunkBuf.length === 0) continue;
      rawBuf = rawBuf.length > 0 ? Buffer.concat([rawBuf, chunkBuf]) : chunkBuf;
      const { lines, rest } = this.splitBufferLines(rawBuf);
      rawBuf = rest;
      for (const line of lines) {
        inspectLine(line);
      }
    }
    if (rawBuf.length > 0) {
      const tail = rawBuf.toString('utf8').trim();
      if (tail) inspectLine(tail);
    }
    return ids;
  }

  /**
   * Queries `thread/loaded/list` directly on the outgoing `codex app-server` child process
   * (after `stdout` has been unpiped from `openai.chatgpt`'s parser) to obtain the exact set
   * of in-memory loaded threads (regular chats + Goals) before terminating the old PID.
   * Returns `null` if the child is unreachable or times out so callers can fall back cleanly.
   */
  private async queryLoadedThreadsFromChild(
    child: any,
    childStdin: any
  ): Promise<{ threadIds: string[] | null; preSettlementLines: string[] }> {
    if (
      !child ||
      !child.stdout ||
      !childStdin ||
      typeof childStdin.write !== 'function' ||
      childStdin.destroyed ||
      childStdin.writableEnded ||
      child.stdout.destroyed
    ) {
      return { threadIds: null, preSettlementLines: [] };
    }

    const MAX_PAGES = 5;
    const MAX_THREADS = 40;
    const PAGE_TIMEOUT_MS = 1200;
    const MAX_LINE_BYTES = 16 * 1024 * 1024;
    const loadedIds: string[] = [];
    const seen = new Set<string>();
    const preSettlementLines: string[] = [];
    let cursor: string | null | undefined = null;

    let rawBuf: Buffer = Buffer.alloc(0);
    let pendingId: string | null = null;
    let pendingResolve: ((msg: any | null) => void) | null = null;

    const onData = (chunk: Buffer | string) => {
      const chunkBuf = this.chunkToBuffer(chunk);
      if (chunkBuf.length === 0) return;
      rawBuf = rawBuf.length > 0 ? Buffer.concat([rawBuf, chunkBuf]) : chunkBuf;
      if (rawBuf.length > MAX_LINE_BYTES) {
        rawBuf = Buffer.alloc(0);
        return;
      }
      const { lines, rest } = this.splitBufferLines(rawBuf);
      rawBuf = rest;
      for (const line of lines) {
        try {
          const parsed = JSON.parse(line);
          if (pendingId && parsed && String(parsed.id) === pendingId) {
            const resolve = pendingResolve;
            pendingId = null;
            pendingResolve = null;
            resolve?.(parsed);
            continue;
          }
          const method = typeof parsed?.method === 'string' ? parsed.method : '';
          const tid = typeof parsed?.params?.threadId === 'string' ? parsed.params.threadId.trim() : '';
          if (
            tid &&
            (this.activeTurnByThread.has(tid) || preSettlementLines.length > 0) &&
            (method === 'turn/completed' ||
              method === 'item/completed' ||
              (method === 'thread/status/changed' && parsed?.params?.status?.type === 'idle'))
          ) {
            preSettlementLines.push(line);
          }
          // Keep passive phase/interactive state fresh while thread/loaded/list is in flight
          // so webSearch `item/started`, `thread/search/partial`, or `serverRequest/resolved`
          // arriving right before `inspectAndInterruptActiveTurnsOnChild` are never lost.
          this.observeStdoutStateLine(line);
        } catch {}
      }
    };

    const onChildExit = () => {
      const resolve = pendingResolve;
      pendingId = null;
      pendingResolve = null;
      resolve?.(null);
    };

    try {
      child.once?.('exit', onChildExit);
      child.stdout.on('data', onData);
      child.stdout.resume?.();
      for (let page = 0; page < MAX_PAGES && loadedIds.length < MAX_THREADS; page++) {
        const reqId = `charlier-loaded-list-${page}`;
        const msg = await new Promise<any | null>((resolve) => {
          pendingId = reqId;
          const timer = setTimeout(() => {
            if (pendingId === reqId) {
              pendingId = null;
              pendingResolve = null;
              resolve(null);
            }
          }, PAGE_TIMEOUT_MS);
          pendingResolve = (val: any | null) => {
            clearTimeout(timer);
            resolve(val);
          };
          try {
            const params: Record<string, any> = cursor ? { cursor } : {};
            childStdin.write(
              JSON.stringify({ id: reqId, method: 'thread/loaded/list', params }) + '\n'
            );
          } catch {
            clearTimeout(timer);
            pendingId = null;
            pendingResolve = null;
            resolve(null);
          }
        });

        if (!msg || msg.error || !Array.isArray(msg.result?.data)) {
          return { threadIds: page === 0 ? null : loadedIds, preSettlementLines };
        }
        for (const rawId of msg.result.data) {
          if (typeof rawId !== 'string') continue;
          const tid = rawId.trim();
          if (!tid || seen.has(tid)) continue;
          seen.add(tid);
          loadedIds.push(tid);
          if (loadedIds.length >= MAX_THREADS) break;
        }
        const nextCursor = msg.result?.nextCursor;
        if (typeof nextCursor === 'string' && nextCursor.trim()) {
          cursor = nextCursor;
        } else {
          break;
        }
      }
      return { threadIds: loadedIds, preSettlementLines };
    } catch {
      return { threadIds: loadedIds.length > 0 ? loadedIds : null, preSettlementLines };
    } finally {
      try {
        child.stdout?.pause?.();
        child.stdout?.removeListener?.('data', onData);
        child.removeListener?.('exit', onChildExit);
      } catch {}
    }
  }

  /**
   * Re-hydrates previously loaded threads into the replacement `codex app-server`'s in-memory
   * `ThreadManager` via `thread/resume({ threadId, excludeTurns: true })` BEFORE piping `stdout`
   * to `openai.chatgpt` and BEFORE flushing `queuedWrites`.
   * Restores both regular chats (`turn/start`) and paused/`usage_limited` Goals (`thread/goal/set`)
   * without triggering automatic turns, while filtering synthetic responses and pre-pipe thread
   * replay noise so `openai.chatgpt` receives only clean server notifications.
   */
  private async replayThreadResumesOnChild(
    child: any,
    threadIds: string[],
    initialBuf: Buffer = Buffer.alloc(0),
    priorityThreadIds?: ReadonlySet<string>
  ): Promise<{
    resumedIds: string[];
    permanentlyFailedIds: string[];
    trailingLines: string[];
    leftoverBuf: Buffer;
  }> {
    const uniqueIds: string[] = [];
    const seen = new Set<string>();
    for (const rawId of threadIds) {
      const tid = typeof rawId === 'string' ? rawId.trim() : '';
      if (!tid || seen.has(tid)) continue;
      seen.add(tid);
      uniqueIds.push(tid);
      if (uniqueIds.length >= 40) break;
    }
    if (uniqueIds.length === 0 || !child?.stdin || !child?.stdout) {
      return {
        resumedIds: [],
        permanentlyFailedIds: [],
        trailingLines: [],
        leftoverBuf: initialBuf
      };
    }

    const MAX_LINE_BYTES = 16 * 1024 * 1024;
    const resumedIdSet = new Set<string>(uniqueIds);
    const pendingRequests = new Map<string, (msg: any | null) => void>();
    const trailingLines: string[] = [];
    let rawBuf: Buffer = initialBuf;
    const priorityQueue: string[] = [];
    const backgroundQueue: string[] = [];
    if (priorityThreadIds && priorityThreadIds.size > 0) {
      for (const tid of uniqueIds) {
        if (priorityThreadIds.has(tid)) {
          priorityQueue.push(tid);
        } else {
          backgroundQueue.push(tid);
        }
      }
    } else {
      backgroundQueue.push(...uniqueIds);
    }

    const isRetryableResumeError = (err: any): boolean => {
      const msg = String(err?.message || err || '').toLowerCase();
      return (
        msg.includes('thread writer lock') ||
        msg.includes('already has an active writer') ||
        msg.includes('is closing; retry thread/resume') ||
        msg.includes('database is locked') ||
        msg.includes('sqlite_busy')
      );
    };

    const isPermanentMissingThreadError = (err: any): boolean => {
      const msg = String(err?.message || err || '').toLowerCase();
      return (
        msg.includes('no rollout found') ||
        msg.includes('failed to resolve rollout path') ||
        msg.includes('is archived') ||
        msg.includes('deleted')
      );
    };

    const processLine = (rawLine: string) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      let parsed: any = null;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        trailingLines.push(trimmed);
        return;
      }
      const idStr = parsed?.id !== undefined && parsed?.id !== null ? String(parsed.id) : '';
      if (idStr && pendingRequests.has(idStr)) {
        const resolve = pendingRequests.get(idStr)!;
        pendingRequests.delete(idStr);
        resolve(parsed);
        return;
      }
      if (idStr.startsWith('charlier-')) {
        return;
      }
      const method = typeof parsed?.method === 'string' ? parsed.method : '';
      const notifThreadId =
        typeof parsed?.params?.threadId === 'string'
          ? parsed.params.threadId
          : typeof parsed?.params?.thread?.id === 'string'
            ? parsed.params.thread.id
            : '';
      if (
        notifThreadId &&
        resumedIdSet.has(notifThreadId) &&
        (method === 'thread/status/changed' ||
          method === 'thread/goal/updated' ||
          method === 'thread/started' ||
          method === 'thread/resumed')
      ) {
        return;
      }
      trailingLines.push(trimmed);
    };

    const onData = (chunk: Buffer | string) => {
      const chunkBuf = this.chunkToBuffer(chunk);
      if (chunkBuf.length === 0) return;
      rawBuf = rawBuf.length > 0 ? Buffer.concat([rawBuf, chunkBuf]) : chunkBuf;
      if (rawBuf.length > MAX_LINE_BYTES) {
        rawBuf = Buffer.alloc(0);
        return;
      }
      const { lines, rest } = this.splitBufferLines(rawBuf);
      rawBuf = rest;
      for (const rawLine of lines) {
        processLine(rawLine);
      }
    };

    let childExited = false;
    const onChildExit = () => {
      childExited = true;
      for (const resolve of pendingRequests.values()) {
        try {
          resolve(null);
        } catch {}
      }
      pendingRequests.clear();
    };

    const sendResumeOnce = (
      threadId: string,
      reqId: string,
      timeoutMs: number,
      extraParams?: Record<string, any>
    ): Promise<any | null> =>
      new Promise<any | null>((resolve) => {
        if (childExited || timeoutMs <= 0 || child.stdin.destroyed || child.stdin.writableEnded) {
          resolve(null);
          return;
        }
        const timer = setTimeout(() => {
          pendingRequests.delete(reqId);
          resolve(null);
        }, timeoutMs);
        pendingRequests.set(reqId, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        try {
          child.stdin.write(
            JSON.stringify({
              id: reqId,
              method: 'thread/resume',
              params: {
                ...(extraParams || {}),
                threadId,
                excludeTurns: true
              }
            }) + '\n'
          );
        } catch {
          clearTimeout(timer);
          pendingRequests.delete(reqId);
          resolve(null);
        }
      });

    const resumedIds: string[] = [];
    const permanentlyFailedIds: string[] = [];
    try {
      child.once?.('exit', onChildExit);
      if (rawBuf.length > 0) {
        const { lines, rest } = this.splitBufferLines(rawBuf);
        rawBuf = rest;
        for (const rawLine of lines) {
          processLine(rawLine);
        }
      }
      child.stdout.on('data', onData);
      child.stdout.resume?.();
      const BATCH_SIZE = 4;
      const RETRY_DELAYS_MS = [150, 350];
      let seq = 0;
      const runQueue = async (
        queue: string[],
        totalBudgetMs: number,
        perReqCapMs: number,
        retryCapMs: number
      ) => {
        if (queue.length === 0 || childExited) return;
        const phaseDeadlineAt = Date.now() + totalBudgetMs;
        for (let i = 0; i < queue.length; i += BATCH_SIZE) {
          const remainingBudget = phaseDeadlineAt - Date.now();
          if (childExited || remainingBudget <= 50) break;
          const batch = queue.slice(i, i + BATCH_SIZE);
          await Promise.allSettled(
            batch.map(async (threadId) => {
              const savedResume = this.threadResumeSettings.get(threadId);
              const perReqTimeout = Math.min(perReqCapMs, Math.max(150, phaseDeadlineAt - Date.now()));
              let resp = await sendResumeOnce(
                threadId,
                `charlier-resume-${seq++}`,
                perReqTimeout,
                savedResume
              );
              for (const retryDelay of RETRY_DELAYS_MS) {
                if (!resp?.error || !isRetryableResumeError(resp.error)) break;
                if (childExited || phaseDeadlineAt - Date.now() <= retryDelay + 150) break;
                await new Promise((r) => setTimeout(r, retryDelay));
                const retryTimeout = Math.min(retryCapMs, Math.max(150, phaseDeadlineAt - Date.now()));
                resp = await sendResumeOnce(
                  threadId,
                  `charlier-resume-${seq++}`,
                  retryTimeout,
                  savedResume
                );
              }
              // If tier/account-specific resume overrides (e.g. Pro model/serviceTier on Plus/Free)
              // were rejected on the target account, fall back cleanly to config-only / bare resume.
              if (
                resp?.error &&
                savedResume &&
                !isRetryableResumeError(resp.error) &&
                !isPermanentMissingThreadError(resp.error) &&
                !childExited &&
                phaseDeadlineAt - Date.now() > 200
              ) {
                const fallbackParams: Record<string, any> = {};
                if (savedResume.config) fallbackParams.config = savedResume.config;
                if (savedResume.useSearchMcp !== undefined) {
                  fallbackParams.useSearchMcp = savedResume.useSearchMcp;
                }
                const retryTimeout = Math.min(retryCapMs, Math.max(150, phaseDeadlineAt - Date.now()));
                if (Object.keys(fallbackParams).length > 0 && Object.keys(fallbackParams).length < Object.keys(savedResume).length) {
                  resp = await sendResumeOnce(
                    threadId,
                    `charlier-resume-${seq++}`,
                    retryTimeout,
                    fallbackParams
                  );
                }
                if (
                  resp?.error &&
                  !isRetryableResumeError(resp.error) &&
                  !isPermanentMissingThreadError(resp.error) &&
                  !childExited &&
                  phaseDeadlineAt - Date.now() > 200
                ) {
                  const bareTimeout = Math.min(retryCapMs, Math.max(150, phaseDeadlineAt - Date.now()));
                  resp = await sendResumeOnce(threadId, `charlier-resume-${seq++}`, bareTimeout);
                }
              }
              if (resp && !resp.error) {
                resumedIds.push(threadId);
                // Harvest collaborationMode/sandbox/approvalPolicy/model/effort from ThreadResumeResponse
                // so late-attach threads still retain `:workspace`, Plan mode, and settings on turn/start.
                if (resp.result && typeof resp.result === 'object') {
                  const resumedThread = resp.result.thread;
                  const role = this.classifyCodexThreadRole(resumedThread);
                  if (role === 'ignored') {
                    this.markIgnoredBackgroundThread(threadId);
                  } else {
                    if (role === 'subagent') {
                      this.markSubagentThread(threadId);
                    }
                    const harvestedRt = this.extractRuntimeSettingsFromObject(resp.result, false);
                    if (harvestedRt) {
                      const existingRt = this.threadRuntimeSettings.get(threadId) || {};
                      this.setThreadRuntimeSettings(threadId, { ...harvestedRt, ...existingRt });
                    }
                  }
                }
              } else if (resp?.error && isPermanentMissingThreadError(resp.error)) {
                permanentlyFailedIds.push(threadId);
              }
            })
          );
        }
      };

      // Resume priority threads (active chats, Goals, 0% recovery, queued stdin targets) FIRST
      // with a generous budget (12s per-req / 15s total) so multi-MB rollouts + cold MCP server
      // startups never time out and silently skip continuation, then catch up background tabs.
      if (priorityQueue.length > 0) {
        await runQueue(priorityQueue, 15000, 12000, 6000);
        await runQueue(backgroundQueue, 3500, 2500, 1500);
      } else {
        await runQueue(backgroundQueue, 10000, 8000, 4000);
      }
    } catch {
      // Non-fatal: partial or failed replay must never fail the swap
    } finally {
      try {
        child.stdout?.pause?.();
        child.stdout?.removeListener?.('data', onData);
        child.removeListener?.('exit', onChildExit);
      } catch {}
      for (const resolve of pendingRequests.values()) {
        try {
          resolve(null);
        } catch {}
      }
      pendingRequests.clear();
    }

    return { resumedIds, permanentlyFailedIds, trailingLines, leftoverBuf: rawBuf };
  }

  /**
   * Detects any in-flight turns on the outgoing `codex app-server` (via passive `activeTurnByThread`
   * plus a fast `thread/read` fallback for turns started before Charlier attached), checks whether
   * each active turn belongs to an actively running Goal (`thread/goal/get`), and cleanly sends
   * `turn/interrupt` BEFORE killing `oldPid` so partial output flushes to rollout history and
   * `openai.chatgpt` receives `turn/completed (interrupted)` + `thread/status/changed (idle)`.
   * Prevents stuck spinners and broken `turn/steer` after mid-generation switches while recording
   * active mid-turn Goals for seamless continuation on Profile B.
   */
  private async inspectAndInterruptActiveTurnsOnChild(
    child: any,
    childStdin: any,
    candidateThreadIds: string[],
    canQueryLiveChild: boolean,
    checkActiveGoals: boolean
  ): Promise<{
    settlementLines: string[];
    activeGoalThreadIds: string[];
    activeChatThreadIds: string[];
    streamingProseThreadIds: Set<string>;
    waitingForUserThreadIds: Set<string>;
    reaskQuestionThreadIds: string[];
  }> {
    const activeTurns = new Map<
      string,
      { turnId: string; rootTurnId: string | null; startedAtSec: number | null }
    >();
    const streamingProseThreadIds = new Set<string>();
    const waitingQuestionThreadIds = new Set<string>();
    const waitingApprovalThreadIds = new Set<string>();
    const waitingForUserThreadIds = new Set<string>();
    const pendingRequestsSnapshot = new Map<
      string,
      Array<{ id: string | number; method: string; kind: 'question' | 'approval' }>
    >();
    const commentaryItemIdByThread = new Map<string, string>();
    for (const [tid, msgInfo] of this.streamingAgentMessageByThread.entries()) {
      if (msgInfo.isCommentary) {
        commentaryItemIdByThread.set(tid, msgInfo.itemId);
      } else {
        streamingProseThreadIds.add(tid);
      }
    }
    for (const [tid, reqMap] of this.pendingUserInputByThread.entries()) {
      if (this.ignoredBackgroundThreadIds.has(tid)) continue;
      if (reqMap.size > 0) {
        waitingForUserThreadIds.add(tid);
        const vals = Array.from(reqMap.values());
        pendingRequestsSnapshot.set(tid, vals);
        for (const v of vals) {
          if (v.kind === 'approval') {
            waitingApprovalThreadIds.add(tid);
          } else {
            waitingQuestionThreadIds.add(tid);
          }
        }
      }
    }
    for (const [tid, flags] of this.activeFlagsByThread.entries()) {
      if (this.ignoredBackgroundThreadIds.has(tid)) continue;
      if (flags.has('waitingOnApproval')) {
        waitingForUserThreadIds.add(tid);
        waitingApprovalThreadIds.add(tid);
      }
      if (flags.has('waitingOnUserInput')) {
        waitingForUserThreadIds.add(tid);
        waitingQuestionThreadIds.add(tid);
      }
    }
    for (const [tid, info] of this.activeTurnByThread.entries()) {
      if (this.ignoredBackgroundThreadIds.has(tid)) continue;
      activeTurns.set(tid, { ...info });
    }
    for (const tid of waitingForUserThreadIds) {
      if (!activeTurns.has(tid)) {
        activeTurns.set(tid, {
          turnId: '',
          rootTurnId: null,
          startedAtSec: Math.floor(Date.now() / 1000)
        });
      }
    }

    const buildResolvedRequestLines = (tid: string): string[] => {
      const reqs = pendingRequestsSnapshot.get(tid);
      if (!reqs || reqs.length === 0) return [];
      return reqs.map((req) =>
        JSON.stringify({
          method: 'serverRequest/resolved',
          params: { threadId: tid, requestId: req.id }
        })
      );
    };

    const uniqueCandidates: string[] = [];
    const seen = new Set<string>();
    for (const rawId of [...activeTurns.keys(), ...candidateThreadIds]) {
      const tid = typeof rawId === 'string' ? rawId.trim() : '';
      if (!tid || seen.has(tid) || this.ignoredBackgroundThreadIds.has(tid)) continue;
      seen.add(tid);
      uniqueCandidates.push(tid);
      if (uniqueCandidates.length >= 40) break;
    }

    if (
      !canQueryLiveChild ||
      !child?.stdout ||
      !childStdin ||
      typeof childStdin.write !== 'function' ||
      childStdin.destroyed ||
      childStdin.writableEnded ||
      child.stdout.destroyed
    ) {
      const settlementLines: string[] = [];
      for (const [tid, info] of activeTurns.entries()) {
        settlementLines.push(...buildResolvedRequestLines(tid));
        settlementLines.push(...this.buildSyntheticInterruptedTurnLines(tid, info));
        this.activeTurnByThread.delete(tid);
        this.streamingAgentMessageByThread.delete(tid);
        this.pendingUserInputByThread.delete(tid);
        this.activeFlagsByThread.delete(tid);
      }
      return {
        settlementLines,
        activeGoalThreadIds: [],
        activeChatThreadIds: [],
        streamingProseThreadIds,
        waitingForUserThreadIds,
        reaskQuestionThreadIds: []
      };
    }

    const MAX_LINE_BYTES = 16 * 1024 * 1024;
    const pendingRequests = new Map<string, (msg: any | null) => void>();
    const interruptWaiters = new Map<string, () => void>();
    const capturedLinesByThread = new Map<
      string,
      { hasCompleted: boolean; hasIdle: boolean; lines: string[] }
    >();
    const activeGoalThreadIds: string[] = [];
    const pausedOrBlockedGoalThreadIds = new Set<string>();
    const naturallyCompletedIds = new Set<string>();
    let rawBuf: Buffer = Buffer.alloc(0);
    let childExited = false;
    let reqSeq = 0;

    const recordThreadEvent = (tid: string, line: string, method: string, parsed: any) => {
      let bucket = capturedLinesByThread.get(tid);
      if (!bucket) {
        bucket = { hasCompleted: false, hasIdle: false, lines: [] };
        capturedLinesByThread.set(tid, bucket);
      }
      if (method === 'turn/completed') {
        bucket.hasCompleted = true;
        bucket.lines.push(line);
        const turnStatus = parsed?.params?.turn?.status;
        // Only `'completed'` is a genuine natural completion; `'failed'` can occur when
        // `turn/interrupt` aborts an in-flight server-side `webSearch` or SSE stream.
        if (turnStatus === 'completed') {
          naturallyCompletedIds.add(tid);
        }
        const waiter = interruptWaiters.get(tid);
        if (waiter) {
          interruptWaiters.delete(tid);
          waiter();
        }
      } else if (method === 'thread/status/changed' && parsed?.params?.status?.type === 'idle') {
        bucket.hasIdle = true;
        bucket.lines.push(line);
      } else if (method === 'item/started' && parsed?.params?.item?.type === 'agentMessage') {
        const phase =
          typeof parsed?.params?.item?.phase === 'string'
            ? parsed.params.item.phase.trim().toLowerCase()
            : '';
        const itemId =
          typeof parsed?.params?.item?.id === 'string' && parsed.params.item.id.trim()
            ? parsed.params.item.id.trim()
            : '__active__';
        if (phase === 'commentary') {
          commentaryItemIdByThread.set(tid, itemId);
          streamingProseThreadIds.delete(tid);
        } else {
          commentaryItemIdByThread.delete(tid);
          streamingProseThreadIds.add(tid);
        }
      } else if (method === 'item/agentMessage/delta') {
        const itemId =
          typeof parsed?.params?.itemId === 'string' && parsed.params.itemId.trim()
            ? parsed.params.itemId.trim()
            : '__active__';
        const trackedCommentary = commentaryItemIdByThread.get(tid);
        if (trackedCommentary === '__active__' && itemId !== '__active__') {
          commentaryItemIdByThread.set(tid, itemId);
        } else if (trackedCommentary !== itemId) {
          streamingProseThreadIds.add(tid);
        }
      } else if (
        (method === 'item/started' &&
          typeof parsed?.params?.item?.type === 'string' &&
          parsed.params.item.type !== 'agentMessage') ||
        method === 'item/reasoning/summaryTextDelta' ||
        method === 'item/reasoning/summaryPartAdded' ||
        method === 'item/reasoning/textDelta' ||
        method === 'item/commandExecution/outputDelta' ||
        method === 'item/commandExecution/terminalInteraction' ||
        method === 'item/fileChange/outputDelta' ||
        method === 'item/fileChange/patchUpdated' ||
        method === 'item/mcpToolCall/progress' ||
        method === 'item/autoApprovalReview/started' ||
        method === 'item/autoApprovalReview/completed' ||
        method === 'item/plan/delta' ||
        method === 'hook/started' ||
        method === 'hook/completed' ||
        method === 'thread/search/partial'
      ) {
        commentaryItemIdByThread.delete(tid);
        streamingProseThreadIds.delete(tid);
      } else if (method === 'item/completed') {
        if (parsed?.params?.item?.type === 'agentMessage') {
          commentaryItemIdByThread.delete(tid);
          streamingProseThreadIds.delete(tid);
        }
        bucket.lines.push(line);
      }
    };

    const onData = (chunk: Buffer | string) => {
      const chunkBuf = this.chunkToBuffer(chunk);
      if (chunkBuf.length === 0) return;
      rawBuf = rawBuf.length > 0 ? Buffer.concat([rawBuf, chunkBuf]) : chunkBuf;
      if (rawBuf.length > MAX_LINE_BYTES) {
        rawBuf = Buffer.alloc(0);
        return;
      }
      const { lines, rest } = this.splitBufferLines(rawBuf);
      rawBuf = rest;
      for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (!trimmed) continue;
        let parsed: any = null;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          continue;
        }
        const idStr = parsed?.id !== undefined && parsed?.id !== null ? String(parsed.id) : '';
        if (idStr && pendingRequests.has(idStr)) {
          const resolve = pendingRequests.get(idStr)!;
          pendingRequests.delete(idStr);
          resolve(parsed);
          continue;
        }
        const method = typeof parsed?.method === 'string' ? parsed.method : '';
        const notifTid =
          typeof parsed?.params?.threadId === 'string'
            ? parsed.params.threadId
            : typeof parsed?.params?.conversationId === 'string'
              ? parsed.params.conversationId
              : '';
        const liveReqKind =
          notifTid && parsed?.id !== undefined && parsed?.id !== null
            ? classifyInteractiveServerRequest(method, parsed?.params)
            : null;
        if (liveReqKind && notifTid) {
          waitingForUserThreadIds.add(notifTid);
          if (liveReqKind === 'approval') {
            waitingApprovalThreadIds.add(notifTid);
          } else {
            waitingQuestionThreadIds.add(notifTid);
          }
          if (!activeTurns.has(notifTid)) {
            activeTurns.set(notifTid, {
              turnId: typeof parsed?.params?.turnId === 'string' ? parsed.params.turnId.trim() : '',
              rootTurnId: null,
              startedAtSec: Math.floor(Date.now() / 1000)
            });
          }
          const list = pendingRequestsSnapshot.get(notifTid) || [];
          if (!list.some((r) => String(r.id) === String(parsed.id))) {
            list.push({ id: parsed.id, method, kind: liveReqKind });
            pendingRequestsSnapshot.set(notifTid, list);
          }
        }
        if (notifTid && activeTurns.has(notifTid)) {
          recordThreadEvent(notifTid, trimmed, method, parsed);
        }
      }
    };

    const onChildExit = () => {
      childExited = true;
      for (const resolve of pendingRequests.values()) {
        try {
          resolve(null);
        } catch {}
      }
      pendingRequests.clear();
      for (const done of interruptWaiters.values()) {
        try {
          done();
        } catch {}
      }
      interruptWaiters.clear();
    };

    const sendReq = (method: string, params: Record<string, any>, timeoutMs: number): Promise<any | null> =>
      new Promise<any | null>((resolve) => {
        if (childExited || timeoutMs <= 0 || childStdin.destroyed || childStdin.writableEnded) {
          resolve(null);
          return;
        }
        const reqId = `charlier-prekill-${reqSeq++}`;
        const timer = setTimeout(() => {
          pendingRequests.delete(reqId);
          resolve(null);
        }, timeoutMs);
        pendingRequests.set(reqId, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        try {
          childStdin.write(JSON.stringify({ id: reqId, method, params }) + '\n');
        } catch {
          clearTimeout(timer);
          pendingRequests.delete(reqId);
          resolve(null);
        }
      });

    try {
      child.once?.('exit', onChildExit);
      child.stdout.on('data', onData);
      child.stdout.resume?.();

      // 1. Probe any loaded threads not already tracked with a resolved turnId to catch pre-attach mid-turn runs
      const untracked = uniqueCandidates.filter((tid) => !activeTurns.get(tid)?.turnId);
      const BATCH_SIZE = 4;
      for (let i = 0; i < untracked.length && !childExited; i += BATCH_SIZE) {
        const batch = untracked.slice(i, i + BATCH_SIZE);
        await Promise.allSettled(
          batch.map(async (tid) => {
            const meta = await sendReq('thread/read', { threadId: tid, includeTurns: false }, 600);
            const metaThread = meta?.result?.thread;
            const metaRole = this.classifyCodexThreadRole(metaThread);
            if (metaRole === 'ignored') {
              this.markIgnoredBackgroundThread(tid);
              activeTurns.delete(tid);
              return;
            }
            if (metaRole === 'subagent') {
              this.markSubagentThread(tid);
            }
            const metaStatus = metaThread?.status?.type;
            if (metaStatus !== 'active') {
              if (meta && !meta.error && metaStatus && metaStatus !== 'active') {
                activeTurns.delete(tid);
              }
              return;
            }
            const full = await sendReq('thread/read', { threadId: tid, includeTurns: true }, 2000);
            const fullThread = full?.result?.thread;
            const fullRole = this.classifyCodexThreadRole(fullThread);
            if (fullRole === 'ignored') {
              this.markIgnoredBackgroundThread(tid);
              activeTurns.delete(tid);
              return;
            }
            if (fullRole === 'subagent') {
              this.markSubagentThread(tid);
            }
            const fullStatus = fullThread?.status?.type;
            if (fullStatus && fullStatus !== 'active') {
              activeTurns.delete(tid);
              return;
            }
            const activeFlags: string[] = Array.isArray(fullThread?.status?.activeFlags)
              ? fullThread.status.activeFlags
              : Array.isArray(metaThread?.status?.activeFlags)
                ? metaThread.status.activeFlags
                : [];
            if (activeFlags.includes('waitingOnApproval')) {
              waitingForUserThreadIds.add(tid);
              waitingApprovalThreadIds.add(tid);
            }
            if (activeFlags.includes('waitingOnUserInput')) {
              waitingForUserThreadIds.add(tid);
              waitingQuestionThreadIds.add(tid);
            }
            const turns = Array.isArray(fullThread?.turns) ? fullThread.turns : [];
            const liveTurn = [...turns]
              .reverse()
              .find((t: any) => !t?.status || t.status === 'inProgress');
            if (liveTurn && typeof liveTurn.id === 'string' && liveTurn.id.trim()) {
              activeTurns.set(tid, {
                turnId: liveTurn.id.trim(),
                rootTurnId: typeof liveTurn.rootTurnId === 'string' ? liveTurn.rootTurnId : null,
                startedAtSec: typeof liveTurn.startedAt === 'number' ? liveTurn.startedAt : null
              });
              // On late Charlier attach mid-turn, inspect liveTurn.items accurately:
              // ThreadItem::AgentMessage has NO `status`/`completed` field in Codex's schema,
              // so ONLY treat the turn as streaming terminal prose when the LAST item is a
              // non-commentary agentMessage with text and no pending questions (never when a
              // trailing `webSearch`, tool call, or reasoning item is active).
              const items = Array.isArray(liveTurn.items) ? liveTurn.items : [];
              const lastItem = items.length > 0 ? items[items.length - 1] : null;
              if (lastItem && typeof lastItem === 'object' && String(lastItem.type || '') === 'agentMessage') {
                const lastPhase = String(lastItem.phase || '').trim().toLowerCase();
                const lastQuestions = Array.isArray(lastItem.questions) ? lastItem.questions : [];
                const lastStatus = String(lastItem.status || '').toLowerCase();
                const lastDone =
                  lastItem.completed === true ||
                  lastStatus === 'completed' ||
                  lastStatus === 'done' ||
                  lastStatus === 'interrupted';
                if (lastQuestions.length > 0) {
                  waitingForUserThreadIds.add(tid);
                  waitingQuestionThreadIds.add(tid);
                } else if (!lastDone && lastPhase !== 'commentary') {
                  streamingProseThreadIds.add(tid);
                }
              }
              for (const item of items) {
                if (!item || typeof item !== 'object') continue;
                const itemType = String(item.type || '');
                const itemStatus = String(item.status || '').toLowerCase();
                const isDone =
                  item.completed === true ||
                  itemStatus === 'completed' ||
                  itemStatus === 'done' ||
                  itemStatus === 'declined' ||
                  itemStatus === 'failed' ||
                  itemStatus === 'interrupted' ||
                  itemStatus === 'cancelled' ||
                  itemStatus === 'canceled';
                if (!isDone && itemType !== 'agentMessage') {
                  const dynTool =
                    itemType === 'dynamicToolCall' && typeof item.tool === 'string'
                      ? item.tool.trim()
                      : '';
                  const isCompletedSetupStep =
                    dynTool === 'setup_codex_step' && item.arguments?.step === 'complete';
                  if (
                    !isCompletedSetupStep &&
                    (/requestUserInput|requestOptionPicker/i.test(itemType) ||
                      (dynTool && INTERACTIVE_DYNAMIC_QUESTION_TOOLS.has(dynTool)))
                  ) {
                    waitingForUserThreadIds.add(tid);
                    waitingQuestionThreadIds.add(tid);
                  } else if (
                    /elicitation|Approval/i.test(itemType) ||
                    itemStatus === 'pendingapproval' ||
                    itemStatus === 'awaitingapproval'
                  ) {
                    waitingForUserThreadIds.add(tid);
                    waitingApprovalThreadIds.add(tid);
                  } else if (itemStatus === 'waitingforuser') {
                    waitingForUserThreadIds.add(tid);
                    waitingApprovalThreadIds.add(tid);
                  }
                }
              }
            }
          })
        );
      }

      if (activeTurns.size === 0 || childExited) {
        const fallbackLines: string[] = [];
        for (const [tid, info] of activeTurns.entries()) {
          fallbackLines.push(...buildResolvedRequestLines(tid));
          fallbackLines.push(...this.buildSyntheticInterruptedTurnLines(tid, info));
          this.activeTurnByThread.delete(tid);
          this.streamingAgentMessageByThread.delete(tid);
          this.pendingUserInputByThread.delete(tid);
          this.activeFlagsByThread.delete(tid);
        }
        return {
          settlementLines: fallbackLines,
          activeGoalThreadIds: [],
          activeChatThreadIds: [],
          streamingProseThreadIds,
          waitingForUserThreadIds,
          reaskQuestionThreadIds: []
        };
      }

      // 2. Classify active mid-turn threads via thread/goal/get (fail-closed on paused/blocked goals,
      //    with one bounded retry on transient timeout so heavy webSearch/MCP turns are not skipped):
      //    - goal.status === 'active' -> native Goal continuation (thread/goal/set)
      //    - confirmed no goal, completed historical goal, or -32601 unsupported -> eligible regular chat
      //    - paused/blocked/budgetLimited goal or repeated probe error -> settle cleanly to idle
      const activeEntries = Array.from(activeTurns.entries());
      if (checkActiveGoals) {
        await Promise.allSettled(
          activeEntries.map(async ([tid]) => {
            let goalResp = await sendReq('thread/goal/get', { threadId: tid }, 800);
            if (!goalResp && !childExited) {
              goalResp = await sendReq('thread/goal/get', { threadId: tid }, 1000);
            }
            const rawGoalStatus = goalResp?.result?.goal?.status;
            const normGoalStatus =
              typeof rawGoalStatus === 'string' ? rawGoalStatus.trim().toLowerCase() : '';
            if (normGoalStatus === 'active') {
              activeGoalThreadIds.push(tid);
            } else if (
              (goalResp &&
                !goalResp.error &&
                (!goalResp.result?.goal ||
                  normGoalStatus === 'complete' ||
                  normGoalStatus === 'completed')) ||
              goalResp?.error?.code === -32601
            ) {
              // Confirmed regular chat (no active/paused goal attached)
            } else {
              pausedOrBlockedGoalThreadIds.add(tid);
            }
          })
        );
      }

      // 3. Interrupt every active turn cleanly and wait briefly for oldPid to flush rollout + turn/completed
      await Promise.allSettled(
        activeEntries.map(async ([tid, info]) => {
          const settled = new Promise<void>((resolve) => {
            if (capturedLinesByThread.get(tid)?.hasCompleted || childExited) {
              resolve();
              return;
            }
            const timer = setTimeout(() => {
              interruptWaiters.delete(tid);
              resolve();
            }, 650);
            interruptWaiters.set(tid, () => {
              clearTimeout(timer);
              resolve();
            });
          });
          await sendReq('turn/interrupt', { threadId: tid, turnId: info.turnId }, 500);
          await settled;
        })
      );
    } catch {
      // Non-fatal: synthetic settlement lines below still unlock openai.chatgpt cleanly
    } finally {
      try {
        child.stdout?.pause?.();
        child.stdout?.removeListener?.('data', onData);
        child.removeListener?.('exit', onChildExit);
      } catch {}
      for (const resolve of pendingRequests.values()) {
        try {
          resolve(null);
        } catch {}
      }
      pendingRequests.clear();
      for (const done of interruptWaiters.values()) {
        try {
          done();
        } catch {}
      }
      interruptWaiters.clear();
    }

    const settlementLines: string[] = [];
    for (const [tid, info] of activeTurns.entries()) {
      settlementLines.push(...buildResolvedRequestLines(tid));
      const captured = capturedLinesByThread.get(tid);
      if (captured && captured.lines.length > 0) {
        settlementLines.push(...captured.lines);
      }
      if (!captured?.hasCompleted) {
        settlementLines.push(this.buildSyntheticInterruptedTurnLines(tid, info)[0]);
      }
      if (!captured?.hasIdle) {
        settlementLines.push(
          JSON.stringify({
            method: 'thread/status/changed',
            params: { threadId: tid, status: { type: 'idle' } }
          })
        );
      }
      this.activeTurnByThread.delete(tid);
      this.streamingAgentMessageByThread.delete(tid);
      this.pendingUserInputByThread.delete(tid);
      this.activeFlagsByThread.delete(tid);
    }

    // Strictly exclude threads waiting on user input from direct Goal/chat continuation so
    // forced cuts never auto-answer or auto-approve. Pure clarification question cards
    // (`/grill-me`, `/plan` `requestUserInput`, `request_option_picker`) without any pending
    // approval are returned separately in `reaskQuestionThreadIds` so Account B can cleanly
    // re-present the exact clickable question card without guessing answers or running tools.
    const filteredActiveGoalIds = activeGoalThreadIds.filter(
      (tid) => !naturallyCompletedIds.has(tid) && !waitingForUserThreadIds.has(tid)
    );
    const activeGoalSet = new Set(filteredActiveGoalIds);
    const activeChatThreadIds = checkActiveGoals
      ? Array.from(activeTurns.keys()).filter(
          (tid) =>
            !naturallyCompletedIds.has(tid) &&
            !waitingForUserThreadIds.has(tid) &&
            !activeGoalSet.has(tid) &&
            !pausedOrBlockedGoalThreadIds.has(tid) &&
            !this.subagentThreadIds.has(tid)
        )
      : [];
    const reaskQuestionThreadIds = checkActiveGoals
      ? Array.from(waitingQuestionThreadIds).filter(
          (tid) =>
            !naturallyCompletedIds.has(tid) &&
            !waitingApprovalThreadIds.has(tid) &&
            !pausedOrBlockedGoalThreadIds.has(tid) &&
            !this.subagentThreadIds.has(tid)
        )
      : [];

    return {
      settlementLines,
      activeGoalThreadIds: filteredActiveGoalIds,
      activeChatThreadIds,
      streamingProseThreadIds,
      waitingForUserThreadIds,
      reaskQuestionThreadIds
    };
  }

  /**
   * Restarts Goals that were actively executing mid-turn at the moment of account switch
   * (`goal.status === 'active'`) on the freshly resumed replacement `codex app-server`.
   * Consumes only Charlier's synthetic RPC response IDs while preserving all resulting
   * `thread/status/changed`, `turn/started`, and `thread/goal/updated` notifications for `parser`.
   */
  private async continueActiveGoalsOnChild(
    child: any,
    goalThreadIds: string[],
    initialBuf: Buffer = Buffer.alloc(0)
  ): Promise<{ trailingLines: string[]; leftoverBuf: Buffer; startedThreadIds: Set<string> }> {
    const uniqueIds = Array.from(new Set(goalThreadIds.map((t) => t.trim()).filter(Boolean)));
    const startedThreadIds = new Set<string>();
    if (uniqueIds.length === 0 || !child?.stdin || !child?.stdout) {
      return { trailingLines: [], leftoverBuf: initialBuf, startedThreadIds };
    }

    const MAX_LINE_BYTES = 16 * 1024 * 1024;
    const pendingRequests = new Map<string, (msg: any | null) => void>();
    const turnStartWaiters = new Map<string, () => void>();
    const trailingLines: string[] = [];
    let rawBuf: Buffer = initialBuf;
    let childExited = false;

    const processLine = (rawLine: string) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      let parsed: any = null;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        trailingLines.push(trimmed);
        return;
      }
      const idStr = parsed?.id !== undefined && parsed?.id !== null ? String(parsed.id) : '';
      if (idStr && pendingRequests.has(idStr)) {
        const resolve = pendingRequests.get(idStr)!;
        pendingRequests.delete(idStr);
        resolve(parsed);
        return;
      }
      if (idStr.startsWith('charlier-')) {
        return;
      }
      if (parsed?.method === 'turn/started') {
        const notifTid = typeof parsed?.params?.threadId === 'string' ? parsed.params.threadId.trim() : '';
        if (notifTid) {
          startedThreadIds.add(notifTid);
          const waiter = turnStartWaiters.get(notifTid);
          if (waiter) {
            turnStartWaiters.delete(notifTid);
            waiter();
          }
        }
      }
      trailingLines.push(trimmed);
    };

    const onData = (chunk: Buffer | string) => {
      const chunkBuf = this.chunkToBuffer(chunk);
      if (chunkBuf.length === 0) return;
      rawBuf = rawBuf.length > 0 ? Buffer.concat([rawBuf, chunkBuf]) : chunkBuf;
      if (rawBuf.length > MAX_LINE_BYTES) {
        rawBuf = Buffer.alloc(0);
        return;
      }
      const { lines, rest } = this.splitBufferLines(rawBuf);
      rawBuf = rest;
      for (const rawLine of lines) {
        processLine(rawLine);
      }
    };

    const onChildExit = () => {
      childExited = true;
      for (const resolve of pendingRequests.values()) {
        try {
          resolve(null);
        } catch {}
      }
      pendingRequests.clear();
      for (const done of turnStartWaiters.values()) {
        try {
          done();
        } catch {}
      }
      turnStartWaiters.clear();
    };

    try {
      child.once?.('exit', onChildExit);
      if (rawBuf.length > 0) {
        const { lines, rest } = this.splitBufferLines(rawBuf);
        rawBuf = rest;
        for (const rawLine of lines) {
          processLine(rawLine);
        }
      }
      child.stdout.on('data', onData);
      child.stdout.resume?.();

      await Promise.allSettled(
        uniqueIds.map(async (threadId, idx) => {
          const reqId = `charlier-goal-continue-${idx}`;
          const resp = await new Promise<any | null>((resolve) => {
            if (childExited || child.stdin.destroyed || child.stdin.writableEnded) {
              resolve(null);
              return;
            }
            const timer = setTimeout(() => {
              pendingRequests.delete(reqId);
              resolve(null);
            }, 3000);
            pendingRequests.set(reqId, (msg) => {
              clearTimeout(timer);
              resolve(msg);
            });
            try {
              child.stdin.write(
                JSON.stringify({
                  id: reqId,
                  method: 'thread/goal/set',
                  params: {
                    threadId,
                    origin: 'user',
                    status: 'active'
                  }
                }) + '\n'
              );
            } catch {
              clearTimeout(timer);
              pendingRequests.delete(reqId);
              resolve(null);
            }
          });
          if (!resp || resp.error || startedThreadIds.has(threadId) || childExited) {
            return;
          }
          // Wait briefly for the async Goal runtime to emit `turn/started` so `openai.chatgpt`
          // receives the new turn before settling the old turn (zero visual pause).
          await new Promise<void>((resolve) => {
            if (startedThreadIds.has(threadId) || childExited) {
              resolve();
              return;
            }
            const timer = setTimeout(() => {
              turnStartWaiters.delete(threadId);
              resolve();
            }, 700);
            turnStartWaiters.set(threadId, () => {
              clearTimeout(timer);
              resolve();
            });
          });
        })
      );
    } catch {
      // Non-fatal
    } finally {
      try {
        child.stdout?.pause?.();
        child.stdout?.removeListener?.('data', onData);
        child.removeListener?.('exit', onChildExit);
      } catch {}
      for (const resolve of pendingRequests.values()) {
        try {
          resolve(null);
        } catch {}
      }
      pendingRequests.clear();
      for (const done of turnStartWaiters.values()) {
        try {
          done();
        } catch {}
      }
      turnStartWaiters.clear();
    }

    return { trailingLines, leftoverBuf: rawBuf, startedThreadIds };
  }

  /**
   * Probes `thread/goal/get` on recently drained/usage-limited threads before killing `oldPid`
   * so active or `usageLimited` Goals roll cleanly onto Account B at turn boundaries without
   * ever waking paused or completed Goals.
   */
  private async probeBoundaryGoalsOnChild(
    child: any,
    childStdin: any,
    candidateThreadIds: readonly string[]
  ): Promise<{ confirmedGoals: string[]; preSettlementLines: string[] }> {
    const uniqueIds = Array.from(new Set(candidateThreadIds.map((t) => t.trim()).filter(Boolean)));
    if (uniqueIds.length === 0 || !child?.stdout || !childStdin || childStdin.destroyed || childStdin.writableEnded) {
      return { confirmedGoals: [], preSettlementLines: [] };
    }
    const confirmedGoals: string[] = [];
    const preSettlementLines: string[] = [];
    const pendingRequests = new Map<string, (msg: any | null) => void>();
    let rawBuf: Buffer = Buffer.alloc(0);
    let childExited = false;

    const processLine = (rawLine: string) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      try {
        const parsed = JSON.parse(trimmed);
        const idStr = parsed?.id !== undefined && parsed?.id !== null ? String(parsed.id) : '';
        if (idStr && pendingRequests.has(idStr)) {
          const resolve = pendingRequests.get(idStr)!;
          pendingRequests.delete(idStr);
          resolve(parsed);
          return;
        }
        const method = typeof parsed?.method === 'string' ? parsed.method : '';
        const tid = typeof parsed?.params?.threadId === 'string' ? parsed.params.threadId.trim() : '';
        if (
          tid &&
          (this.activeTurnByThread.has(tid) || preSettlementLines.length > 0) &&
          (method === 'turn/completed' ||
            method === 'item/completed' ||
            (method === 'thread/status/changed' && parsed?.params?.status?.type === 'idle'))
        ) {
          preSettlementLines.push(trimmed);
        }
        this.observeStdoutStateLine(trimmed);
      } catch {}
    };
    const onData = (chunk: Buffer | string) => {
      const chunkBuf = this.chunkToBuffer(chunk);
      if (chunkBuf.length === 0) return;
      rawBuf = rawBuf.length > 0 ? Buffer.concat([rawBuf, chunkBuf]) : chunkBuf;
      if (rawBuf.length > 16 * 1024 * 1024) {
        rawBuf = Buffer.alloc(0);
        return;
      }
      const { lines, rest } = this.splitBufferLines(rawBuf);
      rawBuf = rest;
      for (const l of lines) processLine(l);
    };
    const onChildExit = () => {
      childExited = true;
      for (const resolve of pendingRequests.values()) {
        try { resolve(null); } catch {}
      }
      pendingRequests.clear();
    };

    try {
      child.once?.('exit', onChildExit);
      child.stdout.on('data', onData);
      child.stdout.resume?.();

      await Promise.allSettled(
        uniqueIds.map((threadId, idx) => {
          const reqId = `charlier-boundary-goal-${idx}`;
          return new Promise<void>((resolve) => {
            if (childExited || childStdin.destroyed || childStdin.writableEnded) {
              resolve();
              return;
            }
            const timer = setTimeout(() => {
              pendingRequests.delete(reqId);
              resolve();
            }, 800);
            pendingRequests.set(reqId, (msg) => {
              clearTimeout(timer);
              const rawStatus =
                typeof msg?.result?.goal?.status === 'string'
                  ? msg.result.goal.status.trim().toLowerCase()
                  : '';
              if (rawStatus === 'active' || rawStatus === 'usagelimited' || rawStatus === 'usage_limited') {
                confirmedGoals.push(threadId);
              }
              resolve();
            });
            try {
              childStdin.write(
                JSON.stringify({
                  id: reqId,
                  method: 'thread/goal/get',
                  params: { threadId }
                }) + '\n'
              );
            } catch {
              clearTimeout(timer);
              pendingRequests.delete(reqId);
              resolve();
            }
          });
        })
      );
    } catch {
      // Non-fatal
    } finally {
      try {
        child.stdout?.pause?.();
        child.stdout?.removeListener?.('data', onData);
        child.removeListener?.('exit', onChildExit);
      } catch {}
      for (const resolve of pendingRequests.values()) {
        try { resolve(null); } catch {}
      }
      pendingRequests.clear();
    }
    return { confirmedGoals, preSettlementLines };
  }

  /**
   * Invisibly continues regular mid-turn Codex chats on the freshly resumed replacement
   * `codex app-server` (zero fake user bubble): injects a hidden `role: "developer"` item
   * via `thread/inject_items` explaining the automatic account-switch recovery, then
   * triggers `turn/start({ threadId, input: [] })`.
   * Falls back cleanly to `idle` if `thread/inject_items` or `turn/start` is rejected.
   */
  private async continueActiveChatsOnChild(
    child: any,
    chatThreadIds: string[],
    initialBuf: Buffer = Buffer.alloc(0),
    isUsageLimitRecovery = false,
    reaskQuestionThreadIds?: ReadonlySet<string>
  ): Promise<{ trailingLines: string[]; leftoverBuf: Buffer; startedThreadIds: Set<string> }> {
    const uniqueIds = Array.from(new Set(chatThreadIds.map((t) => t.trim()).filter(Boolean)));
    const startedThreadIds = new Set<string>();
    if (uniqueIds.length === 0 || !child?.stdin || !child?.stdout) {
      return { trailingLines: [], leftoverBuf: initialBuf, startedThreadIds };
    }

    const MAX_LINE_BYTES = 16 * 1024 * 1024;
    const pendingRequests = new Map<string, (msg: any | null) => void>();
    const turnStartWaiters = new Map<string, () => void>();
    const trailingLines: string[] = [];
    let rawBuf: Buffer = initialBuf;
    let childExited = false;

    const processLine = (rawLine: string) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      let parsed: any = null;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        trailingLines.push(trimmed);
        return;
      }
      const idStr = parsed?.id !== undefined && parsed?.id !== null ? String(parsed.id) : '';
      if (idStr && pendingRequests.has(idStr)) {
        const resolve = pendingRequests.get(idStr)!;
        pendingRequests.delete(idStr);
        resolve(parsed);
        return;
      }
      if (idStr.startsWith('charlier-')) {
        return;
      }
      if (parsed?.method === 'turn/started') {
        const notifTid = typeof parsed?.params?.threadId === 'string' ? parsed.params.threadId.trim() : '';
        if (notifTid) {
          startedThreadIds.add(notifTid);
          const waiter = turnStartWaiters.get(notifTid);
          if (waiter) {
            turnStartWaiters.delete(notifTid);
            waiter();
          }
        }
      }
      trailingLines.push(trimmed);
    };

    const onData = (chunk: Buffer | string) => {
      const chunkBuf = this.chunkToBuffer(chunk);
      if (chunkBuf.length === 0) return;
      rawBuf = rawBuf.length > 0 ? Buffer.concat([rawBuf, chunkBuf]) : chunkBuf;
      if (rawBuf.length > MAX_LINE_BYTES) {
        rawBuf = Buffer.alloc(0);
        return;
      }
      const { lines, rest } = this.splitBufferLines(rawBuf);
      rawBuf = rest;
      for (const rawLine of lines) {
        processLine(rawLine);
      }
    };

    const onChildExit = () => {
      childExited = true;
      for (const resolve of pendingRequests.values()) {
        try {
          resolve(null);
        } catch {}
      }
      pendingRequests.clear();
      for (const done of turnStartWaiters.values()) {
        try {
          done();
        } catch {}
      }
      turnStartWaiters.clear();
    };

    const sendReq = (reqId: string, method: string, params: any, timeoutMs: number) =>
      new Promise<any | null>((resolve) => {
        if (childExited || child.stdin.destroyed || child.stdin.writableEnded) {
          resolve(null);
          return;
        }
        const timer = setTimeout(() => {
          pendingRequests.delete(reqId);
          resolve(null);
        }, timeoutMs);
        pendingRequests.set(reqId, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        try {
          child.stdin.write(JSON.stringify({ id: reqId, method, params }) + '\n');
        } catch {
          clearTimeout(timer);
          pendingRequests.delete(reqId);
          resolve(null);
        }
      });

    try {
      child.once?.('exit', onChildExit);
      if (rawBuf.length > 0) {
        const { lines, rest } = this.splitBufferLines(rawBuf);
        rawBuf = rest;
        for (const rawLine of lines) {
          processLine(rawLine);
        }
      }
      child.stdout.on('data', onData);
      child.stdout.resume?.();

      await Promise.allSettled(
        uniqueIds.map(async (threadId, idx) => {
          const isQuestionReask = Boolean(reaskQuestionThreadIds?.has(threadId));
          const developerText = isQuestionReask
            ? 'The previous turn was interrupted automatically because the user switched accounts while waiting for their answer to your interactive question. Do NOT guess or assume the user\'s answer, and do NOT execute commands, edit files, or take other actions without their input. Immediately re-present the exact same question and options to the user using the interactive question/option-picker tool so they can answer on the new account.'
            : isUsageLimitRecovery
              ? 'The previous turn hit the previous account\'s usage limit before this step could run, so the session switched to a new account. Inspect current workspace state if needed, avoid repeating completed work, and seamlessly continue completing the user\'s request.'
              : 'The previous turn was interrupted automatically because the user switched accounts, not because the user clicked stop. Inspect current workspace state if a tool call was interrupted, avoid repeating completed work, and seamlessly continue completing the user\'s last request.';
          const injectPayload = {
            threadId,
            items: [
              {
                type: 'message',
                role: 'developer',
                content: [
                  {
                    type: 'input_text',
                    text: developerText
                  }
                ]
              }
            ]
          };
          let injectResp = await sendReq(
            `charlier-chat-inject-${idx}`,
            'thread/inject_items',
            injectPayload,
            2500
          );
          if (!injectResp && !childExited) {
            injectResp = await sendReq(
              `charlier-chat-inject-retry-${idx}`,
              'thread/inject_items',
              injectPayload,
              2000
            );
          }
          const methodUnsupportedOnUsageLimit =
            isUsageLimitRecovery && !isQuestionReask && injectResp?.error?.code === -32601;
          if ((!injectResp || injectResp.error) && !methodUnsupportedOnUsageLimit) {
            return;
          }
          // Preserve thread sandboxPolicy/permissions/approvalPolicy/cwd/collaborationMode/effort
          // so codex 0.177.4+ never silently downgrades `:workspace` (workspaceWrite) to `:read-only`.
          const savedRuntime = this.threadRuntimeSettings.get(threadId);
          const turnStartParams: Record<string, any> = {
            ...(savedRuntime || {}),
            threadId,
            input: []
          };
          let startResp = await sendReq(
            `charlier-chat-continue-${idx}`,
            'turn/start',
            turnStartParams,
            3000
          );
          // On cross-tier switches (e.g. Pro -> Plus or Free -> Paid), account-specific model /
          // serviceTier / permissions overrides (including `collaborationMode.settings.model`)
          // can be rejected by the target account. Retry stripping tier-sensitive fields while
          // preserving sandboxPolicy, approvalPolicy, cwd, and Plan mode.
          if (startResp?.error && savedRuntime && !childExited) {
            const fallbackTurnParams: Record<string, any> = { threadId, input: [] };
            let strippedNestedCollabModel = false;
            for (const safeField of [
              'sandboxPolicy',
              'approvalPolicy',
              'approvalsReviewer',
              'cwd',
              'collaborationMode',
              'effort',
              'summary',
              'personality',
              'runtimeWorkspaceRoots'
            ]) {
              if (savedRuntime[safeField] !== undefined && savedRuntime[safeField] !== null) {
                if (
                  safeField === 'collaborationMode' &&
                  typeof savedRuntime.collaborationMode === 'object' &&
                  savedRuntime.collaborationMode?.settings &&
                  typeof savedRuntime.collaborationMode.settings === 'object' &&
                  savedRuntime.collaborationMode.settings.model !== undefined
                ) {
                  const { model: _droppedModel, ...restSettings } =
                    savedRuntime.collaborationMode.settings;
                  fallbackTurnParams.collaborationMode = {
                    ...savedRuntime.collaborationMode,
                    settings: restSettings
                  };
                  strippedNestedCollabModel = true;
                } else {
                  fallbackTurnParams[safeField] = savedRuntime[safeField];
                }
              }
            }
            if (
              strippedNestedCollabModel ||
              Object.keys(fallbackTurnParams).length < Object.keys(turnStartParams).length
            ) {
              startResp = await sendReq(
                `charlier-chat-continue-fallback-${idx}`,
                'turn/start',
                fallbackTurnParams,
                3000
              );
            }
            if (startResp?.error && !childExited) {
              const minimalTurnParams: Record<string, any> = { threadId, input: [] };
              for (const coreField of ['sandboxPolicy', 'approvalPolicy', 'approvalsReviewer', 'cwd']) {
                if (savedRuntime[coreField] !== undefined && savedRuntime[coreField] !== null) {
                  minimalTurnParams[coreField] = savedRuntime[coreField];
                }
              }
              if (Object.keys(minimalTurnParams).length < Object.keys(fallbackTurnParams).length) {
                startResp = await sendReq(
                  `charlier-chat-continue-minimal-${idx}`,
                  'turn/start',
                  minimalTurnParams,
                  3000
                );
              }
            }
          }
          if (!startResp || startResp.error || startedThreadIds.has(threadId) || childExited) {
            return;
          }
          await new Promise<void>((resolve) => {
            if (startedThreadIds.has(threadId) || childExited) {
              resolve();
              return;
            }
            const timer = setTimeout(() => {
              turnStartWaiters.delete(threadId);
              resolve();
            }, 350);
            turnStartWaiters.set(threadId, () => {
              clearTimeout(timer);
              resolve();
            });
          });
        })
      );
    } catch {
      // Non-fatal: chat remains cleanly at idle
    } finally {
      try {
        child.stdout?.pause?.();
        child.stdout?.removeListener?.('data', onData);
        child.removeListener?.('exit', onChildExit);
      } catch {}
      for (const resolve of pendingRequests.values()) {
        try {
          resolve(null);
        } catch {}
      }
      pendingRequests.clear();
      for (const done of turnStartWaiters.values()) {
        try {
          done();
        } catch {}
      }
      turnStartWaiters.clear();
    }

    return { trailingLines, leftoverBuf: rawBuf, startedThreadIds };
  }

  public getLastFetchTime(): number {
    return this.lastFetchTime;
  }

  public getActiveAuthHealth(
    session?: { accountId?: string | null; email?: string | null } | null
  ): {
    authStatus: AuthHealthStatus;
    authErrorCode?: string;
    authErrorMessage?: string;
    checkedAt: number;
  } | null {
    if (!this.activeAuthHealth) return null;
    if (session) {
      const key = session.accountId || session.email?.toLowerCase() || '';
      if (key && this.activeAuthHealth.accountKey !== key) {
        return null;
      }
    }
    return this.activeAuthHealth;
  }

  public getCachedSummary(): QuotaSummary | null {
    return this.cachedSummary;
  }

  public getCachedMetric(): CachedQuotaMetric | null {
    return this.cachedMetric;
  }

  public getCachedMetricForIdentity(
    live?: { accountId?: string | null; email?: string | null; authMode?: string | null } | null
  ): CachedQuotaMetric | null {
    if (!this.cachedMetric) return null;
    if (!live) return this.cachedMetric;
    if (live.authMode === 'apikey') return null;
    const liveKey = live.accountId || live.email?.toLowerCase() || '';
    if (!liveKey) return null;
    if (this.cachedMetricAccountKey && this.cachedMetricAccountKey !== liveKey) {
      return null;
    }
    if (this.cachedSummary) {
      const sumMatches = Boolean(
        (live.accountId && this.cachedSummary.accountId === live.accountId) ||
          (!live.accountId &&
            !this.cachedSummary.accountId &&
            live.email &&
            this.cachedSummary.email?.toLowerCase() === live.email.toLowerCase())
      );
      if (!sumMatches) return null;
    }
    return this.cachedMetric;
  }

  public isCacheFresh(): boolean {
    return this.lastFetchTime > 0 && Date.now() - this.lastFetchTime < this.CACHE_TTL_MS;
  }

  public invalidateCache(): void {
    this.lastFetchTime = 0;
    this.activeAuthHealth = null;
  }

  public adoptFresherDiskMetric(
    metric: CachedQuotaMetric | null | undefined,
    identity?: { email?: string | null; accountId?: string | null }
  ): boolean {
    if (!metric || !metric.updatedAt) return false;
    if (this.pendingExternalAuthSync) return false;
    const currentUpdatedAt = this.cachedMetric?.updatedAt || 0;
    if (metric.updatedAt <= currentUpdatedAt) return false;
    const adoptedKey = identity?.accountId || identity?.email?.toLowerCase() || null;
    if (this.cachedSummary) {
      if (!identity || !adoptedKey) return false;
      const matches =
        identity.accountId && this.cachedSummary.accountId
          ? identity.accountId === this.cachedSummary.accountId
          : Boolean(
              identity.email &&
                this.cachedSummary.email?.toLowerCase() === identity.email.toLowerCase()
            );
      if (!matches) return false;
    }
    this.cachedMetric = metric;
    this.cachedMetricAccountKey = adoptedKey || '__unidentified__';
    this.lastFetchTime = Math.max(this.lastFetchTime, metric.updatedAt);
    if (this.cachedSummary) {
      this.cachedSummary = {
        ...this.cachedSummary,
        fetchedAt: Math.max(this.cachedSummary.fetchedAt || 0, metric.updatedAt)
      };
    }
    return true;
  }

  private computeAuthFingerprint(decoded: DecodedCodexAuth | null): string {
    if (!decoded) return 'none';
    const identity = decoded.accountId || decoded.email?.toLowerCase() || '';
    const tokenTail = decoded.accessToken
      ? decoded.accessToken.slice(-12)
      : typeof decoded.rawAuthJson?.OPENAI_API_KEY === 'string'
        ? decoded.rawAuthJson.OPENAI_API_KEY.slice(-8)
        : '';
    return `${decoded.authMode}:${identity}:${tokenTail}`;
  }

  private extractIdentityFromFingerprint(fingerprint: string | null): string {
    if (!fingerprint || fingerprint === 'none') return 'none';
    return fingerprint.split(':').slice(0, 2).join(':');
  }

  private setThreadRuntimeSettings(threadId: string, nextRt: Record<string, any>): void {
    const cleanTid = threadId.trim();
    if (!cleanTid) return;
    if (this.threadRuntimeSettings.has(cleanTid)) {
      this.threadRuntimeSettings.delete(cleanTid);
    }
    this.threadRuntimeSettings.set(cleanTid, nextRt);
    if (this.threadRuntimeSettings.size > 40) {
      const oldest = this.threadRuntimeSettings.keys().next().value;
      if (oldest) this.threadRuntimeSettings.delete(oldest);
    }
  }

  private setThreadResumeSettings(threadId: string, nextResume: Record<string, any>): void {
    const cleanTid = threadId.trim();
    if (!cleanTid) return;
    if (this.threadResumeSettings.has(cleanTid)) {
      this.threadResumeSettings.delete(cleanTid);
    }
    this.threadResumeSettings.set(cleanTid, nextResume);
    if (this.threadResumeSettings.size > 40) {
      const oldest = this.threadResumeSettings.keys().next().value;
      if (oldest) this.threadResumeSettings.delete(oldest);
    }
  }

  private extractResumeSettingsFromObject(obj: any): Record<string, any> | null {
    if (!obj || typeof obj !== 'object') return null;
    const out: Record<string, any> = {};
    let hasAny = false;
    for (const field of [
      'config',
      'useSearchMcp',
      'sandbox',
      'permissions',
      'approvalPolicy',
      'approvalsReviewer',
      'cwd',
      'model',
      'modelProvider',
      'personality',
      'runtimeWorkspaceRoots',
      'serviceTier'
    ]) {
      if (obj[field] !== undefined && obj[field] !== null) {
        out[field] = obj[field];
        hasAny = true;
      }
    }
    return hasAny ? out : null;
  }

  private extractRuntimeSettingsFromObject(
    obj: any,
    allowStringSandbox: boolean
  ): Record<string, any> | null {
    if (!obj || typeof obj !== 'object') return null;
    const out: Record<string, any> = {};
    let hasAny = false;
    for (const field of [
      'sandboxPolicy',
      'permissions',
      'approvalPolicy',
      'approvalsReviewer',
      'cwd',
      'collaborationMode',
      'model',
      'effort',
      'serviceTier',
      'serviceTierForTurn',
      'summary',
      'personality',
      'runtimeWorkspaceRoots',
      'disabledPluginIds',
      'multiAgentMode',
      'environments'
    ]) {
      if (obj[field] !== undefined && obj[field] !== null) {
        out[field] = obj[field];
        hasAny = true;
      }
    }
    if (out.effort === undefined && obj.reasoningEffort !== undefined && obj.reasoningEffort !== null) {
      out.effort = obj.reasoningEffort;
      hasAny = true;
    }
    if (!out.sandboxPolicy && obj.sandbox !== undefined && obj.sandbox !== null) {
      if (typeof obj.sandbox === 'object' && typeof obj.sandbox.type === 'string') {
        out.sandboxPolicy = obj.sandbox;
        hasAny = true;
      } else if (allowStringSandbox && typeof obj.sandbox === 'string') {
        const s = obj.sandbox.trim().toLowerCase();
        if (s === 'workspace-write') {
          out.sandboxPolicy = { type: 'workspaceWrite' };
          hasAny = true;
        } else if (s === 'danger-full-access') {
          out.sandboxPolicy = { type: 'dangerFullAccess' };
          hasAny = true;
        } else if (s === 'read-only') {
          out.sandboxPolicy = { type: 'readOnly' };
          hasAny = true;
        }
      }
    }
    return hasAny ? out : null;
  }

  public primeActiveAccountKey(codexVault: CodexVault): void {
    const decoded = codexVault.readDecodedActiveAuth();
    this.lastSyncedAccountKey = this.computeAuthFingerprint(decoded);
    this.lastSyncedAuthMode = decoded ? decoded.authMode : null;
    this.lastSyncedEmail = decoded?.email || null;
    this.lastSyncedAccountId = decoded?.accountId || null;
    const matched = decoded
      ? codexVault.findMatchingProfile({ accountId: decoded.accountId, email: decoded.email })
      : null;
    this.lastSyncedPlanTier =
      matched?.planOverride || matched?.cachedQuota?.plan || decoded?.planTier || null;
  }

  public markLoggingOut(): void {
    this.lastSyncedAccountKey = 'none';
    this.lastSyncedAuthMode = null;
    this.lastSyncedPlanTier = null;
    this.lastSyncedEmail = null;
    this.lastSyncedAccountId = null;
    this.activeAuthHealth = null;
    this.cachedSummary = null;
    this.cachedMetric = null;
    this.cachedMetricAccountKey = null;
    this.lastFetchTime = 0;
  }

  private attachStdoutObserver(proc: any, initialBuf?: Buffer): void {
    if (!proc || typeof proc !== 'object' || !proc.stdout) return;
    this.observedPrimaryProc = proc;
    const attachedAt = Date.now();
    if (!this.observedStdoutProcs.has(proc)) {
      this.observedStdoutProcs.add(proc);
      try {
        let exited = false;
        const markExited = () => {
          if (exited) return;
          exited = true;
          this.exitedProcs.add(proc);
          const activeProc =
            this.graftedCurrentChild || this.graftedRootProc || this.observedPrimaryProc;
          if (proc === activeProc) {
            this.activeTurnByThread.clear();
            this.streamingAgentMessageByThread.clear();
            this.pendingUserInputByThread.clear();
            this.activeFlagsByThread.clear();
            this.ignoredBackgroundThreadIds.clear();
            this.subagentThreadIds.clear();
            this.activeBackgroundProcesses.clear();
            this.pendingProcessSpawnIds.clear();
            this.pendingCommandExecIds.clear();
            this.recentlySettledTurnIds.clear();
            for (const resolve of this.probeRpcResolvers.values()) {
              try {
                resolve(null);
              } catch {}
            }
            this.probeRpcResolvers.clear();
            this.pendingThreadStartSettings.clear();
            this.observedGoalStatusByThread.clear();
            this.recentUsageLimitThreads.clear();
          }
          this.emitTurnLifecycle({
            type: 'process_exited',
            remainingActiveCount: this.getTrackedActiveTurnCount()
          });
          for (const cb of this.processExitListeners) {
            try { cb(); } catch {}
          }
        };
        proc.once?.('exit', markExited);
        proc.once?.('close', markExited);
        const MAX_OBSERVER_LINE_BYTES = 16 * 1024 * 1024;
        let discardingOversizedLine = false;
        let rawPartialBuf: Buffer =
          initialBuf && initialBuf.length > 0 ? Buffer.from(initialBuf) : Buffer.alloc(0);
        proc.stdout.on('data', (chunk: Buffer | string) => {
          let chunkBuf = this.chunkToBuffer(chunk);
          if (chunkBuf.length === 0) return;
          if (discardingOversizedLine) {
            const nl = chunkBuf.indexOf(0x0a);
            if (nl === -1) return;
            discardingOversizedLine = false;
            chunkBuf = chunkBuf.subarray(nl + 1);
            if (chunkBuf.length === 0) return;
          }
          rawPartialBuf =
            rawPartialBuf.length > 0 ? Buffer.concat([rawPartialBuf, chunkBuf]) : chunkBuf;
          const { lines, rest } = this.splitBufferLines(rawPartialBuf);
          if (rest.length > MAX_OBSERVER_LINE_BYTES) {
            rawPartialBuf = Buffer.alloc(0);
            discardingOversizedLine = true;
          } else {
            rawPartialBuf = rest;
          }
          for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line) continue;
            if (line.includes('"account/login/completed"')) {
              this.lastNativeLoginAt = Date.now();
              for (const listener of this.activityListeners) {
                try { listener('account/login/completed'); } catch {}
              }
            }
            if (line.includes('"account/rateLimits/updated"')) {
              for (const listener of this.activityListeners) {
                try { listener('rateLimits/updated'); } catch {}
              }
            }
            if (
              !line.includes('"id":"charlier-') &&
              line.includes('"method":"turn/completed"')
            ) {
              for (const listener of this.activityListeners) {
                try { listener('turn/completed'); } catch {}
              }
            }
            this.observeStdoutStateLine(line);
            if (
              !line.includes('"id":"charlier-') &&
              (line.includes('"method":"turn/started"') ||
                line.includes('"method":"thread/started"') ||
                line.includes('"method":"thread/resumed"'))
            ) {
              for (const listener of this.activityListeners) {
                try { listener('turn/started'); } catch {}
              }
            }
          }
        });
      } catch {}
    }

    if (proc.stdin && typeof proc.stdin.write === 'function' && !this.observedStdinProcs.has(proc)) {
      this.observedStdinProcs.add(proc);
      try {
        const origWrite = proc.stdin.write.bind(proc.stdin);
        let partialOut = '';
        let webviewMountSignaled = false;
        proc.stdin.write = (chunk: any, ...rest: any[]) => {
          try {
            const rawStr =
              typeof chunk === 'string'
                ? chunk
                : Buffer.isBuffer(chunk)
                  ? chunk.toString('utf8')
                  : '';
            if (rawStr) {
              const combined = partialOut + rawStr;
              const lines = combined.split('\n');
              partialOut = lines.pop() ?? '';
              if (partialOut.length > 65536) {
                partialOut = partialOut.slice(-4096);
              }
              const pastWarmup = Date.now() - attachedAt > 1200;
              for (const line of lines) {
                if (
                  !line.includes('"id":"init-graft"') &&
                  !line.includes('"id":"charlier-') &&
                  line.includes('"method":"initialize"')
                ) {
                  try {
                    const parsed = JSON.parse(line);
                    if (parsed?.method === 'initialize' && parsed?.params && typeof parsed.params === 'object') {
                      this.capturedInitializeParams = parsed.params;
                    }
                  } catch {}
                }
                if (
                  !line.includes('"id":"charlier-') &&
                  (line.includes('"method":"process/spawn"') ||
                    line.includes('"method":"process/kill"') ||
                    line.includes('"method":"command/exec"') ||
                    line.includes('"method":"command/exec/terminate"'))
                ) {
                  try {
                    const parsed = JSON.parse(line);
                    const method = parsed?.method;
                    if (method === 'process/spawn') {
                      const explicitHandle =
                        typeof parsed?.params?.processHandle === 'string' &&
                        parsed.params.processHandle.trim()
                          ? parsed.params.processHandle.trim()
                          : '';
                      const reqId =
                        parsed?.id !== undefined && parsed?.id !== null
                          ? String(parsed.id)
                          : '';
                      const handle = explicitHandle || reqId;
                      if (handle) {
                        const procKey = `proc:${handle}`;
                        if (reqId) {
                          this.pendingProcessSpawnIds.set(reqId, procKey);
                        }
                        if (!this.activeBackgroundProcesses.has(procKey)) {
                          this.activeBackgroundProcesses.set(procKey, {
                            startedAt: Date.now(),
                            kind: 'process'
                          });
                          this.emitTurnLifecycle({
                            type: 'turn_started',
                            remainingActiveCount: this.getTrackedActiveTurnCount()
                          });
                        }
                      }
                    } else if (method === 'process/kill') {
                      const handle =
                        typeof parsed?.params?.processHandle === 'string'
                          ? parsed.params.processHandle.trim()
                          : '';
                      if (handle) {
                        const procKey = `proc:${handle}`;
                        for (const [reqKey, key] of this.pendingProcessSpawnIds.entries()) {
                          if (key === procKey) this.pendingProcessSpawnIds.delete(reqKey);
                        }
                        if (this.activeBackgroundProcesses.delete(procKey)) {
                          this.emitTurnLifecycle({
                            type: 'turn_settled',
                            remainingActiveCount: this.getTrackedActiveTurnCount()
                          });
                        }
                      }
                    } else if (method === 'command/exec') {
                      const explicitPid =
                        typeof parsed?.params?.processId === 'string' &&
                        parsed.params.processId.trim()
                          ? parsed.params.processId.trim()
                          : '';
                      const reqId =
                        parsed?.id !== undefined && parsed?.id !== null
                          ? String(parsed.id)
                          : '';
                      const pid = explicitPid || reqId;
                      if (pid) {
                        const procKey = `cmd:${pid}`;
                        if (reqId) {
                          this.pendingCommandExecIds.set(reqId, {
                            procKey,
                            hasExplicitPid: Boolean(explicitPid)
                          });
                        }
                        if (!this.activeBackgroundProcesses.has(procKey)) {
                          this.activeBackgroundProcesses.set(procKey, {
                            startedAt: Date.now(),
                            kind: 'command'
                          });
                          this.emitTurnLifecycle({
                            type: 'turn_started',
                            remainingActiveCount: this.getTrackedActiveTurnCount()
                          });
                        }
                      }
                    } else if (method === 'command/exec/terminate') {
                      const pid =
                        typeof parsed?.params?.processId === 'string'
                          ? parsed.params.processId.trim()
                          : '';
                      if (pid) {
                        const procKey = `cmd:${pid}`;
                        for (const [reqKey, info] of this.pendingCommandExecIds.entries()) {
                          if (info.procKey === procKey) this.pendingCommandExecIds.delete(reqKey);
                        }
                        if (this.activeBackgroundProcesses.delete(procKey)) {
                          this.emitTurnLifecycle({
                            type: 'turn_settled',
                            remainingActiveCount: this.getTrackedActiveTurnCount()
                          });
                        }
                      }
                    }
                  } catch {}
                }
                if (
                  !line.includes('"id":"charlier-') &&
                  (line.includes('"method":"turn/start"') ||
                    line.includes('"method":"turn/steer"') ||
                    line.includes('"method":"turn/addUserMessage"') ||
                    line.includes('"method":"thread/start"') ||
                    line.includes('"method":"thread/fork"') ||
                    line.includes('"method":"thread/resume"') ||
                    line.includes('"method":"thread/settings/update"') ||
                    line.includes('"method":"thread/goal/set"') ||
                    line.includes('"method":"review/start"') ||
                    line.includes('"method":"thread/unsubscribe"') ||
                    line.includes('"method":"thread/archive"') ||
                    line.includes('"method":"thread/delete"'))
                ) {
                  try {
                    const parsed = JSON.parse(line);
                    const method = parsed?.method;
                    const tid = parsed?.params?.threadId;
                    if (
                      (method === 'thread/start' || method === 'thread/fork') &&
                      parsed?.id !== undefined &&
                      parsed?.id !== null &&
                      parsed?.params &&
                      typeof parsed.params === 'object'
                    ) {
                      const isEphemeral =
                        parsed.params.ephemeral === true ||
                        parsed.params.experimentalPredictionMode === true;
                      const rt = isEphemeral
                        ? null
                        : this.extractRuntimeSettingsFromObject(parsed.params, true);
                      const resumeRt = isEphemeral
                        ? null
                        : this.extractResumeSettingsFromObject(parsed.params);
                      if (isEphemeral || rt || resumeRt) {
                        const nowMs = Date.now();
                        for (const [k, v] of this.pendingThreadStartSettings.entries()) {
                          if (nowMs - v.at > 30_000) this.pendingThreadStartSettings.delete(k);
                        }
                        if (this.pendingThreadStartSettings.size >= 20) {
                          const oldest = this.pendingThreadStartSettings.keys().next().value;
                          if (oldest) this.pendingThreadStartSettings.delete(oldest);
                        }
                        this.pendingThreadStartSettings.set(String(parsed.id), {
                          at: nowMs,
                          rt,
                          resumeRt,
                          isEphemeral
                        });
                      }
                    } else if (
                      method === 'thread/unsubscribe' ||
                      method === 'thread/archive' ||
                      method === 'thread/delete'
                    ) {
                      this.removeObservedThreadId(tid);
                      if (typeof tid === 'string' && tid.trim()) {
                        const cleanTid = tid.trim();
                        // Keep `ignoredBackgroundThreadIds` intact (LRU-capped at 100) so trailing
                        // stdout notifications from an unsubscribed ephemeral/subagent fork can
                        // never sneak back into `activeTurnByThread`.
                        this.threadRuntimeSettings.delete(cleanTid);
                        this.threadResumeSettings.delete(cleanTid);
                        const wasActive = this.activeTurnByThread.delete(cleanTid);
                        const hadPending = this.pendingUserInputByThread.delete(cleanTid);
                        this.streamingAgentMessageByThread.delete(cleanTid);
                        this.activeFlagsByThread.delete(cleanTid);
                        if (wasActive || hadPending) {
                          this.emitTurnLifecycle({
                            type: 'turn_settled',
                            threadId: cleanTid,
                            remainingActiveCount: this.getTrackedActiveTurnCount()
                          });
                        }
                      }
                    } else if (typeof tid === 'string' && tid.trim()) {
                      const cleanTid = tid.trim();
                      if (this.ignoredBackgroundThreadIds.has(cleanTid)) {
                        // Ephemeral / background thread; do not track for user drains or replay.
                      } else {
                        this.trackObservedThreadId(cleanTid);
                        // Capture per-thread sandboxPolicy/permissions/approvalPolicy/cwd/collaborationMode
                        // and thread/resume config (`web_search`, `useSearchMcp`) from openai.chatgpt's
                        // own calls so auto-continued turns preserve `:workspace` and live web search.
                        if (
                          (method === 'turn/start' ||
                            method === 'thread/resume' ||
                            method === 'thread/settings/update') &&
                          parsed?.params &&
                          typeof parsed.params === 'object'
                        ) {
                          const extracted = this.extractRuntimeSettingsFromObject(
                            parsed.params,
                            method === 'thread/resume'
                          );
                          if (extracted) {
                            const prevRt = this.threadRuntimeSettings.get(cleanTid) || {};
                            this.setThreadRuntimeSettings(cleanTid, { ...prevRt, ...extracted });
                          }
                          if (method === 'thread/resume' || method === 'thread/settings/update') {
                            const extractedResume = this.extractResumeSettingsFromObject(parsed.params);
                            if (extractedResume) {
                              const prevResume = this.threadResumeSettings.get(cleanTid) || {};
                              this.setThreadResumeSettings(cleanTid, { ...prevResume, ...extractedResume });
                            }
                          }
                        }
                      }
                    }
                  } catch {}
                }
                if (
                  this.pendingUserInputByThread.size > 0 &&
                  !line.includes('"method":') &&
                  line.includes('"id":') &&
                  (line.includes('"result":') || line.includes('"error":'))
                ) {
                  try {
                    const parsed = JSON.parse(line);
                    if (
                      parsed &&
                      parsed.method === undefined &&
                      parsed.id !== undefined &&
                      parsed.id !== null
                    ) {
                      const respKey = String(parsed.id);
                      for (const [tKey, reqMap] of this.pendingUserInputByThread.entries()) {
                        if (reqMap.delete(respKey) && reqMap.size === 0) {
                          this.pendingUserInputByThread.delete(tKey);
                          this.activeFlagsByThread.delete(tKey);
                        }
                      }
                    }
                  } catch {}
                }
                if (
                  !line.includes('"id":"charlier-') &&
                  line.includes('getAuthStatus')
                ) {
                  try {
                    const parsed = JSON.parse(line);
                    if (
                      parsed?.method === 'getAuthStatus' &&
                      parsed?.params?.includeToken === false &&
                      !webviewMountSignaled
                    ) {
                      webviewMountSignaled = true;
                      const nowTs = Date.now();
                      if (nowTs - attachedAt > 4000 && nowTs - this.lastHotSwapAt > 6000) {
                        for (const listener of this.activityListeners) {
                          try { listener('turn/started'); } catch {}
                        }
                      }
                    }
                  } catch {}
                }
                if (
                  !line.includes('"id":"charlier-') &&
                  (line.includes('"method":"turn/start"') ||
                    line.includes('"method":"turn/steer"') ||
                    line.includes('"method":"turn/interrupt"') ||
                    line.includes('"method":"turn/addUserMessage"') ||
                    line.includes('"method":"thread/resume"') ||
                    line.includes('"method":"thread/start"') ||
                    line.includes('"method":"thread/approveGuardianDeniedAction"') ||
                    line.includes('"method":"thread/readState/update"') ||
                    line.includes('"method":"review/start"') ||
                    (pastWarmup && line.includes('"method":"thread/read"')))
                ) {
                  for (const listener of this.activityListeners) {
                    try { listener('turn/started'); } catch {}
                  }
                }
              }
            }
          } catch {}
          return origWrite(chunk, ...rest);
        };
      } catch {}
    }
  }

  private hasLiveCodexChild(): boolean {
    if (this.isProcAlive(this.graftedCurrentChild)) {
      return true;
    }
    const getHandles = (process as any)._getActiveHandles;
    if (typeof getHandles !== 'function') return false;
    try {
      const customCli = this.getConfiguredCodexCliExecutable();
      const handles: any[] = getHandles.call(process) || [];
      return handles.some((h) => h && this.isProcAlive(h) && isCodexAppServerProcess(h, false, customCli));
    } catch {
      return false;
    }
  }

  /**
   * Applies a live `account/rateLimits/updated` JSON-RPC push straight from `codex app-server`
   * into the active cache and matching vault profile with zero extra HTTPS requests.
   */
  public applyLiveRateLimitsPush(
    codexVault: CodexVault,
    rateLimits: any
  ): CachedQuotaMetric | null {
    // While Window B is deferring an external account switch mid-turn, stdout pushes still come
    // from outgoing Account A in RAM while disk holds Account B — never stamp A's usage onto B.
    if (this.pendingExternalAuthSync) return null;
    if (!rateLimits || typeof rateLimits !== 'object') return null;
    const primary = rateLimits.primary || rateLimits.primary_window;
    const secondary = rateLimits.secondary || rateLimits.secondary_window;
    const primaryUsed = primary?.usedPercent ?? primary?.used_percent;
    const secondaryUsed = secondary?.usedPercent ?? secondary?.used_percent;
    const primaryRemPct = remainingFromUsedPercent(primaryUsed);
    const secondaryRemPct = remainingFromUsedPercent(secondaryUsed);
    if (primaryRemPct === null && secondaryRemPct === null) {
      return null;
    }

    const decoded = codexVault.readDecodedActiveAuth();
    if (!decoded || decoded.authMode === 'apikey') return null;

    const toResetMs = (w: any): number | undefined => {
      const raw = w?.resetsAt ?? w?.reset_at;
      if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return undefined;
      return raw > 1e12 ? raw : raw * 1000;
    };
    const toWindowMins = (w: any, fallback: number): number => {
      if (typeof w?.windowDurationMins === 'number' && Number.isFinite(w.windowDurationMins)) {
        return Math.round(w.windowDurationMins);
      }
      if (typeof w?.window_minutes === 'number' && Number.isFinite(w.window_minutes)) {
        return Math.round(w.window_minutes);
      }
      if (typeof w?.limit_window_seconds === 'number' && Number.isFinite(w.limit_window_seconds)) {
        return Math.round(w.limit_window_seconds / 60);
      }
      return fallback;
    };

    const now = Date.now();
    const accountKey = decoded.accountId || decoded.email?.toLowerCase() || '';
    const activeProfile = codexVault.findMatchingProfile({
      accountId: decoded.accountId,
      email: decoded.email
    });
    const summaryKey =
      this.cachedSummary?.accountId || this.cachedSummary?.email?.toLowerCase() || null;
    const cachedKey = this.cachedMetricAccountKey || summaryKey;
    const cachedMetricMatchesAccount = Boolean(
      this.cachedMetric &&
        (cachedKey === null
          ? Boolean(accountKey)
          : Boolean(accountKey && cachedKey === accountKey))
    );
    const prev = (cachedMetricMatchesAccount ? this.cachedMetric : null) || activeProfile?.cachedQuota || null;
    const planTier = normalizeCodexPlanTier(
      rateLimits.planType || rateLimits.plan_type || prev?.plan || decoded.planTier,
      decoded.authMode
    );

    const hasSecondary = Boolean(
      secondary &&
        typeof secondary === 'object' &&
        (secondaryRemPct !== null ||
          typeof secondary.windowDurationMins === 'number' ||
          typeof secondary.window_minutes === 'number' ||
          typeof secondary.limit_window_seconds === 'number')
    );
    const explicitPrimaryWinMins = primary ? toWindowMins(primary, 0) : 0;
    const primaryResetMsRaw = toResetMs(primary);
    const prevSingleWeeklyMins =
      !hasSecondary &&
      secondaryRemPct === null &&
      !prev?.codex5hWindowMins &&
      typeof prev?.codex7dWindowMins === 'number' &&
      prev.codex7dWindowMins >= 1440
        ? prev.codex7dWindowMins
        : undefined;
    const inferredPrimaryWeekly = Boolean(
      primaryRemPct !== null &&
        !hasSecondary &&
        explicitPrimaryWinMins === 0 &&
        (prevSingleWeeklyMins !== undefined ||
          (primaryResetMsRaw !== undefined && primaryResetMsRaw - now > 6 * 3600 * 1000) ||
          (planTier === 'FREE' && primaryRemPct === 100 && primaryResetMsRaw === undefined))
    );
    const primaryWinMins = primary
      ? explicitPrimaryWinMins > 0
        ? explicitPrimaryWinMins
        : prevSingleWeeklyMins !== undefined
          ? prevSingleWeeklyMins
          : inferredPrimaryWeekly
            ? 10080
            : prev?.codex5hWindowMins ?? (planTier === 'FREE' && !hasSecondary ? undefined : 300)
      : undefined;
    const secondaryWinMins = hasSecondary ? toWindowMins(secondary, 10080) : undefined;
    const isSingleWeeklyPrimary = Boolean(
      primaryRemPct !== null &&
        secondaryRemPct === null &&
        !hasSecondary &&
        (inferredPrimaryWeekly ||
          (typeof primaryWinMins === 'number' && primaryWinMins >= 1440))
    );

    const prevPrimaryFutureMs =
      prev && isSingleWeeklyPrimary
        ? prev.codex7dResetAtMs && prev.codex7dResetAtMs > now
          ? prev.codex7dResetAtMs
          : undefined
        : prev?.codex5hResetAtMs && prev.codex5hResetAtMs > now
          ? prev.codex5hResetAtMs
          : undefined;
    const prevSecondaryFutureMs =
      prev?.codex7dResetAtMs && prev.codex7dResetAtMs > now ? prev.codex7dResetAtMs : undefined;
    const primaryResetAtMs =
      primaryRemPct === 100
        ? undefined
        : primaryResetMsRaw ?? prevPrimaryFutureMs;
    const secondaryResetAtMs =
      secondaryRemPct === 100 ? undefined : toResetMs(secondary) ?? prevSecondaryFutureMs;
    const primaryResetStr =
      primaryRemPct !== null && primaryRemPct < 100 && primaryResetAtMs
        ? formatSecondsCountdown((primaryResetAtMs - now) / 1000)
        : '';
    const secondaryResetStr =
      secondaryRemPct !== null && secondaryRemPct < 100 && secondaryResetAtMs
        ? formatSecondsCountdown((secondaryResetAtMs - now) / 1000)
        : '';

    const next5h = isSingleWeeklyPrimary
      ? '--'
      : primaryRemPct !== null
        ? `${primaryRemPct}%`
        : !primary && secondaryRemPct !== null
          ? '--'
          : prev?.codex5h || '--';
    const next7d = isSingleWeeklyPrimary
      ? `${primaryRemPct}%`
      : secondaryRemPct !== null
        ? `${secondaryRemPct}%`
        : planTier === 'FREE' && !hasSecondary
          ? '--'
          : prev?.codex7d || '--';
    const next5hReset = isSingleWeeklyPrimary ? undefined : primaryResetStr || undefined;
    const next5hResetAtMs = isSingleWeeklyPrimary ? undefined : primaryResetAtMs;
    const next5hWindowMins = isSingleWeeklyPrimary ? undefined : primaryWinMins;
    const next7dReset = isSingleWeeklyPrimary
      ? primaryResetStr || undefined
      : planTier === 'FREE' && !hasSecondary && secondaryRemPct === null
        ? undefined
        : secondaryResetStr || undefined;
    const next7dResetAtMs = isSingleWeeklyPrimary
      ? primaryResetAtMs
      : planTier === 'FREE' && !hasSecondary && secondaryRemPct === null
        ? undefined
        : secondaryResetAtMs;
    const next7dWindowMins = isSingleWeeklyPrimary
      ? primaryWinMins
      : planTier === 'FREE' && !hasSecondary && secondaryRemPct === null
        ? undefined
        : secondaryWinMins ?? prev?.codex7dWindowMins ?? 10080;

    const explicitCreditsField = rateLimits.credits && typeof rateLimits.credits === 'object';
    const creditsBalance = explicitCreditsField
      ? rateLimits.credits.hasCredits
        ? formatCodexCreditsBalance(rateLimits.credits.balance)
        : undefined
      : prev?.codexCreditsBalance;
    const rawPushResetCredits =
      rateLimits.rateLimitResetCredits?.availableCount ??
      rateLimits.rate_limit_reset_credits?.available_count;
    const nextResetCredits =
      typeof rawPushResetCredits === 'number' && Number.isFinite(rawPushResetCredits)
        ? Math.max(0, Math.round(rawPushResetCredits))
        : prev?.codexResetCredits;

    const prev5hPct = percentFromText(prev?.codex5h);
    const possibleCreditSpent = Boolean(
      typeof rawPushResetCredits !== 'number' &&
        prev5hPct !== null &&
        primaryRemPct !== null &&
        prev5hPct < 50 &&
        primaryRemPct >= prev5hPct + 40 &&
        typeof prev?.codexResetCredits === 'number' &&
        prev.codexResetCredits > 0
    );

    const metric: CachedQuotaMetric = {
      ...(prev || {}),
      plan: planTier,
      gemini: next5h,
      claudeGpt: next7d,
      argon: '--',
      codex5h: next5h,
      codex5hReset: next5hReset,
      codex5hResetAtMs: next5hResetAtMs,
      codex5hWindowMins: next5hWindowMins,
      codex7d: next7d,
      codex7dReset: next7dReset,
      codex7dResetAtMs: next7dResetAtMs,
      codex7dWindowMins: next7dWindowMins,
      codexCreditsBalance: creditsBalance,
      ...(typeof nextResetCredits === 'number' ? { codexResetCredits: nextResetCredits } : {}),
      updatedAt: now
    };
    if (!metric.codexCreditsBalance) {
      delete metric.codexCreditsBalance;
    }

    this.cachedMetric = metric;
    this.cachedMetricAccountKey = accountKey || '__unidentified__';
    if (planTier && planTier !== 'UNKNOWN') {
      this.lastSyncedPlanTier = planTier;
    }
    this.lastFetchTime = possibleCreditSpent ? 0 : now;
    this.activeAuthHealth = {
      accountKey,
      authStatus: 'ok',
      checkedAt: now
    };
    if (this.cachedSummary) {
      if (summaryKey && accountKey && summaryKey === accountKey) {
        this.cachedSummary = {
          ...this.cachedSummary,
          email: decoded.email || this.cachedSummary.email,
          accountId: decoded.accountId || this.cachedSummary.accountId,
          planTier,
          tier: formatCodexTierLabel(planTier),
          fetchedAt: now
        };
      } else {
        this.cachedSummary = null;
      }
    }

    if (activeProfile) {
      codexVault.updateProfileCachedQuota(activeProfile.id, metric);
      // Never clear `revoked` via a live stdout push (an unexpired access token can still emit
      // rateLimits for ~1h after single-use RTR revocation); only heal `expired` here.
      if (activeProfile.authStatus === 'expired') {
        codexVault.updateProfileAuthHealth(activeProfile.id, {
          authStatus: 'ok',
          authCheckedAt: now
        });
      }
    }
    return metric;
  }

  private isProcAlive(proc: any): boolean {
    if (!proc || typeof proc !== 'object') return false;
    if (this.exitedProcs.has(proc)) return false;
    return proc.exitCode === null && proc.signalCode === null && !proc.killed;
  }

  public ensureStdoutObserver(): boolean {
    if (this.isProcAlive(this.graftedCurrentChild)) {
      this.attachStdoutObserver(this.graftedCurrentChild);
      return true;
    }
    const getHandles = (process as any)._getActiveHandles;
    if (typeof getHandles !== 'function') {
      return false;
    }
    try {
      const customCli = this.getConfiguredCodexCliExecutable();
      const handles: any[] = getHandles.call(process) || [];
      const foundProc = handles.find(
        (h) =>
          h &&
          this.isProcAlive(h) &&
          isCodexAppServerProcess(h, false, customCli) &&
          h.stdout &&
          h.stdin
      );
      if (foundProc) {
        this.attachStdoutObserver(foundProc);
        return true;
      }
    } catch {}
    return false;
  }

  private ensureGraftedHandles(): boolean {
    const getHandles = (process as any)._getActiveHandles;
    if (typeof getHandles !== 'function') {
      return Boolean(this.graftedRootProc && this.graftedParser);
    }
    const customCli = this.getConfiguredCodexCliExecutable();
    const handles: any[] = getHandles.call(process) || [];
    // If `openai.chatgpt` respawned a fresh `codex app-server` handle mid-session, re-bind
    // onto the live extension handle instead of grafting onto an orphaned previous rootProc.
    const externalFreshProc = handles.find(
      (h) =>
        h &&
        h !== this.graftedRootProc &&
        h !== this.graftedCurrentChild &&
        this.isProcAlive(h) &&
        isCodexAppServerProcess(h, false, customCli) &&
        h.stdout &&
        h.stdin
    );
    if (!externalFreshProc && this.graftedRootProc && this.graftedParser) {
      return true;
    }
    const foundProc =
      externalFreshProc ||
      handles.find(
        (h) =>
          h &&
          isCodexAppServerProcess(h, true, customCli) &&
          h.stdout &&
          h.stdin
      );
    if (!foundProc) {
      return Boolean(this.graftedRootProc && this.graftedParser);
    }
    const pipes = foundProc.stdout?._readableState?.pipes;
    const parser = Array.isArray(pipes) ? pipes[0] : pipes;
    if (!parser || typeof parser.write !== 'function') {
      return false;
    }

    const alreadyExited =
      foundProc.exitCode !== null || foundProc.signalCode !== null || Boolean(foundProc.killed);
    if (alreadyExited) {
      this.exitedProcs.add(foundProc);
    }
    this.graftedRootProc = foundProc;
    this.graftedCurrentChild = foundProc;
    this.graftedParser = parser;
    this.attachStdoutObserver(foundProc);

    // Lock liveness properties on the root ChildProcess wrapper referenced by H1.proc
    Object.defineProperty(this.graftedRootProc, 'exitCode', {
      get: () => null,
      set: () => {},
      configurable: true
    });
    Object.defineProperty(this.graftedRootProc, 'signalCode', {
      get: () => null,
      set: () => {},
      configurable: true
    });
    Object.defineProperty(this.graftedRootProc, 'killed', {
      get: () => false,
      set: () => {},
      configurable: true
    });
    return true;
  }

  /**
   * @deprecated Sending JSON-RPC `account/logout` to `codex app-server` causes OpenAI server-side
   * OAuth token revocation (`POST /oauth/revoke`), invalidating backed-up vault refresh tokens.
   * Retained only as a compatibility wrapper that delegates to revoke-free `hotSwapCodexAppServer(null)`.
   */
  public async logoutCodexAppServer(): Promise<'logged-out' | 'not-running' | 'failed'> {
    const res = await this.hotSwapCodexAppServer(null);
    return res === 'swapped' ? 'logged-out' : res;
  }

  /**
   * Called by CredentialWatcher when `~/.codex/auth.json` changes on disk (e.g. switched
   * from another VS Code / Antigravity window or external `codex login`). If the active account
   * changed (or a broken session received fresh tokens), hot-swaps this window's `codex app-server`
   * child process automatically without ever revoking tokens server-side.
   */
  public async syncExternalAuthChange(
    codexVault: CodexVault,
    options?: {
      deferIfActive?: boolean;
      onWillSync?: (mode: 'swapped' | 'deferred') => void;
    }
  ): Promise<'swapped' | 'deferred' | false> {
    const decoded = codexVault.readDecodedActiveAuth();
    const currentKey = this.computeAuthFingerprint(decoded);
    const effectiveSyncedKey =
      this.isHotSwapping && this.pendingSyncedAccountKey !== null
        ? this.pendingSyncedAccountKey
        : this.lastSyncedAccountKey;
    if (effectiveSyncedKey !== null && effectiveSyncedKey === currentKey) {
      this.externalAuthSyncSeq++;
      // If disk auth flipped back to the already-active account while an external sync was
      // waiting for the current turn to finish, cancel the now-obsolete deferred sync cleanly.
      if (this.pendingExternalAuthSync && this.pendingExternalAuthSync.targetKey !== currentKey) {
        this.clearPendingExternalAuthSync(true);
      }
      return false;
    }

    const prevKey = effectiveSyncedKey;
    const prevIdentity = this.extractIdentityFromFingerprint(prevKey);
    const currIdentity = this.extractIdentityFromFingerprint(currentKey);

    // If this window's own codex app-server just completed an interactive OAuth login,
    // it already holds the fresh credentials in memory and is navigating the webview natively.
    if (decoded && Date.now() - this.lastNativeLoginAt < 6000) {
      if (!this.isHotSwapping) {
        this.lastSyncedAccountKey = currentKey;
        this.lastSyncedAuthMode = decoded.authMode;
        this.lastSyncedEmail = decoded.email || null;
        this.lastSyncedAccountId = decoded.accountId || null;
      }
      return false;
    }

    // If the account identity stayed the same and the active session was NOT previously
    // marked broken ('revoked'/'expired'), this is routine in-place OAuth RTR by codex.exe.
    // Do not interrupt a healthy running app-server turn (even while another swap is in flight).
    const matchedTarget = decoded
      ? codexVault.findMatchingProfile({ accountId: decoded.accountId, email: decoded.email })
      : null;
    const wasBroken =
      this.activeAuthHealth?.authStatus === 'revoked' ||
      this.activeAuthHealth?.authStatus === 'expired' ||
      matchedTarget?.authStatus === 'revoked' ||
      matchedTarget?.authStatus === 'expired';
    if (prevKey !== null && prevIdentity === currIdentity) {
      if (!wasBroken) {
        if (this.pendingExternalAuthSync) {
          this.clearPendingExternalAuthSync(true);
        }
        if (!this.isHotSwapping) {
          this.lastSyncedAccountKey = currentKey;
          this.lastSyncedAuthMode = decoded ? decoded.authMode : null;
          this.lastSyncedEmail = decoded?.email || this.lastSyncedEmail;
          this.lastSyncedAccountId = decoded?.accountId || this.lastSyncedAccountId;
          this.lastSyncedPlanTier =
            matchedTarget?.planOverride ||
            matchedTarget?.cachedQuota?.plan ||
            decoded?.planTier ||
            this.lastSyncedPlanTier;
        }
        return false;
      }
    }

    const targetMode: 'chatgpt' | 'apikey' | null = decoded ? decoded.authMode : null;
    const prevAuthMode = this.lastSyncedAuthMode;
    const prevPlan =
      this.lastSyncedPlanTier || this.cachedMetric?.plan || this.cachedSummary?.planTier || null;
    const targetPlan =
      matchedTarget?.planOverride || matchedTarget?.cachedQuota?.plan || decoded?.planTier || null;
    const idleSwapOpts = this.buildCodexHotSwapOptions({
      triggerKind: 'boundary',
      targetMode,
      prevPlan,
      targetPlan,
      prevAuthMode,
      prevAuthStatus: this.activeAuthHealth?.authStatus,
      targetAuthStatus: matchedTarget?.authStatus,
      wasSignedOut: prevKey === 'none'
    });

    if (this.isHotSwapping) {
      this.pendingSyncedAccountKey = currentKey;
      const prevOpts = this.pendingHotSwapOptions;
      const mergedGoals = Array.from(
        new Set([...(prevOpts?.resumeGoalThreadIds || []), ...(idleSwapOpts.resumeGoalThreadIds || [])])
      );
      this.pendingHotSwapMode = targetMode;
      this.pendingHotSwapOptions = {
        continueActiveChats: Boolean(prevOpts?.continueActiveChats || idleSwapOpts.continueActiveChats),
        skipStreamingProseChats:
          prevOpts?.skipStreamingProseChats !== undefined
            ? prevOpts.skipStreamingProseChats
            : idleSwapOpts.skipStreamingProseChats,
        skipRegularChatInterrupt: Boolean(
          prevOpts?.skipRegularChatInterrupt && idleSwapOpts.skipRegularChatInterrupt
        ),
        remountUi: Boolean(prevOpts?.remountUi || idleSwapOpts.remountUi),
        resumeGoalThreadIds: mergedGoals.length > 0 ? mergedGoals : undefined,
        retryUsageLimitChatThreadIds: prevOpts?.retryUsageLimitChatThreadIds,
        isUsageLimitRecovery: Boolean(prevOpts?.isUsageLimitRecovery)
      };
      try {
        options?.onWillSync?.('swapped');
      } catch {}
      return 'swapped';
    }

    const syncSeq = ++this.externalAuthSyncSeq;

    // Dual-window per-turn & background-work protection: codex.exe intentionally ignores on-disk
    // auth.json account changes mid-turn (`Skipping auth reload due to account id mismatch`), keeping
    // active turns, real subagents, and background processes running cleanly on their RAM token.
    // Reconcile against live `codex app-server` ground truth first so ghost turns never falsely
    // defer an idle window AND late-attached turns / subagents never get killed mid-run.
    const liveProc = this.graftedCurrentChild || this.graftedRootProc || this.observedPrimaryProc;
    if (options?.deferIfActive !== false && targetMode !== null && this.isProcAlive(liveProc)) {
      await this.reconcileActiveCodexWorkAsync(350);
      if (syncSeq !== this.externalAuthSyncSeq) {
        return false;
      }
      const freshDecoded = codexVault.readDecodedActiveAuth();
      const freshKey = this.computeAuthFingerprint(freshDecoded);
      if (freshKey !== currentKey) {
        return this.syncExternalAuthChange(codexVault, options);
      }
      const postEffectiveKey =
        this.isHotSwapping && this.pendingSyncedAccountKey !== null
          ? this.pendingSyncedAccountKey
          : this.lastSyncedAccountKey;
      if (postEffectiveKey !== null && postEffectiveKey === currentKey) {
        return false;
      }
      if (this.isHotSwapping) {
        this.pendingSyncedAccountKey = currentKey;
        const prevOpts = this.pendingHotSwapOptions;
        const mergedGoals = Array.from(
          new Set([...(prevOpts?.resumeGoalThreadIds || []), ...(idleSwapOpts.resumeGoalThreadIds || [])])
        );
        this.pendingHotSwapMode = targetMode;
        this.pendingHotSwapOptions = {
          continueActiveChats: Boolean(prevOpts?.continueActiveChats || idleSwapOpts.continueActiveChats),
          skipStreamingProseChats:
            prevOpts?.skipStreamingProseChats !== undefined
              ? prevOpts.skipStreamingProseChats
              : idleSwapOpts.skipStreamingProseChats,
          skipRegularChatInterrupt: Boolean(
            prevOpts?.skipRegularChatInterrupt && idleSwapOpts.skipRegularChatInterrupt
          ),
          remountUi: Boolean(prevOpts?.remountUi || idleSwapOpts.remountUi),
          resumeGoalThreadIds: mergedGoals.length > 0 ? mergedGoals : undefined,
          retryUsageLimitChatThreadIds: prevOpts?.retryUsageLimitChatThreadIds,
          isUsageLimitRecovery: Boolean(prevOpts?.isUsageLimitRecovery)
        };
        try {
          options?.onWillSync?.('swapped');
        } catch {}
        return 'swapped';
      }
    }
    const work = this.getActiveWorkSummary();
    if (
      options?.deferIfActive !== false &&
      targetMode !== null &&
      work.totalBlockingCount > 0 &&
      this.isProcAlive(liveProc)
    ) {
      const targetName =
        matchedTarget?.name ||
        decoded?.email ||
        (targetMode === 'apikey' ? 'API Key' : 'new Codex account');
      const existingPending = this.pendingExternalAuthSync;
      const drainedSet = existingPending?.drainedThreadIds || new Set<string>();
      for (const tid of [...work.activeRootThreadIds, ...work.activeSubagentThreadIds]) {
        drainedSet.add(tid);
      }
      this.pendingExternalAuthSync = {
        targetKey: currentKey,
        targetMode,
        targetPlan,
        prevPlan: existingPending?.prevPlan ?? prevPlan,
        prevAuthMode: existingPending?.prevAuthMode ?? prevAuthMode,
        prevEmail: existingPending?.prevEmail ?? this.lastSyncedEmail ?? this.cachedSummary?.email ?? null,
        prevAccountId:
          existingPending?.prevAccountId ??
          this.lastSyncedAccountId ??
          this.cachedSummary?.accountId ??
          null,
        wasBroken: Boolean(existingPending?.wasBroken || wasBroken),
        remountUi: Boolean(existingPending?.remountUi || idleSwapOpts.remountUi),
        targetName,
        codexVault,
        boundaryTimer: existingPending?.boundaryTimer ?? null,
        reconcileTimer: existingPending?.reconcileTimer ?? null,
        reconcileInFlight: existingPending?.reconcileInFlight ?? false,
        drainedThreadIds: drainedSet
      };
      this.schedulePendingExternalSyncReconcile(1500);
      try {
        options?.onWillSync?.('deferred');
      } catch {}
      this.emitExternalAuthSyncStateChange();
      return 'deferred';
    }

    const hadPendingExtSync = Boolean(this.pendingExternalAuthSync);
    this.clearPendingExternalAuthSync(false);
    this.lastSyncedAccountKey = currentKey;
    this.lastSyncedAuthMode = targetMode;
    this.lastSyncedPlanTier = targetPlan || decoded?.planTier || null;
    this.lastSyncedEmail = decoded?.email || null;
    this.lastSyncedAccountId = decoded?.accountId || null;
    this.pendingSyncedAccountKey = null;
    try {
      options?.onWillSync?.('swapped');
    } catch {}
    try {
      await this.hotSwapCodexAppServer(targetMode, idleSwapOpts);
    } finally {
      if (hadPendingExtSync) {
        this.invalidateCache();
        this.emitExternalAuthSyncStateChange();
      }
    }
    return 'swapped';
  }

  private pendingHotSwapOptions?: CodexHotSwapOptions;

  /**
   * Flushes any buffered `thread/read` requests queued by `openai.chatgpt` right after
   * `account/updated` (`resetAfterReconnect`) targeting threads we are about to auto-continue,
   * collecting their responses BEFORE `continueActiveGoalsOnChild` / `continueActiveChatsOnChild`
   * starts a new turn. Prevents post-reconnect `thread/read` hydration from arriving after
   * `turn/started` + deltas and wiping the freshly resumed reply off the screen.
   */
  private async drainQueuedThreadReadsOnChild(
    child: any,
    queuedWrites: Array<{ chunk: any; encoding?: BufferEncoding; cb?: (err?: Error | null) => void }>,
    targetThreadIds: ReadonlySet<string>,
    initialBuf: Buffer = Buffer.alloc(0)
  ): Promise<{ trailingLines: string[]; leftoverBuf: Buffer }> {
    if (
      targetThreadIds.size === 0 ||
      queuedWrites.length === 0 ||
      !child?.stdin ||
      !child?.stdout ||
      child.stdin.destroyed ||
      child.stdin.writableEnded
    ) {
      return { trailingLines: [], leftoverBuf: initialBuf };
    }

    const extractedReqs: Array<{ id: string; rawLine: string }> = [];
    const remainingWrites: typeof queuedWrites = [];
    const cbsToInvokeOnCommit: Array<(err?: Error | null) => void> = [];
    let pendingBuf: Buffer = Buffer.alloc(0);
    let pendingCbs: Array<(err?: Error | null) => void> = [];
    const invokeCbs = (cbs: Array<(err?: Error | null) => void>) => {
      for (const cb of cbs) {
        try {
          cb(null);
        } catch {}
      }
    };
    const pushKept = (
      buf: Buffer,
      cbs: Array<(err?: Error | null) => void>
    ) => {
      if (buf.length === 0) {
        cbsToInvokeOnCommit.push(...cbs);
        return;
      }
      remainingWrites.push({
        chunk: buf,
        cb: cbs.length > 0 ? () => invokeCbs(cbs) : undefined
      });
    };

    for (const item of queuedWrites) {
      if (item.cb) pendingCbs.push(item.cb);
      const itemBuf =
        typeof item.chunk === 'string'
          ? Buffer.from(item.chunk, item.encoding || 'utf8')
          : this.chunkToBuffer(item.chunk);
      if (itemBuf.length === 0) {
        if (pendingBuf.length === 0) {
          cbsToInvokeOnCommit.push(...pendingCbs);
          pendingCbs = [];
        }
        continue;
      }
      pendingBuf = pendingBuf.length > 0 ? Buffer.concat([pendingBuf, itemBuf]) : itemBuf;
      const { lines, rest } = this.splitBufferLines(pendingBuf);
      if (lines.length === 0) {
        continue;
      }
      pendingBuf = rest;
      const keptLines: string[] = [];
      for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        let matched = false;
        if (trimmed && trimmed.includes('"thread/read"')) {
          try {
            const parsed = JSON.parse(trimmed);
            const tid =
              typeof parsed?.params?.threadId === 'string' ? parsed.params.threadId.trim() : '';
            if (
              parsed?.method === 'thread/read' &&
              parsed?.id !== undefined &&
              parsed?.id !== null &&
              tid &&
              targetThreadIds.has(tid)
            ) {
              extractedReqs.push({ id: String(parsed.id), rawLine: trimmed });
              matched = true;
            }
          } catch {}
        }
        if (!matched) {
          keptLines.push(rawLine);
        }
      }
      const cbsForBatch = pendingBuf.length === 0 ? pendingCbs : [];
      if (pendingBuf.length === 0) {
        pendingCbs = [];
      }
      if (keptLines.length > 0) {
        pushKept(Buffer.from(keptLines.join('\n') + '\n', 'utf8'), cbsForBatch);
      } else {
        cbsToInvokeOnCommit.push(...cbsForBatch);
      }
    }
    if (pendingBuf.length > 0) {
      const cbs = pendingCbs;
      pendingCbs = [];
      pushKept(pendingBuf, cbs);
    } else if (pendingCbs.length > 0) {
      cbsToInvokeOnCommit.push(...pendingCbs);
      pendingCbs = [];
    }

    if (extractedReqs.length === 0) {
      return { trailingLines: [], leftoverBuf: initialBuf };
    }
    queuedWrites.length = 0;
    queuedWrites.push(...remainingWrites);
    invokeCbs(cbsToInvokeOnCommit);

    const trailingLines: string[] = [];
    const pendingIds = new Set(extractedReqs.map((r) => r.id));
    let rawBuf: Buffer = initialBuf;
    let resolveWait: (() => void) | null = null;

    const processLine = (rawLine: string) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      trailingLines.push(trimmed);
      try {
        const parsed = JSON.parse(trimmed);
        const idStr = parsed?.id !== undefined && parsed?.id !== null ? String(parsed.id) : '';
        if (idStr && pendingIds.delete(idStr) && pendingIds.size === 0) {
          resolveWait?.();
        }
      } catch {}
    };

    const onData = (chunk: Buffer | string) => {
      const chunkBuf = this.chunkToBuffer(chunk);
      if (chunkBuf.length === 0) return;
      rawBuf = rawBuf.length > 0 ? Buffer.concat([rawBuf, chunkBuf]) : chunkBuf;
      const { lines, rest } = this.splitBufferLines(rawBuf);
      rawBuf = rest;
      for (const l of lines) processLine(l);
    };
    const onExit = () => {
      resolveWait?.();
    };

    try {
      child.once?.('exit', onExit);
      if (rawBuf.length > 0) {
        const { lines, rest } = this.splitBufferLines(rawBuf);
        rawBuf = rest;
        for (const l of lines) processLine(l);
      }
      child.stdout.on('data', onData);
      child.stdout.resume?.();

      const waitDone = new Promise<void>((resolve) => {
        if (pendingIds.size === 0) {
          resolve();
          return;
        }
        const timer = setTimeout(() => {
          resolveWait = null;
          resolve();
        }, 350);
        (timer as any)?.unref?.();
        resolveWait = () => {
          clearTimeout(timer);
          resolveWait = null;
          resolve();
        };
      });
      for (const req of extractedReqs) {
        try {
          child.stdin.write(req.rawLine + '\n');
        } catch {}
      }
      await waitDone;
    } finally {
      try {
        child.stdout?.pause?.();
        child.stdout?.removeListener?.('data', onData);
        child.removeListener?.('exit', onExit);
      } catch {}
    }

    return { trailingLines, leftoverBuf: rawBuf };
  }

  private extractMethodThreadIdsFromQueuedWrites(
    queuedWrites: Array<{ chunk: any; encoding?: BufferEncoding }>,
    methods: readonly string[]
  ): Set<string> {
    const out = new Set<string>();
    const allowed = new Set(methods);
    const inspectLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line) return;
      try {
        const parsed = JSON.parse(line);
        if (
          typeof parsed?.method === 'string' &&
          allowed.has(parsed.method) &&
          typeof parsed?.params?.threadId === 'string' &&
          parsed.params.threadId.trim()
        ) {
          out.add(parsed.params.threadId.trim());
        }
      } catch {}
    };
    let rawBuf: Buffer = Buffer.alloc(0);
    for (const item of queuedWrites) {
      const chunkBuf = this.chunkToBuffer(item.chunk);
      if (chunkBuf.length === 0) continue;
      rawBuf = rawBuf.length > 0 ? Buffer.concat([rawBuf, chunkBuf]) : chunkBuf;
      const { lines, rest } = this.splitBufferLines(rawBuf);
      rawBuf = rest;
      for (const line of lines) {
        inspectLine(line);
      }
    }
    if (rawBuf.length > 0) {
      const tail = rawBuf.toString('utf8').trim();
      if (tail) inspectLine(tail);
    }
    return out;
  }

  private extractTurnStartThreadIdsFromQueuedWrites(
    queuedWrites: Array<{ chunk: any; encoding?: BufferEncoding }>
  ): Set<string> {
    return this.extractMethodThreadIdsFromQueuedWrites(queuedWrites, ['turn/start', 'turn/steer']);
  }

  /**
   * Performs a surgical in-memory ChildProcess stdio hot-swap (graft) inside the shared
   * Node.js Extension Host process across Windows, macOS, Linux, and WSL:
   * 1. Locates the `codex app-server` ChildProcess (`oldProc`) held by `openai.chatgpt` (`H1.proc`)
   *    via `process._getActiveHandles()` and captures its `jk` JSONL Writable parser stream.
   * 2. Detaches exit/close/end listeners and locks `exitCode=null, signalCode=null, killed=false`
   *    on the root wrapper so `H1.finishProcessExitIfReady()` never tears down the connection.
   * 3. Terminates the old OS process, spawns a fresh `codex app-server` child process that reads
   *    the current `~/.codex/auth.json` state (or logged-out state when `authMode === null`),
   *    completes the MCP `initialize` handshake, and grafts `newProc.stdin`/`stdout`.
   * 4. Pulses `account/updated` (`prime -> null`) to remount the router cleanly; when
   *    `authMode !== null`, completes Step 3 (`account/login/completed` + target `authMode`).
   *    When `authMode === null`, stops after the null pulse so `/login` mounts cleanly with zero
   *    `account/logout` server-side token revocation.
   */
  public async hotSwapCodexAppServer(
    authMode: 'chatgpt' | 'apikey' | null = 'chatgpt',
    options?: CodexHotSwapOptions
  ): Promise<'swapped' | 'not-running' | 'failed'> {
    if (this.isHotSwapping) {
      const prev = this.pendingHotSwapOptions;
      const mergedGoals = Array.from(
        new Set([...(prev?.resumeGoalThreadIds || []), ...(options?.resumeGoalThreadIds || [])])
      );
      const mergedUsageChats = Array.from(
        new Set([
          ...(prev?.retryUsageLimitChatThreadIds || []),
          ...(options?.retryUsageLimitChatThreadIds || [])
        ])
      );
      this.pendingHotSwapMode = authMode;
      this.pendingHotSwapOptions = {
        continueActiveChats: Boolean(prev?.continueActiveChats || options?.continueActiveChats),
        skipStreamingProseChats:
          options?.skipStreamingProseChats !== undefined
            ? options.skipStreamingProseChats
            : prev?.skipStreamingProseChats,
        skipRegularChatInterrupt: Boolean(
          prev?.skipRegularChatInterrupt && options?.skipRegularChatInterrupt
        ),
        remountUi: Boolean(prev?.remountUi || options?.remountUi),
        resumeGoalThreadIds: mergedGoals.length > 0 ? mergedGoals : undefined,
        retryUsageLimitChatThreadIds: mergedUsageChats.length > 0 ? mergedUsageChats : undefined,
        isUsageLimitRecovery: Boolean(prev?.isUsageLimitRecovery || options?.isUsageLimitRecovery)
      };
      return 'swapped';
    }
    this.isHotSwapping = true;
    this.clearPendingExternalAuthSync(true);
    this.lastHotSwapAt = Date.now();
    const continueActiveChats = options?.continueActiveChats === true;
    const skipStreamingProseChats = options?.skipStreamingProseChats === true;
    const skipRegularChatInterrupt = options?.skipRegularChatInterrupt === true;
    const remountUi = authMode === null || options?.remountUi === true;
    const isUsageLimitRecovery = options?.isUsageLimitRecovery === true;
    const requestedBoundaryGoalCandidates = Array.from(
      new Set((options?.resumeGoalThreadIds || []).map((t) => t.trim()).filter(Boolean))
    );
    const requestedUsageLimitChatIds = Array.from(
      new Set((options?.retryUsageLimitChatThreadIds || []).map((t) => t.trim()).filter(Boolean))
    );
    let failBufferedStdin: ((err: Error) => void) | null = null;
    let pulsePromise: Promise<void> | null = null;
    let spawnedProc: any = null;
    let spawnedIsWinShell = false;
    let killedOldProc = false;
    let rootProcRef: any = null;
    try {
      // Update lastSyncedAccountKey via keyring-aware CodexVault read so CredentialWatcher
      // does not double-fire even when `cli_auth_credentials_store = "keyring"`.
      try {
        const decoded = new CodexVault().readDecodedActiveAuth();
        this.lastSyncedAccountKey = this.computeAuthFingerprint(decoded);
        this.lastSyncedAuthMode = decoded ? decoded.authMode : null;
        this.lastSyncedEmail = decoded?.email || null;
        this.lastSyncedAccountId = decoded?.accountId || null;
        this.lastSyncedPlanTier = decoded?.planTier || this.lastSyncedPlanTier;
      } catch {
        const authPath = getActiveCodexAuthPath();
        if (fs.existsSync(authPath)) {
          try {
            const decoded = parseCodexAuthObject(JSON.parse(fs.readFileSync(authPath, 'utf8')));
            this.lastSyncedAccountKey = this.computeAuthFingerprint(decoded);
            this.lastSyncedAuthMode = decoded ? decoded.authMode : null;
            this.lastSyncedEmail = decoded?.email || null;
            this.lastSyncedAccountId = decoded?.accountId || null;
            this.lastSyncedPlanTier = decoded?.planTier || this.lastSyncedPlanTier;
          } catch {}
        } else {
          this.lastSyncedAccountKey = 'none';
          this.lastSyncedAuthMode = null;
          this.lastSyncedEmail = null;
          this.lastSyncedAccountId = null;
          this.lastSyncedPlanTier = null;
        }
      }

      if (!this.ensureGraftedHandles()) {
        const getHandles = (process as any)._getActiveHandles;
        if (typeof getHandles !== 'function') {
          return 'failed';
        }
        return 'not-running';
      }

      const rootProc = this.graftedRootProc;
      rootProcRef = rootProc;
      const currentChild = this.graftedCurrentChild || rootProc;
      const parser = this.graftedParser;
      const prevStdin = rootProc.stdin;
      const oldChildStdin = currentChild === rootProc ? prevStdin : currentChild.stdin;

      // Install a lightweight FIFO stdin buffer on rootProc immediately so we can pulse the
      // React remount at t=0ms (instant visual transition alongside Cockpit) without dropping
      // any JSON-RPC requests (`getAuthStatus`, `account/read`, `config/read`, `turn/start`,
      // `thread/goal/set`) sent while the replacement `codex app-server` spawns, finishes
      // `initialize`, and replays `thread/resume` for previously loaded threads.
      const queuedWrites: Array<{
        chunk: any;
        encoding?: BufferEncoding;
        cb?: (err?: Error | null) => void;
      }> = [];
      let stdinBuffered = true;
      const bufferedStdin: any = {
        writable: true,
        destroyed: false,
        writableEnded: false,
        writableFinished: false,
        get writableLength() {
          return queuedWrites.length;
        },
        write(
          chunk: any,
          encodingOrCb?: BufferEncoding | ((err?: Error | null) => void),
          cb?: (err?: Error | null) => void
        ): boolean {
          const encoding = typeof encodingOrCb === 'string' ? encodingOrCb : undefined;
          const callback = typeof encodingOrCb === 'function' ? encodingOrCb : cb;
          if (!stdinBuffered && rootProc.stdin && rootProc.stdin !== bufferedStdin) {
            if (rootProc.stdin.destroyed) {
              callback?.(new Error('Codex app-server stdin is destroyed'));
              return false;
            }
            return encoding
              ? rootProc.stdin.write(chunk, encoding, callback)
              : rootProc.stdin.write(chunk, callback);
          }
          queuedWrites.push({ chunk, encoding, cb: callback });
          return true;
        },
        end(
          chunkOrCb?: any,
          encodingOrCb?: BufferEncoding | (() => void),
          cb?: () => void
        ) {
          if (typeof chunkOrCb === 'function') {
            chunkOrCb();
          } else {
            if (chunkOrCb !== undefined && chunkOrCb !== null) {
              const encoding = typeof encodingOrCb === 'string' ? encodingOrCb : undefined;
              queuedWrites.push({ chunk: chunkOrCb, encoding });
            }
            const doneCb = typeof encodingOrCb === 'function' ? encodingOrCb : cb;
            doneCb?.();
          }
          return bufferedStdin;
        },
        destroy() {
          // Node.js ChildProcess._handle.onexit calls `this.stdin.destroy()` when `oldPid`
          // exits on the first hot-swap (`rootProc === currentChild`). Keep bufferedStdin
          // alive until `newProc.stdin` replaces it so queued writes never drop or crash.
          return bufferedStdin;
        },
        setDefaultEncoding() {
          return bufferedStdin;
        },
        cork() {},
        uncork() {},
        on() {
          return bufferedStdin;
        },
        once() {
          return bufferedStdin;
        },
        addListener() {
          return bufferedStdin;
        },
        off() {
          return bufferedStdin;
        },
        removeListener() {
          return bufferedStdin;
        },
        removeEventListener() {
          return bufferedStdin;
        },
        removeAllListeners() {
          return bufferedStdin;
        },
        emit() {
          return false;
        }
      };

      failBufferedStdin = (err: Error) => {
        stdinBuffered = false;
        if (rootProc.stdin === bufferedStdin) {
          rootProc.stdin = prevStdin;
        }
        while (queuedWrites.length > 0) {
          const item = queuedWrites.shift()!;
          try {
            item.cb?.(err);
          } catch {}
        }
      };

      rootProc.stdin = bufferedStdin;

      // Detach currentChild streams & listeners from parser before querying loaded threads / killing PID
      let oldChildExited = this.exitedProcs.has(currentChild);
      try {
        currentChild.removeAllListeners?.('exit');
        currentChild.removeAllListeners?.('close');
        currentChild.removeAllListeners?.('error');
        currentChild.on?.('error', () => {});
        currentChild.once?.('exit', () => {
          oldChildExited = true;
        });
        currentChild.stdout?.unpipe?.(parser);
        currentChild.stdout?.removeAllListeners?.();
        currentChild.stderr?.removeAllListeners?.();
        // Keep a silent error listener on oldChildStdin through query/destroy so async EPIPE never throws
        oldChildStdin?.on?.('error', () => {});
      } catch {}

      // Fire the auth update pulse IMMEDIATELY (concurrently with loaded-thread discovery
      // and process respawn):
      // - Zero-remount Codex Ghost Cut (`!remountUi`): emits one clean non-null `account/updated`
      //   so `openai.chatgpt` resets `models/list` and refetches `account/read` WITHOUT firing
      //   `useUpdateAuthNonce()` or bouncing the user out of their open `/local/<id>` chat!
      // - Full remount (`remountUi` on `Paid <-> Free`, `chatgpt <-> apikey`, `RE-AUTH`,
      //   escaping `/login`, or `authMode === null` sign-out): runs the 3-stage `null -> target`
      //   pulse to wipe all TanStack Query caches and mount cleanly.
      pulsePromise = (async () => {
        if (!remountUi && authMode !== null) {
          parser.write(
            JSON.stringify({
              method: 'account/updated',
              params: { authMode, planType: null }
            }) + '\n'
          );
          return;
        }

        const primeMode: 'chatgpt' | 'apikey' = authMode ?? 'chatgpt';
        parser.write(
          JSON.stringify({
            method: 'account/updated',
            params: { authMode: primeMode, planType: null }
          }) + '\n'
        );

        await new Promise((r) => setTimeout(r, 15));

        parser.write(
          JSON.stringify({
            method: 'account/updated',
            params: { authMode: null, planType: null }
          }) + '\n'
        );

        if (authMode === null) {
          return;
        }

        await new Promise((r) => setTimeout(r, 35));

        parser.write(
          JSON.stringify({
            method: 'account/login/completed',
            params: { loginId: null, success: true, error: null }
          }) + '\n'
        );
        parser.write(
          JSON.stringify({
            method: 'account/updated',
            params: { authMode, planType: null }
          }) + '\n'
        );
      })();

      const oldPid = currentChild.pid;
      const canQueryLiveChild =
        typeof oldPid === 'number' &&
        oldPid > 0 &&
        !oldChildExited &&
        Boolean(currentChild.stdout) &&
        Boolean(oldChildStdin);
      let loadedThreadIds: string[] = [];
      let activeGoalThreadIds: string[] = [];
      let activeChatThreadIds: string[] = [];
      let reaskQuestionThreadIds: string[] = [];
      let streamingProseThreadIds = new Set<string>();
      let waitingForUserThreadIds = new Set<string>();
      let preKillSettlementLines: string[] = [];

      if (authMode === null) {
        const queriedOnLogout = canQueryLiveChild
          ? await this.queryLoadedThreadsFromChild(currentChild, oldChildStdin)
          : { threadIds: null, preSettlementLines: [] };
        if (queriedOnLogout.preSettlementLines.length > 0) {
          preKillSettlementLines.push(...queriedOnLogout.preSettlementLines);
        }
        const logoutCandidates =
          queriedOnLogout.threadIds !== null
            ? queriedOnLogout.threadIds
            : Array.from(this.observedThreadIds);
        if (
          this.activeTurnByThread.size > 0 ||
          this.pendingUserInputByThread.size > 0 ||
          (canQueryLiveChild && !oldChildExited && logoutCandidates.length > 0)
        ) {
          const preKill = await this.inspectAndInterruptActiveTurnsOnChild(
            currentChild,
            oldChildStdin,
            logoutCandidates,
            canQueryLiveChild && !oldChildExited,
            false
          );
          preKillSettlementLines.push(...preKill.settlementLines);
        }
        if (this.pendingHotSwapMode === undefined || this.pendingHotSwapMode === null) {
          this.observedThreadIds.clear();
        }
      } else {
        const queried = canQueryLiveChild
          ? await this.queryLoadedThreadsFromChild(currentChild, oldChildStdin)
          : { threadIds: null, preSettlementLines: [] };
        if (queried.preSettlementLines.length > 0) {
          preKillSettlementLines.push(...queried.preSettlementLines);
        }
        loadedThreadIds =
          queried.threadIds !== null ? queried.threadIds : Array.from(this.observedThreadIds);
        if (
          !(skipRegularChatInterrupt && !continueActiveChats && !isUsageLimitRecovery) &&
          (loadedThreadIds.length > 0 ||
            this.activeTurnByThread.size > 0 ||
            this.pendingUserInputByThread.size > 0)
        ) {
          const preKill = await this.inspectAndInterruptActiveTurnsOnChild(
            currentChild,
            oldChildStdin,
            loadedThreadIds,
            canQueryLiveChild && !oldChildExited,
            true
          );
          preKillSettlementLines.push(...preKill.settlementLines);
          activeGoalThreadIds = preKill.activeGoalThreadIds;
          activeChatThreadIds = preKill.activeChatThreadIds;
          reaskQuestionThreadIds = preKill.reaskQuestionThreadIds;
          streamingProseThreadIds = preKill.streamingProseThreadIds;
          waitingForUserThreadIds = preKill.waitingForUserThreadIds;
        }
        // Clear old-process background command/process state once oldPid is about to terminate.
        this.activeBackgroundProcesses.clear();
        this.pendingProcessSpawnIds.clear();
        this.pendingCommandExecIds.clear();
        for (const resolve of this.probeRpcResolvers.values()) {
          try {
            resolve(null);
          } catch {}
        }
        this.probeRpcResolvers.clear();
      }

      // Probe any recently drained / usage-limited threads for active or `usageLimited` Goals
      // before killing `oldPid` so multi-turn Goals roll seamlessly onto Account B at boundaries.
      const boundaryGoalThreadIds: string[] = [];
      if (authMode !== null && requestedBoundaryGoalCandidates.length > 0) {
        const toProbe = requestedBoundaryGoalCandidates.filter(
          (tid) => !activeGoalThreadIds.includes(tid)
        );
        if (toProbe.length > 0) {
          if (canQueryLiveChild && !oldChildExited) {
            const probed = await this.probeBoundaryGoalsOnChild(currentChild, oldChildStdin, toProbe);
            boundaryGoalThreadIds.push(...probed.confirmedGoals);
            if (probed.preSettlementLines.length > 0) {
              preKillSettlementLines.push(...probed.preSettlementLines);
            }
          } else {
            for (const tid of toProbe) {
              const obs = this.observedGoalStatusByThread.get(tid)?.status?.toLowerCase() || '';
              if (obs === 'active' || obs === 'usagelimited' || obs === 'usage_limited') {
                boundaryGoalThreadIds.push(tid);
              }
            }
          }
        }
      }

      // Honest pre-kill settlement: whenever a live turn had to be interrupted (`Cut Now`,
      // sign-out, or fallback), forward the real `turn/completed (interrupted)` and
      // `thread/status/changed (idle)` events right after the account pulse so `openai.chatgpt`
      // never masks a truncated half-sentence as completed and never wedges on a dead spinner.
      if (preKillSettlementLines.length > 0) {
        await pulsePromise.catch(() => {});
        for (const settleLine of preKillSettlementLines) {
          parser.write(settleLine.endsWith('\n') ? settleLine : settleLine + '\n');
        }
      }

      const killTargetFile = String(currentChild.spawnfile || rootProc.spawnfile || '');
      const isWinShellWrapper =
        process.platform === 'win32' &&
        (/\.(cmd|bat)$/i.test(killTargetFile) ||
          /(?:^|[\\/])(?:cmd|powershell|pwsh|wsl)(?:\.exe)?$/i.test(killTargetFile));

      if (typeof oldPid === 'number' && oldPid > 0) {
        try {
          oldChildStdin?.removeAllListeners?.();
          oldChildStdin?.on?.('error', () => {});
          oldChildStdin?.destroy?.();
        } catch {}

        if (isWinShellWrapper) {
          // On Windows `.cmd`/`.bat` or `shell: true` (`cmd.exe`/`powershell.exe`), terminate the
          // full process tree so grandchild `codex.exe` releases SQLite and writer locks.
          await new Promise<void>((resolve) => {
            execFile(
              'taskkill',
              ['/PID', String(oldPid), '/T', '/F'],
              { windowsHide: true, timeout: 1000 },
              (err) => {
                if (err) {
                  try {
                    process.kill(oldPid, 'SIGKILL');
                  } catch {}
                }
                resolve();
              }
            );
          });
        } else {
          try {
            process.kill(oldPid, 'SIGTERM');
          } catch {}

          // Wait for the old codex process to exit so SQLite WAL and ~/.codex/thread-writer-locks
          // release cleanly (short 5ms poll; exits in ~5-20ms normally, slightly wider grace on POSIX).
          const termTimeoutMs = process.platform === 'win32' ? 180 : 250;
          const waitStart = Date.now();
          let alive = !oldChildExited;
          while (alive && Date.now() - waitStart < termTimeoutMs) {
            if (oldChildExited) {
              alive = false;
              break;
            }
            try {
              process.kill(oldPid, 0);
              await new Promise((r) => setTimeout(r, 5));
            } catch (err: any) {
              if (!err?.code || err.code === 'ESRCH' || err.code === 'EPERM') {
                alive = false;
                break;
              }
              await new Promise((r) => setTimeout(r, 5));
            }
          }
          if (alive && !oldChildExited) {
            try {
              process.kill(oldPid, 'SIGKILL');
            } catch {}
            // Poll briefly after SIGKILL until the OS kernel finishes reaping the process
            // so replacement `thread/resume` does not collide with stale `thread-writer-locks`.
            const killWaitStart = Date.now();
            while (!oldChildExited && Date.now() - killWaitStart < 120) {
              try {
                process.kill(oldPid, 0);
                await new Promise((r) => setTimeout(r, 5));
              } catch {
                break;
              }
            }
          }
        }
        this.exitedProcs.add(currentChild);
        killedOldProc = true;
      }

      const spawnFile: string = rootProc.spawnfile;
      const defaultSpawnArgs =
        process.platform === 'win32'
          ? [
              '-c',
              'features.code_mode_host=true',
              '-c',
              'features.windows_sandbox_service=true',
              'app-server',
              '--analytics-default-enabled'
            ]
          : [
              '-c',
              'features.code_mode_host=true',
              'app-server',
              '--analytics-default-enabled'
            ];
      const spawnArgs: string[] = Array.isArray(rootProc.spawnargs)
        ? rootProc.spawnargs.slice(1)
        : defaultSpawnArgs;

      const isWslSpawn =
        /(?:^|[\\/])wsl(?:\.exe)?$/i.test(spawnFile) ||
        (/(?:^|[\\/])(?:cmd|powershell|pwsh)(?:\.exe)?$/i.test(spawnFile) &&
          spawnArgs.some((a) => /(?:^|[\s"'\\/])wsl(?:\.exe)?(?:[\s"']|$)/i.test(String(a || ''))));
      const pathSep = process.platform === 'win32' ? ';' : ':';
      const binDir = path.dirname(spawnFile);
      const pathKey =
        Object.keys(process.env).find((k) => k.toLowerCase() === 'path') || 'PATH';
      const existingPath = process.env[pathKey] || process.env.PATH || '';
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        [pathKey]: existingPath ? `${existingPath}${pathSep}${binDir}` : binDir,
        RUST_LOG: 'warn',
        CODEX_INTERNAL_ORIGINATOR_OVERRIDE: 'codex_vscode',
        ...(isWslSpawn ? {} : { CODEX_HOME: getCodexHomeDir() })
      };

      const isWinBatchFile = process.platform === 'win32' && /\.(cmd|bat)$/i.test(spawnFile);
      spawnedIsWinShell =
        process.platform === 'win32' &&
        (isWinBatchFile ||
          /(?:^|[\\/])(?:cmd|powershell|pwsh|wsl)(?:\.exe)?$/i.test(spawnFile));
      const isWinCmdVerbatim =
        process.platform === 'win32' &&
        /(?:^|[\\/])cmd(?:\.exe)?$/i.test(spawnFile) &&
        spawnArgs.some((a) => /^\/[cs]$/i.test(a));
      let effectiveSpawnFile = spawnFile;
      let effectiveSpawnArgs = spawnArgs;
      let useVerbatim = isWinCmdVerbatim;
      if (isWinBatchFile) {
        const quoteCmdArg = (arg: string): string => {
          if (!arg) return '""';
          if (!/[\s"&|<>^()%!]/.test(arg)) return arg;
          return `"${arg.replace(/"/g, '""')}"`;
        };
        const cmdLine = [quoteCmdArg(spawnFile), ...spawnArgs.map(quoteCmdArg)].join(' ');
        effectiveSpawnFile = process.env.ComSpec || 'cmd.exe';
        effectiveSpawnArgs = ['/d', '/s', '/c', `"${cmdLine}"`];
        useVerbatim = true;
      }
      const newProc = spawn(effectiveSpawnFile, effectiveSpawnArgs, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env,
        windowsHide: true,
        ...(useVerbatim ? { windowsVerbatimArguments: true } : {})
      });
      spawnedProc = newProc;

      // Attach error listeners immediately before checking `pid` so async `ENOENT`/`EACCES`
      // emissions on the next tick never throw an unhandled error event in the Extension Host.
      newProc.on('error', () => {});
      newProc.stdin?.on('error', () => {});
      newProc.stderr?.on('data', () => {});

      if (!newProc.pid || !newProc.stdout || !newProc.stdin) {
        failBufferedStdin(new Error('Failed to spawn replacement codex app-server'));
        await pulsePromise.catch(() => {});
        return 'failed';
      }

      // Complete MCP initialize handshake with newProc and capture any trailing lines
      let trailingLines: string[];
      let leftoverStdoutBuf: Buffer = Buffer.alloc(0);
      try {
        const initOutcome = await new Promise<{ lines: string[]; leftover: Buffer }>((resolve, reject) => {
          let rawBuf: Buffer = Buffer.alloc(0);
          const timer = setTimeout(() => {
            newProc.stdout?.pause?.();
            newProc.stdout?.removeListener('data', onData);
            reject(new Error('Codex app-server initialize handshake timed out'));
          }, 5000);

          const onData = (chunk: Buffer | string) => {
            const chunkBuf = this.chunkToBuffer(chunk);
            if (chunkBuf.length === 0) return;
            rawBuf = rawBuf.length > 0 ? Buffer.concat([rawBuf, chunkBuf]) : chunkBuf;
            const { lines, rest } = this.splitBufferLines(rawBuf);
            rawBuf = rest;

            for (let i = 0; i < lines.length; i++) {
              const line = lines[i];
              if (line.includes('"init-graft"')) {
                clearTimeout(timer);
                // Pause synchronously before detaching listener so Node's deferred nextTick
                // pause cannot drop or reorder stdout bytes arriving before replay/pipe.
                newProc.stdout?.pause?.();
                newProc.stdout?.removeListener('data', onData);
                const remaining = lines.slice(i + 1).filter((l) => l.trim().length > 0);
                resolve({ lines: remaining, leftover: rawBuf });
                return;
              }
            }
          };

          newProc.stdout.on('data', onData);

          const initReq = {
            id: 'init-graft',
            method: 'initialize',
            params: this.buildInitializeParams()
          };
          newProc.stdin.write(JSON.stringify(initReq) + '\n');
        });
        trailingLines = initOutcome.lines;
        leftoverStdoutBuf = initOutcome.leftover;
      } catch (initErr: any) {
        try {
          newProc.kill('SIGKILL');
        } catch {}
        failBufferedStdin(initErr instanceof Error ? initErr : new Error(String(initErr)));
        await pulsePromise.catch(() => {});
        throw initErr;
      }

      try {
        newProc.stdin.write(JSON.stringify({ method: 'initialized', params: {} }) + '\n');
      } catch {}

      // Re-hydrate previously loaded threads (prioritizing any active mid-swap queued targets
      // and drained/usage-limited boundary targets) into the new `codex app-server`'s in-memory
      // `ThreadManager` BEFORE piping stdout to `parser` and flushing `queuedWrites`.
      const autoContinuedThreadIds = new Set<string>();
      if (authMode !== null) {
        const queuedThreadIds = this.extractThreadIdsFromQueuedWrites(queuedWrites);
        const userInterruptedIds = this.extractMethodThreadIdsFromQueuedWrites(queuedWrites, [
          'turn/interrupt'
        ]);
        const priorityThreadIds = new Set<string>([
          ...queuedThreadIds,
          ...activeGoalThreadIds,
          ...boundaryGoalThreadIds,
          ...requestedUsageLimitChatIds,
          ...activeChatThreadIds,
          ...reaskQuestionThreadIds
        ]);
        const threadsToResume = Array.from(
          new Set([
            ...priorityThreadIds,
            ...loadedThreadIds
          ])
        ).filter((tid) => !this.ignoredBackgroundThreadIds.has(tid));
        if (threadsToResume.length > 0) {
          const replay = await this.replayThreadResumesOnChild(
            newProc,
            threadsToResume,
            leftoverStdoutBuf,
            priorityThreadIds
          );
          if (replay.trailingLines.length > 0) {
            trailingLines.push(...replay.trailingLines);
          }
          leftoverStdoutBuf = replay.leftoverBuf;
          const permanentDead = new Set(replay.permanentlyFailedIds);
          const resumedSet = new Set(replay.resumedIds);
          for (const deadTid of permanentDead) {
            this.observedGoalStatusByThread.delete(deadTid);
            this.threadRuntimeSettings.delete(deadTid);
            this.threadResumeSettings.delete(deadTid);
          }
          const surviving = threadsToResume.filter((tid) => !permanentDead.has(tid));
          this.observedThreadIds.clear();
          for (const tid of surviving) {
            this.trackObservedThreadId(tid);
          }

          // Auto-continue Goals that were active mid-turn OR just completed a turn / hit
          // `usageLimited` at the boundary so multi-turn Goals roll seamlessly onto Account B
          // (already-paused, user-stopped, or waiting-on-user Goals stay idle).
          const allGoalCandidates = Array.from(
            new Set([...activeGoalThreadIds, ...boundaryGoalThreadIds])
          );
          const allGoalSet = new Set(allGoalCandidates);
          const goalsToContinue = allGoalCandidates.filter(
            (tid) =>
              resumedSet.has(tid) &&
              !userInterruptedIds.has(tid) &&
              !waitingForUserThreadIds.has(tid)
          );

          // Phase-Smart regular chat auto-continuation + safe pure question re-ask:
          // - Always eligible on hard 0% `usageLimitExceeded` recovery (`usageLimitChatSet`)
          //   or explicit `codexMidTurnBehavior = "continue"`.
          // - In `smart` mode on manual `Cut Now` (`skipStreamingProseChats: true`), auto-continues
          //   regular chats in their working/tool/reasoning/`commentary` phase while leaving
          //   terminal `final_answer` prose honestly at `"You stopped"` to avoid duplicates.
          // - Pure clarification question cards (`/grill-me`, `/plan` `requestUserInput`,
          //   `request_option_picker`) without any pending approval are cleanly re-asked on
          //   Account B so the clickable card comes straight back without guessing answers.
          // - Destructive approvals (`commandExecution`, `fileChange`, `permissions`, `elicitation`)
          //   and subagent threads are NEVER in `reaskQuestionSet` / `chatsToContinue`.
          const usageLimitChatSet = new Set(requestedUsageLimitChatIds);
          const reaskQuestionSet = new Set(reaskQuestionThreadIds);
          const chatContinuationPool = Array.from(
            new Set([
              ...activeChatThreadIds,
              ...requestedUsageLimitChatIds.filter((tid) => !allGoalSet.has(tid)),
              ...reaskQuestionThreadIds
            ])
          );
          let chatsToContinue: string[] = [];
          if (continueActiveChats && chatContinuationPool.length > 0) {
            const queuedTurnTargets = this.extractTurnStartThreadIdsFromQueuedWrites(queuedWrites);
            chatsToContinue = chatContinuationPool.filter((tid) => {
              if (
                this.subagentThreadIds.has(tid) ||
                this.ignoredBackgroundThreadIds.has(tid) ||
                !resumedSet.has(tid) ||
                queuedTurnTargets.has(tid) ||
                userInterruptedIds.has(tid)
              ) {
                return false;
              }
              if (reaskQuestionSet.has(tid)) {
                return true;
              }
              if (waitingForUserThreadIds.has(tid)) {
                return false;
              }
              return (
                !skipStreamingProseChats ||
                usageLimitChatSet.has(tid) ||
                (isUsageLimitRecovery && usageLimitChatSet.size === 0) ||
                !streamingProseThreadIds.has(tid)
              );
            });
          }

          // Ordering guard against vanishing replies:
          // Ensure `pulsePromise` (`account/updated` -> `threadStore.resetAfterReconnect()`)
          // has settled AND answer any queued post-reconnect `thread/read` for the threads we
          // are about to resume BEFORE starting `turn/start` or `thread/goal/set`, so stored
          // rollout hydration never arrives after `turn/started` + deltas and wipes the live reply.
          if (goalsToContinue.length > 0 || chatsToContinue.length > 0) {
            for (const tid of goalsToContinue) autoContinuedThreadIds.add(tid);
            for (const tid of chatsToContinue) autoContinuedThreadIds.add(tid);
            await pulsePromise.catch(() => {});
            await new Promise<void>((resolve) => setImmediate(resolve));
            const drainedReads = await this.drainQueuedThreadReadsOnChild(
              newProc,
              queuedWrites,
              autoContinuedThreadIds,
              leftoverStdoutBuf
            );
            if (drainedReads.trailingLines.length > 0) {
              trailingLines.push(...drainedReads.trailingLines);
            }
            leftoverStdoutBuf = drainedReads.leftoverBuf;
          }

          if (goalsToContinue.length > 0) {
            const continued = await this.continueActiveGoalsOnChild(
              newProc,
              goalsToContinue,
              leftoverStdoutBuf
            );
            if (continued.trailingLines.length > 0) {
              trailingLines.push(...continued.trailingLines);
            }
            leftoverStdoutBuf = continued.leftoverBuf;
          }

          if (chatsToContinue.length > 0) {
            const continuedChats = await this.continueActiveChatsOnChild(
              newProc,
              chatsToContinue,
              leftoverStdoutBuf,
              isUsageLimitRecovery,
              reaskQuestionSet
            );
            if (continuedChats.trailingLines.length > 0) {
              trailingLines.push(...continuedChats.trailingLines);
            }
            leftoverStdoutBuf = continuedChats.leftoverBuf;
          }
        } else {
          this.observedThreadIds.clear();
        }
      }

      // Ensure the immediate visual remount pulse completed before flushing stdout/stdin
      await pulsePromise.catch(() => {});

      // Graft newProc onto rootProc and parser, then flush all buffered JSON-RPC requests in FIFO order
      for (const remLine of trailingLines) {
        this.observeStdoutStateLine(remLine);
        parser.write(remLine.endsWith('\n') ? remLine : remLine + '\n');
      }
      if (leftoverStdoutBuf.length > 0) {
        parser.write(leftoverStdoutBuf);
      }
      newProc.stdout.pipe(parser, { end: false });
      this.attachStdoutObserver(newProc, leftoverStdoutBuf);
      stdinBuffered = false;
      rootProc.stdin = newProc.stdin;
      rootProc.pid = newProc.pid;
      rootProc.kill = (signal?: NodeJS.Signals | number) => {
        try {
          return newProc.kill(signal as any);
        } catch {
          return false;
        }
      };
      this.graftedCurrentChild = newProc;
      spawnedProc = null;

      // Stream-buffer across queued chunk boundaries so split stale old-PID client responses
      // (dead approval/question replies), `turn/interrupt` calls, and remount-unmount
      // `thread/unsubscribe` calls targeting auto-continued threads are cleanly dropped without
      // corrupting multi-byte UTF-8 or dropping write callbacks.
      const isStaleOldPidLine = (rawLine: string): boolean => {
        const trimmed = rawLine.trim();
        if (
          !trimmed ||
          (!trimmed.includes('"result"') &&
            !trimmed.includes('"error"') &&
            !trimmed.includes('"turn/interrupt"') &&
            !(remountUi && autoContinuedThreadIds.size > 0 && trimmed.includes('"thread/unsubscribe"')))
        ) {
          return false;
        }
        try {
          const parsed = JSON.parse(trimmed);
          if (!parsed || typeof parsed !== 'object') return false;
          if (
            remountUi &&
            parsed.method === 'thread/unsubscribe' &&
            typeof parsed.params?.threadId === 'string' &&
            autoContinuedThreadIds.has(parsed.params.threadId.trim())
          ) {
            return true;
          }
          return Boolean(
            (parsed.method === undefined &&
              parsed.id !== undefined &&
              parsed.id !== null &&
              (parsed.result !== undefined || parsed.error !== undefined)) ||
              parsed.method === 'turn/interrupt'
          );
        } catch {
          return false;
        }
      };

      let pendingChunkBuf: Buffer = Buffer.alloc(0);
      let pendingCbs: Array<(err?: Error | null) => void> = [];
      const flushQueuedCallbacks = (
        cbs: Array<(err?: Error | null) => void>,
        err?: Error | null
      ) => {
        for (const cb of cbs) {
          try {
            cb(err ?? null);
          } catch {}
        }
      };
      while (queuedWrites.length > 0) {
        const item = queuedWrites.shift()!;
        if (item.cb) pendingCbs.push(item.cb);
        const itemBuf =
          typeof item.chunk === 'string'
            ? Buffer.from(item.chunk, item.encoding || 'utf8')
            : this.chunkToBuffer(item.chunk);
        if (itemBuf.length === 0) {
          if (pendingChunkBuf.length === 0) {
            const cbs = pendingCbs;
            pendingCbs = [];
            flushQueuedCallbacks(cbs, null);
          }
          continue;
        }
        pendingChunkBuf =
          pendingChunkBuf.length > 0 ? Buffer.concat([pendingChunkBuf, itemBuf]) : itemBuf;
        const { lines, rest } = this.splitBufferLines(pendingChunkBuf);
        pendingChunkBuf = rest;
        if (lines.length === 0) {
          continue;
        }
        const keptLines: string[] = [];
        for (const line of lines) {
          if (!isStaleOldPidLine(line)) {
            keptLines.push(line);
          }
        }
        const cbsToFinish = pendingChunkBuf.length === 0 ? pendingCbs : [];
        if (pendingChunkBuf.length === 0) {
          pendingCbs = [];
        }
        if (keptLines.length === 0) {
          flushQueuedCallbacks(cbsToFinish, null);
          continue;
        }
        const payload = keptLines.join('\n') + '\n';
        try {
          newProc.stdin.write(payload, 'utf8', (writeErr?: Error | null) => {
            flushQueuedCallbacks(cbsToFinish, writeErr ?? null);
          });
        } catch (writeErr: any) {
          const errObj = writeErr instanceof Error ? writeErr : new Error(String(writeErr));
          flushQueuedCallbacks(cbsToFinish, errObj);
        }
      }
      if (pendingChunkBuf.length > 0) {
        const tailStr = pendingChunkBuf.toString('utf8');
        const cbs = pendingCbs;
        pendingCbs = [];
        if (isStaleOldPidLine(tailStr)) {
          flushQueuedCallbacks(cbs, null);
        } else {
          try {
            newProc.stdin.write(pendingChunkBuf, (writeErr?: Error | null) => {
              flushQueuedCallbacks(cbs, writeErr ?? null);
            });
          } catch (writeErr: any) {
            const errObj = writeErr instanceof Error ? writeErr : new Error(String(writeErr));
            flushQueuedCallbacks(cbs, errObj);
          }
        }
      } else if (pendingCbs.length > 0) {
        const cbs = pendingCbs;
        pendingCbs = [];
        flushQueuedCallbacks(cbs, null);
      }

      return 'swapped';
    } catch (swapErr: any) {
      if (spawnedProc) {
        const orphanPid = spawnedProc.pid;
        if (spawnedIsWinShell && typeof orphanPid === 'number' && orphanPid > 0) {
          try {
            execFile('taskkill', ['/PID', String(orphanPid), '/T', '/F'], { windowsHide: true, timeout: 1000 }, () => {});
          } catch {}
        }
        try {
          spawnedProc.kill?.('SIGKILL');
        } catch {}
        spawnedProc = null;
      }
      failBufferedStdin?.(
        swapErr instanceof Error ? swapErr : new Error(String(swapErr || 'Codex hot-swap failed'))
      );
      // If `oldPid` was already killed and replacement spawn/initialize failed, unlock liveness
      // properties on `rootProc` and reset grafted refs so `openai.chatgpt` can recover cleanly
      // instead of hanging forever on a destroyed stdin with locked `exitCode: null`.
      if (killedOldProc && rootProcRef) {
        try {
          Object.defineProperty(rootProcRef, 'exitCode', { value: 1, writable: true, configurable: true });
          Object.defineProperty(rootProcRef, 'killed', { value: true, writable: true, configurable: true });
        } catch {}
        this.graftedRootProc = null;
        this.graftedCurrentChild = null;
        this.graftedParser = null;
        try {
          rootProcRef.emit?.('exit', 1, null);
        } catch {}
      }
      if (pulsePromise) {
        await pulsePromise.catch(() => {});
      }
      return 'failed';
    } finally {
      this.lastHotSwapAt = Date.now();
      this.isHotSwapping = false;
      this.pendingSyncedAccountKey = null;
      if (this.pendingHotSwapMode !== undefined) {
        const nextMode = this.pendingHotSwapMode;
        const nextOpts = this.pendingHotSwapOptions;
        this.pendingHotSwapMode = undefined;
        this.pendingHotSwapOptions = undefined;
        void this.hotSwapCodexAppServer(nextMode, nextOpts).catch(() => {});
      }
    }
  }

  /**
   * Refreshes a Codex profile's OAuth token via `POST https://auth.openai.com/oauth/token`
   * respecting OpenAI's Single-Use Refresh Token Rotation (RTR), serialized per account
   * across concurrent active/profile refresh callers.
   */
  private async refreshCodexOAuthToken(
    rawAuthJson: any,
    profileDir?: string,
    isActiveOnDisk?: boolean
  ): Promise<DecodedCodexAuth | null> {
    const refreshToken = rawAuthJson?.tokens?.refresh_token;
    if (!refreshToken || typeof refreshToken !== 'string') {
      return null;
    }

    const decodedInput = parseCodexAuthObject(rawAuthJson);
    const lockKey =
      decodedInput?.accountId ||
      decodedInput?.email?.toLowerCase() ||
      profileDir ||
      refreshToken;
    const inFlight = this.inFlightOAuthRefresh.get(lockKey);
    if (inFlight) {
      return inFlight;
    }

    const run = this.executeCodexOAuthTokenRefresh(rawAuthJson, profileDir, isActiveOnDisk);
    this.inFlightOAuthRefresh.set(lockKey, run);
    try {
      return await run;
    } finally {
      if (this.inFlightOAuthRefresh.get(lockKey) === run) {
        this.inFlightOAuthRefresh.delete(lockKey);
      }
    }
  }

  private async acquireCodexRtrProcessLock(
    lockKey: string,
    maxWaitMs = 9500
  ): Promise<{ lock: { lockPath: string; token: string } | null; timedOut: boolean }> {
    const hash = crypto.createHash('sha256').update(lockKey, 'utf8').digest('hex').slice(0, 16);
    const charlierDir = getCharlierDir();
    try {
      if (!fs.existsSync(charlierDir)) {
        fs.mkdirSync(charlierDir, { recursive: true, mode: 0o700 });
      }
    } catch {
      return { lock: null, timedOut: false };
    }
    const lockPath = path.join(charlierDir, `codex-rtr-${hash}.lock`);
    const token = `${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
    const deadline = Date.now() + maxWaitMs;
    const staleMs = 20_000;

    while (Date.now() <= deadline) {
      let fd: number | null = null;
      try {
        fd = fs.openSync(lockPath, 'wx', 0o600);
        fs.writeSync(
          fd,
          JSON.stringify({ token, pid: process.pid, acquiredAt: Date.now() }),
          0,
          'utf8'
        );
        fs.closeSync(fd);
        fd = null;
        return { lock: { lockPath, token }, timedOut: false };
      } catch (err: any) {
        if (fd !== null) {
          try { fs.closeSync(fd); } catch {}
        }
        if (err?.code !== 'EEXIST') {
          return { lock: null, timedOut: false };
        }
        try {
          const st = fs.statSync(lockPath);
          const raw = fs.readFileSync(lockPath, 'utf8').trim();
          let existing: { token?: string; pid?: number; acquiredAt?: number } | null = null;
          if (raw) {
            try { existing = JSON.parse(raw); } catch { existing = null; }
          }
          const now = Date.now();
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
              const recheckSt = fs.statSync(lockPath);
              const recheckRaw = fs.readFileSync(lockPath, 'utf8').trim();
              let sameStaleLock = recheckSt.mtimeMs === st.mtimeMs;
              if (existing?.token && recheckRaw) {
                try {
                  const recheckParsed = JSON.parse(recheckRaw);
                  sameStaleLock = recheckParsed?.token === existing.token;
                } catch {
                  sameStaleLock = false;
                }
              }
              if (sameStaleLock) {
                fs.unlinkSync(lockPath);
                continue;
              }
            } catch {}
          }
        } catch {
          // Lock vanished between EEXIST and stat: retry immediately.
          continue;
        }
        await new Promise((r) => setTimeout(r, 120));
      }
    }
    return { lock: null, timedOut: true };
  }

  private releaseCodexRtrProcessLock(
    lock: { lockPath: string; token: string } | null
  ): void {
    if (!lock) return;
    try {
      const raw = fs.readFileSync(lock.lockPath, 'utf8').trim();
      const parsed = raw ? JSON.parse(raw) : null;
      if (parsed?.token === lock.token) {
        fs.unlinkSync(lock.lockPath);
      }
    } catch {}
  }

  private async executeCodexOAuthTokenRefresh(
    rawAuthJson: any,
    profileDir?: string,
    isActiveOnDisk?: boolean
  ): Promise<DecodedCodexAuth | null> {
    const refreshToken = rawAuthJson?.tokens?.refresh_token;
    if (!refreshToken || typeof refreshToken !== 'string') {
      return null;
    }

    const targetDecoded = parseCodexAuthObject(rawAuthJson);
    const lockKey =
      targetDecoded?.accountId ||
      targetDecoded?.email?.toLowerCase() ||
      profileDir ||
      refreshToken;
    const lockResult = await this.acquireCodexRtrProcessLock(lockKey, 9500);
    const processLock = lockResult.lock;

    try {
      // Cross-process single-use RTR safety: after acquiring the cross-window lock, re-read both
      // active auth and the vault profile auth.json so if a sibling IDE window or codex app-server
      // already rotated this single-use refresh_token while we waited, we reuse the fresh token
      // instead of triggering OpenAI refresh_token_reused session revocation.
      if (isActiveOnDisk && targetDecoded) {
        try {
          const liveNow = new CodexVault().readDecodedActiveAuth();
          const sameAccount = Boolean(
            liveNow &&
              ((targetDecoded.accountId && liveNow.accountId === targetDecoded.accountId) ||
                (!targetDecoded.accountId &&
                  targetDecoded.email &&
                  liveNow.email?.toLowerCase() === targetDecoded.email.toLowerCase()))
          );
          if (
            sameAccount &&
            liveNow?.accessToken &&
            (liveNow.accessToken !== targetDecoded.accessToken ||
              (liveNow.refreshToken && liveNow.refreshToken !== refreshToken))
          ) {
            return liveNow;
          }
        } catch {}
      }
      if (profileDir && targetDecoded) {
        try {
          const vaultAuthPath = path.join(profileDir, 'auth.json');
          if (fs.existsSync(vaultAuthPath)) {
            const diskAuth = JSON.parse(fs.readFileSync(vaultAuthPath, 'utf8'));
            const diskDecoded = parseCodexAuthObject(diskAuth);
            if (
              diskDecoded?.accessToken &&
              (diskDecoded.accessToken !== targetDecoded.accessToken ||
                (diskDecoded.refreshToken && diskDecoded.refreshToken !== refreshToken))
            ) {
              return diskDecoded;
            }
          }
        } catch {}
      }
      if (lockResult.timedOut) {
        // Another window still holds the RTR lock after >9.5s and no rotated token appeared yet:
        // fail transiently rather than firing a duplicate single-use refresh_token POST.
        throw new Error('Codex OAuth refresh busy in sibling window');
      }

      const postBody = JSON.stringify({
        client_id: CODEX_OAUTH_CLIENT_ID,
        grant_type: 'refresh_token',
        refresh_token: refreshToken
      });

      const responseJson = await new Promise<any>((resolve, reject) => {
        const url = new URL(CODEX_OAUTH_TOKEN_URL);
        const req = https.request(
          {
            hostname: url.hostname,
            port: 443,
            path: url.pathname,
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(postBody),
              Accept: 'application/json'
            },
            timeout: 8000
          },
          res => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) =>
              chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
            );
            res.on('end', () => {
              const data = Buffer.concat(chunks).toString('utf8');
              if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
                try {
                  resolve(JSON.parse(data));
                } catch (e) {
                  reject(e);
                }
              } else {
                const parsedErr = parseCodexErrorBody(data);
                const err: any = new Error(
                  parsedErr.message || `OAuth token refresh returned HTTP ${res.statusCode}`
                );
                err.statusCode = res.statusCode;
                err.code = parsedErr.code;
                err.detailMessage = parsedErr.message;
                err.isTerminalAuth =
                  res.statusCode === 401 ||
                  isTerminalCodexError(res.statusCode, parsedErr.code, parsedErr.message);
                reject(err);
              }
            });
          }
        );
        req.on('error', reject);
        req.on('timeout', () => {
          req.destroy();
          reject(new Error('OAuth token refresh timed out'));
        });
        req.write(postBody);
        req.end();
      });

      if (!responseJson || !responseJson.access_token) {
        return null;
      }

      const updatedAuth = {
        ...rawAuthJson,
        tokens: {
          ...(rawAuthJson.tokens || {}),
          access_token: responseJson.access_token,
          refresh_token: responseJson.refresh_token || refreshToken,
          id_token: responseJson.id_token || rawAuthJson.tokens?.id_token
        },
        last_refresh: new Date().toISOString()
      };

      const writeAtomic = (filePath: string, content: string) => {
        const dir = path.dirname(filePath);
        if (!fs.existsSync(dir)) {
          fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        }
        const unique = `${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
        const tmp = `${filePath}.${unique}.tmp`;
        fs.writeFileSync(tmp, content, { mode: 0o600 });
        const retryable = new Set(['EBUSY', 'EPERM', 'EACCES']);
        const retryDelays = [10, 25, 50];
        try {
          let renamed = false;
          for (let attempt = 0; attempt < 4; attempt++) {
            try {
              fs.renameSync(tmp, filePath);
              renamed = true;
              break;
            } catch (err: any) {
              if (!retryable.has(err?.code) || attempt === 3) {
                if (!retryable.has(err?.code)) throw err;
                break;
              }
              if (attempt < retryDelays.length) {
                sleepSyncBackoffCodex(retryDelays[attempt]);
              }
            }
          }
          if (!renamed) {
            try {
              if (fs.lstatSync(filePath).isSymbolicLink()) fs.unlinkSync(filePath);
            } catch {}
            fs.copyFileSync(tmp, filePath);
          }
          try {
            fs.chmodSync(filePath, 0o600);
          } catch {}
        } finally {
          try {
            if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
          } catch {}
        }
      };

      const serialized = JSON.stringify(updatedAuth, null, 2);
      if (profileDir) {
        writeAtomic(path.join(profileDir, 'auth.json'), serialized);
      }
      if (isActiveOnDisk) {
        let stillActive = false;
        try {
          const liveNow = new CodexVault().readDecodedActiveAuth();
          if (liveNow && targetDecoded) {
            stillActive = Boolean(
              (targetDecoded.accountId && liveNow.accountId === targetDecoded.accountId) ||
                (!targetDecoded.accountId &&
                  targetDecoded.email &&
                  liveNow.email?.toLowerCase() === targetDecoded.email.toLowerCase())
            );
          }
        } catch {}
        if (stillActive) {
          writeAtomic(getActiveCodexAuthPath(), serialized);
          // Cross-OS parity: when `cli_auth_credentials_store = "keyring"` (or `"auto"` with an
          // existing keyring entry), mirror the rotated single-use RTR token as compact single-line
          // JSON into the OS keyring so macOS `/usr/bin/security` never hex-encodes newlines and
          // Windows CredWriteW stays well under 2560 bytes.
          try {
            const vaultForKr = new CodexVault();
            const kr = vaultForKr.resolveCodexKeyringAccounts();
            if (kr.primaryAccount && (kr.storeMode === 'keyring' || kr.storeMode === 'auto')) {
              const km = new KeyringManager();
              const shouldWriteKeyring =
                kr.storeMode === 'keyring' || km.readGenericEntry('Codex Auth', kr.primaryAccount) !== null;
              if (shouldWriteKeyring) {
                const compactSerialized = JSON.stringify(updatedAuth);
                await km
                  .writeGenericEntryAsync('Codex Auth', kr.primaryAccount, compactSerialized)
                  .catch(() => {});
              }
            }
          } catch {}
        }
      }

      return parseCodexAuthObject(updatedAuth);
    } finally {
      this.releaseCodexRtrProcessLock(processLock);
    }
  }

  /**
   * Calls `GET https://chatgpt.com/backend-api/wham/usage` directly over HTTPS in ~120ms.
   * Zero child processes spawned, zero model quota consumed.
   */
  private async fetchWhamUsage(accessToken: string, accountId?: string | null): Promise<any> {
    return new Promise((resolve, reject) => {
      const url = new URL(CODEX_WHAM_USAGE_URL);
      const headers: Record<string, string> = {
        Authorization: `Bearer ${accessToken}`,
        'OAI-App-Brand': 'codex',
        originator: 'codex_vscode',
        'x-openai-codex-pricing-chooser': '1',
        'User-Agent': 'codex_vscode/26.1215.61830',
        Accept: 'application/json'
      };
      if (accountId) {
        headers['ChatGPT-Account-Id'] = accountId;
      }

      const req = https.request(
        {
          hostname: url.hostname,
          port: 443,
          path: url.pathname,
          method: 'GET',
          headers,
          timeout: 8000
        },
        res => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) =>
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
          );
          res.on('end', () => {
            const body = Buffer.concat(chunks).toString('utf8');
            if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
              try {
                resolve(JSON.parse(body));
              } catch (e) {
                reject(e);
              }
            } else {
              if (res.statusCode === 429) {
                const retryAfterRaw = res.headers['retry-after'];
                let backoffMs = 30_000;
                if (typeof retryAfterRaw === 'string' && retryAfterRaw.trim()) {
                  const secs = Number(retryAfterRaw.trim());
                  if (Number.isFinite(secs) && secs > 0) {
                    backoffMs = Math.min(120_000, Math.max(5_000, secs * 1000));
                  } else {
                    const untilMs = Date.parse(retryAfterRaw.trim());
                    if (Number.isFinite(untilMs) && untilMs > Date.now()) {
                      backoffMs = Math.min(120_000, Math.max(5_000, untilMs - Date.now()));
                    }
                  }
                }
                this.whamBackoffUntil = Math.max(this.whamBackoffUntil, Date.now() + backoffMs);
              }
              const parsedErr = parseCodexErrorBody(body);
              const err: any = new Error(
                parsedErr.message || `wham/usage HTTP ${res.statusCode}`
              );
              err.statusCode = res.statusCode;
              err.code = parsedErr.code;
              err.detailMessage = parsedErr.message;
              err.isTerminalAuth = isTerminalCodexError(
                res.statusCode,
                parsedErr.code,
                parsedErr.message
              );
              reject(err);
            }
          });
        }
      );

      req.on('error', reject);
      req.on('timeout', () => {
        req.destroy();
        reject(new Error('wham/usage timed out'));
      });
      req.end();
    });
  }

  /**
   * Parses OpenAI's `/backend-api/wham/usage` payload into both a rich `QuotaSummary`
   * and a persisted `CachedQuotaMetric` (converting `used_percent` -> `100 - used_percent` remaining).
   */
  public parseWhamUsagePayload(
    payload: any,
    fallbackDecoded: DecodedCodexAuth
  ): { summary: QuotaSummary; metric: CachedQuotaMetric } {
    const payloadPlan = payload?.plan_type
      ? normalizeCodexPlanTier(payload.plan_type, fallbackDecoded.authMode)
      : 'UNKNOWN';
    const planTier =
      payloadPlan !== 'UNKNOWN'
        ? payloadPlan
        : normalizeCodexPlanTier(fallbackDecoded.planTier, fallbackDecoded.authMode);
    const tierLabel = formatCodexTierLabel(planTier);

    const primary = payload?.rate_limit?.primary_window;
    const secondary = payload?.rate_limit?.secondary_window;

    const primaryRemPct = remainingFromUsedPercent(primary?.used_percent);
    const secondaryRemPct = remainingFromUsedPercent(secondary?.used_percent);

    const primaryResetAtMs =
      typeof primary?.reset_at === 'number' ? primary.reset_at * 1000 : undefined;
    const secondaryResetAtMs =
      typeof secondary?.reset_at === 'number' ? secondary.reset_at * 1000 : undefined;

    const primaryResetStr =
      primaryRemPct !== null && primaryRemPct < 100
        ? formatSecondsCountdown(
            primary?.reset_after_seconds ??
              (primaryResetAtMs ? (primaryResetAtMs - Date.now()) / 1000 : undefined)
          )
        : '';

    const secondaryResetStr =
      secondaryRemPct !== null && secondaryRemPct < 100
        ? formatSecondsCountdown(
            secondary?.reset_after_seconds ??
              (secondaryResetAtMs ? (secondaryResetAtMs - Date.now()) / 1000 : undefined)
          )
        : '';

    const hasSecondary = Boolean(
      secondary &&
        typeof secondary === 'object' &&
        (secondaryRemPct !== null ||
          typeof secondary.limit_window_seconds === 'number' ||
          typeof secondary.reset_at === 'number')
    );
    const primaryResetAfterSec =
      typeof primary?.reset_after_seconds === 'number'
        ? primary.reset_after_seconds
        : primaryResetAtMs !== undefined
          ? (primaryResetAtMs - Date.now()) / 1000
          : undefined;
    const explicitPrimaryWindowMins =
      typeof primary?.limit_window_seconds === 'number' && primary.limit_window_seconds > 0
        ? Math.round(primary.limit_window_seconds / 60)
        : typeof primary?.window_minutes === 'number' && primary.window_minutes > 0
          ? Math.round(primary.window_minutes)
          : undefined;
    const inferredWeeklySingle = Boolean(
      primaryRemPct !== null &&
        !hasSecondary &&
        explicitPrimaryWindowMins === undefined &&
        ((typeof primaryResetAfterSec === 'number' && primaryResetAfterSec > 6 * 3600) ||
          (planTier === 'FREE' && primaryRemPct === 100 && primaryResetAfterSec === undefined))
    );
    const primaryWindowMins =
      explicitPrimaryWindowMins ??
      (inferredWeeklySingle
        ? 10080
        : planTier === 'FREE' && !hasSecondary
          ? undefined
          : 300);
    const secondaryWindowMins =
      typeof secondary?.limit_window_seconds === 'number' && secondary.limit_window_seconds > 0
        ? Math.round(secondary.limit_window_seconds / 60)
        : typeof secondary?.window_minutes === 'number' && secondary.window_minutes > 0
          ? Math.round(secondary.window_minutes)
          : 10080;

    // Single-window no-5h-cap plans (e.g. Free/Go/custom 7-day-only or 24h-only accounts):
    // when secondary_window is absent (or empty `{}`) and primary_window spans >= 24h
    // (or reset horizon exceeds 6h without explicit limit_window_seconds), store it in codex7d
    // so UI, Status Bar, Hover, Relay, and Recommendation treat it honestly without faking a 5h cap.
    const isSingleWeeklyPrimary = Boolean(
      primaryRemPct !== null &&
        secondaryRemPct === null &&
        !hasSecondary &&
        (inferredWeeklySingle ||
          (typeof primaryWindowMins === 'number' && primaryWindowMins >= 1440))
    );

    const eff5hPct = isSingleWeeklyPrimary ? null : primaryRemPct;
    const eff5hResetStr = isSingleWeeklyPrimary ? '' : primaryResetStr;
    const eff5hResetAtMs = isSingleWeeklyPrimary ? undefined : primaryResetAtMs;
    const eff5hWindowMins = isSingleWeeklyPrimary
      ? undefined
      : primaryRemPct !== null
        ? primaryWindowMins
        : undefined;

    const eff7dPct = isSingleWeeklyPrimary ? primaryRemPct : secondaryRemPct;
    const eff7dResetStr = isSingleWeeklyPrimary ? primaryResetStr : secondaryResetStr;
    const eff7dResetAtMs = isSingleWeeklyPrimary ? primaryResetAtMs : secondaryResetAtMs;
    const eff7dWindowMins = isSingleWeeklyPrimary
      ? primaryWindowMins
      : secondaryRemPct !== null
        ? secondaryWindowMins
        : undefined;

    // Check optional code review rate limit
    let codeReviewPct: number | null = null;
    let codeReviewResetStr = '';
    let codeReviewResetAtMs: number | undefined;
    let codeReviewResetIso: string | undefined;

    const crLimit =
      payload?.code_review_rate_limit?.primary_window ||
      (Array.isArray(payload?.additional_rate_limits)
        ? payload.additional_rate_limits.find((r: any) =>
            String(r?.limit_name || '').includes('code_review')
          )?.rate_limit?.primary_window
        : null);

    if (crLimit) {
      codeReviewPct = remainingFromUsedPercent(crLimit.used_percent);
    }
    if (codeReviewPct !== null) {
      codeReviewResetAtMs =
        typeof crLimit.reset_at === 'number' ? crLimit.reset_at * 1000 : undefined;
      if (codeReviewResetAtMs) {
        codeReviewResetIso = new Date(codeReviewResetAtMs).toISOString();
      }
      if (codeReviewPct < 100) {
        codeReviewResetStr = formatSecondsCountdown(
          crLimit.reset_after_seconds ??
            (codeReviewResetAtMs ? (codeReviewResetAtMs - Date.now()) / 1000 : undefined)
        );
      }
    }

    const resetCredits =
      typeof payload?.rate_limit_reset_credits?.available_count === 'number'
        ? payload.rate_limit_reset_credits.available_count
        : undefined;

    const creditsBalance = payload?.credits?.has_credits
      ? formatCodexCreditsBalance(payload.credits.balance)
      : undefined;

    const groups: QuotaGroup[] = [
      {
        displayName: isSingleWeeklyPrimary
          ? 'OpenAI Codex (Weekly Pool)'
          : 'OpenAI Codex (5h & Weekly Pools)',
        description: isSingleWeeklyPrimary
          ? 'Rolling weekly allowance window'
          : 'Primary 5-hour fast window and 7-day rolling weekly allowance',
        buckets: [
          {
            bucketId: 'codex_5h',
            displayName: '5-Hour Fast Pool',
            description: 'Rolling 5-hour active coding allowance',
            window: '5h',
            remainingFraction: (eff5hPct ?? 0) / 100,
            disabled: eff5hPct === null,
            resetTime: eff5hResetAtMs ? new Date(eff5hResetAtMs).toISOString() : undefined
          },
          {
            bucketId: 'codex_7d',
            displayName: '7-Day Weekly Pool',
            description: 'Rolling 7-day weekly reserve',
            window: 'weekly',
            remainingFraction: (eff7dPct ?? 0) / 100,
            disabled: eff7dPct === null,
            resetTime: eff7dResetAtMs ? new Date(eff7dResetAtMs).toISOString() : undefined
          }
        ]
      }
    ];

    if (codeReviewPct !== null) {
      groups.push({
        displayName: 'Codex Code Review',
        description: 'Dedicated automated PR & repository review allowance',
        buckets: [
          {
            bucketId: 'codex_code_review',
            displayName: 'Code Review Pool',
            description: 'Daily/Rolling code review allowance',
            window: 'daily',
            remainingFraction: codeReviewPct / 100,
            resetTime: codeReviewResetIso
          }
        ]
      });
    }

    const now = Date.now();
    const metric: CachedQuotaMetric = {
      plan: planTier,
      gemini: eff5hPct === null ? '--' : `${eff5hPct}%`,
      claudeGpt: eff7dPct === null ? '--' : `${eff7dPct}%`,
      argon: codeReviewPct !== null ? `${codeReviewPct}%` : '--',
      codex5h: eff5hPct === null ? '--' : `${eff5hPct}%`,
      codex5hReset: eff5hResetStr || undefined,
      codex5hResetAtMs: eff5hResetAtMs,
      codex5hWindowMins: eff5hWindowMins,
      codex7d: eff7dPct === null ? '--' : `${eff7dPct}%`,
      codex7dReset: eff7dResetStr || undefined,
      codex7dResetAtMs: eff7dResetAtMs,
      codex7dWindowMins: eff7dWindowMins,
      codexCodeReview: codeReviewPct !== null ? `${codeReviewPct}%` : undefined,
      codexCodeReviewReset: codeReviewResetStr || undefined,
      codexCodeReviewResetAtMs: codeReviewResetAtMs,
      codexResetCredits: resetCredits,
      codexCreditsBalance: creditsBalance,
      updatedAt: now
    };

    const summary: QuotaSummary = {
      email: payload?.email || fallbackDecoded.email || undefined,
      accountId: payload?.account_id || fallbackDecoded.accountId || undefined,
      tier: tierLabel,
      planTier,
      groups,
      hasArgonGroup: codeReviewPct !== null,
      resetCredits,
      creditsBalance,
      fetchedAt: now
    };

    return { summary, metric };
  }

  public async getActiveQuotaSummary(
    codexVault: CodexVault,
    forceRefresh = false
  ): Promise<{ summary: QuotaSummary | null; metric: CachedQuotaMetric | null }> {
    const decodedInitial = codexVault.readDecodedActiveAuth();
    if (!decodedInitial || decodedInitial.authMode === 'apikey') {
      this.cachedSummary = null;
      this.cachedMetric = null;
      this.cachedMetricAccountKey = null;
      this.lastFetchTime = 0;
      return { summary: null, metric: null };
    }
    if (!forceRefresh && this.whamBackoffUntil > Date.now()) {
      const matchesBackoffIdentity =
        this.cachedSummary &&
        ((decodedInitial.accountId && this.cachedSummary.accountId === decodedInitial.accountId) ||
          (!decodedInitial.accountId &&
            decodedInitial.email &&
            this.cachedSummary.email?.toLowerCase() === decodedInitial.email.toLowerCase()));
      return matchesBackoffIdentity
        ? { summary: this.cachedSummary, metric: this.cachedMetric }
        : { summary: null, metric: null };
    }
    if (!decodedInitial.accessToken && !decodedInitial.refreshToken) {
      const accountKeyMissing = decodedInitial.accountId || decodedInitial.email?.toLowerCase() || '';
      const activeProfMissing = codexVault.findMatchingProfile({
        accountId: decodedInitial.accountId,
        email: decodedInitial.email
      });
      this.activeAuthHealth = {
        accountKey: accountKeyMissing,
        authStatus: 'expired',
        authErrorCode: 'missing_access_token',
        authErrorMessage: 'Session token missing; sign in again.',
        checkedAt: Date.now()
      };
      if (activeProfMissing) {
        codexVault.updateProfileAuthHealth(activeProfMissing.id, {
          authStatus: 'expired',
          authErrorCode: 'missing_access_token',
          authErrorMessage: 'Session token missing; sign in again.',
          authCheckedAt: Date.now()
        });
      }
      return { summary: null, metric: null };
    }

    const matchesCachedIdentity =
      this.cachedSummary &&
      ((decodedInitial.accountId && this.cachedSummary.accountId === decodedInitial.accountId) ||
        (!decodedInitial.accountId &&
          decodedInitial.email &&
          this.cachedSummary.email?.toLowerCase() === decodedInitial.email.toLowerCase()));

    if (
      !forceRefresh &&
      matchesCachedIdentity &&
      this.cachedMetric &&
      this.isCacheFresh()
    ) {
      return { summary: this.cachedSummary, metric: this.cachedMetric };
    }

    const accountKey = decodedInitial.accountId || decodedInitial.email?.toLowerCase() || '';
    if (this.inFlightActiveFetch && this.inFlightActiveFetchKey === accountKey) {
      return this.inFlightActiveFetch;
    }

    const fetchPromise = (async (): Promise<{
      summary: QuotaSummary | null;
      metric: CachedQuotaMetric | null;
    }> => {
      let decoded: DecodedCodexAuth | null = decodedInitial;

      const activeProfile = codexVault.findMatchingProfile({
        accountId: decoded.accountId,
        email: decoded.email
      });
      const profileDir = activeProfile
        ? path.join(getCodexProfilesDir(), activeProfile.id)
        : undefined;
      const isClaimed = Boolean(
        activeProfile && this.claimedProfileIdsProvider?.().has(activeProfile.id)
      );

      try {
        // Proactive 5-minute expiry check (or missing accessToken with valid refreshToken)
        // before hitting wham/usage (skip when claimed or when a live codex app-server owns rotation).
        if (
          !isClaimed &&
          !this.hasLiveCodexChild() &&
          decoded.refreshToken &&
          (!decoded.accessToken ||
            (decoded.tokenExpiryDate && decoded.tokenExpiryDate <= Date.now() + 300_000))
        ) {
          try {
            const refreshed = await this.refreshCodexOAuthToken(decoded.rawAuthJson, profileDir, true);
            if (refreshed) {
              decoded = refreshed;
              this.primeActiveAccountKey(codexVault);
            }
          } catch (refreshErr: any) {
            const failure = classifyCodexAuthFailure(null, refreshErr);
            if (failure) {
              this.activeAuthHealth = {
                accountKey,
                authStatus: failure.authStatus,
                authErrorCode: failure.code,
                authErrorMessage: failure.message,
                checkedAt: Date.now()
              };
              if (activeProfile) {
                codexVault.updateProfileAuthHealth(activeProfile.id, {
                  authStatus: failure.authStatus,
                  authErrorCode: failure.code,
                  authErrorMessage: failure.message,
                  authCheckedAt: Date.now()
                });
              }
              throw refreshErr;
            }
          }
        }

        if (!decoded.accessToken) {
          return { summary: null, metric: null };
        }

        let payload: any;
        try {
          payload = await this.fetchWhamUsage(decoded.accessToken, decoded.accountId);
        } catch (whamErr: any) {
          const canRotateOn401 =
            !isClaimed &&
            !(this.hasLiveCodexChild()) &&
            whamErr?.statusCode === 401 &&
            Boolean(decoded.refreshToken);
          if (canRotateOn401) {
            let refreshErr: any = null;
            let refreshed: DecodedCodexAuth | null = null;
            try {
              refreshed = await this.refreshCodexOAuthToken(decoded.rawAuthJson, profileDir, true);
            } catch (rErr: any) {
              refreshErr = rErr;
            }
            if (refreshed && refreshed.accessToken) {
              decoded = refreshed;
              this.primeActiveAccountKey(codexVault);
              payload = await this.fetchWhamUsage(refreshed.accessToken, refreshed.accountId);
            } else {
              const wrapped: any = new Error(whamErr.message || 'wham/usage HTTP 401');
              wrapped.whamErr = whamErr;
              wrapped.refreshErr = refreshErr;
              throw wrapped;
            }
          } else {
            const wrapped: any = new Error(whamErr?.message || 'wham/usage failed');
            wrapped.whamErr = whamErr;
            throw wrapped;
          }
        }

        const { summary, metric } = this.parseWhamUsagePayload(payload, decoded);
        const liveSyncedNewToken = activeProfile
          ? codexVault.syncActiveCredentialsToProfile(
              activeProfile.id,
              decoded.rawAuthJson,
              decoded
            )
          : false;
        // Guard against an unexpired JWT still passing wham/usage while a single-use refresh_token
        // was already confirmed revoked/reused (only heal once tokens actually rotate).
        const refreshTokenConfirmedDead = Boolean(
          activeProfile &&
            activeProfile.authStatus === 'revoked' &&
            !liveSyncedNewToken &&
            /invalid_grant|refresh_token_reused|token_revoked|token_invalidated|account_deactivated|workspace_deactivated|deactivated_workspace|account_suspended|http_401|http_403/i.test(
              activeProfile.authErrorCode || ''
            )
        );
        this.cachedSummary = summary;
        this.cachedMetric = metric;
        this.cachedMetricAccountKey = accountKey || '__unidentified__';
        this.lastFetchTime = Date.now();
        if (!refreshTokenConfirmedDead) {
          this.activeAuthHealth = {
            accountKey,
            authStatus: 'ok',
            checkedAt: Date.now()
          };
        }

        if (activeProfile) {
          codexVault.updateProfileCachedQuota(activeProfile.id, metric);
          if (!refreshTokenConfirmedDead) {
            codexVault.updateProfileAuthHealth(activeProfile.id, {
              authStatus: 'ok',
              authCheckedAt: Date.now()
            });
          }
        }

        return { summary, metric };
      } catch (err: any) {
        const skipPlain401 = isClaimed || (this.hasLiveCodexChild() && Boolean(decoded?.refreshToken));
        const failure = classifyCodexAuthFailure(err?.whamErr || err, err?.refreshErr, skipPlain401);
        if (failure) {
          this.activeAuthHealth = {
            accountKey,
            authStatus: failure.authStatus,
            authErrorCode: failure.code,
            authErrorMessage: failure.message,
            checkedAt: Date.now()
          };
          if (activeProfile) {
            codexVault.updateProfileAuthHealth(activeProfile.id, {
              authStatus: failure.authStatus,
              authErrorCode: failure.code,
              authErrorMessage: failure.message,
              authCheckedAt: Date.now()
            });
          }
        }
        return {
          summary: matchesCachedIdentity ? this.cachedSummary : null,
          metric: matchesCachedIdentity ? this.cachedMetric : null
        };
      }
    })();

    this.inFlightActiveFetch = fetchPromise;
    this.inFlightActiveFetchKey = accountKey;
    try {
      return await fetchPromise;
    } finally {
      if (this.inFlightActiveFetch === fetchPromise) {
        this.inFlightActiveFetch = null;
        this.inFlightActiveFetchKey = null;
      }
    }
  }

  /**
   * Refreshes an inactive (or active) Codex profile directly over HTTPS without spawning `codex.exe`.
   */
  public async refreshProfileQuota(
    profileId: string,
    codexVault: CodexVault,
    allowActiveCacheUpdate = true,
    force = true
  ): Promise<CachedQuotaMetric | null> {
    const existing = this.inFlightProfileRefresh.get(profileId);
    if (existing) {
      return existing;
    }
    const runPromise = (async (): Promise<CachedQuotaMetric | null> => {
      const profileDir = path.join(getCodexProfilesDir(), profileId);
      const authPath = path.join(profileDir, 'auth.json');
      if (!fs.existsSync(authPath)) return null;

      let isActiveOnDisk = false;
      let accountKey = '';

      const isClaimed = Boolean(this.claimedProfileIdsProvider?.().has(profileId));

      try {
        if (!isClaimed) {
          try {
            syncCodexCliHomeToVault(profileId);
          } catch {}
        }
        const existingMeta = (() => {
          try {
            const mp = path.join(profileDir, 'metadata.json');
            return fs.existsSync(mp) ? (JSON.parse(fs.readFileSync(mp, 'utf8')) as ProfileMetadata) : null;
          } catch {
            return null;
          }
        })();
        if (!force) {
          const nowMs = Date.now();
          if (this.whamBackoffUntil > nowMs) {
            return existingMeta?.cachedQuota || null;
          }
          const isBrokenMeta =
            existingMeta?.authStatus === 'revoked' || existingMeta?.authStatus === 'expired';
          const lastRefreshMs = Math.max(
            this.lastProfileRefreshAt.get(profileId) || 0,
            existingMeta?.cachedQuota?.updatedAt || 0
          );
          if (!isBrokenMeta && existingMeta?.cachedQuota && nowMs - lastRefreshMs < 45_000) {
            return existingMeta.cachedQuota;
          }
        }
        const activeDecoded = codexVault.readDecodedActiveAuth();
        let rawAuth = JSON.parse(fs.readFileSync(authPath, 'utf8'));
        const vaultRtBefore =
          typeof rawAuth?.tokens?.refresh_token === 'string'
            ? rawAuth.tokens.refresh_token.trim()
            : '';
        let decoded = parseCodexAuthObject(rawAuth);
        if (isClaimed) {
          // Read isolated CLI home auth.json strictly read-only so live CLI-rotated access tokens
          // power wham/usage queries without writing or colliding with single-use RTR.
          const cliRo = readCodexCliHomeAuthReadOnly(profileId);
          if (cliRo?.rawAuthJson) {
            const cliDecoded = parseCodexAuthObject(cliRo.rawAuthJson);
            // Compare comparable mint/refresh timestamps (last_refresh / JWT iat / file mtime),
            // NEVER future tokenExpiryDate (`exp`), so newer CLI tokens are never skipped.
            let vaultFreshness = 0;
            if (typeof rawAuth?.last_refresh === 'string') {
              const p = Date.parse(rawAuth.last_refresh);
              if (Number.isFinite(p)) vaultFreshness = p;
            } else if (typeof rawAuth?.last_refresh === 'number' && Number.isFinite(rawAuth.last_refresh)) {
              vaultFreshness = rawAuth.last_refresh > 1e12 ? rawAuth.last_refresh : rawAuth.last_refresh * 1000;
            }
            if (!vaultFreshness && decoded?.accessToken) {
              const jwtPayload = decodeJwtPayload(decoded.accessToken);
              if (typeof jwtPayload?.iat === 'number') {
                vaultFreshness = jwtPayload.iat * 1000;
              }
            }
            if (!vaultFreshness) {
              try {
                vaultFreshness = fs.statSync(authPath).mtimeMs;
              } catch {}
            }
            if (cliDecoded?.accessToken && (!decoded || cliRo.freshnessMs >= vaultFreshness)) {
              rawAuth = cliRo.rawAuthJson;
              decoded = cliDecoded;
            }
          }
        }
        if (!decoded) {
          return null;
        }
        if (decoded.authMode === 'apikey') {
          if (existingMeta?.authMode !== 'apikey') {
            codexVault.syncProfileAuthMode?.(profileId, decoded);
          }
          return null;
        }
        if (existingMeta?.authMode === 'apikey') {
          codexVault.syncProfileAuthMode?.(profileId, decoded);
        }
        if (!decoded.accessToken && !decoded.refreshToken) {
          codexVault.updateProfileAuthHealth(profileId, {
            authStatus: 'expired',
            authErrorCode: 'missing_access_token',
            authErrorMessage: 'Session token missing; sign in again.',
            authCheckedAt: Date.now()
          });
          return null;
        }

        accountKey = decoded.accountId || decoded.email?.toLowerCase() || '';
        isActiveOnDisk = Boolean(
          activeDecoded &&
            ((decoded.accountId && activeDecoded.accountId === decoded.accountId) ||
              (!decoded.accountId &&
                decoded.email &&
                activeDecoded.email?.toLowerCase() === decoded.email.toLowerCase()))
        );

        if (isActiveOnDisk && activeDecoded) {
          rawAuth = activeDecoded.rawAuthJson;
          decoded = activeDecoded;
        }

        if (
          !isClaimed &&
          !(isActiveOnDisk && this.hasLiveCodexChild()) &&
          decoded.refreshToken &&
          (!decoded.accessToken ||
            (decoded.tokenExpiryDate && decoded.tokenExpiryDate <= Date.now() + 300_000))
        ) {
          try {
            const refreshed = await this.refreshCodexOAuthToken(rawAuth, profileDir, isActiveOnDisk);
            if (refreshed) {
              decoded = refreshed;
              rawAuth = refreshed.rawAuthJson;
              if (isActiveOnDisk) {
                this.primeActiveAccountKey(codexVault);
              }
            }
          } catch (refreshErr: any) {
            const failure = classifyCodexAuthFailure(null, refreshErr);
            if (failure) {
              codexVault.updateProfileAuthHealth(profileId, {
                authStatus: failure.authStatus,
                authErrorCode: failure.code,
                authErrorMessage: failure.message,
                authCheckedAt: Date.now()
              });
              if (isActiveOnDisk) {
                this.activeAuthHealth = {
                  accountKey,
                  authStatus: failure.authStatus,
                  authErrorCode: failure.code,
                  authErrorMessage: failure.message,
                  checkedAt: Date.now()
                };
              }
              return null;
            }
          }
        }

        if (!decoded.accessToken) {
          if (decoded.isExpired) {
            codexVault.updateProfileAuthHealth(profileId, {
              authStatus: 'expired',
              authErrorCode: 'missing_refresh_token',
              authErrorMessage: 'Access token expired and no refresh token is stored.',
              authCheckedAt: Date.now()
            });
          }
          return null;
        }

        let payload: any;
        try {
          payload = await this.fetchWhamUsage(decoded.accessToken, decoded.accountId);
        } catch (whamErr: any) {
          const canRotateOn401 =
            !isClaimed &&
            !(isActiveOnDisk && this.hasLiveCodexChild()) &&
            whamErr?.statusCode === 401 &&
            Boolean(decoded.refreshToken);
          if (canRotateOn401) {
            let refreshErr: any = null;
            let refreshed: DecodedCodexAuth | null = null;
            try {
              refreshed = await this.refreshCodexOAuthToken(rawAuth, profileDir, isActiveOnDisk);
            } catch (rErr: any) {
              refreshErr = rErr;
            }
            if (refreshed && refreshed.accessToken) {
              decoded = refreshed;
              rawAuth = refreshed.rawAuthJson;
              if (isActiveOnDisk) {
                this.primeActiveAccountKey(codexVault);
              }
              payload = await this.fetchWhamUsage(refreshed.accessToken, refreshed.accountId);
            } else {
              const wrapped: any = new Error(whamErr?.message || 'wham/usage HTTP 401');
              wrapped.whamErr = whamErr;
              wrapped.refreshErr = refreshErr;
              throw wrapped;
            }
          } else {
            const wrapped: any = new Error(whamErr?.message || 'wham/usage failed');
            wrapped.whamErr = whamErr;
            throw wrapped;
          }
        }

        const { summary, metric } = this.parseWhamUsagePayload(payload, decoded);
        const latestActiveDecoded = codexVault.readDecodedActiveAuth();
        const stillActiveOnDisk = Boolean(
          isActiveOnDisk &&
            latestActiveDecoded &&
            ((decoded.accountId && latestActiveDecoded.accountId === decoded.accountId) ||
              (!decoded.accountId &&
                decoded.email &&
                latestActiveDecoded.email?.toLowerCase() === decoded.email.toLowerCase()))
        );
        if (stillActiveOnDisk) {
          codexVault.syncActiveCredentialsToProfile(profileId, decoded.rawAuthJson, decoded);
        }
        const currentRt =
          typeof decoded.refreshToken === 'string' ? decoded.refreshToken.trim() : '';
        const refreshTokenChanged = Boolean(currentRt && currentRt !== vaultRtBefore);
        const refreshTokenConfirmedDead = Boolean(
          existingMeta &&
            existingMeta.authStatus === 'revoked' &&
            !refreshTokenChanged
        );
        codexVault.updateProfileCachedQuota(profileId, metric);
        this.lastProfileRefreshAt.set(profileId, Date.now());
        if (!refreshTokenConfirmedDead) {
          codexVault.updateProfileAuthHealth(profileId, {
            authStatus: 'ok',
            authCheckedAt: Date.now()
          });
        }
        if (stillActiveOnDisk && allowActiveCacheUpdate) {
          this.cachedSummary = summary;
          this.cachedMetric = metric;
          this.cachedMetricAccountKey = accountKey || '__unidentified__';
          this.lastFetchTime = Date.now();
          if (!refreshTokenConfirmedDead) {
            this.activeAuthHealth = {
              accountKey,
              authStatus: 'ok',
              checkedAt: Date.now()
            };
          }
        }
        return metric;
      } catch (err: any) {
        this.lastProfileRefreshAt.set(profileId, Date.now() - 25_000);
        const skipPlain401 = isClaimed || (isActiveOnDisk && this.hasLiveCodexChild());
        const failure = classifyCodexAuthFailure(err?.whamErr || err, err?.refreshErr, skipPlain401);
        if (failure) {
          codexVault.updateProfileAuthHealth(profileId, {
            authStatus: failure.authStatus,
            authErrorCode: failure.code,
            authErrorMessage: failure.message,
            authCheckedAt: Date.now()
          });
          if (isActiveOnDisk && allowActiveCacheUpdate) {
            this.activeAuthHealth = {
              accountKey,
              authStatus: failure.authStatus,
              authErrorCode: failure.code,
              authErrorMessage: failure.message,
              checkedAt: Date.now()
            };
          }
        }
        return null;
      }
    })();

    this.inFlightProfileRefresh.set(profileId, runPromise);
    try {
      return await runPromise;
    } finally {
      if (this.inFlightProfileRefresh.get(profileId) === runPromise) {
        this.inFlightProfileRefresh.delete(profileId);
      }
    }
  }

  private profileAuthFileMayBeChatGpt(profile: ProfileMetadata): boolean {
    if (profile.authMode !== 'apikey') return true;
    try {
      const authPath = path.join(getCodexProfilesDir(), profile.id, 'auth.json');
      if (!fs.existsSync(authPath)) return false;
      const raw = JSON.parse(fs.readFileSync(authPath, 'utf8'));
      const decoded = parseCodexAuthObject(raw);
      return Boolean(decoded && decoded.authMode !== 'apikey');
    } catch {
      return false;
    }
  }

  public async probeAllAuthHealth(codexVault: CodexVault): Promise<boolean> {
    const now = Date.now();
    const profiles = codexVault.listProfiles();
    const activeLive = codexVault.getLiveSessionInfo(true);
    const activeMatched = codexVault.findMatchingProfile(activeLive);
    const tasks: Array<Promise<unknown>> = profiles
      .filter((p) => {
        if (!this.profileAuthFileMayBeChatGpt(p)) return false;
        const recentCheck = Math.max(p.authCheckedAt || 0, p.cachedQuota?.updatedAt || 0);
        return now - recentCheck >= 30_000;
      })
      .map((p) => this.refreshProfileQuota(p.id, codexVault, true, false));
    if (
      !activeMatched &&
      (activeLive.email || activeLive.accountId) &&
      activeLive.authMode !== 'apikey' &&
      (!this.activeAuthHealth || now - this.activeAuthHealth.checkedAt >= 30_000)
    ) {
      tasks.push(this.getActiveQuotaSummary(codexVault, true));
    }
    await Promise.allSettled(tasks);
    const updatedProfiles = codexVault.listProfiles();
    const activeHealth = this.getActiveAuthHealth(activeLive);
    return Boolean(
      updatedProfiles.some((p) => p.authStatus === 'revoked' || p.authStatus === 'expired') ||
        activeHealth?.authStatus === 'revoked' ||
        activeHealth?.authStatus === 'expired'
    );
  }

  public async refreshProfileIds(
    profileIds: ReadonlySet<string>,
    codexVault: CodexVault,
    force = false
  ): Promise<number> {
    if (!profileIds.size) return 0;
    const profiles = codexVault
      .listProfiles()
      .filter((p) => profileIds.has(p.id) && this.profileAuthFileMayBeChatGpt(p));
    if (profiles.length === 0) return 0;
    const results = await Promise.allSettled(
      profiles.map((p) => this.refreshProfileQuota(p.id, codexVault, true, force))
    );
    return results.filter((r) => r.status === 'fulfilled' && r.value).length;
  }

  public async refreshAllProfiles(codexVault: CodexVault, force = true): Promise<number> {
    const profiles = codexVault.listProfiles();
    const activeLive = codexVault.getLiveSessionInfo();
    const activeMatched = codexVault.findMatchingProfile(activeLive);
    const tasks: Array<Promise<CachedQuotaMetric | null>> = profiles
      .filter((p) => this.profileAuthFileMayBeChatGpt(p))
      .map((p) => this.refreshProfileQuota(p.id, codexVault, true, force));
    if (!activeMatched && (activeLive.email || activeLive.accountId) && activeLive.authMode !== 'apikey') {
      tasks.push(
        this.getActiveQuotaSummary(codexVault, force).then(res => res.metric)
      );
    }
    const results = await Promise.all(tasks);
    return results.filter(Boolean).length;
  }

  /**
   * Builds the bespoke Markdown hover tooltip for the OpenAI Codex deck,
   * including the Hero Instrument Card, Multi-Account Rotation Matrix, and the
   * extreme-right Footer Switcheroo (`◀ Antigravity | Codex ▶`).
   */
  public buildCodexHoverTooltip(
    profiles: ProfileMetadata[],
    activeProfileId: string | null,
    liveMetric: CachedQuotaMetric | null,
    liveSession?: LiveSessionInfo,
    claimedProfileIds?: ReadonlySet<string> | readonly string[],
    failoverRail?: FailoverRailConfig,
    failoverThresholdPct: number = FAILOVER_DEFAULT_THRESHOLD_PCT
  ): vscode.MarkdownString {
    const md = new vscode.MarkdownString('', true);
    md.isTrusted = {
      enabledCommands: [
        'charlier.switchProfileDirect', 'charlier.switchProfile',
        'charlier.refreshQuota', 'charlier.addAccount', 'charlier.saveProfile',
        'charlier.openCockpit', 'charlier.switchProvider'
      ]
    };
    md.supportThemeIcons = true;
    md.supportHtml = true;
    const claimedSet =
      claimedProfileIds instanceof Set
        ? claimedProfileIds
        : new Set(claimedProfileIds || []);

    const nbsp = (text: string): string => text.replace(/ /g, '&nbsp;');
    const escapeLabel = (text: string): string =>
      text.replace(/([\\[\]|<>`*_])/g, '\\$1').replace(/ /g, '&nbsp;');
    const padCell = (content: string): string => `&nbsp;${content}&nbsp;`;

    const themeKind = (vscode.window as any)?.activeColorTheme?.kind;
    const isLight = themeKind === 1 || themeKind === 4;
    const pal = getHoverPalette(isLight);
    const headerIcon = getHoverProviderIconHtml('codex', isLight);

    const activeProfile =
      (activeProfileId ? profiles.find(p => p.id === activeProfileId) : null) ||
      (liveSession?.accountId
        ? profiles.find(p => p.accountId === liveSession.accountId)
        : null) ||
      (liveSession?.email
        ? profiles.find(
            p =>
              p.email.toLowerCase() === liveSession.email!.toLowerCase() &&
              (!liveSession.accountId || !p.accountId || p.accountId === liveSession.accountId)
          )
        : null) ||
      null;
    const resolvedActiveId = activeProfile?.id || activeProfileId;
    const isUnsavedActive = Boolean(!activeProfile && (liveSession?.email || liveSession?.accountId));
    const activeAuthStatus = resolveEffectiveAuthStatus(
      activeProfile?.authStatus,
      liveSession?.authStatus,
      this.getActiveAuthHealth(liveSession)?.authStatus
    );
    const needsReauth =
      activeAuthStatus === 'revoked' || activeAuthStatus === 'expired';
    const rawLiveMetric = liveMetric || activeProfile?.cachedQuota || undefined;
    const liveDisplayMetric = codexMetricForDisplay(
      needsReauth ? rawLiveMetric : healExpiredCodexMetric(rawLiveMetric),
      activeProfile?.authMode || liveSession?.authMode
    );

    if (activeProfile || isUnsavedActive) {
      const m = liveDisplayMetric;
      const isApiKeyHero =
        activeProfile?.authMode === 'apikey' ||
        liveSession?.authMode === 'apikey' ||
        m?.plan === 'API_KEY';
      const planTier = (
        pickKnownPlan(
          activeProfile?.planOverride,
          m?.plan,
          activeProfile?.cachedQuota?.plan,
          liveSession?.planTier
        ) || (isApiKeyHero ? 'API_KEY' : 'UNKNOWN')
      ).toUpperCase();

      const fallbackIdentity = liveSession?.email || liveSession?.accountId || 'active';
      const displayName = activeProfile
        ? activeProfile.name
        : isApiKeyHero
          ? 'OpenAI API Key'
          : fallbackIdentity.includes('@')
            ? fallbackIdentity.split('@')[0]
            : fallbackIdentity;
      const safeDisplayName = escapeLabel(displayName);
      const displayEmail = activeProfile
        ? activeProfile.email
        : liveSession?.email || liveSession?.accountId || 'No account active';

      const activeCliPill =
        activeProfile && claimedSet.has(activeProfile.id)
          ? ` &nbsp;${renderHoverPill('CLI', 'warn', isLight)}`
          : '';
      const statusPills = needsReauth
        ? `${renderHoverPill('RE-AUTH', 'danger', isLight)} &nbsp;${renderHoverPill('STALE', 'danger', isLight)}${activeCliPill}`
        : isUnsavedActive
          ? renderHoverPill('ACTIVE · UNSAVED', 'warn', isLight)
          : `${renderHoverPill('ACTIVE', 'active', isLight)}${activeCliPill}`;

      // 1. Hero Header + Subheader (matching Antigravity's exact top hierarchy)
      const heroPlanPill =
        planTier !== 'UNKNOWN' && planTier !== '--'
          ? ` &nbsp;${renderHoverPill(formatPlanBadgeLabel(planTier), 'plan', isLight)}`
          : '';
      md.appendMarkdown(
        `### ${headerIcon} Charlier &nbsp;·&nbsp; **${safeDisplayName}**${heroPlanPill} &nbsp;${statusPills}\n\n`
      );

      const subParts: string[] = [`\`${displayEmail}\``];
      if (!needsReauth && isUnsavedActive) {
        subParts.push(
          `[$(add)&nbsp;${nbsp('Save to Vault')}](command:charlier.saveProfile "Save this active Codex account into your Charlier vault")`
        );
      } else if (!needsReauth) {
        subParts.push(`<span style="color:${pal.emerald};">**● Active Session**</span>`);
      } else if (isUnsavedActive) {
        subParts.push(
          `[$(add)&nbsp;${nbsp('Save to Vault')}](command:charlier.saveProfile "Save this active Codex account into your Charlier vault")`
        );
      }
      if (m && typeof m.codexResetCredits === 'number' && m.codexResetCredits > 0) {
        subParts.push(
          `<span style="color:${pal.warnFg};">$(zap)&nbsp;**${m.codexResetCredits}&nbsp;Reset&nbsp;Credit${m.codexResetCredits > 1 ? 's' : ''}**</span>`
        );
      }
      if (m?.codexCreditsBalance) {
        subParts.push(
          `<span style="color:${pal.emerald};">$(credit-card)&nbsp;**${nbsp(m.codexCreditsBalance)}**</span>`
        );
      }
      md.appendMarkdown(`${subParts.join(' &nbsp;·&nbsp; ')}\n\n`);
      if (needsReauth) {
        const staleAgo = m?.updatedAt ? ` (${formatTimeAgo(m.updatedAt)})` : '';
        md.appendMarkdown(
          `<span style="color:${pal.crimson};">**$(warning) Stale snapshot${escapeLabel(staleAgo)}** · Signed out / revoked</span> · [$(key)&nbsp;${nbsp('Re-Login')}](command:charlier.addAccount "Back up vault & sign in again")\n\n`
        );
      }

      if (planTier === 'API_KEY') {
        md.appendMarkdown('Usage windows are unavailable for API key sessions.\n\n');
      } else {
        const layout = resolveCodexWindowLayout(m, planTier);
        const c5hPct = layout.pct5h;
        const c7dPct = layout.pct7d;

        const note5h =
          c5hPct === null
            ? 'Usage unavailable'
            : c5hPct === 0
              ? `<span style="color:${pal.crimson};">**Depleted**</span>`
              : 'Primary window';
        const note7d =
          c7dPct === null
            ? planTier === 'FREE' && c5hPct !== null
              ? 'Not separated on Free tier'
              : 'Usage unavailable'
            : c7dPct === 0
              ? `<span style="color:${pal.crimson};">**Depleted**</span>`
              : layout.singleWindowKind === 'daily'
                ? '24-hour rolling allowance'
                : layout.singleWindowKind === 'weekly'
                  ? 'Weekly allowance (no 5h cap)'
                  : 'Weekly reserve';

        const rst5h =
          layout.reset5h && c5hPct !== null && c5hPct < 100
            ? ` &nbsp;·&nbsp; resets in **${nbsp(layout.reset5h)}**`
            : '';
        const rst7d =
          layout.reset7d && c7dPct !== null && c7dPct < 100
            ? ` &nbsp;·&nbsp; resets in **${nbsp(layout.reset7d)}**`
            : '';

        md.appendMarkdown(
          `| ${padCell('Model Pool')} | ${padCell('Gauge')} | ${padCell('Capacity & Reset Window')} |\n`
        );
        md.appendMarkdown(`|:---|:---:|:---|\n`);
        if (layout.has5h || (!layout.has5h && !layout.has7d)) {
          const label5h =
            layout.singleWindowKind === 'primary'
              ? '**Primary Allowance Pool**'
              : '**5-Hour Fast Pool** *(Primary)*';
          md.appendMarkdown(
            `| ${padCell(label5h)} | ${padCell(renderHoverGaugeCell(c5hPct, true, isLight, needsReauth))} | ${padCell(`${note5h}${rst5h}`)} |\n`
          );
        }
        if (layout.has7d || (!layout.has5h && !layout.has7d)) {
          const label7d =
            layout.singleWindowKind === 'daily'
              ? '**24-Hour Pool** *(Rolling)*'
              : '**7-Day Weekly Pool** *(Rolling)*';
          md.appendMarkdown(
            `| ${padCell(label7d)} | ${padCell(renderHoverGaugeCell(c7dPct, true, isLight, needsReauth))} | ${padCell(`${note7d}${rst7d}`)} |\n`
          );
        }

        const crPct = percentFromText(m?.codexCodeReview);
        if (crPct !== null) {
          const noteCr =
            crPct === 0
              ? `<span style="color:${pal.crimson};">**Depleted**</span>`
              : 'Review allowance';
          const rstCr = m?.codexCodeReviewReset
            ? ` &nbsp;·&nbsp; resets in **${nbsp(m.codexCodeReviewReset)}**`
            : '';
          md.appendMarkdown(
            `| ${padCell('**Code Review Pool** *(PRs)*')} | ${padCell(renderHoverGaugeCell(crPct, true, isLight, needsReauth))} | ${padCell(`${noteCr}${rstCr}`)} |\n`
          );
        } else if (planTier === 'FREE' || planTier === 'GO') {
          md.appendMarkdown(
            `| ${padCell('**Code Review Pool** *(PRs)*')} | ${padCell('`--`')} | ${padCell(`Not included in ${planTier === 'GO' ? 'Go' : 'Free'} tier`)} |\n`
          );
        } else if (c5hPct === null && c7dPct === null) {
          md.appendMarkdown(
            `| ${padCell('**Code Review Pool** *(PRs)*')} | ${padCell(renderHoverGaugeCell(null, true, isLight, needsReauth))} | ${padCell('Usage unavailable')} |\n`
          );
        } else {
          md.appendMarkdown(
            `| ${padCell('**Code Review Pool** *(PRs)*')} | ${padCell(renderHoverPill('Included', 'plan', isLight))} | ${padCell('PR review allowance &nbsp;·&nbsp; On demand')} |\n`
          );
        }
        md.appendMarkdown('\n');
      }
    } else {
      md.appendMarkdown(`### ${headerIcon} Charlier &nbsp;·&nbsp; **Ready for Login**\n\n`);
      md.appendMarkdown(
        `*No active Codex session.* &nbsp;·&nbsp; [Sign in to Codex](command:charlier.addAccount)\n\n`
      );
    }

    // 2. Multi-Account Rotation Matrix (dynamically omits 5h column when all synced accounts are single-window without 5h)
    const showMatrix =
      profiles.length > 0 || isUnsavedActive;

    if (showMatrix) {
      md.appendMarkdown(`---\n\n`);

      const sorted = sortProfilesForDisplay(
        profiles,
        resolvedActiveId,
        claimedSet,
        resolvedActiveId ? null : (liveSession?.email || null),
        'codex'
      );
      const MAX_VISIBLE = isUnsavedActive ? 3 : 4;
      const visible = sorted.slice(0, MAX_VISIBLE);
      const hidden = sorted.slice(MAX_VISIBLE);

      let anyHas5h = false;
      let anyHas7d = false;
      let anyUnsyncedNonFree = false;
      const inspectLayoutForColumn = (
        metric: CachedQuotaMetric | undefined | null,
        plan: string,
        isApiKey: boolean
      ) => {
        if (isApiKey) return;
        const l = resolveCodexWindowLayout(metric, plan);
        if (l.has5h) anyHas5h = true;
        if (l.has7d) anyHas7d = true;
        if (!l.has5h && !l.has7d && plan !== 'FREE' && plan !== 'UNKNOWN') anyUnsyncedNonFree = true;
      };
      if (isUnsavedActive && (liveSession?.email || liveSession?.accountId)) {
        const uPlanProbe = (
          liveDisplayMetric?.plan ||
          liveSession.planTier ||
          (liveSession.authMode === 'apikey' ? 'API_KEY' : 'UNKNOWN')
        ).toUpperCase();
        inspectLayoutForColumn(liveDisplayMetric, uPlanProbe, liveSession.authMode === 'apikey' || uPlanProbe === 'API_KEY');
      }
      for (const p of visible) {
        const isCurrent = p.id === resolvedActiveId;
        const pNeedsReauth =
          p.authStatus === 'revoked' ||
          p.authStatus === 'expired' ||
          (isCurrent && needsReauth);
        const rawMetric = isCurrent && liveMetric ? liveMetric : p.cachedQuota;
        const m = codexMetricForDisplay(
          pNeedsReauth ? rawMetric : healExpiredCodexMetric(rawMetric),
          p.authMode
        );
        const plan = (
          p.planOverride ||
          m?.plan ||
          (p.authMode === 'apikey' ? 'API_KEY' : 'UNKNOWN')
        ).toUpperCase();
        inspectLayoutForColumn(m, plan, p.authMode === 'apikey' || plan === 'API_KEY');
      }
      const show5hColumn = anyHas5h || !anyHas7d || anyUnsyncedNonFree;

      if (show5hColumn) {
        md.appendMarkdown(
          `| ${padCell('')} | ${padCell('Profile')} | ${padCell('Plan')} | ${padCell('5h Pool')} | ${padCell('7d Pool')} | ${padCell('Review')} | ${padCell('Snap')} |\n`
        );
        md.appendMarkdown(`|:---:|:---|:---:|:---:|:---:|:---:|:---:|\n`);
      } else {
        md.appendMarkdown(
          `| ${padCell('')} | ${padCell('Profile')} | ${padCell('Plan')} | ${padCell('7d Pool')} | ${padCell('Review')} | ${padCell('Snap')} |\n`
        );
        md.appendMarkdown(`|:---:|:---|:---:|:---:|:---:|:---:|\n`);
      }

      const activeCodexPlan = (
        activeProfile?.planOverride ||
        liveDisplayMetric?.plan ||
        liveSession?.planTier ||
        ''
      ).toUpperCase();
      const activeLayout = resolveCodexWindowLayout(liveDisplayMetric, activeCodexPlan);
      const activeMinPct = activeLayout.effectivePct;
      const bestStandby: BestStandbyRecommendation | null = resolveBestStandbyProfile({
        provider: 'codex',
        profiles,
        activeProfileId: resolvedActiveId,
        activePlan: activeCodexPlan || undefined,
        activeMinPct,
        activeNeedsAction: needsReauth || (!activeProfile && !isUnsavedActive),
        claimedProfileIds: claimedSet,
        normalizeCodexMetric: (m, authMode) =>
          codexMetricForDisplay(healExpiredCodexMetric(m), authMode)
      });

      if (isUnsavedActive && (liveSession?.email || liveSession?.accountId)) {
        const uIdentityLabel = liveSession.email || liveSession.accountId || 'active';
        const uName = escapeLabel(
          uIdentityLabel.includes('@') ? uIdentityLabel.split('@')[0] : uIdentityLabel
        );
        const safeSaveTitle = `Save ${escapeHoverLinkTitle(uIdentityLabel)} to vault`;
        const uPlan = (
          pickKnownPlan(liveDisplayMetric?.plan, liveSession.planTier) ||
          (liveSession.authMode === 'apikey' ? 'API_KEY' : 'UNKNOWN')
        ).toUpperCase();
        const uLayout = resolveCodexWindowLayout(liveDisplayMetric, uPlan);
        const u5h = uLayout.text5h;
        const u7d = uLayout.text7d;
        const uRev =
          liveDisplayMetric?.codexCodeReview &&
          liveDisplayMetric.codexCodeReview !== '--'
            ? liveDisplayMetric.codexCodeReview
            : uPlan !== 'FREE' &&
                uPlan !== 'GO' &&
                uPlan !== 'API_KEY' &&
                uPlan !== 'UNKNOWN' &&
                (u5h !== '--' || u7d !== '--')
              ? 'incl.'
              : '--';
        const uCreditsPill =
          uPlan !== 'API_KEY' &&
          typeof liveDisplayMetric?.codexResetCredits === 'number' &&
          liveDisplayMetric.codexResetCredits > 0
            ? ` &nbsp;${renderHoverPill(`$(zap) ${liveDisplayMetric.codexResetCredits}`, 'warn', isLight)}`
            : '';
        const uBadge = needsReauth
          ? `${renderHoverPill('RE-AUTH', 'danger', isLight)} &nbsp;${renderHoverPill('STALE', 'danger', isLight)} &nbsp;${renderHoverPill('UNSAVED', 'warn', isLight)}`
          : renderHoverPill('UNSAVED', 'warn', isLight);
        const uSnap = needsReauth
          ? `<span style="color:${pal.crimson};">*stale*</span>`
          : '*live*';
        const uPlanCell =
          uPlan !== 'UNKNOWN' && uPlan !== '--'
            ? renderHoverPill(formatPlanBadgeLabel(uPlan), 'plan', isLight)
            : `<span style="color:${pal.muted};">--</span>`;
        const uRow = [
          padCell(`<span style="color:${pal.warnFg};">$(sparkle)</span>`),
          padCell(`**${uName}** &nbsp;${uBadge}${uCreditsPill} · [Save](command:charlier.saveProfile "${safeSaveTitle}")`),
          padCell(uPlanCell),
          ...(show5hColumn ? [padCell(renderHoverPct(u5h, true, isLight, needsReauth))] : []),
          padCell(renderHoverPct(u7d, true, isLight, needsReauth)),
          padCell(renderHoverPct(uRev, true, isLight, needsReauth)),
          padCell(uSnap)
        ];
        md.appendMarkdown(`| ${uRow.join(' | ')} |\n`);
      }

      const hiddenClaimedCount = hidden.filter((p) => claimedSet.has(p.id)).length;
      const armedRailQueue =
        failoverRail?.enabled && Array.isArray(failoverRail.queue)
          ? sanitizeFailoverRailQueue({
              rawQueue: failoverRail.queue,
              profiles,
              activeProfileId: activeProfile?.id || activeProfileId
            })
          : [];
      const activeAuthModeForRail =
        activeProfile?.authMode || liveSession?.authMode || null;
      const activePlanForRail =
        pickKnownPlan(
          activeProfile?.planOverride,
          liveDisplayMetric?.plan,
          activeProfile?.cachedQuota?.plan,
          liveSession?.planTier
        ) || (activeAuthModeForRail === 'apikey' ? 'API_KEY' : null);

      for (const p of visible) {
        const isCurrent = p.id === resolvedActiveId;
        const isClaimed = claimedSet.has(p.id);
        const isNextUp = Boolean(bestStandby && bestStandby.profile.id === p.id);
        const railIdx = !isCurrent ? armedRailQueue.indexOf(p.id) : -1;
        const railElig =
          railIdx >= 0
            ? isProfileEligibleForFailoverRail({
                provider: 'codex',
                activeProfile,
                activePlan: activePlanForRail,
                activeAuthMode: activeAuthModeForRail,
                candidate: p,
                claimedProfileIds: claimedSet
              })
            : null;
        const railReadiness =
          railIdx >= 0 && railElig?.eligible
            ? assessStandbyFailoverReadiness({
                provider: 'codex',
                candidate: p,
                thresholdPct: failoverThresholdPct,
                normalizeCodexMetric: (cm, authMode) =>
                  codexMetricForDisplay(healExpiredCodexMetric(cm), authMode)
              })
            : null;
        const railPill =
          railIdx >= 0 && railElig?.eligible && railReadiness
            ? ` &nbsp;${renderFailoverHoverPill(railIdx + 1, railReadiness, isLight)}`
            : '';
        const pNeedsReauth =
          p.authStatus === 'revoked' ||
          p.authStatus === 'expired' ||
          (isCurrent && needsReauth);
        const rawMetric = isCurrent && liveMetric ? liveMetric : p.cachedQuota;
        const m = codexMetricForDisplay(
          pNeedsReauth ? rawMetric : healExpiredCodexMetric(rawMetric),
          p.authMode
        );
        const plan = (
          p.planOverride ||
          m?.plan ||
          (p.authMode === 'apikey' ? 'API_KEY' : 'UNKNOWN')
        ).toUpperCase();
        const rowLayout = resolveCodexWindowLayout(m, plan);
        const c5h = rowLayout.text5h;
        const c7d = rowLayout.text7d;
        const cRev =
          m?.codexCodeReview && m.codexCodeReview !== '--'
            ? m.codexCodeReview
            : plan !== 'FREE' &&
                plan !== 'GO' &&
                plan !== 'API_KEY' &&
                plan !== 'UNKNOWN' &&
                (c5h !== '--' || c7d !== '--')
              ? 'incl.'
              : '--';
        const snapLabel = m?.updatedAt ? `stale · ${formatTimeAgo(m.updatedAt)}` : 'stale';
        const snap = pNeedsReauth
          ? `<span style="color:${pal.crimson};">*${nbsp(snapLabel)}*</span>`
          : isCurrent
            ? `<span style="color:${pal.emerald};">*live*</span>`
            : m?.updatedAt
              ? `*${nbsp(formatTimeAgo(m.updatedAt))}*`
              : '*--*';

        const marker = isCurrent
          ? `<span style="color:${pal.accent};">$(check)</span>`
          : isClaimed
            ? `<span style="color:${pal.warnFg};">$(terminal)</span>`
            : isNextUp
              ? `<span style="color:${pal.emerald};">$(zap)</span>`
              : '&nbsp;';
        const safeName = escapeLabel(p.name);
        const switchArg = encodeURIComponent(JSON.stringify(p.id));
        const linkTitle = p.email
          ? isClaimed
            ? `CLI claimed (${escapeHoverLinkTitle(p.email)}) - Click to focus terminal or switch IDE`
            : `Switch Codex to ${escapeHoverLinkTitle(p.email)}`
          : '';
        const cliPill = isClaimed ? ` &nbsp;${renderHoverPill('CLI', 'warn', isLight)}` : '';
        const nextPill = isNextUp ? ` &nbsp;${renderHoverPill('NEXT', 'active', isLight)}` : '';
        const creditsPill =
          plan !== 'API_KEY' &&
          typeof m?.codexResetCredits === 'number' &&
          m.codexResetCredits > 0
            ? ` &nbsp;${renderHoverPill(`$(zap) ${m.codexResetCredits}`, 'warn', isLight)}`
            : '';
        const reauthPill = pNeedsReauth
          ? ` &nbsp;${renderHoverPill('RE-AUTH', 'danger', isLight)} &nbsp;${renderHoverPill('STALE', 'danger', isLight)}`
          : '';
        const accountCell = isCurrent
          ? `**${safeName}** &nbsp;${pNeedsReauth ? `${renderHoverPill('RE-AUTH', 'danger', isLight)} &nbsp;${renderHoverPill('STALE', 'danger', isLight)}` : renderHoverPill('ACTIVE', 'active', isLight)}${cliPill}${creditsPill}`
          : `[${safeName}](command:charlier.switchProfileDirect?${switchArg} "${linkTitle}")${reauthPill}${railPill}${cliPill}${nextPill}${creditsPill}`;

        const rowCells = [
          padCell(marker),
          padCell(accountCell),
          padCell(plan === 'UNKNOWN' ? '--' : renderHoverPill(formatPlanBadgeLabel(plan), 'plan', isLight)),
          ...(show5hColumn ? [padCell(renderHoverPct(c5h, isCurrent, isLight, pNeedsReauth))] : []),
          padCell(renderHoverPct(c7d, isCurrent, isLight, pNeedsReauth)),
          padCell(renderHoverPct(cRev, isCurrent, isLight, pNeedsReauth)),
          padCell(snap)
        ];
        md.appendMarkdown(`| ${rowCells.join(' | ')} |\n`);
      }

      if (bestStandby) {
        const bestName = escapeLabel(bestStandby.profile.name);
        const bestArg = encodeURIComponent(JSON.stringify(bestStandby.profile.id));
        const scoreLabel = bestStandby.isFreeFallback
          ? `Free · ${bestStandby.scorePct}% headroom`
          : `${bestStandby.scorePct}% headroom`;
        md.appendMarkdown(
          `\n<span style="color:${pal.emerald};">$(zap)</span> **Best Standby:** [${bestName}](command:charlier.switchProfileDirect?${bestArg} "Switch Codex immediately to ${escapeHoverLinkTitle(bestStandby.profile.name)} (${bestStandby.scorePct}%)") &nbsp;*(${scoreLabel})*\n`
        );
      }

      if (hidden.length > 0) {
        const extra = hidden.length;
        const claimedNote =
          hiddenClaimedCount > 0 ? ` (${hiddenClaimedCount} CLI claimed)` : '';
        md.appendMarkdown(
          `\n*+ ${extra} more account${extra > 1 ? 's' : ''}${claimedNote} in Cockpit* &nbsp;·&nbsp; [Open Cockpit](command:charlier.openCockpit) &nbsp;·&nbsp; [View all in menu](command:charlier.switchProfile)\n`
        );
      }
    }

    // 3. Footer action bar with Provider Switcheroo at the extreme right of Add Account
    md.appendMarkdown(`\n---\n\n`);
    md.appendMarkdown(
      `[$(layout-sidebar-left) ${nbsp('Cockpit')}](command:charlier.openCockpit "Open Charlier Sidebar Cockpit") &nbsp;·&nbsp; ` +
        `[$(arrow-swap) ${nbsp('Switch')}](command:charlier.switchProfile "Open QuickPick switcher") &nbsp;·&nbsp; ` +
        `[$(sync) ${nbsp('Refresh')}](command:charlier.refreshQuota "Refresh all Codex accounts") &nbsp;·&nbsp; ` +
        `[$(add) ${nbsp('Add Account')}](command:charlier.addAccount "Add another Codex account") &nbsp;&nbsp;│&nbsp;&nbsp; ` +
        `[◀&nbsp;$(charlier-antigravity-star)&nbsp;${nbsp('Antigravity')}](command:charlier.switchProvider "Flip deck to Google Antigravity (view only - does not restart extensions)") &nbsp;·&nbsp; <span style="color:${pal.accent};">$(charlier-codex-prompt)&nbsp;**Codex**</span> [▶](command:charlier.switchProvider "Flip deck to Google Antigravity")\n`
    );

    return md;
  }
}
