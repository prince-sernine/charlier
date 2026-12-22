import * as fs from 'fs';
import * as path from 'path';
import type {
  ActiveProviderId,
  AntigravityModelPool,
  AuthHealthStatus,
  CachedQuotaMetric,
  LiveSessionInfo,
  ProfileMetadata,
  QuotaGroup,
  QuotaSummary
} from './types';

export function resolveEffectiveAuthStatus(
  ...statuses: Array<AuthHealthStatus | undefined | null>
): AuthHealthStatus | undefined {
  let seenOk = false;
  let seenError = false;
  let seenUnverified = false;
  let seenExpired = false;
  for (const s of statuses) {
    if (!s) continue;
    if (s === 'revoked') return 'revoked';
    if (s === 'expired') seenExpired = true;
    else if (s === 'unverified') seenUnverified = true;
    else if (s === 'error') seenError = true;
    else if (s === 'ok') seenOk = true;
  }
  if (seenExpired) return 'expired';
  if (seenUnverified) return 'unverified';
  if (seenError) return 'error';
  return seenOk ? 'ok' : undefined;
}

export function percentFromFraction(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.round(Math.max(0, Math.min(1, value)) * 100);
}

export function remainingFromUsedPercent(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.round(100 - Math.max(0, Math.min(100, value)));
}

export function percentFromText(value: string | undefined): number | null {
  const match = /^([0-9]{1,3})%$/.exec(value?.trim() || '');
  return match ? Math.max(0, Math.min(100, Number(match[1]))) : null;
}

export function lowestRemainingPercent(groups: QuotaGroup[], freeGeminiOnly: boolean): number | null {
  const values: number[] = [];
  for (const group of groups) {
    if (freeGeminiOnly) {
      const lower = group.displayName.toLowerCase();
      if (!lower.includes('gemini') || lower.includes('argon') || lower.includes('carbon')) {
        continue;
      }
    }
    for (const bucket of group.buckets) {
      const percent = bucket.disabled ? null : percentFromFraction(bucket.remainingFraction);
      if (percent !== null) values.push(percent);
    }
  }
  return values.length ? Math.min(...values) : null;
}

export function quotaMatchesIdentity(
  quotaEmail: string | undefined | null,
  activeEmail: string | undefined | null
): boolean {
  return Boolean(
    quotaEmail &&
      activeEmail &&
      quotaEmail.toLowerCase() === activeEmail.toLowerCase()
  );
}

export function isSyntheticCodexQuota(metric: CachedQuotaMetric | undefined): boolean {
  const legacyKeys = new Set(['plan', 'gemini', 'claudeGpt', 'argon', 'codex5h', 'codex7d', 'updatedAt']);
  return Boolean(metric &&
    Object.keys(metric).every(key => legacyKeys.has(key)) &&
    metric.codex5h === '100%' && metric.codex7d === '100%' &&
    !metric.codex5hWindowMins && !metric.codex7dWindowMins &&
    !metric.codex5hResetAtMs && !metric.codex7dResetAtMs &&
    metric.gemini === '--' && metric.claudeGpt === '--' && metric.argon === '--');
}

export function codexMetricForDisplay(
  metric: CachedQuotaMetric | undefined | null,
  authMode?: 'chatgpt' | 'apikey'
): CachedQuotaMetric | undefined {
  if (!metric) return undefined;
  if (authMode === 'apikey' || metric.plan === 'API_KEY' || isSyntheticCodexQuota(metric)) {
    return {
      ...metric,
      codex5h: '--',
      codex7d: '--',
      codexCodeReview: undefined,
      updatedAt: 0
    };
  }
  return metric;
}

/**
 * Detects the placeholder PRO snapshot produced when an unverified (VALIDATION_REQUIRED)
 * Free Google account returned legacy `planInfo=TEAMS_TIER_PRO` alongside untimed `100%`
 * Claude buckets and no Gemini 5h pool. Preserves genuine previously-verified Pro/Ultra
 * snapshots (which carry Gemini 5h, non-100% usage, or Claude reset timestamps).
 */
export function isUnverifiedPlaceholderProQuota(
  metric: CachedQuotaMetric | null | undefined,
  authStatus?: AuthHealthStatus | null,
  planOverride?: string | null
): boolean {
  if (authStatus !== 'unverified' || planOverride || !metric) {
    return false;
  }
  const planUpper = String(metric.plan || '').trim().toUpperCase();
  if (planUpper !== 'PRO') {
    return false;
  }
  const hasGemini5h = Boolean(metric.gemini5h && metric.gemini5h !== '--');
  if (hasGemini5h) {
    return false;
  }
  const hasClaudeResets = Boolean(
    metric.claude5hReset || metric.claude7dReset || metric.claudeReset
  );
  if (hasClaudeResets) {
    return false;
  }
  const claude5hFull = metric.claude5h === '100%';
  const claude7dOrMainFull = metric.claude7d === '100%' || metric.claudeGpt === '100%';
  return Boolean(claude5hFull && claude7dOrMainFull);
}

export function sanitizeUnverifiedAntigravityQuota(
  metric: CachedQuotaMetric | null | undefined,
  authStatus?: AuthHealthStatus | null,
  planOverride?: string | null
): CachedQuotaMetric | undefined {
  if (!metric) return undefined;
  if (!isUnverifiedPlaceholderProQuota(metric, authStatus, planOverride)) {
    return metric;
  }
  return {
    plan: 'FREE',
    gemini: '--',
    claudeGpt: '--',
    argon: '--',
    updatedAt: metric.updatedAt || 0
  };
}

export interface HoverPalette {
  accent: string;
  accentBg: string;
  activeBg: string;
  ultraFg: string;
  ultraBg: string;
  freeFg: string;
  freeBg: string;
  warnFg: string;
  warnBg: string;
  dangerFg: string;
  dangerBg: string;
  emerald: string;
  amber: string;
  crimson: string;
  muted: string;
  trackBg: string;
}

export function getHoverPalette(isLight = false): HoverPalette {
  if (isLight) {
    return {
      accent: '#137751',
      accentBg: '#E2EFEA',
      activeBg: '#D8EDE5',
      ultraFg: '#0F6A5B',
      ultraBg: '#DDF0EC',
      freeFg: '#5C6B73',
      freeBg: '#E8ECEF',
      warnFg: '#9A6316',
      warnBg: '#F6EBD8',
      dangerFg: '#AD3D3D',
      dangerBg: '#F7E2E2',
      emerald: '#127A58',
      amber: '#9A6316',
      crimson: '#AD3D3D',
      muted: '#607078',
      trackBg: '#DCE3DD'
    };
  }
  return {
    accent: '#86F65C',
    accentBg: '#182630',
    activeBg: '#203C32',
    ultraFg: '#7FD8BE',
    ultraBg: '#152C29',
    freeFg: '#9BA8AE',
    freeBg: '#1B242C',
    warnFg: '#F2C677',
    warnBg: '#2C2416',
    dangerFg: '#F08C8C',
    dangerBg: '#351B1E',
    emerald: '#19B995',
    amber: '#DDA64D',
    crimson: '#D97271',
    muted: '#7E909B',
    trackBg: '#182630'
  };
}

/**
 * Formats a DOMPurify-compliant `<span style="color:#...;background-color:#...;border-radius:3px;">`
 * pill badge for VS Code MarkdownString hover tooltips.
 * Must strictly match `/^(color\:(#[0-9a-fA-F]+|var\(--vscode(-[a-zA-Z0-9]+)+\));)?(background-color\:(#[0-9a-fA-F]+|var\(--vscode(-[a-zA-Z0-9]+)+\));)?(border-radius:[0-9]+px;)?$/`
 */
export function renderHoverPill(
  label: string,
  variant: 'plan' | 'active' | 'warn' | 'danger' | 'muted' = 'plan',
  isLight = false
): string {
  const pal = getHoverPalette(isLight);
  const upper = label.toUpperCase();
  let fg = pal.accent;
  let bg = pal.accentBg;

  if (variant === 'active') {
    fg = pal.accent;
    bg = pal.activeBg;
  } else if (variant === 'warn') {
    fg = pal.warnFg;
    bg = pal.warnBg;
  } else if (variant === 'danger') {
    fg = pal.dangerFg;
    bg = pal.dangerBg;
  } else if (variant === 'muted' || upper.includes('FREE') || upper.includes('API')) {
    fg = pal.freeFg;
    bg = pal.freeBg;
  } else if (upper.includes('ULTRA')) {
    fg = pal.ultraFg;
    bg = pal.ultraBg;
  }

  const safeLabel = label.replace(/ /g, '&nbsp;');
  return `<span style="color:${fg};background-color:${bg};border-radius:3px;">&nbsp;**${safeLabel}**&nbsp;</span>`;
}

export function getPoolHexColor(pct: number | null, isLight = false): string {
  const pal = getHoverPalette(isLight);
  if (pct === null || !Number.isFinite(pct)) return pal.muted;
  if (pct < 15) return pal.crimson;
  if (pct < 50) return pal.amber;
  return pal.emerald;
}

export function escapeHoverLinkTitle(text: string): string {
  return (text || '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\)/g, '\\)');
}

export function renderAntigravityMatrixWindowCells(options: {
  metric: CachedQuotaMetric | null | undefined;
  pool: 'gemini' | 'claude';
  showDualWindow: boolean;
  isUnavailable?: boolean;
  bold?: boolean;
  isLight?: boolean;
  isStale?: boolean;
}): string[] {
  const {
    metric,
    pool,
    showDualWindow,
    isUnavailable = false,
    bold = false,
    isLight = false,
    isStale = false
  } = options;
  const pal = getHoverPalette(isLight);
  const mutedDash = `<span style="color:${pal.muted};">${bold ? '**--**' : '--'}</span>`;
  if (!showDualWindow) {
    if (isUnavailable) {
      return [mutedDash];
    }
    const win = resolveAntigravityPoolWindows(metric, pool);
    return [renderHoverPct(win.effectiveText, bold, isLight, isStale)];
  }
  if (isUnavailable) {
    return [mutedDash, mutedDash];
  }
  const win = resolveAntigravityPoolWindows(metric, pool);
  if (!win.has5h && !win.has7d) {
    if (win.effectivePct !== null) {
      return [mutedDash, renderHoverPct(win.effectivePct, bold, isLight, isStale)];
    }
    return [mutedDash, mutedDash];
  }
  const cell5h = win.has5h
    ? renderHoverPct(win.pct5h, bold, isLight, isStale)
    : mutedDash;
  const cell7d = win.has7d
    ? renderHoverPct(win.pct7d, bold, isLight, isStale)
    : mutedDash;
  return [cell5h, cell7d];
}

export function renderAntigravityMatrixPoolCell(options: {
  metric: CachedQuotaMetric | null | undefined;
  pool: 'gemini' | 'claude';
  showDualWindow: boolean;
  isUnavailable?: boolean;
  bold?: boolean;
  isLight?: boolean;
  isStale?: boolean;
}): string {
  const {
    metric,
    pool,
    showDualWindow,
    isUnavailable = false,
    bold = false,
    isLight = false,
    isStale = false
  } = options;
  const pal = getHoverPalette(isLight);
  const mutedDash = `<span style="color:${pal.muted};">${bold ? '**--**' : '--'}</span>`;
  if (isUnavailable) {
    return mutedDash;
  }
  const win = resolveAntigravityPoolWindows(metric, pool);
  if (!showDualWindow) {
    return renderHoverPct(win.effectiveText, bold, isLight, isStale);
  }
  const sep = `<span style="color:${pal.muted};">&nbsp;·&nbsp;</span>`;
  if (!win.has5h && !win.has7d) {
    if (win.effectivePct !== null) {
      return `${mutedDash}${sep}${renderHoverPct(win.effectivePct, bold, isLight, isStale)}`;
    }
    return mutedDash;
  }
  const cell5h = win.has5h
    ? renderHoverPct(win.pct5h, bold, isLight, isStale)
    : mutedDash;
  const cell7d = win.has7d
    ? renderHoverPct(win.pct7d, bold, isLight, isStale)
    : mutedDash;
  return `${cell5h}${sep}${cell7d}`;
}

export function renderHoverPct(
  textOrPct: string | number | null | undefined,
  bold = false,
  isLight = false,
  isStale = false
): string {
  const pal = getHoverPalette(isLight);
  const raw = typeof textOrPct === 'number' ? `${textOrPct}%` : (textOrPct || '--');
  const pct = typeof textOrPct === 'number' ? textOrPct : percentFromText(raw);
  if (pct === null) {
    if (raw === 'incl.' || raw === 'Included') {
      const inner = bold ? `**${raw}**` : raw;
      return `<span style="color:${isStale ? pal.muted : pal.ultraFg};">${inner}</span>`;
    }
    return bold ? `**${raw}**` : raw;
  }
  const color = isStale ? pal.muted : getPoolHexColor(pct, isLight);
  const inner = bold ? `**${pct}%**` : `${pct}%`;
  return `<span style="color:${color};">${inner}</span>`;
}

/**
 * Generates an inline Base64 5-segment Night Cut SVG progress bar + colored percentage
 * for VS Code MarkdownString hover tables.
 */
export function renderHoverGaugeCell(
  pct: number | null,
  includePctText = true,
  isLight = false,
  isStale = false
): string {
  const pal = getHoverPalette(isLight);
  const activeColor = isStale ? pal.muted : getPoolHexColor(pct, isLight);
  const segments = 5;
  const segWidth = 10;
  const gap = 2;
  const height = 10;
  const totalWidth = segments * segWidth + (segments - 1) * gap;

  const filledExact = pct === null ? 0 : (Math.max(0, Math.min(100, pct)) / 100) * segments;
  const rects: string[] = [];

  for (let i = 0; i < segments; i++) {
    const x = i * (segWidth + gap);
    const segFill = Math.max(0, Math.min(1, filledExact - i));
    rects.push(
      `<rect x="${x}" y="0" width="${segWidth}" height="${height}" rx="2" fill="${pal.trackBg}"/>`
    );
    if (segFill > 0.02) {
      const w = Math.max(2, Math.round(segFill * segWidth * 10) / 10);
      rects.push(
        `<rect x="${x}" y="0" width="${w}" height="${height}" rx="2" fill="${activeColor}"/>`
      );
    }
  }

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${totalWidth}" height="${height}" viewBox="0 0 ${totalWidth} ${height}">${rects.join('')}</svg>`;
  const b64 = Buffer.from(svg, 'utf8').toString('base64');
  const img = `<img src="data:image/svg+xml;base64,${b64}" width="${totalWidth}" height="${height}" />`;

  if (!includePctText) {
    return img;
  }
  const pctStr = pct === null ? '**--**' : renderHoverPct(pct, true, isLight, isStale);
  return `${img}&nbsp;&nbsp;${pctStr}`;
}

export function resolveQuotaTone(
  minPct: number | null,
  provider: ActiveProviderId,
  needsReauth = false,
  needsVerification = false,
  allPoolsDepleted = true
): { colorId?: string; bgId?: string } {
  if (needsReauth || (minPct === 0 && allPoolsDepleted)) {
    return { bgId: 'statusBarItem.errorBackground' };
  }
  if (needsVerification) {
    return { bgId: 'statusBarItem.warningBackground' };
  }
  if (minPct !== null && minPct < 15) {
    return { colorId: 'charlier.quotaCritical' };
  }
  if (minPct !== null && minPct < 50) {
    return { colorId: 'charlier.quotaWarn' };
  }
  return {
    colorId:
      provider === 'codex'
        ? 'charlier.codexAccent'
        : 'charlier.antigravityAccent'
  };
}

export const FIVE_HOUR_MAX_HORIZON_MS = 6 * 3600 * 1000;

export function healExpiredAntigravityMetricCore(
  metric: CachedQuotaMetric | null | undefined,
  planOverride?: string | null
): CachedQuotaMetric | undefined {
  if (!metric) return undefined;
  const now = Date.now();
  const healed: CachedQuotaMetric = { ...metric };
  const isExpired = (iso?: string): boolean => {
    if (!iso) return false;
    const ms = Date.parse(iso);
    return Number.isFinite(ms) && ms <= now;
  };
  const isBeyond5hHorizon = (iso?: string): boolean => {
    if (!iso) return false;
    const ms = Date.parse(iso);
    return Number.isFinite(ms) && ms - now > FIVE_HOUR_MAX_HORIZON_MS;
  };

  if (isExpired(healed.gemini5hReset)) {
    healed.gemini5h = '100%';
    healed.gemini5hReset = undefined;
  } else if (isBeyond5hHorizon(healed.gemini5hReset)) {
    if (!healed.gemini7dReset) {
      healed.gemini7dReset = healed.gemini5hReset;
    }
    healed.gemini5hReset = undefined;
  }
  // Self-heal legacy corrupted snapshots where a <=6h weekly reset was mistakenly stamped onto 5h
  const sameWindowReset = (a?: string, b?: string): boolean => {
    if (!a || !b) return false;
    if (a === b) return true;
    const ma = Date.parse(a);
    const mb = Date.parse(b);
    return Number.isFinite(ma) && Number.isFinite(mb) && Math.abs(ma - mb) <= 15 * 60_000;
  };
  if (
    healed.gemini5h === '0%' &&
    healed.gemini7d === '0%' &&
    sameWindowReset(healed.gemini5hReset, healed.gemini7dReset)
  ) {
    healed.gemini5hReset = undefined;
    healed.gemini5hCappedBy7d = true;
  }
  if (
    healed.claude5h === '0%' &&
    healed.claude7d === '0%' &&
    sameWindowReset(healed.claude5hReset, healed.claude7dReset)
  ) {
    healed.claude5hReset = undefined;
    healed.claude5hCappedBy7d = true;
  }

  if (isExpired(healed.gemini7dReset)) {
    healed.gemini7d = '100%';
    healed.gemini7dReset = undefined;
    if (healed.gemini5hCappedBy7d || (healed.gemini5h === '0%' && !healed.gemini5hReset)) {
      healed.gemini5h = '100%';
      healed.gemini5hReset = undefined;
      healed.gemini5hCappedBy7d = undefined;
    }
  } else if (healed.gemini7d !== '0%' && healed.gemini5hCappedBy7d) {
    healed.gemini5hCappedBy7d = undefined;
  }
  if (isExpired(healed.claude5hReset)) {
    healed.claude5h = '100%';
    healed.claude5hReset = undefined;
  } else if (isBeyond5hHorizon(healed.claude5hReset)) {
    if (!healed.claude7dReset) {
      healed.claude7dReset = healed.claude5hReset;
    }
    healed.claude5hReset = undefined;
  }
  if (isExpired(healed.claude7dReset)) {
    healed.claude7d = '100%';
    healed.claude7dReset = undefined;
    if (healed.claude5hCappedBy7d || (healed.claude5h === '0%' && !healed.claude5hReset)) {
      healed.claude5h = '100%';
      healed.claude5hReset = undefined;
      healed.claude5hCappedBy7d = undefined;
    }
  } else if (healed.claude7d !== '0%' && healed.claude5hCappedBy7d) {
    healed.claude5hCappedBy7d = undefined;
  }
  if (isExpired(healed.carbonReset)) {
    healed.carbon = '100%';
    healed.carbonReset = undefined;
  }

  const g5 = percentFromText(healed.gemini5h);
  const g7 = percentFromText(healed.gemini7d);
  if (g5 !== null || g7 !== null) {
    const known = [g5, g7].filter((n): n is number => n !== null);
    healed.gemini = `${Math.min(...known)}%`;
    healed.geminiReset =
      g5 !== null && (g7 === null || g5 < g7)
        ? healed.gemini5hReset || healed.gemini7dReset
        : healed.gemini7dReset || healed.gemini5hReset;
  } else if (isExpired(healed.geminiReset)) {
    healed.gemini = '100%';
    healed.geminiReset = undefined;
  }

  const planUpper = String(planOverride || healed.plan || '').toUpperCase();
  if (planUpper !== 'FREE') {
    const c5 = percentFromText(healed.claude5h);
    const c7 = percentFromText(healed.claude7d);
    if (c5 !== null || c7 !== null) {
      const known = [c5, c7].filter((n): n is number => n !== null);
      healed.claudeGpt = `${Math.min(...known)}%`;
      healed.claudeReset =
        c5 !== null && (c7 === null || c5 < c7)
          ? healed.claude5hReset || healed.claude7dReset
          : healed.claude7dReset || healed.claude5hReset;
    } else if (isExpired(healed.claudeReset)) {
      healed.claudeGpt = '100%';
      healed.claudeReset = undefined;
    }
  }

  return healed;
}

export interface AntigravityPoolWindows {
  effectivePct: number | null;
  effectiveText: string;
  effectiveReset?: string;
  pct5h: number | null;
  pct7d: number | null;
  text5h: string;
  text7d: string;
  reset5h?: string;
  reset7d?: string;
  has5h: boolean;
  has7d: boolean;
  is5hCappedBy7d: boolean;
  capWindow: '5h' | '7d' | 'both' | 'none';
}

export function resolveAntigravityPoolWindows(
  metric: CachedQuotaMetric | null | undefined,
  pool: 'gemini' | 'claude'
): AntigravityPoolWindows {
  if (!metric) {
    return {
      effectivePct: null,
      effectiveText: '--',
      pct5h: null,
      pct7d: null,
      text5h: '--',
      text7d: '--',
      has5h: false,
      has7d: false,
      is5hCappedBy7d: false,
      capWindow: 'none'
    };
  }
  const raw5h = pool === 'gemini' ? metric.gemini5h : metric.claude5h;
  const raw7d = pool === 'gemini' ? metric.gemini7d : metric.claude7d;
  const rawEff = pool === 'gemini' ? metric.gemini : metric.claudeGpt;
  const raw5hReset = pool === 'gemini' ? metric.gemini5hReset : metric.claude5hReset;
  const raw7dReset = pool === 'gemini' ? metric.gemini7dReset : metric.claude7dReset;
  const rawEffReset = pool === 'gemini' ? metric.geminiReset : metric.claudeReset;
  const explicitCappedBy7d = Boolean(
    pool === 'gemini' ? metric.gemini5hCappedBy7d : metric.claude5hCappedBy7d
  );

  let pct5h = percentFromText(raw5h);
  let pct7d = percentFromText(raw7d);
  let reset5h = pct5h !== null ? raw5hReset : undefined;
  let reset7d = pct7d !== null ? raw7dReset : undefined;

  if (pct5h === null && pct7d === null) {
    const eff = percentFromText(rawEff);
    if (eff !== null) {
      const resetMs = rawEffReset ? Date.parse(rawEffReset) : NaN;
      if (Number.isFinite(resetMs) && resetMs - Date.now() > FIVE_HOUR_MAX_HORIZON_MS) {
        pct7d = eff;
        reset7d = rawEffReset;
      } else if (Number.isFinite(resetMs)) {
        pct5h = eff;
        reset5h = rawEffReset;
      } else {
        return {
          effectivePct: eff,
          effectiveText: `${eff}%`,
          effectiveReset: rawEffReset,
          pct5h: null,
          pct7d: null,
          text5h: '--',
          text7d: '--',
          has5h: false,
          has7d: false,
          is5hCappedBy7d: false,
          capWindow: 'none'
        };
      }
    }
  }

  const has5h = pct5h !== null;
  const has7d = pct7d !== null;
  if (has5h && has7d) {
    const effectivePct = Math.min(pct5h!, pct7d!);
    const is5hCappedBy7d = Boolean(
      pct7d === 0 && (explicitCappedBy7d || (pct5h === 0 && !reset5h && Boolean(reset7d)))
    );
    const capWindow: '5h' | '7d' | 'both' = is5hCappedBy7d
      ? '7d'
      : pct5h! < pct7d!
        ? '5h'
        : pct7d! < pct5h!
          ? '7d'
          : 'both';
    const effectiveReset =
      capWindow === '5h'
        ? reset5h || reset7d || rawEffReset
        : reset7d || reset5h || rawEffReset;
    return {
      effectivePct,
      effectiveText: `${effectivePct}%`,
      effectiveReset,
      pct5h,
      pct7d,
      text5h: `${pct5h}%`,
      text7d: `${pct7d}%`,
      reset5h: is5hCappedBy7d ? undefined : reset5h,
      reset7d: reset7d || (capWindow !== '5h' ? rawEffReset : undefined),
      has5h: true,
      has7d: true,
      is5hCappedBy7d,
      capWindow
    };
  }
  if (has7d) {
    const effReset = reset7d || rawEffReset;
    return {
      effectivePct: pct7d,
      effectiveText: `${pct7d}%`,
      effectiveReset: effReset,
      pct5h: null,
      pct7d,
      text5h: '--',
      text7d: `${pct7d}%`,
      reset7d: effReset,
      has5h: false,
      has7d: true,
      is5hCappedBy7d: false,
      capWindow: '7d'
    };
  }
  if (has5h) {
    const effReset = reset5h || rawEffReset;
    return {
      effectivePct: pct5h,
      effectiveText: `${pct5h}%`,
      effectiveReset: effReset,
      pct5h,
      pct7d: null,
      text5h: `${pct5h}%`,
      text7d: '--',
      reset5h: effReset,
      has5h: true,
      has7d: false,
      is5hCappedBy7d: false,
      capWindow: '5h'
    };
  }
  return {
    effectivePct: null,
    effectiveText: '--',
    effectiveReset: rawEffReset,
    pct5h: null,
    pct7d: null,
    text5h: '--',
    text7d: '--',
    has5h: false,
    has7d: false,
    is5hCappedBy7d: false,
    capWindow: 'none'
  };
}

export interface CodexWindowLayout {
  has5h: boolean;
  has7d: boolean;
  pct5h: number | null;
  pct7d: number | null;
  text5h: string;
  text7d: string;
  reset5h?: string;
  reset7d?: string;
  windowMins5h?: number;
  windowMins7d?: number;
  singleWindowKind: 'weekly' | 'daily' | '5h' | 'primary' | null;
  effectivePct: number | null;
  capWindow: '5h' | '7d' | 'both' | 'none';
  statusBarText: string;
  bottleneckLabel: string;
}

/**
 * Resolves Codex rate-limit windows across dual-window (5h + 7d) and single-window
 * accounts (no 5h cap, e.g. 7d weekly-only Free/Go/custom plans, or 5h-only plans),
 * including backward-compatible promotion of legacy disk snapshots where a >=24h
 * primary_window was previously stored in `codex5h`.
 */
export function resolveCodexWindowLayout(
  metric: CachedQuotaMetric | null | undefined,
  plan?: string | null
): CodexWindowLayout {
  const planUpper = String(plan || metric?.plan || '').trim().toUpperCase();
  let pct5h = percentFromText(metric?.codex5h);
  let pct7d = percentFromText(metric?.codex7d);
  let reset5h = pct5h !== null ? metric?.codex5hReset : undefined;
  let reset7d = pct7d !== null ? metric?.codex7dReset : undefined;
  let windowMins5h = metric?.codex5hWindowMins;
  let windowMins7d = metric?.codex7dWindowMins;

  // Promote legacy single-window snapshots where a >=24h window landed in codex5h
  if (pct5h !== null && pct7d === null && typeof windowMins5h === 'number' && windowMins5h >= 1440) {
    pct7d = pct5h;
    reset7d = reset5h;
    windowMins7d = windowMins5h;
    pct5h = null;
    reset5h = undefined;
    windowMins5h = undefined;
  }

  const has5h = pct5h !== null;
  const has7d = pct7d !== null;

  if (has5h && has7d) {
    const effectivePct = Math.min(pct5h!, pct7d!);
    const capWindow: '5h' | '7d' | 'both' =
      pct5h! < pct7d! ? '5h' : pct7d! < pct5h! ? '7d' : 'both';
    return {
      has5h: true,
      has7d: true,
      pct5h,
      pct7d,
      text5h: `${pct5h}%`,
      text7d: `${pct7d}%`,
      reset5h,
      reset7d,
      windowMins5h,
      windowMins7d,
      singleWindowKind: null,
      effectivePct,
      capWindow,
      statusBarText: `5h ${pct5h}% · 7d ${pct7d}%`,
      bottleneckLabel: capWindow === '7d' ? '7d weekly' : capWindow === '5h' ? '5h pool' : 'Codex'
    };
  }

  if (has7d && !has5h) {
    const isDaily = typeof windowMins7d === 'number' && windowMins7d >= 1440 && windowMins7d < 5760;
    const singleWindowKind = isDaily ? 'daily' : 'weekly';
    return {
      has5h: false,
      has7d: true,
      pct5h: null,
      pct7d,
      text5h: '--',
      text7d: `${pct7d}%`,
      reset7d,
      windowMins7d,
      singleWindowKind,
      effectivePct: pct7d,
      capWindow: '7d',
      statusBarText: isDaily ? `24h ${pct7d}%` : `7d ${pct7d}%`,
      bottleneckLabel: isDaily ? '24h pool' : '7d weekly'
    };
  }

  if (has5h && !has7d) {
    const isFreeLegacyPrimary = planUpper === 'FREE' && !windowMins5h;
    const singleWindowKind = isFreeLegacyPrimary ? 'primary' : '5h';
    return {
      has5h: true,
      has7d: false,
      pct5h,
      pct7d: null,
      text5h: `${pct5h}%`,
      text7d: '--',
      reset5h,
      windowMins5h,
      singleWindowKind,
      effectivePct: pct5h,
      capWindow: '5h',
      statusBarText: isFreeLegacyPrimary ? `${pct5h}%` : `5h ${pct5h}%`,
      bottleneckLabel: isFreeLegacyPrimary ? 'primary pool' : '5h pool'
    };
  }

  return {
    has5h: false,
    has7d: false,
    pct5h: null,
    pct7d: null,
    text5h: '--',
    text7d: '--',
    singleWindowKind: null,
    effectivePct: null,
    capWindow: 'none',
    statusBarText: '',
    bottleneckLabel: 'Codex'
  };
}

export function formatAntigravityStatusBarSummary(options: {
  activeProfile: ProfileMetadata | null;
  liveEmail: string | null;
  quota: QuotaSummary | null;
  liveMetrics: CachedQuotaMetric | null;
  activeAuthStatus?: AuthHealthStatus;
}): { quotaText: string; minPct: number | null; allPoolsDepleted: boolean } {
  const { activeProfile, liveEmail, quota, liveMetrics, activeAuthStatus } = options;
  const targetEmail = activeProfile?.email || liveEmail;
  const validQuota =
    quota && (!quota.email || !targetEmail || quotaMatchesIdentity(quota.email, targetEmail))
      ? quota
      : null;

  const rawStale = activeProfile?.cachedQuota || null;
  const effectiveTier = (
    activeProfile?.planOverride ||
    validQuota?.planTier ||
    liveMetrics?.plan ||
    rawStale?.plan ||
    'FREE'
  ).toUpperCase();
  const isFree = effectiveTier === 'FREE';
  const effectiveAuthStatus = resolveEffectiveAuthStatus(
    activeAuthStatus,
    activeProfile?.authStatus,
    validQuota?.authStatus
  );
  const stale =
    rawStale && !isAntigravityAuthGateStatus(effectiveAuthStatus)
      ? healExpiredAntigravityMetricCore(rawStale, effectiveTier) || rawStale
      : rawStale;

  let gPct: number | null = null;
  let cPct: number | null = null;
  let cbPct: number | null = null;
  let minPct: number | null = null;
  let allPoolsDepleted = false;

  if (validQuota && validQuota.groups.length > 0) {
    const groupFractions = (predicate: (lowerName: string) => boolean): number[] =>
      validQuota.groups
        .filter((g) => predicate((g.displayName || '').toLowerCase()))
        .flatMap((g) => g.buckets || [])
        .filter((b) => !b.disabled)
        .map((b) => percentFromFraction(b.remainingFraction))
        .filter((n): n is number => n !== null);

    gPct = liveMetrics ? percentFromText(liveMetrics.gemini) : null;
    if (gPct === null) {
      const gemFracs = groupFractions(
        (lower) =>
          lower.includes('gemini') &&
          !lower.includes('argon') &&
          !lower.includes('carbon')
      );
      if (gemFracs.length > 0) gPct = Math.min(...gemFracs);
    }

    if (!isFree) {
      cPct = liveMetrics ? percentFromText(liveMetrics.claudeGpt) : null;
      if (cPct === null) {
        const claudeFracs = groupFractions(
          (lower) => lower.includes('claude') || lower.includes('gpt')
        );
        if (claudeFracs.length > 0) cPct = Math.min(...claudeFracs);
      }

      cbPct =
        liveMetrics?.carbon && liveMetrics.carbon !== 'incl.'
          ? percentFromText(liveMetrics.carbon)
          : null;
      if (cbPct === null) {
        const extraFracs = groupFractions(
          (lower) =>
            !lower.includes('gemini') &&
            !lower.includes('claude') &&
            !lower.includes('gpt') &&
            !lower.includes('argon')
        );
        const carbonFracs = groupFractions((lower) => lower.includes('carbon'));
        const combinedExtra = [...carbonFracs, ...extraFracs];
        if (combinedExtra.length > 0) cbPct = Math.min(...combinedExtra);
      }
    }

    const candidates = [
      gPct,
      ...(!isFree ? [cPct, cbPct] : [])
    ].filter((n): n is number => n !== null);
    if (candidates.length > 0) {
      minPct = Math.min(...candidates);
      allPoolsDepleted = candidates.every((n) => n === 0);
    } else {
      minPct = lowestRemainingPercent(validQuota.groups, isFree);
      allPoolsDepleted = minPct === 0;
    }
  } else if (liveMetrics || stale) {
    const src = (liveMetrics || stale)!;
    gPct = percentFromText(src.gemini);
    cPct = !isFree ? percentFromText(src.claudeGpt) : null;
    cbPct =
      !isFree && src.carbon && src.carbon !== 'incl.'
        ? percentFromText(src.carbon)
        : null;
    const candidates = [
      gPct,
      ...(!isFree ? [cPct, cbPct] : [])
    ].filter((n): n is number => n !== null);
    if (candidates.length > 0) {
      minPct = Math.min(...candidates);
      allPoolsDepleted = candidates.every((n) => n === 0);
    }
  }

  const parts: string[] = [];
  if (gPct !== null) parts.push(`G ${gPct}%`);
  if (!isFree && cPct !== null) parts.push(`C ${cPct}%`);
  if (!isFree && cbPct !== null) parts.push(`Cb ${cbPct}%`);
  if (parts.length === 0 && minPct !== null) {
    parts.push(`${minPct}%`);
  }

  return { quotaText: parts.join(' · '), minPct, allPoolsDepleted };
}

export function formatPlanBadgeLabel(plan: string | undefined | null): string {
  const normalized = (plan || '')
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '_');
  switch (normalized) {
    case 'ULTRA_LITE':
      return 'ULTRA LITE';
    case 'PRO_MAX':
      return 'PRO MAX';
    case 'PRO_LITE':
      return 'PRO LITE';
    default:
      return (plan || '').trim().toUpperCase();
  }
}

export function getPlanTierRank(
  plan: string | undefined | null,
  provider?: ActiveProviderId
): number {
  const normalized = (plan || '')
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '_');
  if (provider === 'codex') {
    switch (normalized) {
      case 'PRO_MAX':
      case 'PROMAX':
        return 85;
      case 'PRO':
        return 75;
      case 'PRO_LITE':
      case 'PROLITE':
        return 65;
      case 'ULTRA':
        return 62;
      case 'ULTRA_LITE':
        return 60;
      case 'ENTERPRISE':
        return 55;
      case 'TEAM':
      case 'TEAMS':
      case 'BUSINESS':
        return 45;
      case 'EDU':
      case 'EDUCATION':
        return 35;
      case 'PLUS':
        return 25;
      case 'API_KEY':
      case 'API':
        return 15;
      case 'GO':
        return 12;
      case 'FREE':
        return 10;
      default:
        return 5;
    }
  }
  switch (normalized) {
    case 'ULTRA':
      return 80;
    case 'ULTRA_LITE':
      return 70;
    case 'PRO_MAX':
    case 'PROMAX':
      return 65;
    case 'ENTERPRISE':
      return 60;
    case 'PRO':
      return 50;
    case 'PRO_LITE':
    case 'PROLITE':
      return 45;
    case 'TEAM':
    case 'TEAMS':
    case 'BUSINESS':
      return 40;
    case 'EDU':
    case 'EDUCATION':
      return 30;
    case 'PLUS':
      return 20;
    case 'API_KEY':
    case 'API':
      return 15;
    case 'GO':
      return 12;
    case 'FREE':
      return 10;
    default:
      return 5;
  }
}

export function getPlanCapacityWeight(
  provider: ActiveProviderId,
  plan: string | undefined | null
): number {
  const normalized = (plan || '')
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '_');
  if (provider === 'codex') {
    switch (normalized) {
      case 'PRO_MAX':
      case 'PROMAX':
        return 4.5;
      case 'PRO':
        return 3.0;
      case 'PRO_LITE':
      case 'PROLITE':
        return 1.8;
      case 'ENTERPRISE':
        return 1.4;
      case 'TEAM':
      case 'TEAMS':
      case 'BUSINESS':
        return 1.2;
      case 'EDU':
      case 'EDUCATION':
        return 1.1;
      case 'PLUS':
        return 1.0;
      case 'GO':
        return 0.6;
      case 'FREE':
        return 0.25;
      default:
        return 1.0;
    }
  }
  switch (normalized) {
    case 'ULTRA':
      return 4.0;
    case 'ULTRA_LITE':
      return 2.2;
    case 'ENTERPRISE':
      return 1.3;
    case 'PRO':
      return 1.0;
    case 'TEAM':
    case 'TEAMS':
    case 'BUSINESS':
      return 0.9;
    case 'EDU':
    case 'EDUCATION':
      return 0.85;
    case 'PLUS':
      return 0.75;
    case 'GO':
      return 0.6;
    case 'FREE':
      return 0.25;
    default:
      return 1.0;
  }
}

export function compareProfilesByTier(
  a: {
    planOverride?: string;
    cachedQuota?: { plan?: string };
    updatedAt?: number;
  },
  b: {
    planOverride?: string;
    cachedQuota?: { plan?: string };
    updatedAt?: number;
  },
  provider?: ActiveProviderId
): number {
  const rankA = getPlanTierRank(a.planOverride || a.cachedQuota?.plan, provider);
  const rankB = getPlanTierRank(b.planOverride || b.cachedQuota?.plan, provider);
  if (rankA !== rankB) {
    return rankB - rankA;
  }
  return (b.updatedAt || 0) - (a.updatedAt || 0);
}

export function isProfileBusted(
  profile: { authStatus?: string } | null | undefined
): boolean {
  return (
    profile?.authStatus === 'unverified' ||
    profile?.authStatus === 'revoked' ||
    profile?.authStatus === 'expired'
  );
}

/**
 * Orders accounts consistently across Hover Matrix, Cockpit, and QuickPick:
 * 1. Active IDE profile first (matched by liveEmail when present, else activeProfileId)
 * 2. Healthy profiles ahead of busted (`VERIFY NEEDED` / `RE-AUTH` / `expired` / `revoked`)
 * 3. Within each health band: `CLI CLAIMED` profiles first, then plan tier rank & recency
 */
export function sortProfilesForDisplay(
  profiles: ProfileMetadata[],
  activeProfileId: string | null,
  claimedProfileIds?: ReadonlySet<string> | readonly string[] | null,
  activeEmail?: string | null,
  provider?: ActiveProviderId
): ProfileMetadata[] {
  const claimedSet =
    claimedProfileIds instanceof Set
      ? claimedProfileIds
      : new Set(claimedProfileIds || []);
  const normEmail = activeEmail ? activeEmail.toLowerCase() : null;
  const isProfileActive = (p: ProfileMetadata): boolean =>
    Boolean(
      (normEmail && p.email.toLowerCase() === normEmail) ||
        (!normEmail && activeProfileId && p.id === activeProfileId)
    );

  return [...profiles].sort((a, b) => {
    const aActive = isProfileActive(a);
    const bActive = isProfileActive(b);
    if (aActive && !bActive) return -1;
    if (!aActive && bActive) return 1;

    const aBusted = isProfileBusted(a);
    const bBusted = isProfileBusted(b);
    if (aBusted !== bBusted) {
      return aBusted ? 1 : -1;
    }

    const aClaimed = claimedSet.has(a.id);
    const bClaimed = claimedSet.has(b.id);
    if (aClaimed && !bClaimed) return -1;
    if (!aClaimed && bClaimed) return 1;

    return compareProfilesByTier(a, b, provider);
  });
}

const hoverIconDataUriCache = new Map<string, string>();

function readMediaFileSafe(relPath: string): string | null {
  const candidates: string[] = [];
  if (typeof __dirname !== 'undefined' && __dirname) {
    candidates.push(path.join(__dirname, '..', 'media', relPath));
  }
  candidates.push(path.join(process.cwd(), 'media', relPath));
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        return fs.readFileSync(p, 'utf8');
      }
    } catch {}
  }
  return null;
}

/**
 * Returns a clean, DOMPurify-safe 15x15 SVG `<img>` badge for Hover Markdown headers,
 * selecting theme-appropriate inks (`white` on dark, `ink` on light for Codex;
 * `#92D6BE` on dark, `#166F52` on light for Antigravity).
 */
export function getHoverProviderIconHtml(
  provider: ActiveProviderId,
  isLight = false
): string {
  const key = `${provider}:${isLight ? 'light' : 'dark'}`;
  let dataUri = hoverIconDataUriCache.get(key);
  if (!dataUri) {
    let svg: string | null = null;
    if (provider === 'codex') {
      svg = readMediaFileSafe(
        path.join('codex', isLight ? 'codex-small-ink.svg' : 'codex-small-white.svg')
      );
    } else {
      const raw = readMediaFileSafe(path.join('glyphs', 'antigravity-star.svg'));
      if (raw) {
        const hex = isLight ? '#166F52' : '#92D6BE';
        svg = raw
          .replace(/fill="currentColor"/i, `fill="${hex}"`)
          .replace('<svg ', '<svg width="16" height="16" ');
      }
    }
    if (svg) {
      dataUri = `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
      hoverIconDataUriCache.set(key, dataUri);
    }
  }
  if (dataUri) {
    const alt = provider === 'codex' ? 'Codex' : 'Antigravity';
    return `<img src="${dataUri}" width="15" height="15" alt="${alt}" />`;
  }
  return provider === 'codex'
    ? '$(charlier-codex-prompt)'
    : '$(charlier-antigravity-star)';
}

export function formatUnifiedStatusBarText(options: {
  provider: ActiveProviderId;
  label: string;
  needsReauth: boolean;
  needsVerification?: boolean;
  showStatusBarQuota: boolean;
  quotaText: string;
  claimedCount?: number;
  includeHoverCue?: boolean;
}): string {
  const icon =
    options.provider === 'codex'
      ? '$(charlier-codex-prompt)'
      : '$(charlier-antigravity-star)';
  const parts = [`${icon} ${options.label}`];
  if (options.needsReauth) {
    parts.push('$(warning) RE-AUTH (stale)');
  } else if (options.needsVerification) {
    parts.push('$(shield) VERIFY NEEDED');
  } else if (options.showStatusBarQuota && options.quotaText) {
    parts.push(options.quotaText);
  }
  const claimedCount = options.claimedCount ?? 0;
  if (claimedCount > 0) {
    parts.push(claimedCount > 1 ? `$(terminal) ${claimedCount}` : '$(terminal)');
  }
  const body = parts.join(' · ');
  return options.includeHoverCue ? `${body} $(chevron-up)` : body;
}

export function needsCodexLiveProbe(
  rawMetric: CachedQuotaMetric | null | undefined,
  activeAuthStatus: AuthHealthStatus | undefined,
  liveAuthStatus: AuthHealthStatus | undefined,
  now = Date.now(),
  ttlMs = 120000
): boolean {
  if (
    activeAuthStatus === 'revoked' ||
    activeAuthStatus === 'expired' ||
    liveAuthStatus === 'revoked' ||
    liveAuthStatus === 'expired'
  ) {
    return true;
  }
  if (!rawMetric || !rawMetric.updatedAt) {
    return true;
  }
  return now - rawMetric.updatedAt > ttlMs;
}

function splitShellSegments(cmdLine: string): string[] {
  const segments: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < cmdLine.length; i++) {
    const ch = cmdLine[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < cmdLine.length) {
        const next = cmdLine[i + 1];
        const isWinTrailingPathSep =
          next === '"' &&
          /^"(?:[a-z]:\\|\\\\)/i.test(cur) &&
          !cur.endsWith('\\');
        if (isWinTrailingPathSep) {
          cur += ch;
          continue;
        }
        cur += ch + cmdLine[++i];
        continue;
      }
      if (ch === quote) quote = null;
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '&' && cmdLine[i + 1] === '&') {
      segments.push(cur);
      cur = '';
      i++;
      continue;
    }
    if (ch === '|' && cmdLine[i + 1] === '|') {
      segments.push(cur);
      cur = '';
      i++;
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '\n' || ch === '\r') {
      segments.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur) segments.push(cur);
  return segments;
}

function tokenizeSegment(seg: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < seg.length) {
        const next = seg[i + 1];
        const isWinTrailingPathSep =
          next === '"' &&
          /^(?:[a-z]:\\|\\\\)/i.test(cur) &&
          !cur.endsWith('\\');
        if (isWinTrailingPathSep) {
          cur += ch;
          continue;
        }
        cur += seg[++i];
        continue;
      }
      if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

const SHELL_WRAPPERS = new Set([
  'env',
  'sudo',
  'nohup',
  'time',
  'command',
  'exec',
  'npx',
  'pnpx',
  'bunx',
  'cross-env',
  'dotenv',
  'dotenvx',
  'wsl',
  'wsl.exe',
  'cmd',
  'cmd.exe',
  'powershell',
  'powershell.exe',
  'pwsh',
  'pwsh.exe',
  'sh',
  'bash',
  'zsh',
  'set',
  'export'
]);

const CODEX_BINS = new Set([
  'codex',
  'codex.cmd',
  'codex.exe',
  'codex.bat',
  'codex.ps1'
]);

const ANTIGRAVITY_BINS = new Set([
  'agy',
  'agy.cmd',
  'agy.exe',
  'agy.bat',
  'agy.ps1',
  'antigravity',
  'antigravity.cmd',
  'antigravity.exe',
  'antigravity.bat',
  'antigravity.ps1',
  'antigravity-ide',
  'antigravity-ide.cmd',
  'antigravity-ide.exe',
  'antigravity-ide.bat',
  'antigravity-ide.ps1'
]);

export function detectProviderFromTerminalCommand(
  cmdLine: string,
  depth = 0,
  extraBinNames?: { codex?: string; antigravity?: string }
): ActiveProviderId | null {
  const trimmed = (cmdLine || '').trim();
  if (!trimmed) return null;

  const normalizeCustomBin = (name?: string): Set<string> | null => {
    const clean = (name || '').trim().toLowerCase().split(/[\\/]/).pop() || '';
    if (!clean) return null;
    const set = new Set<string>([clean]);
    const stripped = clean.replace(/\.(exe|cmd|bat|ps1)$/i, '');
    if (stripped) {
      set.add(stripped);
      set.add(`${stripped}.exe`);
      set.add(`${stripped}.cmd`);
      set.add(`${stripped}.bat`);
      set.add(`${stripped}.ps1`);
    }
    return set;
  };
  const customCodexBins = normalizeCustomBin(extraBinNames?.codex);
  const customAgyBins = normalizeCustomBin(extraBinNames?.antigravity);

  const segments = splitShellSegments(trimmed);
  for (let s = segments.length - 1; s >= 0; s--) {
    const tokens = tokenizeSegment(segments[s]);
    if (tokens.length === 0) continue;

    let inWrapper = false;
    for (let i = 0; i < tokens.length; i++) {
      const rawToken = tokens[i];
      const rawLower = rawToken.toLowerCase();
      if (!rawLower) continue;
      if (
        /^[a-z_][a-z0-9_]*=.*/i.test(rawLower) ||
        rawLower.startsWith('$env:') ||
        rawLower === '&' ||
        rawLower === 'call'
      ) {
        // Handle PowerShell `$env:NAME = value` cleanly by skipping `=` + rhs when spaced
        if (rawLower.startsWith('$env:') && !rawLower.includes('=') && tokens[i + 1] === '=') {
          i += 2;
        }
        continue;
      }

      const raw =
        rawLower.startsWith('&') && rawLower.length > 1
          ? rawLower.slice(1)
          : rawLower;
      if (inWrapper && depth < 2 && /[\s;&|]/.test(rawToken)) {
        const inner = detectProviderFromTerminalCommand(
          rawToken.startsWith('&') ? rawToken.slice(1) : rawToken,
          depth + 1,
          extraBinNames
        );
        if (inner) return inner;
      }

      const cleanBase = (raw.split(/[\\/]/).pop() || '')
        .replace(/^@[^/]+\//, '')
        .replace(/@[a-z0-9._-]+$/i, '');
      if (CODEX_BINS.has(cleanBase) || customCodexBins?.has(cleanBase)) {
        return 'codex';
      }
      if (ANTIGRAVITY_BINS.has(cleanBase) || customAgyBins?.has(cleanBase)) {
        return 'antigravity';
      }

      if (
        (cleanBase === 'pnpm' || cleanBase === 'yarn') &&
        (tokens[i + 1] || '').toLowerCase() === 'dlx'
      ) {
        inWrapper = true;
        i++;
        continue;
      }
      if (
        (cleanBase === 'dotenv' ||
          cleanBase === 'dotenvx' ||
          cleanBase === 'op' ||
          cleanBase === 'doppler') &&
        (tokens[i + 1] || '').toLowerCase() === 'run'
      ) {
        inWrapper = true;
        i++;
        continue;
      }
      if (
        cleanBase === 'mise' &&
        (tokens[i + 1] || '').toLowerCase().match(/^(x|exec)$/)
      ) {
        inWrapper = true;
        i++;
        continue;
      }
      if (SHELL_WRAPPERS.has(cleanBase)) {
        inWrapper = true;
        continue;
      }
      if (inWrapper && (raw === '--' || raw.startsWith('-') || raw === '/c' || raw === '/k')) {
        if (
          (raw === '-d' || raw === '--distribution' || raw === '-u' || raw === '--user' || raw === '--cd' || raw === '-e' || raw === '--env') &&
          i + 1 < tokens.length
        ) {
          i++;
        }
        continue;
      }
      // Once a real non-wrapper executable is hit (e.g. `git`, `echo`, `cd`), stop scanning its arguments.
      break;
    }
  }
  return null;
}

export function isCodexAppServerProcess(
  handle: any,
  allowExited = false,
  customExecutablePath?: string | null
): boolean {
  if (!handle || typeof handle !== 'object') return false;
  if (
    !allowExited &&
    ((handle.exitCode !== null && handle.exitCode !== undefined) ||
      Boolean(handle.signalCode) ||
      Boolean(handle.killed))
  ) {
    return false;
  }
  if (typeof handle.spawnfile !== 'string' || !Array.isArray(handle.spawnargs)) {
    return false;
  }
  const args = handle.spawnargs.map((a: any) => String(a || ''));
  const hasAppServer = args.some(
    (a: string) => a === 'app-server' || /(?:^|\s|["'])app-server(?:$|\s|["'])/.test(a)
  );
  if (!hasAppServer) return false;
  const joined = `${handle.spawnfile} ${args.join(' ')}`.toLowerCase();
  if (/(?:^|[\\/\s"'])codex(?:[-_.][a-z0-9._-]*)?(?:\.exe|\.cmd|\.bat)?(?:$|[\\/\s"'])/.test(joined)) {
    return true;
  }
  const customRaw = String(customExecutablePath || '').trim();
  if (customRaw) {
    const base = customRaw.replace(/^["']|["']$/g, '').split(/[\\/]/).pop()?.toLowerCase() || '';
    const stem = base.replace(/\.(?:exe|cmd|bat)$/i, '');
    if (stem) {
      const escaped = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`(?:^|[\\\\/\\s"'])${escaped}(?:\\.exe|\\.cmd|\\.bat)?(?:$|[\\\\/\\s"'])`);
      if (re.test(joined)) return true;
    }
  }
  return false;
}

/**
 * Matches an active Antigravity language-server `--hub` child handle owned by
 * the current Extension Host across Windows, macOS, and Linux (direct or shell-wrapped).
 */
export function isAntigravityHubProcess(handle: any): number | null {
  if (!handle || typeof handle !== 'object') return null;
  if (
    (handle.exitCode !== null && handle.exitCode !== undefined) ||
    Boolean(handle.signalCode) ||
    Boolean(handle.killed)
  ) {
    return null;
  }
  const pid = typeof handle.pid === 'number' && handle.pid > 0 ? handle.pid : null;
  if (!pid) return null;
  if (typeof handle.spawnfile !== 'string' || !Array.isArray(handle.spawnargs)) {
    return null;
  }
  const args = handle.spawnargs.map((a: any) => String(a || '').toLowerCase());
  if (!args.some((a: string) => /(?:^|\s|["'])--hub(?:=|\s|$|["'])/.test(a))) {
    return null;
  }
  const joined = `${handle.spawnfile} ${args.join(' ')}`.toLowerCase();
  return /(?:^|[\\/\s"'])(?:agy|antigravity|language_server)(?:[^\\/\s"']*)(?:$|[\\/\s"'])/.test(
    joined
  )
    ? pid
    : null;
}

export interface BestStandbyRecommendation {
  profile: ProfileMetadata;
  scorePct: number;
  band: 'healthy-paid' | 'thin-paid' | 'free';
  planTier?: string;
  isFreeFallback?: boolean;
  bottleneckPool?: 'gemini' | 'claude' | 'codex' | 'general';
}

export function resolveAntigravityPrimaryPools(
  p: ProfileMetadata | null,
  liveMetrics?: CachedQuotaMetric | null,
  quota?: QuotaSummary | null,
  fallbackEmail?: string | null
): {
  plan: string;
  gPct: number | null;
  g5hPct: number | null;
  g7dPct: number | null;
  gCapWindow: '5h' | '7d' | 'both' | 'none';
  gHas5h: boolean;
  gHas7d: boolean;
  cPct: number | null;
  c5hPct: number | null;
  c7dPct: number | null;
  cCapWindow: '5h' | '7d' | 'both' | 'none';
  cHas5h: boolean;
  cHas7d: boolean;
  avgPct: number | null;
  minPct: number | null;
} {
  const targetEmail = p?.email || fallbackEmail || null;
  const validQuota =
    quota && (!quota.email || !targetEmail || quotaMatchesIdentity(quota.email, targetEmail))
      ? quota
      : null;
  const isBusted = isAntigravityAuthGateStatus(p?.authStatus);
  const rawMetric = liveMetrics || p?.cachedQuota;
  const plan = (
    p?.planOverride ||
    validQuota?.planTier ||
    rawMetric?.plan ||
    'FREE'
  ).toUpperCase();
  const m = isBusted ? rawMetric : healExpiredAntigravityMetricCore(rawMetric, plan);
  const gWin = resolveAntigravityPoolWindows(m, 'gemini');
  const cWin = plan === 'FREE' ? null : resolveAntigravityPoolWindows(m, 'claude');

  let gPct = gWin.effectivePct;
  let g5hPct = gWin.pct5h;
  let g7dPct = gWin.pct7d;
  let gCapWindow = gWin.capWindow;
  let gHas5h = gWin.has5h;
  let gHas7d = gWin.has7d;
  let cPct = plan === 'FREE' ? null : (cWin?.effectivePct ?? null);
  let c5hPct = plan === 'FREE' ? null : (cWin?.pct5h ?? null);
  let c7dPct = plan === 'FREE' ? null : (cWin?.pct7d ?? null);
  let cCapWindow: '5h' | '7d' | 'both' | 'none' = plan === 'FREE' ? 'none' : (cWin?.capWindow ?? 'none');
  let cHas5h = plan === 'FREE' ? false : Boolean(cWin?.has5h);
  let cHas7d = plan === 'FREE' ? false : Boolean(cWin?.has7d);

  if (validQuota && validQuota.groups.length > 0) {
    const extractGroupBuckets = (pred: (lower: string) => boolean) => {
      const buckets = validQuota.groups
        .filter((g) => pred((g.displayName || '').toLowerCase()))
        .flatMap((g) => g.buckets || [])
        .filter((b) => !b.disabled);
      const b5h = buckets.find((b) => b.window === '5h');
      const b7d = buckets.find((b) => b.window === 'weekly') || (buckets.length === 1 && buckets[0].window !== '5h' ? buckets[0] : undefined);
      const p5 = b5h ? percentFromFraction(b5h.remainingFraction) : null;
      const p7 = b7d ? percentFromFraction(b7d.remainingFraction) : null;
      const allVals = buckets
        .map((b) => percentFromFraction(b.remainingFraction))
        .filter((n): n is number => n !== null);
      const eff = allVals.length > 0 ? Math.min(...allVals) : null;
      return { p5, p7, eff };
    };
    if (!liveMetrics || gPct === null) {
      const gLive = extractGroupBuckets(
        (l) => l.includes('gemini') && !l.includes('argon') && !l.includes('carbon')
      );
      if (gLive.eff !== null) {
        gPct = gLive.eff;
        g5hPct = gLive.p5;
        g7dPct = gLive.p7;
        gHas5h = gLive.p5 !== null;
        gHas7d = gLive.p7 !== null;
        gCapWindow =
          gHas5h && gHas7d
            ? gLive.p5! < gLive.p7!
              ? '5h'
              : gLive.p7! < gLive.p5!
                ? '7d'
                : 'both'
            : gHas7d
              ? '7d'
              : gHas5h
                ? '5h'
                : 'none';
      }
    }
    if (plan !== 'FREE' && (!liveMetrics || cPct === null)) {
      const cLive = extractGroupBuckets((l) => l.includes('claude') || l.includes('gpt'));
      if (cLive.eff !== null) {
        cPct = cLive.eff;
        c5hPct = cLive.p5;
        c7dPct = cLive.p7;
        cHas5h = cLive.p5 !== null;
        cHas7d = cLive.p7 !== null;
        cCapWindow =
          cHas5h && cHas7d
            ? cLive.p5! < cLive.p7!
              ? '5h'
              : cLive.p7! < cLive.p5!
                ? '7d'
                : 'both'
            : cHas7d
              ? '7d'
              : cHas5h
                ? '5h'
                : 'none';
      }
    }
  }

  const primaryVals = [gPct, ...(plan !== 'FREE' ? [cPct] : [])].filter(
    (n): n is number => n !== null
  );
  const avgPct =
    primaryVals.length > 0
      ? Math.round(primaryVals.reduce((sum, n) => sum + n, 0) / primaryVals.length)
      : null;
  const minPct = primaryVals.length > 0 ? Math.min(...primaryVals) : null;

  return {
    plan,
    gPct,
    g5hPct,
    g7dPct,
    gCapWindow,
    gHas5h,
    gHas7d,
    cPct,
    c5hPct,
    c7dPct,
    cCapWindow,
    cHas5h,
    cHas7d,
    avgPct,
    minPct
  };
}

/**
 * Recommends the best healthy standby account when the active Hero drops below
 * 15% overall, hits a <15% primary-pool bottleneck (e.g. Gemini 7d or Claude exhausted
 * while the sibling pool remains high), or requires RE-AUTH / VERIFY NEEDED / sign-in.
 *
 * Ranking uses Healthy-Tier Bands + bottleneck effective `min(5h, 7d)` headroom (zero I/O):
 * 1. Unclaimed profiles precede CLI CLAIMED profiles (preserves 1-click failover).
 * 2. Paid active accounts strongly prefer Paid standbys (`ULTRA > ENTERPRISE > PRO > TEAM > EDU > PLUS > GO`);
 *    Free standbys only surface as a labeled last-resort fallback (`isFreeFallback: true`) when active hits
 *    hard `0%` or `RE-AUTH`/`VERIFY NEEDED` and zero usable Paid standbys exist (never for Claude bottlenecks).
 * 3. Candidates are scored on the bottleneck pool's effective `min(5h, 7d)` (so 5h 65% / 7d 40% = 40%
 *    decisively beats 5h 100% / 7d 2% = 2%), tie-breaking on 5h fast pool, then sibling pool, then recency.
 * 4. Switch-worthiness gate: when active still has >5% headroom, a standby must beat active by >= 5%
 *    (hiding the banner rather than nagging with a sideways card or Free downgrade); once active hits <=5%
 *    or busted, any strictly healthier Paid standby qualifies.
 */
export function resolveBestStandbyProfile(options: {
  provider: ActiveProviderId;
  profiles: ProfileMetadata[];
  activeProfileId: string | null;
  activeMinPct: number | null;
  activeNeedsAction: boolean;
  activePlan?: string | null;
  activePrimaryPools?: { gemini?: number | null; claude?: number | null };
  claimedProfileIds?: ReadonlySet<string> | readonly string[] | null;
  normalizeCodexMetric?: (
    metric: CachedQuotaMetric | undefined,
    authMode?: 'chatgpt' | 'apikey'
  ) => CachedQuotaMetric | undefined;
}): BestStandbyRecommendation | null {
  const lowGemini =
    options.provider === 'antigravity' &&
    options.activePrimaryPools?.gemini !== undefined &&
    options.activePrimaryPools.gemini !== null &&
    options.activePrimaryPools.gemini < 15;
  const lowClaude =
    options.provider === 'antigravity' &&
    options.activePrimaryPools?.claude !== undefined &&
    options.activePrimaryPools.claude !== null &&
    options.activePrimaryPools.claude < 15;
  const overallDegraded =
    options.activeNeedsAction ||
    (options.activeMinPct !== null && options.activeMinPct < 15);
  const degraded = overallDegraded || lowGemini || lowClaude;
  if (!degraded || options.profiles.length === 0) {
    return null;
  }

  const activeProfileObj = options.activeProfileId
    ? options.profiles.find((p) => p.id === options.activeProfileId) || null
    : null;
  const activePlanNorm = (
    options.activePlan ||
    activeProfileObj?.planOverride ||
    activeProfileObj?.cachedQuota?.plan ||
    ''
  )
    .trim()
    .toUpperCase();
  const activeTierRank = getPlanTierRank(activePlanNorm || undefined, options.provider);
  const activeIsPaid = activeTierRank > 10;

  const isGeminiBottleneck =
    options.provider === 'antigravity' && lowGemini && !lowClaude && !options.activeNeedsAction;
  const isClaudeBottleneck =
    options.provider === 'antigravity' && lowClaude && !lowGemini && !options.activeNeedsAction;

  const activeBottleneckPct: number | null = isGeminiBottleneck
    ? options.activePrimaryPools?.gemini ?? null
    : isClaudeBottleneck
      ? options.activePrimaryPools?.claude ?? null
      : options.activeMinPct;

  const activeCriticalOrBusted =
    options.activeNeedsAction ||
    (activeBottleneckPct !== null && activeBottleneckPct <= 5);
  const activeZeroOrBusted =
    options.activeNeedsAction ||
    activeBottleneckPct === 0;

  const claimedSet =
    options.claimedProfileIds instanceof Set
      ? options.claimedProfileIds
      : new Set(options.claimedProfileIds || []);

  interface ScoredCandidate {
    profile: ProfileMetadata;
    planTier: string;
    scorePct: number;
    capacityScore: number;
    tieWeeklyPct: number;
    isUnthrottledSingleWindow: boolean;
    tieFastPct: number;
    tieOtherPct: number;
    band: 'healthy-paid' | 'thin-paid' | 'free';
    bandRank: number;
    claimed: boolean;
    tierRank: number;
  }

  const primaryCandidates: ScoredCandidate[] = [];
  const freeFallbackCandidates: ScoredCandidate[] = [];

  for (const p of options.profiles) {
    if (p.id === options.activeProfileId) continue;
    if (
      p.authStatus === 'revoked' ||
      p.authStatus === 'expired' ||
      p.authStatus === 'unverified'
    ) {
      continue;
    }

    const plan = (p.planOverride || p.cachedQuota?.plan || '').trim().toUpperCase();
    const tierRank = getPlanTierRank(plan || undefined, options.provider);
    const isUnknownTier = !plan || plan === 'UNKNOWN' || plan === '--';
    const isFreeTier = plan === 'FREE';
    if (activeIsPaid && isUnknownTier) {
      continue;
    }

    let scorePct: number | null = null;
    let tieWeeklyPct = 0;
    let isUnthrottledSingleWindow = false;
    let tieFastPct = 0;
    let tieOtherPct = 0;
    let isHealthyPaid = false;
    let forceCriticalPaidBand = false;

    if (options.provider === 'codex') {
      if (p.authMode === 'apikey' || plan === 'API_KEY') continue;
      const m = options.normalizeCodexMetric
        ? options.normalizeCodexMetric(p.cachedQuota, p.authMode)
        : codexMetricForDisplay(p.cachedQuota, p.authMode);
      const layout = resolveCodexWindowLayout(m, plan);
      if (layout.effectivePct === null) continue;
      scorePct = layout.effectivePct;
      tieWeeklyPct = layout.pct7d ?? layout.effectivePct;
      isUnthrottledSingleWindow = layout.has7d && !layout.has5h;
      tieFastPct = layout.pct5h ?? layout.effectivePct;
      tieOtherPct = 0;
      isHealthyPaid = !isFreeTier && scorePct >= 50;
    } else {
      const pools = resolveAntigravityPrimaryPools(p);
      if (isClaudeBottleneck) {
        // Triggered specifically because Claude is low: Free accounts have no Claude pool.
        if (pools.cPct === null || pools.cPct <= 0) continue;
        scorePct = pools.cPct;
        tieWeeklyPct = pools.c7dPct ?? pools.cPct;
        isUnthrottledSingleWindow = pools.cHas7d && !pools.cHas5h;
        tieFastPct = pools.c5hPct ?? pools.cPct;
        tieOtherPct = pools.gPct ?? 0;
        isHealthyPaid = !isFreeTier && pools.cPct >= 25 && (pools.gPct === null || pools.gPct >= 50);
      } else if (isGeminiBottleneck) {
        if (pools.gPct === null || pools.gPct <= 0) continue;
        scorePct = pools.gPct;
        tieWeeklyPct = pools.g7dPct ?? pools.gPct;
        isUnthrottledSingleWindow = pools.gHas7d && !pools.gHas5h;
        tieFastPct = pools.g5hPct ?? pools.gPct;
        tieOtherPct = pools.cPct ?? 0;
        isHealthyPaid = !isFreeTier && pools.gPct >= 50 && (pools.cPct === null || pools.cPct >= 25);
      } else {
        if (
          pools.gPct === 0 &&
          !options.activeNeedsAction &&
          (activeBottleneckPct ?? 0) > 0
        ) {
          continue;
        }
        const effectiveGeneral =
          pools.minPct !== null && pools.minPct > 0
            ? pools.minPct
            : pools.avgPct;
        if (effectiveGeneral === null) continue;
        // Score general/RE-AUTH/both-low candidates by true bottleneck min(Gemini, Claude)
        // so a 5h=100% / 7d=2% Gemini cliff (`gPct=2`) never beats a 5h=65% / 7d=40% account (`40%`),
        // even when Claude is 100%. Only fall back to avgPct when minPct === 0 on RE-AUTH rescue.
        scorePct = effectiveGeneral;
        const weeklyCandidates = [pools.g7dPct, ...(plan !== 'FREE' ? [pools.c7dPct] : [])].filter(
          (n): n is number => n !== null
        );
        tieWeeklyPct =
          weeklyCandidates.length > 0 ? Math.min(...weeklyCandidates) : effectiveGeneral;
        isUnthrottledSingleWindow =
          pools.gHas7d && !pools.gHas5h && !(plan !== 'FREE' && pools.cHas5h);
        tieFastPct = pools.g5hPct ?? pools.gPct ?? effectiveGeneral;
        tieOtherPct = pools.avgPct ?? pools.cPct ?? pools.gPct ?? 0;
        const gOk = pools.gPct !== null ? pools.gPct >= 50 : effectiveGeneral >= 50;
        const cOk = pools.cPct !== null ? pools.cPct >= 25 : true;
        isHealthyPaid = !isFreeTier && gOk && cOk;
        // If one primary pool is critically low (<15%) during RE-AUTH rescue (e.g. G 100%, C 0%),
        // demote it into critical bandRank (2) so any >=15%-all-round Paid standby beats it,
        // without fabricating a fake 1% headroom figure when the depleted pool is genuinely 0%.
        if (pools.minPct !== null && pools.minPct < 15 && scorePct >= 15) {
          tieOtherPct = scorePct;
          if (pools.minPct > 0) {
            scorePct = pools.minPct;
          } else {
            forceCriticalPaidBand = true;
          }
        }
      }
    }

    if (scorePct === null || scorePct <= 0) continue;

    const capacityWeight = isUnknownTier
      ? 0.25
      : getPlanCapacityWeight(options.provider, plan || (isFreeTier ? 'FREE' : 'PRO'));
    const capacityScore = Math.round(capacityWeight * scorePct * 100) / 100;

    // Paid active sessions unlock labeled Free emergency fallback at <=5% blowout cliffs
    // (or RE-AUTH / VERIFY NEEDED) when no Paid standby has >5% headroom (never for Claude bottlenecks).
    if (activeIsPaid && isFreeTier) {
      if (activeCriticalOrBusted && !isClaudeBottleneck && scorePct >= 15) {
        freeFallbackCandidates.push({
          profile: p,
          planTier: plan || 'FREE',
          scorePct,
          capacityScore,
          tieWeeklyPct,
          isUnthrottledSingleWindow,
          tieFastPct,
          tieOtherPct,
          band: 'free',
          bandRank: 1,
          claimed: claimedSet.has(p.id),
          tierRank
        });
      }
      continue;
    }

    // Switch-worthiness gate:
    // - When active is busted (RE-AUTH / VERIFY NEEDED), any healthy/usable candidate >= 1% (preferring >= 15%) works.
    // - When active is <= 5% (including 0%), any strictly healthier candidate (`> activeBottleneckPct`) qualifies.
    // - When active still has 6-14% headroom, require a meaningful gain (`>= activeBottleneckPct + 5`)
    //   so we don't nag with sideways 15%-vs-14% switches.
    if (!options.activeNeedsAction && activeBottleneckPct !== null) {
      if (activeCriticalOrBusted) {
        if (scorePct <= activeBottleneckPct) continue;
      } else {
        if (scorePct < activeBottleneckPct + 5) continue;
      }
    }
    if (isFreeTier && scorePct < 15 && !activeZeroOrBusted) {
      continue;
    }

    const treatAsLowTier = isFreeTier || isUnknownTier;
    const band: 'healthy-paid' | 'thin-paid' | 'free' = treatAsLowTier
      ? 'free'
      : isHealthyPaid && !forceCriticalPaidBand
        ? 'healthy-paid'
        : 'thin-paid';
    // Usable Paid (>= 15%) > critical Paid (1-14% or one pool at 0%) > Free / Unknown.
    // Inside usable Paid, capacity-weighted score (`tierWeight * effectiveMinPct`) balances
    // real pool size against remaining %, e.g. Ultra 30% (120) > Pro 100% (100) > Ultra 20% (80).
    const bandRank = treatAsLowTier ? 1 : !forceCriticalPaidBand && scorePct >= 15 ? 3 : 2;

    primaryCandidates.push({
      profile: p,
      planTier: isUnknownTier ? 'UNKNOWN' : plan || (isFreeTier ? 'FREE' : 'PRO'),
      scorePct,
      capacityScore,
      tieWeeklyPct,
      isUnthrottledSingleWindow,
      tieFastPct,
      tieOtherPct,
      band,
      bandRank,
      claimed: claimedSet.has(p.id),
      tierRank
    });
  }

  const sortCandidates = (list: ScoredCandidate[]): void => {
    list.sort((a, b) => {
      if (a.claimed !== b.claimed) return a.claimed ? 1 : -1;
      if (a.bandRank !== b.bandRank) return b.bandRank - a.bandRank;
      if (a.bandRank === 3) {
        if (a.capacityScore !== b.capacityScore) return b.capacityScore - a.capacityScore;
        if (a.scorePct !== b.scorePct) return b.scorePct - a.scorePct;
        if (a.tieWeeklyPct !== b.tieWeeklyPct) return b.tieWeeklyPct - a.tieWeeklyPct;
        if (a.isUnthrottledSingleWindow !== b.isUnthrottledSingleWindow) {
          return a.isUnthrottledSingleWindow ? -1 : 1;
        }
        if (a.tieFastPct !== b.tieFastPct) return b.tieFastPct - a.tieFastPct;
        if (a.tieOtherPct !== b.tieOtherPct) return b.tieOtherPct - a.tieOtherPct;
        if (a.tierRank !== b.tierRank) return b.tierRank - a.tierRank;
        return (b.profile.updatedAt || 0) - (a.profile.updatedAt || 0);
      }
      if (a.scorePct !== b.scorePct) return b.scorePct - a.scorePct;
      if (a.capacityScore !== b.capacityScore) return b.capacityScore - a.capacityScore;
      if (a.tieWeeklyPct !== b.tieWeeklyPct) return b.tieWeeklyPct - a.tieWeeklyPct;
      if (a.isUnthrottledSingleWindow !== b.isUnthrottledSingleWindow) {
        return a.isUnthrottledSingleWindow ? -1 : 1;
      }
      if (a.tieFastPct !== b.tieFastPct) return b.tieFastPct - a.tieFastPct;
      if (a.tieOtherPct !== b.tieOtherPct) return b.tieOtherPct - a.tieOtherPct;
      if (a.tierRank !== b.tierRank) return b.tierRank - a.tierRank;
      return (b.profile.updatedAt || 0) - (a.profile.updatedAt || 0);
    });
  };

  const bottleneckPool: BestStandbyRecommendation['bottleneckPool'] =
    options.provider === 'codex'
      ? 'codex'
      : isGeminiBottleneck
        ? 'gemini'
        : isClaudeBottleneck
          ? 'claude'
          : 'general';

  // When an active Paid account hits a <=5% blowout cliff (or busted), any Paid standby with
  // >5% headroom still wins; if the only Paid standbys left are ALSO <=5% cliffs (or empty),
  // prefer a healthy labeled Free emergency rescue (>=15%, never for Claude bottlenecks).
  const hasPaidAboveCliff =
    !activeIsPaid || primaryCandidates.some((c) => c.scorePct > 5);

  if (primaryCandidates.length > 0 && hasPaidAboveCliff) {
    sortCandidates(primaryCandidates);
    const best = primaryCandidates[0];
    return {
      profile: best.profile,
      scorePct: best.scorePct,
      band: best.band,
      planTier: best.planTier,
      isFreeFallback: false,
      bottleneckPool
    };
  }

  if (freeFallbackCandidates.length > 0) {
    sortCandidates(freeFallbackCandidates);
    const best = freeFallbackCandidates[0];
    return {
      profile: best.profile,
      scorePct: best.scorePct,
      band: best.band,
      planTier: best.planTier,
      isFreeFallback: true,
      bottleneckPool
    };
  }

  if (primaryCandidates.length > 0) {
    sortCandidates(primaryCandidates);
    const best = primaryCandidates[0];
    return {
      profile: best.profile,
      scorePct: best.scorePct,
      band: best.band,
      planTier: best.planTier,
      isFreeFallback: false,
      bottleneckPool
    };
  }

  return null;
}

export type AntigravitySwitchMode = 'smart' | 'ghost' | 'reconnect';

function classifyAntigravityTierCapability(plan?: string | null): 'free' | 'paid' | 'unknown' {
  const norm = String(plan || '').trim().toUpperCase();
  if (!norm || norm === 'UNKNOWN' || norm === '--') return 'unknown';
  if (norm === 'FREE') return 'free';
  return 'paid';
}

export function isAntigravityAuthGateStatus(
  authStatus?: AuthHealthStatus | string | null
): boolean {
  const norm = String(authStatus || '').trim().toLowerCase();
  return norm === 'unverified' || norm === 'revoked' || norm === 'expired';
}

/**
 * Parses a dotted semantic version tuple `[major, minor, patch]` from an `agy --version`
 * or banner string (e.g. `"1.5.29"`, `"agy version 1.5.25"`, `"v1.5.29-rc1"`).
 */
export function parseSemverTuple(version?: string | null): [number, number, number] | null {
  const m = String(version || '').match(/\b(\d+)\.(\d+)\.(\d+)\b/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/**
 * Binary forensics against `agy.exe` proved:
 * - `<= 1.5.25`: `onAuthSessionReplaced` has zero `CancelAllActive`, zero `McpManager.ResetForSession`,
 *   and zero `accountSessionEpoch` in embedded `main.js` (safe for pure ~15ms zero-reload Ghost Cut).
 * - `>= 1.5.29` (boundary `>= 1.5.26`): `onAuthSessionReplaced` cancels active cascades, resets MCP
 *   sessions, and `main.js` `accountSessionResetMiddleware` wipes the active chat onto `/` 3-4s later
 *   unless `antigravity.reconnect` runs immediately at `t=15ms`.
 * Returns `null` when the version string cannot be parsed.
 */
export function isAgyVersionSessionEpochDestructive(version?: string | null): boolean | null {
  const parsed = parseSemverTuple(version);
  if (!parsed) return null;
  const [maj, min, pat] = parsed;
  if (maj !== 1) return maj > 1;
  if (min !== 5) return min > 5;
  return pat >= 26;
}

/**
 * Decides whether an Antigravity live switch needs `antigravity.reconnect` (~600-900ms chat
 * iframe reload, zero daemon kill) after in-place `HasAuthToken` hydration succeeds:
 * - Auth-gate transitions (entering or leaving `VERIFY NEEDED` / `RE-AUTH`, or escaping
 *   a signed-out Antigravity login screen) always reconnect, even in `ghost` mode, so
 *   Antigravity never stays stranded on "Welcome to Antigravity Ide / Continue with Google".
 * - `ghost`: never reloads the chat iframe on healthy-to-healthy switches.
 * - `reconnect`: always reloads the chat iframe to sync Antigravity's UI label/picker.
 * - `smart` (default): on `agy >= 1.5.26` (`agySessionEpochReloads === true`), fires immediate
 *   `t=15ms` `antigravity.reconnect` (+ `antigravity.openConversation` restore) so users never hit
 *   the 3-4s stale interactive window or blank New Chat landing; on `agy <= 1.5.25`, stays
 *   zero-reload on healthy same-capability (`PAID <-> PAID`, `FREE <-> FREE`) and unknown-tier
 *   switches while firing `antigravity.reconnect` on confirmed `FREE <-> PAID` tier jumps.
 */
export function resolveAntigravityReconnectNeeded(
  mode: AntigravitySwitchMode | string | undefined,
  outgoingPlan?: string | null,
  targetPlan?: string | null,
  targetAuthStatus?: AuthHealthStatus | string | null,
  outgoingAuthStatus?: AuthHealthStatus | string | null,
  forceAuthGateReconnect?: boolean,
  agySessionEpochReloads?: boolean
): boolean {
  if (
    forceAuthGateReconnect === true ||
    isAntigravityAuthGateStatus(targetAuthStatus) ||
    isAntigravityAuthGateStatus(outgoingAuthStatus)
  ) {
    return true;
  }
  const normMode = String(mode || 'smart').trim().toLowerCase();
  if (normMode === 'ghost') return false;
  if (normMode === 'reconnect') return true;
  if (agySessionEpochReloads === true) return true;
  const outClass = classifyAntigravityTierCapability(outgoingPlan);
  const targetClass = classifyAntigravityTierCapability(targetPlan);
  return outClass !== 'unknown' && targetClass !== 'unknown' && outClass !== targetClass;
}

export function canonicalizeGoogleEmail(email?: string | null): string {
  const norm = String(email || '').trim().toLowerCase();
  const atIdx = norm.indexOf('@');
  if (atIdx <= 0) return norm;
  let local = norm.slice(0, atIdx);
  let domain = norm.slice(atIdx + 1);
  if (domain === 'googlemail.com') {
    domain = 'gmail.com';
  }
  if (domain === 'gmail.com') {
    local = local.replace(/\./g, '');
  }
  return `${local}@${domain}`;
}

export type AntigravityMidTurnBehavior = 'smart' | 'continue' | 'pause';

/**
 * Decides whether interrupted or quota-stopped Antigravity root chats / `/goal` runs
 * should auto-resume on Account B after auth hydration + MCP ready-wait:
 * - `pause`: never auto-resumes (user resumes manually).
 * - `continue`: always auto-resumes non-waiting root cascades across every tier.
 * - `smart` (default): auto-resumes across `Paid <-> Paid`, `Free -> Paid`, `Free -> Free`,
 *   and unknown tiers; pauses cleanly on confirmed `Paid -> Free` downgrades.
 */
export function resolveAntigravityMidTurnAutoContinue(
  mode: AntigravityMidTurnBehavior | string | undefined,
  outgoingPlan?: string | null,
  targetPlan?: string | null
): boolean {
  const normMode = String(mode || 'smart').trim().toLowerCase();
  if (normMode === 'pause') return false;
  if (normMode === 'continue') return true;
  const outClass = classifyAntigravityTierCapability(outgoingPlan);
  const targetClass = classifyAntigravityTierCapability(targetPlan);
  return !(outClass === 'paid' && targetClass === 'free');
}

export interface AntigravityCascadeClassification {
  status: string;
  isKilled: boolean;
  isSubagent: boolean;
  isRunning: boolean;
  isRunningStatus: boolean;
  isWaitingOnUser: boolean;
  hasRunningSubagents: boolean;
  notFullyIdle: boolean;
  hasDaemonTasks: boolean;
  terminatedWithError: boolean;
  terminatedByUserCancel: boolean;
  rootConversationId?: string;
  parentConversationId?: string;
  /** Blocks Deferred Turn-Boundary Drain (active turn, /grill-me, /plan approval, subagent). Never blocks on idle daemon tasks alone. */
  isBlockingDrain: boolean;
  /** Safe to auto-resume on Account B after Cut Now or 0% quota stop (root non-waiting running cascade). */
  isResumeCandidate: boolean;
}

export function classifyAntigravityCascadeEntry(entry: any): AntigravityCascadeClassification {
  if (!entry || typeof entry !== 'object') {
    return {
      status: '',
      isKilled: false,
      isSubagent: false,
      isRunning: false,
      isRunningStatus: false,
      isWaitingOnUser: false,
      hasRunningSubagents: false,
      notFullyIdle: false,
      hasDaemonTasks: false,
      terminatedWithError: false,
      terminatedByUserCancel: false,
      isBlockingDrain: false,
      isResumeCandidate: false
    };
  }
  const isKilled = entry.killed === true;
  const status = String(entry.status || '').trim().toUpperCase();
  const meta = entry.trajectoryMetadata && typeof entry.trajectoryMetadata === 'object'
    ? entry.trajectoryMetadata
    : null;
  const parentId =
    (typeof meta?.parentConversationId === 'string' && meta.parentConversationId.trim()) ||
    (typeof entry.parentConversationId === 'string' && entry.parentConversationId.trim()) ||
    '';
  const rootId =
    (typeof meta?.rootConversationId === 'string' && meta.rootConversationId.trim()) ||
    (typeof entry.rootConversationId === 'string' && entry.rootConversationId.trim()) ||
    '';
  const hasParentRefs =
    (Array.isArray(entry.parentReferences) && entry.parentReferences.length > 0) ||
    (Array.isArray(meta?.parentReferences) && meta.parentReferences.length > 0);
  const nestingDepth = typeof meta?.nestingDepth === 'number' ? meta.nestingDepth : 0;
  const isSubagent = Boolean(parentId || hasParentRefs || meta?.subagentSpec || nestingDepth > 0);

  const waitingSteps = Array.isArray(entry.waitingSteps) ? entry.waitingSteps : [];
  const isWaitingOnUser = !isKilled && waitingSteps.length > 0;

  const isRunningStatus =
    status === 'CASCADE_RUN_STATUS_RUNNING' ||
    status === 'CASCADE_RUN_STATUS_BUSY' ||
    status === 'CASCADE_RUN_STATUS_CANCELING' ||
    status.includes('RUNNING') ||
    status.includes('BUSY') ||
    status.includes('CANCELING');

  const hasRunningSubagents =
    !isKilled && (entry.hasRunningSubagents === true || entry.hasActiveChildren === true);
  const notFullyIdle =
    !isKilled && (entry.notFullyIdle === true || entry.fullyIdle === false);

  const isRunning =
    !isKilled &&
    (isRunningStatus || notFullyIdle || hasRunningSubagents);

  const hasDaemonTasks =
    !isKilled &&
    typeof entry.backgroundTaskCount === 'number' &&
    entry.backgroundTaskCount > 0;

  const termReason = String(entry.latestExecutorTerminationReason || '').trim().toUpperCase();
  const terminatedWithError = !isKilled && termReason.includes('ERROR');
  const terminatedByUserCancel =
    !isKilled && (termReason.includes('USER_CANCELED') || termReason.includes('CANCELED'));

  const isBlockingDrain = !isKilled && (isRunning || isWaitingOnUser);
  // Only auto-resume a root cascade whose own status is actively running (never an idle parent
  // that only has a detached subagent or background task finishing).
  const isResumeCandidate = !isKilled && !isSubagent && !isWaitingOnUser && isRunningStatus;

  return {
    status,
    isKilled,
    isSubagent,
    isRunning,
    isRunningStatus,
    isWaitingOnUser,
    hasRunningSubagents,
    notFullyIdle,
    hasDaemonTasks,
    terminatedWithError,
    terminatedByUserCancel,
    ...(rootId ? { rootConversationId: rootId } : {}),
    ...(parentId ? { parentConversationId: parentId } : {}),
    isBlockingDrain,
    isResumeCandidate
  };
}

export type CodexMidTurnBehavior = 'smart' | 'continue' | 'pause';
export type CodexSwitchMode = 'smart' | 'ghost' | 'remount';

export function isCodexAuthGateStatus(
  authStatus?: AuthHealthStatus | string | null
): boolean {
  const norm = String(authStatus || '').trim().toLowerCase();
  return norm === 'revoked' || norm === 'expired';
}

function classifyCodexTierBand(plan?: string | null): 'free' | 'paid' | 'unknown' {
  const norm = String(plan || '').trim().toUpperCase();
  if (!norm || norm === 'UNKNOWN' || norm === '--') return 'unknown';
  if (norm === 'FREE') return 'free';
  return 'paid';
}

/**
 * Decides whether a Codex live switch needs the 3-stage `authMode: null -> target` React
 * remount (which returns the Codex sidebar to the Chats list and wipes all TanStack Query
 * caches) or can perform a zero-remount Codex Ghost Cut (single non-null `account/updated`
 * that resets `models/list` and refetches `account/read` while keeping the user planted
 * directly inside the open chat or Goal):
 * - Auth-gate / auth-mode transitions (entering or leaving `RE-AUTH`, escaping a signed-out
 *   `/login` screen, or flipping between `chatgpt` OAuth and `apikey`) always remount cleanly,
 *   even in `ghost` mode.
 * - `ghost`: stay zero-remount inside the open chat on healthy same-auth-mode switches.
 * - `remount`: always run the full 3-stage remount pulse.
 * - `smart` (default): stay zero-remount inside the open chat on healthy same-capability
 *   (`Paid <-> Paid`, `Free <-> Free`) and unknown-tier switches; remount cleanly on confirmed
 *   `Paid <-> Free` tier jumps so account/tier caches refresh completely.
 */
export function resolveCodexRemountNeeded(
  mode: CodexSwitchMode | string | undefined,
  outgoingPlan?: string | null,
  targetPlan?: string | null,
  targetAuthStatus?: AuthHealthStatus | string | null,
  outgoingAuthStatus?: AuthHealthStatus | string | null,
  outgoingAuthMode?: 'chatgpt' | 'apikey' | null,
  targetAuthMode?: 'chatgpt' | 'apikey' | null,
  forceAuthGateRemount?: boolean
): boolean {
  if (
    forceAuthGateRemount === true ||
    isCodexAuthGateStatus(targetAuthStatus) ||
    isCodexAuthGateStatus(outgoingAuthStatus)
  ) {
    return true;
  }
  if (outgoingAuthMode && targetAuthMode && outgoingAuthMode !== targetAuthMode) {
    return true;
  }
  const normMode = String(mode || 'smart').trim().toLowerCase();
  if (normMode === 'ghost') return false;
  if (normMode === 'remount') return true;
  const outBand = classifyCodexTierBand(outgoingPlan);
  const targetBand = classifyCodexTierBand(targetPlan);
  return outBand !== 'unknown' && targetBand !== 'unknown' && outBand !== targetBand;
}

/**
 * Decides whether regular mid-turn Codex chats should invisibly auto-continue on Account B
 * after a live hot-swap (active Goals always continue natively via `thread/goal/set`):
 * - `continue`: always auto-continue regular mid-turn chats across every tier.
 * - `pause`: always settle regular mid-turn chats cleanly to `idle`.
 * - `smart` (default): auto-continue across Paid <-> Paid (Pro/Plus/Team/Enterprise/Edu/API Key),
 *   Free -> Paid, Free -> Free, and unknown tiers; pause cleanly to `idle` only on confirmed
 *   Paid -> Free downgrades.
 */
export function resolveCodexMidTurnAutoContinue(
  mode: CodexMidTurnBehavior | string | undefined,
  outgoingPlan?: string | null,
  targetPlan?: string | null
): boolean {
  const normMode = String(mode || 'smart').trim().toLowerCase();
  if (normMode === 'pause') return false;
  if (normMode === 'continue') return true;
  const outBand = classifyCodexTierBand(outgoingPlan);
  const targetBand = classifyCodexTierBand(targetPlan);
  return !(outBand === 'paid' && targetBand === 'free');
}

/**
 * Decides whether a regular Codex chat should auto-continue on Account B after a non-boundary
 * hot-swap (`isUsageLimitRecovery`: hard 0% `usageLimitExceeded` rejected at request admission
 * with zero partial assistant text; `isStreamingAgentProse`: an uncompleted `agentMessage` is
 * currently streaming mid-sentence on screen where `codex.exe` `discard_partial_items` drops it):
 * - `pause`: never auto-continues regular chats (active Goals still continue).
 * - `continue`: always auto-continues regular chats across every tier and phase.
 * - `smart` (default): auto-continues across compatible tiers (pausing on `Paid -> Free`) on
 *   hard 0% `usageLimitExceeded` AND on manual `Cut Now` while the model is working/reasoning/
 *   running tools (`!isStreamingAgentProse`), while settling honestly to `"You stopped"` when
 *   interrupting mid-sentence prose (`isStreamingAgentProse === true`) to prevent duplicate replies.
 */
export function resolveCodexForcedCutAutoContinue(
  mode: CodexMidTurnBehavior | string | undefined,
  outgoingPlan?: string | null,
  targetPlan?: string | null,
  isUsageLimitRecovery = false,
  isStreamingAgentProse = false
): boolean {
  const normMode = String(mode || 'smart').trim().toLowerCase();
  if (normMode === 'pause') return false;
  if (normMode === 'continue') return true;
  if (!isUsageLimitRecovery && isStreamingAgentProse) return false;
  return resolveCodexMidTurnAutoContinue(normMode, outgoingPlan, targetPlan);
}

export const FAILOVER_DEFAULT_THRESHOLD_PCT = 5;
export const FAILOVER_MIN_THRESHOLD_PCT = 1;
export const FAILOVER_MAX_THRESHOLD_PCT = 15;

export function clampFailoverThreshold(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return FAILOVER_DEFAULT_THRESHOLD_PCT;
  }
  const rounded = Math.round(raw);
  return Math.max(FAILOVER_MIN_THRESHOLD_PCT, Math.min(FAILOVER_MAX_THRESHOLD_PCT, rounded));
}

export type FailoverIneligibleKind =
  | 'active'
  | 'tier'
  | 'apikey'
  | 'auth'
  | 'cli'
  | 'unknown-plan';

export type FailoverQuotaState =
  | 'ready'
  | 'partial-gemini'
  | 'partial-claude'
  | 'waiting'
  | 'unknown';

export interface FailoverEligibilityResult {
  eligible: boolean;
  reason?: string;
  ineligibleKind?: FailoverIneligibleKind;
  showDisabledButton?: boolean;
  sharedCliWarning?: boolean;
  cliPaused?: boolean;
}

export interface StandbyFailoverReadiness {
  state: FailoverQuotaState;
  hasHeadroomNow: boolean;
  resetEta?: string;
  chipLabel?: string;
  hoverTag: FailoverQuotaState;
  detail: string;
}

/**
 * Evaluates whether a standby profile can join or execute on the Autopilot Relay Rail
 * for the current active session:
 * - Confirmed tier mismatches (`Paid -> Free` on Antigravity; `Paid <-> Free` on Codex) and
 *   `API Key` sessions/candidates are always excluded (`showDisabledButton` unset -> hidden).
 * - Temporarily blocked matching-tier standbys (`RE-AUTH`, `VERIFY NEEDED`, Codex `CLI CLAIMED`,
 *   or unconfirmed `UNKNOWN` plan) return `showDisabledButton: true` so Cockpit renders a
 *   greyed-out `+ Relay` button with an explanatory tooltip instead of hiding it.
 * - Antigravity `CLI CLAIMED` standbys stay eligible (multi-use Google refresh tokens) with
 *   `sharedCliWarning: true` so pre-flight checks verify live headroom before cutting.
 */
export function pickKnownPlan(...vals: Array<string | null | undefined>): string | null {
  for (const v of vals) {
    const norm = String(v || '').trim().toUpperCase();
    if (norm && norm !== 'UNKNOWN' && norm !== '--') {
      return v!;
    }
  }
  return null;
}

export function isProfileEligibleForFailoverRail(options: {
  provider: ActiveProviderId;
  activeProfile: ProfileMetadata | null;
  activePlan?: string | null;
  activeAuthMode?: 'chatgpt' | 'apikey' | null;
  candidate: ProfileMetadata;
  claimedProfileIds?: ReadonlySet<string> | readonly string[] | null;
}): FailoverEligibilityResult {
  const { provider, activeProfile, candidate } = options;
  if (activeProfile && candidate.id === activeProfile.id) {
    return {
      eligible: false,
      ineligibleKind: 'active',
      reason: 'Already active in the IDE.'
    };
  }

  const claimedSet =
    options.claimedProfileIds instanceof Set
      ? options.claimedProfileIds
      : new Set(options.claimedProfileIds || []);
  const isClaimed = claimedSet.has(candidate.id);

  if (provider === 'antigravity') {
    const activePlan = pickKnownPlan(
      options.activePlan,
      activeProfile?.planOverride,
      activeProfile?.cachedQuota?.plan
    );
    const candidatePlan = pickKnownPlan(candidate.planOverride, candidate.cachedQuota?.plan);
    const activeBand = classifyAntigravityTierCapability(activePlan);
    const candidateBand = classifyAntigravityTierCapability(candidatePlan);
    if (activeBand === 'paid' && candidateBand === 'free') {
      return {
        eligible: false,
        ineligibleKind: 'tier',
        reason: 'Free accounts cannot back up Paid Antigravity sessions.'
      };
    }
    if (isAntigravityAuthGateStatus(candidate.authStatus)) {
      return {
        eligible: false,
        ineligibleKind: 'auth',
        showDisabledButton: true,
        reason:
          candidate.authStatus === 'unverified'
            ? 'Verify this account before using it on the Relay Rail.'
            : 'Re-authenticate this account before using it on the Relay Rail.'
      };
    }
    if (candidateBand === 'unknown' && activeBand !== 'free') {
      return {
        eligible: false,
        ineligibleKind: 'unknown-plan',
        showDisabledButton: true,
        reason: 'Refresh limits to confirm this account plan tier before using it on the Relay Rail.'
      };
    }
    if (activeBand === 'unknown' && candidateBand === 'free') {
      return {
        eligible: false,
        ineligibleKind: 'unknown-plan',
        showDisabledButton: true,
        reason: 'Refresh limits to confirm the active plan tier before using a Free backup.'
      };
    }
    return {
      eligible: true,
      ...(isClaimed ? { sharedCliWarning: true } : {})
    };
  }

  const activePlanRaw = pickKnownPlan(
    options.activePlan,
    activeProfile?.planOverride,
    activeProfile?.cachedQuota?.plan
  );
  const candidatePlanRaw = pickKnownPlan(candidate.planOverride, candidate.cachedQuota?.plan);
  const activeAuthMode = options.activeAuthMode || activeProfile?.authMode || null;
  const activeIsApiKey =
    activeAuthMode === 'apikey' || String(activePlanRaw || '').trim().toUpperCase() === 'API_KEY';
  if (activeIsApiKey) {
    return {
      eligible: false,
      ineligibleKind: 'apikey',
      reason: 'API Key sessions have no quota pools for Autopilot.'
    };
  }
  const candIsApiKey =
    candidate.authMode === 'apikey' ||
    String(candidatePlanRaw || '').trim().toUpperCase() === 'API_KEY';
  if (candIsApiKey) {
    return {
      eligible: false,
      ineligibleKind: 'apikey',
      reason: 'API Key profiles cannot join the Codex Relay Rail.'
    };
  }

  const activeBand = classifyCodexTierBand(activePlanRaw);
  const candidateBand = classifyCodexTierBand(candidatePlanRaw);
  if (activeBand !== 'unknown' && candidateBand !== 'unknown' && activeBand !== candidateBand) {
    return {
      eligible: false,
      ineligibleKind: 'tier',
      reason:
        activeBand === 'paid'
          ? 'Free accounts cannot back up Paid Codex sessions.'
          : 'Only matching Codex tiers can join this Relay Rail.'
    };
  }

  if (isCodexAuthGateStatus(candidate.authStatus)) {
    return {
      eligible: false,
      ineligibleKind: 'auth',
      showDisabledButton: true,
      reason: 'Re-authenticate this account before using it on the Relay Rail.'
    };
  }

  if (candidateBand === 'unknown') {
    return {
      eligible: false,
      ineligibleKind: 'unknown-plan',
      showDisabledButton: true,
      reason: 'Refresh limits to confirm this account plan tier before using it on the Relay Rail.'
    };
  }

  if (activeBand === 'unknown') {
    return {
      eligible: false,
      ineligibleKind: 'unknown-plan',
      showDisabledButton: true,
      reason: 'Refresh limits to confirm the active Codex plan tier before using the Relay Rail.'
    };
  }

  if (isClaimed) {
    return {
      eligible: false,
      ineligibleKind: 'cli',
      showDisabledButton: true,
      cliPaused: true,
      reason: 'Paused while Codex CLI terminal is active (protects single-use Refresh Token Rotation).'
    };
  }

  return { eligible: true };
}

export function formatFailoverResetEta(
  resetIsoOrMs: string | number | undefined,
  now = Date.now()
): string | undefined {
  if (resetIsoOrMs === undefined || resetIsoOrMs === null) return undefined;
  let targetMs = NaN;
  if (typeof resetIsoOrMs === 'number') {
    targetMs = resetIsoOrMs;
  } else if (typeof resetIsoOrMs === 'string') {
    const trimmed = resetIsoOrMs.trim();
    if (!trimmed) return undefined;
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) {
      targetMs = parsed;
    } else if (/^(?:<\s*1m|\d+\s*[dhm](?:\s+\d+\s*[hm])?)$/i.test(trimmed)) {
      return trimmed;
    }
  }
  if (!Number.isFinite(targetMs)) return undefined;
  const diffSec = Math.round((targetMs - now) / 1000);
  if (diffSec <= 0) return undefined;
  const totalMins = Math.ceil(diffSec / 60);
  if (totalMins < 1) return '<1m';
  if (totalMins < 60) return `${totalMins}m`;
  const totalHours = Math.floor(totalMins / 60);
  const remMins = totalMins % 60;
  if (totalHours < 24) {
    return remMins > 0 ? `${totalHours}h ${remMins}m` : `${totalHours}h`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

/**
 * Maps an Antigravity model ID (e.g. `MODEL_PLACEHOLDER_M535` from `JetboxSubscribeToState`
 * `appState.lastSelectedAgentModel` or `GetUserStatus` `defaultOverrideModelConfig`) onto its
 * quota pool family (`'gemini'` vs `'claude'`) using `GetUserStatus`'s `clientModelConfigs`.
 */
export function resolveAntigravityModelPool(
  modelId: string | null | undefined,
  clientModelConfigs?: ReadonlyArray<{
    label?: string;
    modelOrAlias?: { model?: string; alias?: string };
  }> | null,
  options?: {
    hasStandaloneCarbonPool?: boolean;
  }
): AntigravityModelPool | null {
  const target = String(modelId || '').trim();
  if (!target) return null;
  const hasStandaloneCarbon = Boolean(options?.hasStandaloneCarbonPool);
  const classifyText = (raw: string): AntigravityModelPool | null => {
    const lower = raw.toLowerCase();
    if (hasStandaloneCarbon && lower.includes('carbon')) {
      return null;
    }
    if (/(?:claude|opus|sonnet|haiku|anthropic|gpt)/i.test(lower)) {
      return 'claude';
    }
    if (/(?:gemini|orchestrator|neon|carbon|helium|hydrogen|flash|argon)/i.test(lower)) {
      return 'gemini';
    }
    return null;
  };
  if (Array.isArray(clientModelConfigs) && clientModelConfigs.length > 0) {
    const matched = clientModelConfigs.find(
      (cfg) =>
        cfg?.modelOrAlias?.model === target ||
        cfg?.modelOrAlias?.alias === target
    );
    if (matched?.label) {
      const fromLabel = classifyText(matched.label);
      if (fromLabel) return fromLabel;
    }
  }
  return classifyText(target);
}

/**
 * Window-agnostic standby readiness for Cockpit cards, Relay Rail chips, Hover pills,
 * and Relay test pre-checks. Works identically across dual-window (`5h + 7d`) and
 * single-window (`7d`-only, `24h`-only, `5h`-only) plans without ever assuming `5h` exists.
 * On Antigravity Paid, when `activeModelPool` (`'gemini'` | `'claude'`) is known, a standby
 * must have headroom above `thresholdPct` on THAT active pool (zero cross-family swaps).
 */
export function assessStandbyFailoverReadiness(options: {
  provider: ActiveProviderId;
  candidate: ProfileMetadata;
  thresholdPct: number;
  activeModelPool?: AntigravityModelPool | null;
  now?: number;
  metricOverride?: CachedQuotaMetric | null;
  normalizeCodexMetric?: (
    metric: CachedQuotaMetric | undefined,
    authMode?: 'chatgpt' | 'apikey'
  ) => CachedQuotaMetric | undefined;
}): StandbyFailoverReadiness {
  const floor = clampFailoverThreshold(options.thresholdPct);
  const now = options.now ?? Date.now();
  const { provider, candidate } = options;

  if (provider === 'codex') {
    const isBusted = isCodexAuthGateStatus(candidate.authStatus);
    const rawMetric = options.metricOverride ?? candidate.cachedQuota;
    let m: CachedQuotaMetric | undefined;
    if (isBusted) {
      m = codexMetricForDisplay(rawMetric, candidate.authMode);
    } else if (options.normalizeCodexMetric) {
      m = options.normalizeCodexMetric(rawMetric, candidate.authMode);
    } else {
      const base = codexMetricForDisplay(rawMetric, candidate.authMode);
      if (base) {
        const healed: CachedQuotaMetric = { ...base };
        if (typeof healed.codex5hResetAtMs === 'number' && healed.codex5hResetAtMs > 0 && healed.codex5hResetAtMs <= now) {
          healed.codex5h = '100%';
          healed.codex5hReset = undefined;
        }
        if (typeof healed.codex7dResetAtMs === 'number' && healed.codex7dResetAtMs > 0 && healed.codex7dResetAtMs <= now) {
          healed.codex7d = '100%';
          healed.codex7dReset = undefined;
        }
        m = healed;
      }
    }
    if (!m || m.plan === 'API_KEY') {
      return {
        state: 'unknown',
        hasHeadroomNow: false,
        chipLabel: 'CHECK',
        hoverTag: 'unknown',
        detail: 'Refresh limits to verify quota before adding to Relay Rail.'
      };
    }
    const layout = resolveCodexWindowLayout(m, candidate.planOverride || m.plan);
    if (layout.effectivePct === null) {
      return {
        state: 'unknown',
        hasHeadroomNow: false,
        chipLabel: 'CHECK',
        hoverTag: 'unknown',
        detail: 'Refresh limits to verify quota before adding to Relay Rail.'
      };
    }
    if (layout.effectivePct <= floor) {
      // Recovery requires every depleted active window to reset -> pick the LATEST reset among depleted windows,
      // comparing both numeric epoch timestamps and relative countdown strings symmetrically.
      const parseRelativeEtaMs = (val: string): number => {
        const trimmed = val.trim().toLowerCase();
        if (trimmed === '<1m' || trimmed === '< 1m') return 30_000;
        let totalMs = 0;
        for (const match of trimmed.matchAll(/(\d+)\s*([dhm])/g)) {
          const n = Number(match[1]);
          const unit = match[2];
          if (unit === 'd') totalMs += n * 86_400_000;
          else if (unit === 'h') totalMs += n * 3_600_000;
          else if (unit === 'm') totalMs += n * 60_000;
        }
        return totalMs;
      };
      const blockingResets: Array<{ targetMs: number; raw: number | string }> = [];
      if (layout.has5h && layout.pct5h !== null && layout.pct5h <= floor) {
        if (typeof m.codex5hResetAtMs === 'number' && m.codex5hResetAtMs > now) {
          blockingResets.push({ targetMs: m.codex5hResetAtMs, raw: m.codex5hResetAtMs });
        } else if (layout.reset5h) {
          const parsed = Date.parse(layout.reset5h);
          const relMs = Number.isFinite(parsed) ? parsed : now + parseRelativeEtaMs(layout.reset5h);
          blockingResets.push({ targetMs: relMs, raw: layout.reset5h });
        }
      }
      if (layout.has7d && layout.pct7d !== null && layout.pct7d <= floor) {
        const promotedResetAtMs =
          typeof m.codex7dResetAtMs === 'number' && m.codex7dResetAtMs > now
            ? m.codex7dResetAtMs
            : !layout.has5h &&
                typeof m.codex5hWindowMins === 'number' &&
                m.codex5hWindowMins >= 1440 &&
                typeof m.codex5hResetAtMs === 'number' &&
                m.codex5hResetAtMs > now
              ? m.codex5hResetAtMs
              : undefined;
        if (promotedResetAtMs !== undefined) {
          blockingResets.push({ targetMs: promotedResetAtMs, raw: promotedResetAtMs });
        } else if (layout.reset7d) {
          const parsed = Date.parse(layout.reset7d);
          const relMs = Number.isFinite(parsed) ? parsed : now + parseRelativeEtaMs(layout.reset7d);
          blockingResets.push({ targetMs: relMs, raw: layout.reset7d });
        }
      }
      blockingResets.sort((a, b) => b.targetMs - a.targetMs);
      const controllingReset = blockingResets[0]?.raw;
      const resetEta = formatFailoverResetEta(controllingReset, now);
      return {
        state: 'waiting',
        hasHeadroomNow: false,
        ...(resetEta ? { resetEta } : {}),
        chipLabel: resetEta ? `WAIT · ${resetEta}` : 'WAIT',
        hoverTag: 'waiting',
        detail: `Currently ${layout.effectivePct}%${resetEta ? ` (resets in ${resetEta})` : ''} - available for Relay once quota recovers.`
      };
    }
    return {
      state: 'ready',
      hasHeadroomNow: true,
      hoverTag: 'ready',
      detail: `Ready (${layout.effectivePct}% headroom).`
    };
  }

  // Antigravity
  const isBusted = isAntigravityAuthGateStatus(candidate.authStatus);
  const rawMetric = options.metricOverride ?? candidate.cachedQuota;
  if (!rawMetric) {
    return {
      state: 'unknown',
      hasHeadroomNow: false,
      chipLabel: 'CHECK',
      hoverTag: 'unknown',
      detail: 'Refresh limits to verify quota before adding to Relay Rail.'
    };
  }
  const planHint = candidate.planOverride || rawMetric.plan || null;
  const planUpper = String(planHint || '').trim().toUpperCase();
  const isFree = planUpper === 'FREE';
  const m = isBusted ? rawMetric : healExpiredAntigravityMetricCore(rawMetric, planHint);
  const gWin = resolveAntigravityPoolWindows(m, 'gemini');
  const cWin = isFree ? null : resolveAntigravityPoolWindows(m, 'claude');
  const gPct = gWin.effectivePct;
  const cPct = isFree ? null : (cWin?.effectivePct ?? null);
  const activePool = !isFree ? (options.activeModelPool ?? null) : null;

  if (gPct === null && cPct === null) {
    return {
      state: 'unknown',
      hasHeadroomNow: false,
      chipLabel: 'CHECK',
      hoverTag: 'unknown',
      detail: 'Refresh limits to verify quota before adding to Relay Rail.'
    };
  }

  const blockingResetMsForPool = (win: AntigravityPoolWindows | null): number | undefined => {
    if (!win) return undefined;
    const msList: number[] = [];
    const pushIso = (iso?: string): void => {
      if (!iso) return;
      const ms = Date.parse(iso);
      if (Number.isFinite(ms) && ms > now) msList.push(ms);
    };
    if (win.has5h && !win.is5hCappedBy7d && win.pct5h !== null && win.pct5h <= floor) {
      pushIso(win.reset5h);
    }
    if (win.has7d && win.pct7d !== null && win.pct7d <= floor) {
      pushIso(win.reset7d);
    }
    if (msList.length === 0 && win.effectivePct !== null && win.effectivePct <= floor) {
      pushIso(win.effectiveReset);
    }
    return msList.length > 0 ? Math.max(...msList) : undefined;
  };

  const gOk = gPct !== null && gPct > floor;
  const cOk = cPct !== null && cPct > floor;

  // Paid standby missing telemetry for the specifically active model family -> require refresh
  if (activePool === 'claude' && cPct === null) {
    return {
      state: 'unknown',
      hasHeadroomNow: false,
      chipLabel: 'CHECK',
      hoverTag: 'unknown',
      detail: 'Refresh limits to verify Claude quota before adding to Relay Rail.'
    };
  }
  if (activePool === 'gemini' && gPct === null) {
    return {
      state: 'unknown',
      hasHeadroomNow: false,
      chipLabel: 'CHECK',
      hoverTag: 'unknown',
      detail: 'Refresh limits to verify Gemini quota before adding to Relay Rail.'
    };
  }

  // Single-pool profile (Free, or Paid where only the needed/available pool has telemetry)
  if (isFree || cPct === null || gPct === null) {
    const activeWin = gPct !== null ? gWin : cWin;
    const activePct = gPct !== null ? gPct : cPct!;
    if (activePct <= floor) {
      const resetMs = blockingResetMsForPool(activeWin);
      const resetEta = formatFailoverResetEta(resetMs, now);
      return {
        state: 'waiting',
        hasHeadroomNow: false,
        ...(resetEta ? { resetEta } : {}),
        chipLabel: resetEta ? `WAIT · ${resetEta}` : 'WAIT',
        hoverTag: 'waiting',
        detail: `Currently ${activePct}%${resetEta ? ` (resets in ${resetEta})` : ''} - available for Relay once quota recovers.`
      };
    }
    return {
      state: 'ready',
      hasHeadroomNow: true,
      hoverTag: 'ready',
      detail: `Ready (${activePct}% headroom).`
    };
  }

  // Paid dual-pool profile (both Gemini and Claude telemetry present)
  if (gOk && cOk) {
    return {
      state: 'ready',
      hasHeadroomNow: true,
      hoverTag: 'ready',
      detail: `Ready (Gemini ${gPct}%, Claude ${cPct}%).`
    };
  }

  const gResetMs = blockingResetMsForPool(gWin);
  const cResetMs = blockingResetMsForPool(cWin);
  const gEta = formatFailoverResetEta(gResetMs, now);
  const cEta = formatFailoverResetEta(cResetMs, now);

  // Active-model-aware matching (zero cross-family Claude <-> Gemini swaps)
  if (activePool === 'gemini') {
    if (gOk && !cOk) {
      return {
        state: 'partial-gemini',
        hasHeadroomNow: true,
        ...(cEta ? { resetEta: cEta } : {}),
        chipLabel: 'G ONLY',
        hoverTag: 'partial-gemini',
        detail: `Ready for Gemini (${gPct}%). Claude is ${cPct}%${cEta ? ` (resets in ${cEta})` : ''} if you switch models later.`
      };
    }
    if (!gOk && cOk) {
      return {
        state: 'waiting',
        hasHeadroomNow: false,
        ...(gEta ? { resetEta: gEta } : {}),
        chipLabel: gEta ? `WAIT · G ${gEta}` : 'WAIT · G',
        hoverTag: 'waiting',
        detail: `Gemini is ${gPct}%${gEta ? ` (resets in ${gEta})` : ''} - active model is Gemini. Claude (${cPct}%) cannot back up a Gemini run.`
      };
    }
    return {
      state: 'waiting',
      hasHeadroomNow: false,
      ...(gEta ? { resetEta: gEta } : {}),
      chipLabel: gEta ? `WAIT · ${gEta}` : 'WAIT',
      hoverTag: 'waiting',
      detail: `Gemini is ${gPct}%${gEta ? ` (resets in ${gEta})` : ''}, Claude ${cPct}%${cEta ? ` (${cEta})` : ''} - available for Relay once Gemini resets.`
    };
  }

  if (activePool === 'claude') {
    if (cOk && !gOk) {
      return {
        state: 'partial-claude',
        hasHeadroomNow: true,
        ...(gEta ? { resetEta: gEta } : {}),
        chipLabel: 'C ONLY',
        hoverTag: 'partial-claude',
        detail: `Ready for Claude (${cPct}%). Gemini is ${gPct}%${gEta ? ` (resets in ${gEta})` : ''} if you switch models later.`
      };
    }
    if (!cOk && gOk) {
      return {
        state: 'waiting',
        hasHeadroomNow: false,
        ...(cEta ? { resetEta: cEta } : {}),
        chipLabel: cEta ? `WAIT · C ${cEta}` : 'WAIT · C',
        hoverTag: 'waiting',
        detail: `Claude is ${cPct}%${cEta ? ` (resets in ${cEta})` : ''} - active model is Claude. Gemini (${gPct}%) cannot back up a Claude run.`
      };
    }
    return {
      state: 'waiting',
      hasHeadroomNow: false,
      ...(cEta ? { resetEta: cEta } : {}),
      chipLabel: cEta ? `WAIT · ${cEta}` : 'WAIT',
      hoverTag: 'waiting',
      detail: `Claude is ${cPct}%${cEta ? ` (resets in ${cEta})` : ''}, Gemini ${gPct}%${gEta ? ` (${gEta})` : ''} - available for Relay once Claude resets.`
    };
  }

  // Offline / legacy agy fallback (`activeModelPool == null`): pool-neutral partial cue
  if (gOk && !cOk) {
    return {
      state: 'partial-gemini',
      hasHeadroomNow: true,
      ...(cEta ? { resetEta: cEta } : {}),
      chipLabel: 'G ONLY',
      hoverTag: 'partial-gemini',
      detail: `Ready for Gemini (${gPct}%), waiting on Claude (${cPct}%${cEta ? `, resets in ${cEta}` : ''}).`
    };
  }
  if (!gOk && cOk) {
    return {
      state: 'partial-claude',
      hasHeadroomNow: true,
      ...(gEta ? { resetEta: gEta } : {}),
      chipLabel: 'C ONLY',
      hoverTag: 'partial-claude',
      detail: `Ready for Claude (${cPct}%), waiting on Gemini (${gPct}%${gEta ? `, resets in ${gEta}` : ''}).`
    };
  }

  // Both Gemini and Claude are <= floor with unknown active model: earliest pool recovery.
  const soonestMs =
    gResetMs !== undefined && cResetMs !== undefined
      ? Math.min(gResetMs, cResetMs)
      : gResetMs ?? cResetMs;
  const resetEta = formatFailoverResetEta(soonestMs, now);
  const detailParts: string[] = [];
  detailParts.push(`Gemini ${gPct}%${gEta ? ` (${gEta})` : ''}`);
  detailParts.push(`Claude ${cPct}%${cEta ? ` (${cEta})` : ''}`);
  return {
    state: 'waiting',
    hasHeadroomNow: false,
    ...(resetEta ? { resetEta } : {}),
    chipLabel: resetEta ? `WAIT · ${resetEta}` : 'WAIT',
    hoverTag: 'waiting',
    detail: `Currently ${detailParts.join(', ')} - available for Relay once quota recovers.`
  };
}

/**
 * Returns true when a cached quota snapshot had a DEPLETED (or unconfirmed locally healed)
 * primary reset timestamp pass AFTER its last server fetch (`updatedAt < resetMs <= now`).
 * Confirmed healthy windows (`rawPct > floor`) and unrelated pools are never flagged so an
 * offline probe timeout never strands a confirmed healthy standby.
 */
export function hasUnconfirmedExpiredReset(
  provider: ActiveProviderId,
  rawMetric: CachedQuotaMetric | null | undefined,
  now = Date.now(),
  options?: {
    thresholdPct?: number;
    triggeredPoolKey?: string | null;
    plan?: string | null;
  }
): boolean {
  if (!rawMetric) return false;
  const floor = clampFailoverThreshold(options?.thresholdPct ?? FAILOVER_DEFAULT_THRESHOLD_PCT);
  const updatedAt = typeof rawMetric.updatedAt === 'number' ? rawMetric.updatedAt : 0;
  const isFreshSnapshot = updatedAt > 0 && now - updatedAt <= 90_000;
  const crossedSinceFetch = (ms: number | undefined): boolean =>
    typeof ms === 'number' && Number.isFinite(ms) && ms > 0 && ms <= now && updatedAt < ms;

  if (provider === 'codex') {
    const preHeal = (rawMetric as any).__codexPreHeal as
      | { pct5h: number | null; pct7d: number | null }
      | undefined;
    const rawPct7d = preHeal ? preHeal.pct7d : percentFromText(rawMetric.codex7d);
    if (
      isFreshSnapshot &&
      rawPct7d !== null &&
      rawPct7d !== undefined &&
      rawPct7d <= floor &&
      typeof rawMetric.codex7dResetAtMs === 'number' &&
      rawMetric.codex7dResetAtMs > now
    ) {
      // Freshly confirmed 7d-capped account stays depleted even if a shorter 5h window rolled over.
      return false;
    }
    const isWindowUnconfirmed = (
      resetMs: number | undefined,
      prePct: number | null | undefined,
      currentText: string | undefined
    ): boolean => {
      if (!crossedSinceFetch(resetMs)) return false;
      if (preHeal) {
        return prePct === null || prePct === undefined || prePct <= floor;
      }
      const currPct = percentFromText(currentText);
      // Without __codexPreHeal metadata (e.g. a synthetic or already-healed snapshot), treat
      // missing, <= floor, or locally promoted 100% as unconfirmed while leaving confirmed 50-99% alone.
      return currPct === null || currPct <= floor || currPct === 100;
    };
    return (
      isWindowUnconfirmed(rawMetric.codex5hResetAtMs, preHeal?.pct5h, rawMetric.codex5h) ||
      isWindowUnconfirmed(rawMetric.codex7dResetAtMs, preHeal?.pct7d, rawMetric.codex7d)
    );
  }

  const parseIso = (iso?: string): number | undefined => {
    if (!iso) return undefined;
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? ms : undefined;
  };
  const isAgyWindowUnconfirmed = (iso: string | undefined, rawText: string | undefined): boolean => {
    if (!crossedSinceFetch(parseIso(iso))) return false;
    const pct = percentFromText(rawText);
    return pct === null || pct <= floor;
  };

  const planUpper = String(options?.plan || rawMetric.plan || '').trim().toUpperCase();
  const poolKey = options?.triggeredPoolKey ?? null;
  const checkGemini = poolKey !== 'claude';
  const checkClaude = poolKey !== 'gemini' && planUpper !== 'FREE';

  const g7dMs = parseIso(rawMetric.gemini7dReset);
  const g7dPct = percentFromText(rawMetric.gemini7d);
  const gemini7dFreshlyCapped =
    isFreshSnapshot && g7dPct !== null && g7dPct <= floor && g7dMs !== undefined && g7dMs > now;

  if (
    checkGemini &&
    !gemini7dFreshlyCapped &&
    (isAgyWindowUnconfirmed(rawMetric.gemini5hReset, rawMetric.gemini5h) ||
      isAgyWindowUnconfirmed(rawMetric.gemini7dReset, rawMetric.gemini7d) ||
      isAgyWindowUnconfirmed(rawMetric.geminiReset, rawMetric.gemini))
  ) {
    return true;
  }

  const c7dMs = parseIso(rawMetric.claude7dReset);
  const c7dPct = percentFromText(rawMetric.claude7d);
  const claude7dFreshlyCapped =
    isFreshSnapshot && c7dPct !== null && c7dPct <= floor && c7dMs !== undefined && c7dMs > now;

  if (
    checkClaude &&
    !claude7dFreshlyCapped &&
    (isAgyWindowUnconfirmed(rawMetric.claude5hReset, rawMetric.claude5h) ||
      isAgyWindowUnconfirmed(rawMetric.claude7dReset, rawMetric.claude7d) ||
      isAgyWindowUnconfirmed(rawMetric.claudeReset, rawMetric.claudeGpt))
  ) {
    return true;
  }
  return false;
}

export function sanitizeFailoverRailQueue(options: {
  rawQueue: readonly string[] | undefined | null;
  profiles: readonly ProfileMetadata[];
  activeProfileId: string | null;
}): string[] {
  if (!Array.isArray(options.rawQueue) || options.rawQueue.length === 0) {
    return [];
  }
  const validIds = new Set(options.profiles.map((p) => p.id));
  const out: string[] = [];
  const seen = new Set<string>();
  for (const rawId of options.rawQueue) {
    if (typeof rawId !== 'string') continue;
    const id = rawId.trim();
    if (!id || seen.has(id)) continue;
    if (options.activeProfileId && id === options.activeProfileId) continue;
    if (!validIds.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export interface FailoverPoolSnapshot {
  pools: Record<string, number>;
  labels: Record<string, string>;
}

/**
 * Extracts active live remaining percentages per independent pool for edge-triggered
 * depletion detection. Never falls back to stale disk snapshots when live readings are absent.
 */
export function resolveFailoverPoolSnapshot(options: {
  provider: ActiveProviderId;
  activeProfile: ProfileMetadata | null;
  activeEmail?: string | null;
  activeAuthStatus?: AuthHealthStatus | null;
  activeAuthMode?: 'chatgpt' | 'apikey' | null;
  liveMetrics?: CachedQuotaMetric | null;
  liveSummary?: QuotaSummary | null;
  normalizeCodexMetric?: (
    metric: CachedQuotaMetric | undefined,
    authMode?: 'chatgpt' | 'apikey'
  ) => CachedQuotaMetric | undefined;
}): FailoverPoolSnapshot {
  const pools: Record<string, number> = {};
  const labels: Record<string, string> = {};
  const { provider, activeProfile, liveMetrics, liveSummary } = options;

  if (provider === 'antigravity') {
    if (isAntigravityAuthGateStatus(options.activeAuthStatus || activeProfile?.authStatus)) {
      return { pools, labels };
    }
    const targetEmail = options.activeEmail || activeProfile?.email || null;
    const validSummary =
      liveSummary &&
      (!liveSummary.email || !targetEmail || quotaMatchesIdentity(liveSummary.email, targetEmail))
        ? liveSummary
        : null;
    if (!liveMetrics && !validSummary) {
      return { pools, labels };
    }
    const effectivePlan = (
      activeProfile?.planOverride ||
      validSummary?.planTier ||
      liveMetrics?.plan ||
      activeProfile?.cachedQuota?.plan ||
      'FREE'
    ).toUpperCase();
    const isFree = effectivePlan === 'FREE';

    const healedLiveMetrics = liveMetrics
      ? healExpiredAntigravityMetricCore(liveMetrics, effectivePlan) || liveMetrics
      : null;

    let gPct = healedLiveMetrics ? percentFromText(healedLiveMetrics.gemini) : null;
    let cPct = !isFree && healedLiveMetrics ? percentFromText(healedLiveMetrics.claudeGpt) : null;

    if (validSummary && validSummary.groups.length > 0) {
      const summaryIsFresher = Boolean(
        validSummary.fetchedAt &&
          validSummary.fetchedAt > (healedLiveMetrics?.updatedAt || 0)
      );
      const minGroupPct = (pred: (lower: string) => boolean): number | null => {
        const vals = validSummary.groups
          .filter((g) => pred((g.displayName || '').toLowerCase()))
          .flatMap((g) => g.buckets || [])
          .filter((b) => !b.disabled)
          .map((b) => percentFromFraction(b.remainingFraction))
          .filter((n): n is number => n !== null);
        return vals.length > 0 ? Math.min(...vals) : null;
      };
      if (gPct === null || summaryIsFresher) {
        const liveG = minGroupPct(
          (l) => l.includes('gemini') && !l.includes('argon') && !l.includes('carbon')
        );
        if (liveG !== null) gPct = liveG;
      }
      if (!isFree && (cPct === null || summaryIsFresher)) {
        const liveC = minGroupPct((l) => l.includes('claude') || l.includes('gpt'));
        if (liveC !== null) cPct = liveC;
      }
    }

    if (gPct !== null) {
      pools.gemini = gPct;
      labels.gemini = 'Gemini';
    }
    if (!isFree && cPct !== null) {
      pools.claude = cPct;
      labels.claude = 'Claude & GPT';
    }
    return { pools, labels };
  }

  // Codex
  if (isCodexAuthGateStatus(options.activeAuthStatus || activeProfile?.authStatus)) {
    return { pools, labels };
  }
  const authMode = options.activeAuthMode || activeProfile?.authMode;
  if (authMode === 'apikey' || liveMetrics?.plan === 'API_KEY') {
    return { pools, labels };
  }
  if (!liveMetrics) {
    return { pools, labels };
  }
  const normalized = options.normalizeCodexMetric
    ? options.normalizeCodexMetric(liveMetrics, authMode)
    : codexMetricForDisplay(liveMetrics, authMode);
  if (!normalized || normalized.plan === 'API_KEY') {
    return { pools, labels };
  }
  const layout = resolveCodexWindowLayout(normalized, normalized.plan);
  if (layout.pct5h !== null) {
    pools.codex5h = layout.pct5h;
    labels.codex5h = layout.singleWindowKind === 'primary' ? 'Primary Pool' : '5h Window';
  }
  if (layout.pct7d !== null) {
    pools.codex7d = layout.pct7d;
    labels.codex7d = layout.singleWindowKind === 'daily' ? '24h Window' : '7d Weekly';
  }
  return { pools, labels };
}

export interface FailoverDepletionTrigger {
  poolKey: string;
  poolLabel: string;
  prevPct: number;
  currPct: number;
}

/**
 * Edge-triggered depletion check: only fires when a pool actively burns downward
 * (`curr <= thresholdPct && curr < prev`). Never triggers on startup/baseline or on
 * a static 0% pool while another healthy pool is being used.
 */
export function detectFailoverDepletionTrigger(options: {
  thresholdPct: number;
  previousPools: Readonly<Record<string, number>> | null | undefined;
  currentSnapshot: FailoverPoolSnapshot;
}): FailoverDepletionTrigger | null {
  const { previousPools, currentSnapshot } = options;
  if (!previousPools) return null;
  const floor = clampFailoverThreshold(options.thresholdPct);
  let winner: FailoverDepletionTrigger | null = null;
  for (const [poolKey, currPct] of Object.entries(currentSnapshot.pools)) {
    if (typeof currPct !== 'number' || !Number.isFinite(currPct)) continue;
    const prevPct = previousPools[poolKey];
    if (typeof prevPct !== 'number' || !Number.isFinite(prevPct)) continue;
    if (currPct <= floor && currPct < prevPct) {
      const candidate: FailoverDepletionTrigger = {
        poolKey,
        poolLabel: currentSnapshot.labels[poolKey] || poolKey,
        prevPct,
        currPct
      };
      if (
        !winner ||
        candidate.currPct < winner.currPct ||
        (candidate.currPct === winner.currPct &&
          candidate.prevPct - candidate.currPct > winner.prevPct - winner.currPct)
      ) {
        winner = candidate;
      }
    }
  }
  return winner;
}

export type StandbyFailoverHealth = 'healthy' | 'depleted' | 'unknown';

export function isStandbyHealthyForFailover(options: {
  provider: ActiveProviderId;
  candidate: ProfileMetadata;
  thresholdPct: number;
  triggeredPoolKey?: string | null;
  metricOverride?: CachedQuotaMetric | null;
  normalizeCodexMetric?: (
    metric: CachedQuotaMetric | undefined,
    authMode?: 'chatgpt' | 'apikey'
  ) => CachedQuotaMetric | undefined;
}): StandbyFailoverHealth {
  const floor = clampFailoverThreshold(options.thresholdPct);
  const { provider, candidate, triggeredPoolKey } = options;

  if (provider === 'codex') {
    if (isCodexAuthGateStatus(candidate.authStatus) || candidate.authMode === 'apikey') {
      return 'depleted';
    }
    const rawMetric = options.metricOverride || candidate.cachedQuota;
    const m = options.normalizeCodexMetric
      ? options.normalizeCodexMetric(rawMetric, candidate.authMode)
      : codexMetricForDisplay(rawMetric, candidate.authMode);
    if (!m || m.plan === 'API_KEY') return 'unknown';
    const layout = resolveCodexWindowLayout(m, candidate.planOverride || m.plan);
    if (layout.effectivePct === null) return 'unknown';
    if (layout.effectivePct <= floor) {
      return 'depleted';
    }
    return 'healthy';
  }

  if (isAntigravityAuthGateStatus(candidate.authStatus)) {
    return 'depleted';
  }
  const rawMetric = options.metricOverride || candidate.cachedQuota;
  if (!rawMetric) return 'unknown';
  const pools = resolveAntigravityPrimaryPools(candidate, rawMetric);

  if (triggeredPoolKey === 'claude') {
    if (pools.cPct === null) return 'unknown';
    return pools.cPct > floor ? 'healthy' : 'depleted';
  }
  if (triggeredPoolKey === 'gemini') {
    if (pools.gPct === null) return 'unknown';
    return pools.gPct > floor ? 'healthy' : 'depleted';
  }
  if (pools.gPct === null && pools.cPct === null) return 'unknown';
  if (pools.gPct !== null && pools.gPct > floor) return 'healthy';
  if (pools.cPct !== null && pools.cPct > floor) return 'healthy';
  return 'depleted';
}

export function renderFailoverHoverPill(
  rank: number,
  readiness: StandbyFailoverReadiness,
  isLight = false
): string {
  switch (readiness.hoverTag) {
    case 'partial-gemini':
      return renderHoverPill(`#${rank} · G`, 'warn', isLight);
    case 'partial-claude':
      return renderHoverPill(`#${rank} · C`, 'warn', isLight);
    case 'waiting':
      return renderHoverPill(`$(clock) #${rank} wait`, 'warn', isLight);
    case 'unknown':
      return renderHoverPill(`#${rank} check`, 'muted', isLight);
    default:
      return renderHoverPill(`#${rank}`, 'active', isLight);
  }
}

export type _UnusedLiveTypeRef = LiveSessionInfo;
