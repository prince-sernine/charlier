import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { ActiveProviderId, AntigravityModelPool, CachedQuotaMetric, LiveSessionInfo, ProfileMetadata } from './types';
import { formatTimeAgo, healExpiredAntigravityMetric } from './quota';
import { healExpiredCodexMetric } from './codex';
import {
  AntigravityPoolWindows,
  BestStandbyRecommendation,
  FAILOVER_DEFAULT_THRESHOLD_PCT,
  StandbyFailoverReadiness,
  assessStandbyFailoverReadiness,
  clampFailoverThreshold,
  codexMetricForDisplay,
  formatPlanBadgeLabel,
  isProfileEligibleForFailoverRail,
  percentFromText,
  pickKnownPlan,
  resolveAntigravityPoolWindows,
  resolveAntigravityPrimaryPools,
  resolveBestStandbyProfile,
  resolveCodexWindowLayout,
  resolveEffectiveAuthStatus,
  sanitizeFailoverRailQueue,
  sortProfilesForDisplay
} from './quota-values';

const mediaDir = path.join(__dirname, '..', 'media');
const cockpitCss = fs.readFileSync(path.join(mediaDir, 'cockpit.css'), 'utf8');
const codexGlyph = fs.readFileSync(path.join(mediaDir, 'glyphs', 'codex-prompt.svg'), 'utf8');
const codexRegularGlyph = fs.readFileSync(path.join(mediaDir, 'glyphs', 'codex-regular.svg'), 'utf8');
const antigravityGlyph = fs.readFileSync(path.join(mediaDir, 'glyphs', 'antigravity-star.svg'), 'utf8');
type SessionKind = 'saved' | 'unsaved' | 'unidentified' | 'none';

export interface CockpitRenderState {
  selectedProvider: ActiveProviderId;
  antigravity: {
    profiles: ProfileMetadata[];
    activeProfileId: string | null;
    cliProfileId?: string | null;
    claimedProfileIds?: string[];
    failoverEnabled?: boolean;
    failoverQueue?: string[];
    failoverThresholdPct?: number;
    activeModelPool?: AntigravityModelPool | null;
    pendingDrain?: {
      targetProfileId: string;
      targetProfileName: string;
      isAutoFailover: boolean;
      activeTurnCount: number;
      hasWaitingPrompt?: boolean;
      hasBackgroundOnly?: boolean;
      hasDaemonTasks?: boolean;
      siblingWindowCount?: number;
      hasLocalWork?: boolean;
      isExternalSync?: boolean;
    } | null;
    sessionKind: SessionKind;
    liveSession: LiveSessionInfo;
    liveMetrics: CachedQuotaMetric | null;
    formatReset: (iso?: string) => string;
  };
  codex: {
    profiles: ProfileMetadata[];
    activeProfileId: string | null;
    cliProfileId?: string | null;
    claimedProfileIds?: string[];
    failoverEnabled?: boolean;
    failoverQueue?: string[];
    failoverThresholdPct?: number;
    activeModelPool?: AntigravityModelPool | null;
    pendingDrain?: {
      targetProfileId: string;
      targetProfileName: string;
      isAutoFailover: boolean;
      activeTurnCount: number;
      hasWaitingPrompt?: boolean;
      hasBackgroundOnly?: boolean;
      isExternalSync?: boolean;
    } | null;
    sessionKind: SessionKind;
    liveSession: LiveSessionInfo;
    liveMetrics: CachedQuotaMetric | null;
  };
}

export interface CockpitCallbacks {
  onSelectProvider: (provider: ActiveProviderId) => Promise<void>;
  onSwitchProfile: (provider: ActiveProviderId, profileId: string, cliOnly?: boolean) => Promise<void>;
  onRefreshAll: (provider: ActiveProviderId) => Promise<void>;
  onRefreshSingle: (provider: ActiveProviderId, profileId: string) => Promise<void>;
  onSaveActive: (provider: ActiveProviderId) => Promise<void>;
  onAddAccount: (provider: ActiveProviderId) => Promise<void>;
  onVerifyAccount?: (provider: ActiveProviderId, profileId?: string) => Promise<void>;
  onRenameProfile: (provider: ActiveProviderId, profileId: string) => Promise<void>;
  onDeleteProfile: (provider: ActiveProviderId, profileId: string) => Promise<void>;
  onViewDetails?: (provider: ActiveProviderId, profileId: string) => Promise<void>;
  onToggleFailoverEnabled?: (provider: ActiveProviderId) => Promise<void>;
  onToggleFailoverProfile?: (provider: ActiveProviderId, profileId: string) => Promise<void>;
  onMoveFailoverProfile?: (
    provider: ActiveProviderId,
    profileId: string,
    direction: 'up' | 'down'
  ) => Promise<void>;
  onClearFailoverRail?: (provider: ActiveProviderId) => Promise<void>;
  onCutNowCodex?: () => Promise<void>;
  onCancelCodexDrain?: () => Promise<void>;
  onCutNowAntigravity?: () => Promise<void>;
  onCancelAntigravityDrain?: () => Promise<void>;
  onVisibilityChanged?: (visible: boolean) => void;
}

function escapeHtml(str: string | undefined | null): string {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function profileTone(id: string): number {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) | 0;
  return Math.abs(hash) % 4;
}

function parsePercent(val: string | undefined): number | null {
  return percentFromText(val);
}

function formatAntigravityDialSub(
  win: AntigravityPoolWindows,
  formatReset: (iso?: string) => string
): string {
  const rst = formatReset(win.effectiveReset);
  if (win.has5h && win.has7d) {
    if (win.capWindow === '7d') return rst ? `7d cap · ${rst}` : '7d cap';
    if (win.capWindow === '5h') return rst ? `5h cap · ${rst}` : '5h cap';
    return rst || '5h + 7d';
  }
  if (win.has7d && !win.has5h) {
    return rst ? `7d · ${rst}` : '7d Weekly';
  }
  if (win.has5h && !win.has7d) {
    return rst ? `5h · ${rst}` : '5h Fast';
  }
  return rst || 'Ready';
}

function getGaugeColor(
  pct: number | null,
  isStale = false
): { stroke: string; glow: string; badgeBg: string; text: string } {
  if (isStale || pct === null) {
    return {
      stroke: 'var(--quota-unknown)',
      glow: 'transparent',
      badgeBg: 'var(--surface-muted)',
      text: 'var(--text-muted)'
    };
  }
  if (pct >= 50) {
    return {
      stroke: 'var(--quota-green)',
      glow: 'var(--quota-green-glow)',
      badgeBg: 'var(--surface-muted)',
      text: 'var(--quota-green-text)'
    };
  }
  if (pct >= 15) {
    return {
      stroke: 'var(--quota-amber)',
      glow: 'var(--quota-amber-glow)',
      badgeBg: 'var(--surface-muted)',
      text: 'var(--quota-amber-text)'
    };
  }
  return {
    stroke: 'var(--quota-red)',
    glow: 'var(--quota-red-glow)',
    badgeBg: 'var(--surface-muted)',
    text: 'var(--quota-red-text)'
  };
}

function renderRadialWheel(
  label: string,
  valStr: string,
  subLabel: string,
  linkedValStr?: string,
  isStale = false
): string {
  const pct = valStr === 'incl.' ? (parsePercent(linkedValStr) ?? 100) : parsePercent(valStr);
  const colors = getGaugeColor(pct, isStale);
  const radius = 24;
  const circumference = +(2 * Math.PI * radius).toFixed(2);
  const dashOffset = pct !== null ? +(((100 - pct) / 100) * circumference).toFixed(2) : circumference;
  const displayVal = valStr === 'incl.' ? 'INCL' : pct !== null ? `${pct}%` : '--';
  const spokenValue = valStr === 'incl.' ? 'included in another pool' : pct !== null ? `${pct} percent remaining` : 'usage unavailable';

  return `
    <div class="wheel-item ${valStr === 'incl.' ? 'included' : ''}" data-card-key="wheel-${escapeHtml(label)}" role="img" aria-label="${escapeHtml(label)}, ${spokenValue}, ${escapeHtml(subLabel)}">
      <div class="wheel-svg-wrap">
        <svg class="wheel-svg" width="62" height="62" viewBox="0 0 62 62">
          <circle
            class="wheel-track"
            cx="31"
            cy="31"
            r="${radius}"
            fill="none"
            stroke="var(--track)"
            stroke-width="5"
          />
          <circle
            class="wheel-fill"
            cx="31"
            cy="31"
            r="${radius}"
            fill="none"
            stroke="${colors.stroke}"
            stroke-width="5"
            stroke-linecap="round"
            stroke-dasharray="${circumference}"
            stroke-dashoffset="${dashOffset}"
            transform="rotate(-90 31 31)"
            style="filter: drop-shadow(0 0 4px ${colors.glow});"
          />
        </svg>
        <div class="wheel-center"${valStr === 'incl.' ? '' : ` style="color: ${colors.text};"`}>${escapeHtml(displayVal)}</div>
      </div>
      <div class="wheel-label">${escapeHtml(label)}</div>
      <div class="wheel-sub">${escapeHtml(subLabel || 'Ready')}</div>
    </div>
  `;
}

function renderPoolBarRow(
  title: string,
  valStr: string | undefined,
  resetStr: string | undefined,
  linkedValStr?: string,
  includedStatus = 'In Gemini',
  isStale = false,
  statusOverride?: string
): string {
  const safeVal = valStr && valStr !== '--' ? valStr : '--';
  const pct = safeVal === 'incl.' ? (parsePercent(linkedValStr) ?? 100) : parsePercent(safeVal);
  const colors = getGaugeColor(pct, isStale);
  const widthPct = pct !== null ? pct : 0;
  const status =
    statusOverride ||
    (safeVal === 'incl.'
      ? includedStatus
      : pct === null
        ? 'Unavailable'
        : pct === 0
          ? 'Depleted'
          : '');
  const resetBadge = status
    ? `<span class="pool-reset ${pct === 0 && !isStale ? 'depleted' : ''}">${status}</span>`
    : pct !== 100 && resetStr && resetStr !== 'now'
      ? `<span class="pool-reset">${escapeHtml(resetStr)}</span>`
      : `<span class="pool-reset ready">${isStale ? 'Stale' : 'Active'}</span>`;
  const resetNote = status && resetStr && resetStr !== 'now'
    ? `<span class="pool-reset">${escapeHtml(resetStr)}</span>` : '';

  return `
    <div class="pool-row" data-card-key="pool-${escapeHtml(title)}" role="img" aria-label="${escapeHtml(title)}, ${safeVal === 'incl.' ? 'included in another pool' : pct === null ? 'usage unavailable' : `${pct} percent remaining`}${resetStr ? `, resets ${escapeHtml(resetStr)}` : ''}">
      <div class="pool-row-top">
        <span class="pool-title">${escapeHtml(title)}</span>
        <span class="pool-meta">
          ${resetBadge}
          ${resetNote}
          <span class="pool-val" style="color: ${colors.text};">${escapeHtml(safeVal)}</span>
        </span>
      </div>
      <div class="pool-bar-track">
        <div class="pool-bar-fill" style="width: ${widthPct}%; background: ${colors.stroke}; box-shadow: 0 0 6px ${colors.glow};"></div>
      </div>
    </div>
  `;
}

export class CharlierSidebarProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = 'charlier.cockpitView';
  private view?: vscode.WebviewView;
  private lastState?: CockpitRenderState;
  private lastNormalizedHtml?: string;
  private patchedSinceHtml = false;
  private hasPendingSync = false;
  private renderSeq = 0;
  private readonly callbacks: CockpitCallbacks;

  constructor(callbacks: CockpitCallbacks) {
    this.callbacks = callbacks;
  }

  public isVisible(): boolean {
    return Boolean(this.view?.visible);
  }

  public resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken
  ): void {
    this.view = webviewView;
    this.lastNormalizedHtml = undefined;
    this.patchedSinceHtml = false;
    this.hasPendingSync = false;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: []
    };

    if (typeof (webviewView as any).onDidChangeVisibility === 'function') {
      // A hidden webview is destroyed and reloaded from its last html, which would be stale
      // if later frames were delivered as patches. Rebuild only when patched, pending sync, or blank.
      webviewView.onDidChangeVisibility(() => {
        if (
          webviewView.visible &&
          this.lastState &&
          (this.patchedSinceHtml || this.hasPendingSync || !webviewView.webview.html)
        ) {
          this.patchedSinceHtml = false;
          this.hasPendingSync = false;
          this.lastNormalizedHtml = undefined;
          webviewView.webview.html = this.buildHtml(this.lastState);
          this.lastNormalizedHtml = this.buildBodyHtml(this.lastState);
        }
        try {
          this.callbacks.onVisibilityChanged?.(Boolean(webviewView.visible));
        } catch {}
      });
    }

    if (typeof (webviewView as any).onDidDispose === 'function') {
      webviewView.onDidDispose(() => {
        if (this.view === webviewView) {
          this.view = undefined;
          this.lastNormalizedHtml = undefined;
          this.patchedSinceHtml = false;
          this.hasPendingSync = false;
          try {
            this.callbacks.onVisibilityChanged?.(false);
          } catch {}
        }
      });
    }

    webviewView.webview.onDidReceiveMessage(async (msg: any) => {
      try {
        await this.handleWebviewMessage(msg);
      } finally {
        // Always release matching busy buttons, even if the action failed or was cancelled.
        const wv: any = this.view?.webview;
        if (wv && typeof wv.postMessage === 'function') {
          Promise.resolve(
            wv.postMessage({
              type: 'CLEAR_BUSY',
              action: typeof msg?.type === 'string' ? msg.type : undefined,
              provider: typeof msg?.provider === 'string' ? msg.provider : undefined,
              profileId: typeof msg?.profileId === 'string' ? msg.profileId : undefined
            })
          ).then(undefined, () => {});
        }
      }
    });

    if (this.lastState) {
      this.render(this.lastState);
    }
    try {
      this.callbacks.onVisibilityChanged?.(Boolean(webviewView.visible));
    } catch {}
  }

  private async handleWebviewMessage(msg: any): Promise<void> {
    {
      if (!msg || typeof msg.type !== 'string') return;
      if (msg.provider !== 'codex' && msg.provider !== 'antigravity') return;
      const provider: ActiveProviderId = msg.provider;
      const profileActions = [
        'SWITCH_PROFILE',
        'REFRESH_SINGLE',
        'RENAME_PROFILE',
        'DELETE_PROFILE',
        'TOGGLE_FAILOVER_PROFILE',
        'MOVE_FAILOVER_PROFILE'
      ];
      if (profileActions.includes(msg.type) &&
        (typeof msg.profileId !== 'string' ||
          !this.lastState?.[provider].profiles.some(p => p.id === msg.profileId))) return;

      switch (msg.type) {
        case 'SELECT_PROVIDER':
          await this.callbacks.onSelectProvider(provider);
          break;
        case 'SWITCH_PROFILE':
          if (msg.profileId) {
            await this.callbacks.onSwitchProfile(provider, String(msg.profileId), Boolean(msg.cliOnly));
          }
          break;
        case 'REFRESH_ALL':
          await this.callbacks.onRefreshAll(provider);
          break;
        case 'REFRESH_SINGLE':
          if (msg.profileId) {
            await this.callbacks.onRefreshSingle(provider, String(msg.profileId));
          }
          break;
        case 'SAVE_ACTIVE':
          await this.callbacks.onSaveActive(provider);
          break;
        case 'ADD_ACCOUNT':
          await this.callbacks.onAddAccount(provider);
          break;
        case 'VERIFY_ACCOUNT':
          await this.callbacks.onVerifyAccount?.(
            provider,
            msg.profileId ? String(msg.profileId) : undefined
          );
          break;
        case 'RENAME_PROFILE':
          if (msg.profileId) {
            await this.callbacks.onRenameProfile(provider, String(msg.profileId));
          }
          break;
        case 'DELETE_PROFILE':
          if (msg.profileId) {
            await this.callbacks.onDeleteProfile(provider, String(msg.profileId));
          }
          break;
        case 'TOGGLE_FAILOVER_ENABLED':
          await this.callbacks.onToggleFailoverEnabled?.(provider);
          break;
        case 'TOGGLE_FAILOVER_PROFILE':
          if (msg.profileId) {
            await this.callbacks.onToggleFailoverProfile?.(provider, String(msg.profileId));
          }
          break;
        case 'MOVE_FAILOVER_PROFILE':
          if (msg.profileId && (msg.direction === 'up' || msg.direction === 'down')) {
            await this.callbacks.onMoveFailoverProfile?.(
              provider,
              String(msg.profileId),
              msg.direction
            );
          }
          break;
        case 'CLEAR_FAILOVER_RAIL':
          await this.callbacks.onClearFailoverRail?.(provider);
          break;
        case 'CUT_NOW_CODEX':
          await this.callbacks.onCutNowCodex?.();
          break;
        case 'CANCEL_CODEX_DRAIN':
          await this.callbacks.onCancelCodexDrain?.();
          break;
        case 'CUT_NOW_ANTIGRAVITY':
          await this.callbacks.onCutNowAntigravity?.();
          break;
        case 'CANCEL_ANTIGRAVITY_DRAIN':
          await this.callbacks.onCancelAntigravityDrain?.();
          break;
      }
    }
  }

  public render(state: CockpitRenderState): void {
    this.lastState = state;
    if (!this.view) return;
    const bodyHtml = this.buildBodyHtml(state);
    if (
      this.lastNormalizedHtml === bodyHtml &&
      this.view.webview.html &&
      !this.hasPendingSync
    ) {
      return;
    }
    this.lastNormalizedHtml = bodyHtml;
    const seq = ++this.renderSeq;
    if (!this.view.webview.html) {
      this.patchedSinceHtml = false;
      this.hasPendingSync = false;
      this.view.webview.html = this.buildHtml(state, bodyHtml);
    } else if (typeof this.view.webview.postMessage === 'function') {
      this.patchedSinceHtml = true;
      Promise.resolve(
        this.view.webview.postMessage({
          type: 'PATCH_DOM',
          selectedProvider: state.selectedProvider,
          bodyHtml
        })
      ).then(
        (delivered) => {
          if (!this.view || seq !== this.renderSeq) return;
          if (delivered === true) {
            this.patchedSinceHtml = false;
            this.hasPendingSync = false;
          } else if (delivered === false) {
            this.hasPendingSync = true;
            this.lastNormalizedHtml = undefined;
            this.patchedSinceHtml = true;
            if (this.view.visible && this.lastState) {
              const latestBody = this.buildBodyHtml(this.lastState);
              this.hasPendingSync = false;
              this.patchedSinceHtml = false;
              this.view.webview.html = this.buildHtml(this.lastState, latestBody);
              this.lastNormalizedHtml = latestBody;
            }
          } else {
            this.hasPendingSync = false;
          }
        },
        () => {
          if (this.view && seq === this.renderSeq) {
            this.hasPendingSync = false;
            this.patchedSinceHtml = false;
            const latestState = this.lastState || state;
            const latestBody = this.buildBodyHtml(latestState);
            this.lastNormalizedHtml = latestBody;
            this.view.webview.html = this.buildHtml(latestState, latestBody);
          }
        }
      );
    } else {
      this.patchedSinceHtml = false;
      this.hasPendingSync = false;
      this.view.webview.html = this.buildHtml(state, bodyHtml);
    }
  }

  public notifyLiveCut(
    provider: ActiveProviderId,
    label: string,
    detail: string,
    durationMs = 2200
  ): void {
    const wv: any = this.view?.webview;
    if (!wv || typeof wv.postMessage !== 'function') return;
    Promise.resolve(
      wv.postMessage({
        type: 'LIVE_CUT',
        provider,
        label,
        detail,
        durationMs
      })
    ).then(undefined, () => {});
  }

  private buildBodyHtml(state: CockpitRenderState): string {
    const isCodex = state.selectedProvider === 'codex';
    const nextProvider: ActiveProviderId = isCodex ? 'antigravity' : 'codex';

    const deck = isCodex ? state.codex : state.antigravity;
    const profiles = deck.profiles;
    const activeProfile = profiles.find(p => p.id === deck.activeProfileId) || null;

    const claimedSet = new Set(deck.claimedProfileIds || []);
    const sortedProfiles = sortProfilesForDisplay(
      profiles,
      deck.activeProfileId,
      claimedSet,
      null,
      state.selectedProvider
    );

    const isHeroClaimed = Boolean(activeProfile && claimedSet.has(activeProfile.id));
    const activeAuthStatus = resolveEffectiveAuthStatus(
      activeProfile?.authStatus,
      deck.liveSession.authStatus
    );
    const activeNeedsAction =
      activeAuthStatus === 'revoked' ||
      activeAuthStatus === 'expired' ||
      (!isCodex && activeAuthStatus === 'unverified') ||
      (!activeProfile && deck.sessionKind !== 'unsaved');
    const activePlanForRail =
      pickKnownPlan(
        activeProfile?.planOverride,
        deck.liveMetrics?.plan,
        activeProfile?.cachedQuota?.plan,
        deck.liveSession.planTier
      ) ||
      (isCodex && (activeProfile?.authMode === 'apikey' || deck.liveSession.authMode === 'apikey')
        ? 'API_KEY'
        : null);
    const activeAuthModeForRail = isCodex
      ? activeProfile?.authMode || deck.liveSession.authMode || null
      : null;

    let activeMinPct: number | null = null;
    let activePrimaryPools: { gemini?: number | null; claude?: number | null } | undefined;
    let activeBottleneck: { label: string; pct: number } | null = null;
    if (isCodex) {
      const rawMetric = deck.liveMetrics || activeProfile?.cachedQuota;
      const m = codexMetricForDisplay(
        activeNeedsAction ? rawMetric : healExpiredCodexMetric(rawMetric),
        activeProfile?.authMode || deck.liveSession.authMode
      );
      const layout = resolveCodexWindowLayout(m, activePlanForRail);
      activeMinPct = layout.effectivePct;
      if (activeMinPct !== null && activeMinPct < 15) {
        activeBottleneck = { label: layout.bottleneckLabel, pct: activeMinPct };
      }
    } else {
      const activePools = resolveAntigravityPrimaryPools(
        activeProfile,
        deck.liveMetrics,
        null,
        deck.liveSession.email
      );
      activePrimaryPools = { gemini: activePools.gPct, claude: activePools.cPct };
      if (
        activePools.gPct !== null &&
        activePools.gPct < 15 &&
        (activePools.cPct === null || activePools.gPct <= activePools.cPct)
      ) {
        const gLabel =
          activePools.gCapWindow === '7d'
            ? 'Gemini 7d'
            : activePools.gCapWindow === '5h'
              ? 'Gemini 5h'
              : 'Gemini';
        activeBottleneck = { label: gLabel, pct: activePools.gPct };
      } else if (activePools.cPct !== null && activePools.cPct < 15) {
        const cLabel =
          activePools.cCapWindow === '7d'
            ? 'Claude 7d'
            : activePools.cCapWindow === '5h'
              ? 'Claude 5h'
              : 'Claude';
        activeBottleneck = { label: cLabel, pct: activePools.cPct };
      }
      activeMinPct = activePools.minPct;
    }
    const bestStandby = resolveBestStandbyProfile({
      provider: state.selectedProvider,
      profiles,
      activeProfileId: deck.activeProfileId,
      activeMinPct,
      activeNeedsAction,
      activePlan: activePlanForRail,
      activePrimaryPools,
      claimedProfileIds: claimedSet,
      normalizeCodexMetric: isCodex
        ? (m, am) => codexMetricForDisplay(healExpiredCodexMetric(m), am)
        : undefined
    });
    const pitstopHtml = this.renderPitstopBanner(
      state.selectedProvider,
      bestStandby,
      activeMinPct,
      activeNeedsAction,
      activeBottleneck
    );

    const heroHtml = isCodex
      ? this.renderCodexHero(
          activeProfile,
          deck.sessionKind,
          deck.liveSession,
          deck.liveMetrics,
          isHeroClaimed,
          pitstopHtml
        )
      : this.renderAntigravityHero(
          activeProfile,
          deck.sessionKind,
          deck.liveSession,
          deck.liveMetrics,
          state.antigravity.formatReset,
          isHeroClaimed,
          pitstopHtml
        );

    const roster = sortedProfiles.filter(p => p.id !== deck.activeProfileId);
    const failoverEnabled = Boolean(deck.failoverEnabled);
    const failoverThresholdPct = clampFailoverThreshold(
      deck.failoverThresholdPct ?? FAILOVER_DEFAULT_THRESHOLD_PCT
    );
    const failoverQueue = sanitizeFailoverRailQueue({
      rawQueue: deck.failoverQueue,
      profiles,
      activeProfileId: deck.activeProfileId
    });

    const pendingDrain = isCodex
      ? state.codex.pendingDrain ?? null
      : state.antigravity.pendingDrain ?? null;
    const drainBannerHtml = pendingDrain
      ? this.renderDrainBanner(state.selectedProvider, pendingDrain)
      : '';

    const activeModelPoolForRail: AntigravityModelPool | null = !isCodex
      ? activePlanForRail?.toUpperCase() === 'FREE'
        ? 'gemini'
        : state.antigravity.activeModelPool ?? null
      : null;

    const relayRailHtml =
      roster.length > 0 || failoverQueue.length > 0
        ? this.renderRelayRail({
            provider: state.selectedProvider,
            profiles,
            activeProfile,
            activePlan: activePlanForRail,
            activeAuthMode: activeAuthModeForRail,
            activeModelPool: activeModelPoolForRail,
            claimedSet,
            enabled: failoverEnabled,
            queue: failoverQueue,
            thresholdPct: failoverThresholdPct
          })
        : '';

    const cardsHtml = roster
      .map(p => {
        const rankIdx = failoverQueue.indexOf(p.id);
        const railRank = rankIdx >= 0 ? rankIdx + 1 : null;
        const railEligibility = isProfileEligibleForFailoverRail({
          provider: state.selectedProvider,
          activeProfile,
          activePlan: activePlanForRail,
          activeAuthMode: activeAuthModeForRail,
          candidate: p,
          claimedProfileIds: claimedSet
        });
        const railReadiness = railEligibility.eligible
          ? assessStandbyFailoverReadiness({
              provider: state.selectedProvider,
              candidate: p,
              thresholdPct: failoverThresholdPct,
              activeModelPool: activeModelPoolForRail,
              normalizeCodexMetric: isCodex
                ? (cm, am) => codexMetricForDisplay(healExpiredCodexMetric(cm), am)
                : undefined
            })
          : undefined;
        return isCodex
          ? this.renderCodexProfileCard(
              p,
              p.id === deck.activeProfileId,
              deck.liveMetrics,
              p.id === deck.cliProfileId,
              claimedSet.has(p.id),
              bestStandby?.profile.id === p.id,
              railRank,
              railEligibility,
              railReadiness,
              pendingDrain?.targetProfileId === p.id
            )
          : this.renderAntigravityProfileCard(
              p,
              p.id === deck.activeProfileId,
              deck.liveMetrics,
              state.antigravity.formatReset,
              p.id === deck.cliProfileId,
              claimedSet.has(p.id),
              bestStandby?.profile.id === p.id,
              railRank,
              railEligibility,
              railReadiness,
              pendingDrain?.targetProfileId === p.id,
              Boolean(
                state.antigravity.pendingDrain &&
                  !state.antigravity.pendingDrain.isExternalSync &&
                  (state.antigravity.pendingDrain.siblingWindowCount || 0) > 0
              )
            );
      })
      .join('');

    return `
  <!-- Top Provider Carousel Wheel -->
  <div class="provider-wheel" data-card-key="provider-wheel">
    <button class="wheel-arrow" data-action="SELECT_PROVIDER" data-provider="${nextProvider}" title="Previous provider deck" aria-label="Previous provider deck">‹</button>
    <div class="provider-pills">
      <button class="provider-pill ${!isCodex ? 'active' : ''}" data-action="SELECT_PROVIDER" data-provider="antigravity" aria-pressed="${!isCodex}">
        ${antigravityGlyph}
        <span>Antigravity</span>
        <span class="provider-count">(${state.antigravity.profiles.length})</span>
      </button>
      <button class="provider-pill ${isCodex ? 'active' : ''}" data-action="SELECT_PROVIDER" data-provider="codex" aria-pressed="${isCodex}">
        ${codexGlyph}
        <span>Codex</span>
        <span class="provider-count">(${state.codex.profiles.length})</span>
      </button>
    </div>
    <button class="wheel-arrow" data-action="SELECT_PROVIDER" data-provider="${nextProvider}" title="Next provider deck" aria-label="Next provider deck">›</button>
  </div>

  <div id="hero-section">${heroHtml}</div>

  ${drainBannerHtml}

  ${relayRailHtml}

  <div class="section-header" data-card-key="section-header">
    <span>${isCodex ? 'Codex Vault' : 'Antigravity Vault'} · ${roster.length} Standby</span>
    ${state.antigravity.profiles.length > 0 || state.codex.profiles.length > 0 || state.antigravity.sessionKind !== 'none' || state.codex.sessionKind !== 'none' ? `<button class="section-action" data-card-key="refresh-all" data-action="REFRESH_ALL" data-provider="${state.selectedProvider}" title="Refresh both provider vaults" aria-label="Refresh all Antigravity and Codex accounts">↻ Refresh All</button>` : ''}
  </div>

  ${profiles.length >= 6 ? `<div class="vault-search" data-card-key="vault-search"><label for="vault-search">Find an account</label><input id="vault-search" type="text" role="searchbox" autocomplete="off" placeholder="Name or email" aria-controls="accounts-deck" /><div id="search-result-count" class="hero-freshness" aria-live="polite"></div></div>` : ''}

  <div class="accounts-deck" id="accounts-deck">
    ${cardsHtml || `<div class="empty-state">${profiles.length === 0 ? `No saved ${isCodex ? 'Codex' : 'Antigravity'} accounts yet.` : 'No standby accounts.'}</div>`}
    <div class="empty-state" id="search-empty" hidden>No standby accounts match this search.</div>
  </div>

  <div class="cockpit-footer" data-card-key="cockpit-footer">
    <button class="btn-footer" data-card-key="add-account" data-action="ADD_ACCOUNT" data-provider="${state.selectedProvider}">+ Add ${isCodex ? 'Codex' : 'Antigravity'} Account</button>
  </div>`;
  }

  private buildHtml(state: CockpitRenderState, prebuiltBody?: string): string {
    const nonce = crypto.randomBytes(16).toString('base64');
    const bodyContent = prebuiltBody ?? this.buildBodyHtml(state);

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <style>${cockpitCss}</style>
</head>
<body>
  <div id="cockpit-root">${bodyContent}</div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    let selectedProvider = '${state.selectedProvider}';
    const root = document.getElementById('cockpit-root');

    const saveDeck = (change, providerKey = selectedProvider) => {
      const old = vscode.getState() || {};
      const decks = old.decks || {};
      vscode.setState({ ...old, provider: selectedProvider, decks: {
        ...decks, [providerKey]: { ...(decks[providerKey] || {}), ...change }
      }});
    };
    const deckState = () => ((vscode.getState() || {}).decks || {})[selectedProvider] || {};

    const filterCards = () => {
      const search = document.getElementById('vault-search');
      const cards = Array.from(document.querySelectorAll('[data-profile-card]'));
      const searchEmpty = document.getElementById('search-empty');
      const searchCount = document.getElementById('search-result-count');
      const query = search ? search.value.trim().toLocaleLowerCase() : '';
      let shown = 0;
      for (const card of cards) {
        card.hidden = Boolean(query && !(card.dataset.search || '').toLocaleLowerCase().includes(query));
        if (!card.hidden) shown++;
      }
      if (searchEmpty) searchEmpty.hidden = !query || shown > 0;
      if (searchCount) searchCount.textContent = query ? shown + ' of ' + cards.length + ' standby accounts' : '';
    };

    const restoreSearch = (previousProvider, restoreFocus) => {
      const search = document.getElementById('vault-search');
      if (!search) {
        saveDeck({ query: '', focusSearch: false });
        filterCards();
        return;
      }
      const saved = deckState();
      if (search.value !== (saved.query || '')) search.value = saved.query || '';
      filterCards();
      if (restoreFocus && previousProvider === selectedProvider && saved.focusSearch && document.visibilityState === 'visible') {
        search.focus({ preventScroll: true });
        if (typeof saved.caret === 'number') search.setSelectionRange(saved.caret, saved.caret);
      }
    };

    const syncDrawers = () => {
      const savedIds = deckState().expandedCardIds;
      const openSet = new Set(Array.isArray(savedIds) ? savedIds : []);
      for (const btn of document.querySelectorAll('[data-toggle-drawer]')) {
        const id = btn.getAttribute('data-toggle-drawer');
        const isOpen = Boolean(id && openSet.has(id));
        btn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
        btn.classList.toggle('active', isOpen);
      }
      for (const drawer of document.querySelectorAll('[data-drawer-for]')) {
        const id = drawer.getAttribute('data-drawer-for');
        drawer.hidden = !Boolean(id && openSet.has(id));
      }
    };

    // Minimal in-place DOM morph: untouched nodes keep identity (hover, focus, CSS transitions),
    // so gauges animate to new values instead of the whole panel repainting.
    const isLocallyBusy = (el) =>
      Boolean(
        el &&
        el.nodeType === 1 &&
        el.classList &&
        el.classList.contains('is-busy') &&
        Number(el.dataset.busyUntil || 0) > Date.now() &&
        (!el.dataset.busyProvider || el.dataset.busyProvider === selectedProvider)
      );

    let liveCutTimer = null;
    let liveCutUntil = 0;
    let liveCutProvider = '';
    let pendingLiveCut = null;

    const clearLiveCut = () => {
      if (liveCutTimer) {
        clearTimeout(liveCutTimer);
        liveCutTimer = null;
      }
      liveCutUntil = 0;
      liveCutProvider = '';
      pendingLiveCut = null;
      for (const hero of document.querySelectorAll('.hero-card.is-live-cut')) {
        hero.classList.remove('is-live-cut');
      }
      for (const pill of document.querySelectorAll('[data-live-cut-pill]')) {
        pill.hidden = true;
        pill.textContent = '';
        pill.removeAttribute('aria-label');
      }
    };

    const triggerLiveCut = (msg) => {
      const targetProvider = typeof msg.provider === 'string' ? msg.provider : selectedProvider;
      if (targetProvider !== selectedProvider) return;
      const durationMs = typeof msg.durationMs === 'number' && msg.durationMs > 0 ? msg.durationMs : 2200;
      const label = typeof msg.label === 'string' && msg.label ? msg.label : 'LIVE CUT';
      const detail = typeof msg.detail === 'string' ? msg.detail : '';
      const hero = document.querySelector('.hero-card');
      const pill = hero ? hero.querySelector('[data-live-cut-pill]') : null;
      const hasActions = Boolean(hero && hero.querySelector('.hero-actions'));
      if (!hero || !pill || !hasActions) {
        pendingLiveCut = {
          provider: targetProvider,
          label,
          detail,
          until: Date.now() + durationMs
        };
        return;
      }
      pendingLiveCut = null;
      if (liveCutTimer) {
        clearTimeout(liveCutTimer);
        liveCutTimer = null;
      }
      liveCutProvider = selectedProvider;
      liveCutUntil = Date.now() + durationMs;
      hero.classList.remove('is-live-cut');
      pill.hidden = true;
      void hero.offsetWidth;
      hero.classList.add('is-live-cut');
      if (pill.style && typeof pill.style.setProperty === 'function') {
        pill.style.setProperty('--live-cut-duration', durationMs + 'ms');
      }
      pill.textContent = label;
      if (detail) {
        pill.setAttribute('aria-label', label + ': ' + detail);
      } else {
        pill.removeAttribute('aria-label');
      }
      pill.hidden = false;
      liveCutTimer = setTimeout(() => {
        clearLiveCut();
      }, durationMs);
      if (liveCutTimer && typeof liveCutTimer.unref === 'function') liveCutTimer.unref();
    };

    const syncAttrs = (from, to) => {
      const stateful = from.hasAttribute('data-profile-card') || from.id === 'search-empty' || from.hasAttribute('data-drawer-for');
      const preserveBusy = isLocallyBusy(from);
      const preserveLiveCut = Boolean(
        from.classList &&
        from.classList.contains('hero-card') &&
        liveCutUntil > Date.now() &&
        liveCutProvider === selectedProvider
      );
      const preserveToggle = from.hasAttribute('data-toggle-drawer');
      for (const attr of Array.from(from.attributes)) {
        if (stateful && attr.name === 'hidden') continue;
        if (preserveToggle && attr.name === 'aria-expanded') continue;
        if (preserveBusy && (attr.name === 'class' || attr.name === 'aria-busy' || attr.name === 'data-orig-text' || attr.name === 'data-busy-until' || attr.name === 'data-busy-provider')) continue;
        if (preserveLiveCut && attr.name === 'class') continue;
        if (!to.hasAttribute(attr.name)) from.removeAttribute(attr.name);
      }
      for (const attr of Array.from(to.attributes)) {
        if (stateful && attr.name === 'hidden') continue;
        if (preserveToggle && attr.name === 'aria-expanded') continue;
        if (preserveBusy && (attr.name === 'aria-busy' || attr.name === 'data-orig-text' || attr.name === 'data-busy-until' || attr.name === 'data-busy-provider')) continue;
        if (preserveBusy && attr.name === 'class') {
          const wanted = attr.value
            ? (attr.value.split(/\\s+/).includes('is-busy') ? attr.value : attr.value + ' is-busy')
            : 'is-busy';
          if (from.getAttribute('class') !== wanted) from.setAttribute('class', wanted);
          continue;
        }
        if (preserveLiveCut && attr.name === 'class') {
          const base = attr.value.trim();
          const wanted = base
            ? (base.split(/\\s+/).includes('is-live-cut') ? base : base + ' is-live-cut')
            : 'is-live-cut';
          if (from.getAttribute('class') !== wanted) from.setAttribute('class', wanted);
          continue;
        }
        if (from.getAttribute(attr.name) !== attr.value) from.setAttribute(attr.name, attr.value);
      }
    };
    const keyOf = (n) => {
      if (n.nodeType !== 1) return null;
      const explicit = n.getAttribute('data-card-key') || n.id;
      if (explicit) return explicit;
      if (n.classList.contains('unsaved-banner')) return 'unsaved-banner';
      if (n.classList.contains('hero-card')) return 'hero-card';
      return null;
    };
    // Keyed reconcile: matched nodes are moved, never recreated, so hover, focus and
    // CSS transitions survive reorders (e.g. a card becoming the active hero).
    const reconcileChildren = (parent, nextKids) => {
      const original = Array.from(parent.childNodes);
      const byKey = new Map();
      for (const n of original) {
        const k = keyOf(n);
        if (k) byKey.set(k, n);
      }
      const used = new Set();
      let ref = parent.firstChild;
      for (const b of nextKids) {
        const k = keyOf(b);
        let match = null;
        if (k) {
          const found = byKey.get(k);
          if (found && !used.has(found)) match = found;
        } else if (ref && !used.has(ref) && !keyOf(ref) && ref.nodeName === b.nodeName) {
          match = ref;
        }
        if (match) {
          used.add(match);
          if (match === ref) ref = ref.nextSibling;
          else parent.insertBefore(match, ref);
          morph(match, b);
        } else {
          const fresh = b.cloneNode(true);
          used.add(fresh);
          parent.insertBefore(fresh, ref);
        }
      }
      for (const n of original) {
        if (!used.has(n) && n.parentNode === parent) parent.removeChild(n);
      }
    };
    const morph = (from, to) => {
      if (from.nodeType !== to.nodeType || from.nodeName !== to.nodeName) {
        from.replaceWith(to.cloneNode(true));
        return;
      }
      if (from.nodeType === Node.TEXT_NODE || from.nodeType === Node.COMMENT_NODE) {
        if (from.nodeValue !== to.nodeValue) from.nodeValue = to.nodeValue;
        return;
      }
      if (from.nodeType !== Node.ELEMENT_NODE) return;
      if (from.id === 'search-result-count' || from.hasAttribute('data-live-cut-pill')) return;
      if (
        from.classList.contains('is-busy') &&
        ((from.classList.contains('btn-cli-only') && to.classList.contains('is-claimed')) ||
          from.getAttribute('data-action') !== to.getAttribute('data-action'))
      ) {
        clearBusy(from);
      }
      if (
        isLocallyBusy(from) &&
        (!from.dataset.busyProvider || from.dataset.busyProvider === selectedProvider)
      ) {
        syncAttrs(from, to);
        if (to.textContent !== null && to.textContent !== undefined) {
          from.dataset.origText = to.textContent;
        }
        return;
      }
      if (from.nodeName === 'INPUT') {
        syncAttrs(from, to);
        return;
      }
      if (from.nodeName === 'svg' || from.nodeName === 'SVG') {
        if (from.outerHTML !== to.outerHTML) syncSvg(from, to);
        return;
      }
      syncAttrs(from, to);
      reconcileChildren(from, Array.from(to.childNodes));
    };
    const syncSvg = (from, to) => {
      syncAttrs(from, to);
      const fromKids = Array.from(from.childNodes);
      const toKids = Array.from(to.childNodes);
      if (fromKids.length !== toKids.length) {
        from.innerHTML = to.innerHTML;
        return;
      }
      for (let i = 0; i < toKids.length; i++) {
        const a = fromKids[i];
        const b = toKids[i];
        if (a.nodeType === 1 && b.nodeType === 1 && a.nodeName === b.nodeName) syncAttrs(a, b);
        else if (a.nodeType === 3 && b.nodeType === 3) { if (a.nodeValue !== b.nodeValue) a.nodeValue = b.nodeValue; }
        else a.replaceWith(b.cloneNode(true));
      }
    };

    syncDrawers();
    restoreSearch(((vscode.getState() || {}).provider), true);
    requestAnimationFrame(() => window.scrollTo(0, Number(deckState().scrollY) || 0));

    document.addEventListener('input', (event) => {
      const search = document.getElementById('vault-search');
      if (!search || event.target !== search) return;
      filterCards();
      saveDeck({ query: search.value, focusSearch: true, caret: search.selectionStart });
    });
    document.addEventListener('focusin', (event) => {
      const search = document.getElementById('vault-search');
      if (search && event.target !== search) saveDeck({ focusSearch: false });
    });
    window.addEventListener('blur', () => {
      saveDeck({ focusSearch: false });
    });

    let scrollPending = false;
    window.addEventListener('scroll', () => {
      if (scrollPending) return;
      scrollPending = true;
      const scrollProvider = selectedProvider;
      requestAnimationFrame(() => {
        if (scrollProvider === selectedProvider) {
          saveDeck({ scrollY: window.scrollY }, scrollProvider);
        }
        scrollPending = false;
      });
    }, { passive: true });

    window.addEventListener('message', (event) => {
      const msg = event.data;
      if (!msg || !root) return;
      if (msg.type === 'CLEAR_BUSY') {
        clearBusy(null, msg);
        return;
      }
      if (msg.type === 'LIVE_CUT') {
        triggerLiveCut(msg);
        return;
      }
      if (msg.type !== 'PATCH_DOM') return;
      const prevProvider = selectedProvider;
      selectedProvider = msg.selectedProvider || selectedProvider;
      const tpl = document.createElement('template');
      tpl.innerHTML = msg.bodyHtml;
      if (prevProvider !== selectedProvider) {
        clearLiveCut();
        // Deck flip: reconcile cleanly without innerHTML flash while snapping new gauges without cross-deck tweening.
        document.body.classList.add('deck-snap');
        reconcileChildren(root, Array.from(tpl.content.childNodes));
        syncDrawers();
        restoreSearch(prevProvider, false);
        window.scrollTo(0, Number(deckState().scrollY) || 0);
        requestAnimationFrame(() => requestAnimationFrame(() => document.body.classList.remove('deck-snap')));
        return;
      }
      reconcileChildren(root, Array.from(tpl.content.childNodes));
      const patchedHero = document.querySelector('.hero-card');
      const canHostLiveCut = Boolean(
        patchedHero &&
        patchedHero.querySelector('[data-live-cut-pill]') &&
        patchedHero.querySelector('.hero-actions')
      );
      if (!canHostLiveCut) {
        if (liveCutUntil > 0) {
          clearLiveCut();
        }
      } else if (
        pendingLiveCut &&
        pendingLiveCut.provider === selectedProvider &&
        pendingLiveCut.until > Date.now()
      ) {
        const queued = pendingLiveCut;
        pendingLiveCut = null;
        triggerLiveCut({
          provider: queued.provider,
          label: queued.label,
          detail: queued.detail,
          durationMs: Math.max(200, queued.until - Date.now())
        });
      }
      syncDrawers();
      restoreSearch(prevProvider, false);
    });

    // Scoped per-button busy state: acknowledge the click instantly without unblocking other in-flight actions.
    const clearBusy = (only, scope) => {
      const candidates = only ? [only] : Array.from(document.querySelectorAll('.is-busy'));
      const targets = only || !scope || !scope.action
        ? candidates
        : candidates.filter((el) => {
            if ((el.dataset.busyAction || el.getAttribute('data-action')) !== scope.action) return false;
            if (scope.provider && (el.dataset.busyProvider || el.getAttribute('data-provider')) !== scope.provider) return false;
            if (scope.profileId && el.getAttribute('data-profile-id') !== scope.profileId) return false;
            return true;
          });
      for (const el of targets) {
        if (!el.classList.contains('is-busy')) continue;
        el.classList.remove('is-busy');
        el.removeAttribute('aria-busy');
        delete el.dataset.busyAction;
        delete el.dataset.busyUntil;
        delete el.dataset.busyProvider;
        if (el.dataset.origText !== undefined) {
          el.textContent = el.dataset.origText;
          delete el.dataset.origText;
        }
      }
    };
    document.addEventListener('click', (e) => {
      const toggleBtn = e.target.closest('[data-toggle-drawer]');
      if (toggleBtn) {
        const drawerId = toggleBtn.getAttribute('data-toggle-drawer');
        if (drawerId) {
          const saved = Array.isArray(deckState().expandedCardIds) ? [...deckState().expandedCardIds] : [];
          const idx = saved.indexOf(drawerId);
          const opening = idx < 0;
          if (idx >= 0) saved.splice(idx, 1);
          else saved.push(drawerId);
          saveDeck({ expandedCardIds: saved });
          syncDrawers();
          if (opening) {
            const drawerEl = document.querySelector('[data-drawer-for="' + drawerId.replace(/"/g, '\\"') + '"]');
            if (drawerEl) {
              drawerEl.classList.add('is-opening');
              drawerEl.addEventListener('animationend', () => drawerEl.classList.remove('is-opening'), { once: true });
              setTimeout(() => drawerEl.classList.remove('is-opening'), 180);
            }
          }
        }
        return;
      }
      const btn = e.target.closest('[data-action]');
      if (!btn || btn.classList.contains('is-busy')) return;
      const action = btn.getAttribute('data-action');
      const provider = btn.getAttribute('data-provider');
      const profileId = btn.getAttribute('data-profile-id');
      const direction = btn.getAttribute('data-direction');
      const cliOnly = btn.getAttribute('data-cli-only') === 'true';
      const focusingClaimed = action === 'SWITCH_PROFILE' && cliOnly && btn.classList.contains('is-claimed');
      const heavy = !focusingClaimed && (action === 'SWITCH_PROFILE' || action === 'CUT_NOW_CODEX' || action === 'CUT_NOW_ANTIGRAVITY' || action === 'ADD_ACCOUNT' || action === 'REFRESH_ALL' || action === 'REFRESH_SINGLE' || action === 'SAVE_ACTIVE');
      if (heavy && !btn.classList.contains('is-disabled')) {
        btn.dataset.origText = btn.textContent;
        btn.dataset.busyAction = action || '';
        btn.dataset.busyUntil = String(Date.now() + 5500);
        btn.dataset.busyProvider = provider || '';
        btn.classList.add('is-busy');
        btn.setAttribute('aria-busy', 'true');
        if (action === 'SWITCH_PROFILE') {
          btn.textContent = cliOnly ? 'Launching...' : 'Switching...';
        }
        if (action === 'CUT_NOW_CODEX' || action === 'CUT_NOW_ANTIGRAVITY') btn.textContent = 'Cutting...';
        if (action === 'REFRESH_ALL') btn.textContent = 'Refreshing...';
        if (action === 'SAVE_ACTIVE') btn.textContent = 'Saving...';
        setTimeout(() => { if (btn.isConnected) clearBusy(btn); }, 5500);
      }
      if (action === 'SELECT_PROVIDER' && provider !== selectedProvider) saveDeck({ focusSearch: false });
      vscode.postMessage({
        type: action,
        provider,
        profileId,
        direction,
        cliOnly
      });
    });
    document.addEventListener('keydown', (e) => {
      const search = document.getElementById('vault-search');
      if (!search) return;
      const active = document.activeElement;
      const inInput = Boolean(
        active && (active === search || active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')
      );
      if (e.key === '/' && !inInput && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        search.focus();
        if (typeof search.select === 'function') search.select();
        saveDeck({ focusSearch: true, caret: search.value.length });
      } else if (e.key === 'Escape' && active === search) {
        if (search.value) {
          search.value = '';
          filterCards();
          saveDeck({ query: '', focusSearch: false });
        } else {
          saveDeck({ focusSearch: false });
        }
        if (typeof search.blur === 'function') search.blur();
      }
    });
  </script>
</body>
</html>`;
  }

  private renderHeroActions(provider: ActiveProviderId, activeProfile: ProfileMetadata | null): string {
    if (!activeProfile) return '';
    const id = escapeHtml(activeProfile.id);
    return `<div class="hero-actions" data-card-key="hero-actions" aria-label="Active account actions">
      <div class="card-icon-btns">
        <button class="btn-icon" data-action="REFRESH_SINGLE" data-provider="${provider}" data-profile-id="${id}" title="Refresh limits" aria-label="Refresh limits for ${escapeHtml(activeProfile.name)}">↻</button>
        <button class="btn-icon" data-action="RENAME_PROFILE" data-provider="${provider}" data-profile-id="${id}" title="Rename account" aria-label="Rename ${escapeHtml(activeProfile.name)}">✎</button>
        <button class="btn-icon danger is-disabled" data-action="DELETE_PROFILE" data-provider="${provider}" data-profile-id="${id}" aria-disabled="true" title="Switch to another account or use + Add Account to make inactive before deleting" aria-label="Delete locked while ${escapeHtml(activeProfile.name)} is active in the IDE">✕</button>
      </div>
    </div>`;
  }

  private renderReauthBanner(
    provider: ActiveProviderId,
    authStatus?: string,
    authErrorCode?: string
  ): string {
    if (authStatus !== 'revoked' && authStatus !== 'expired') return '';
    const codeNote = authErrorCode ? ` (${escapeHtml(authErrorCode)})` : '';
    return `
      <div class="reauth-banner" data-card-key="hero-reauth" role="alert">
        <div class="reauth-copy">Session revoked or signed out${codeNote}. Re-authenticate to restore live access.</div>
        <button class="btn-reauth" data-action="ADD_ACCOUNT" data-provider="${provider}">Start Re-Login</button>
      </div>`;
  }

  private renderVerifyBanner(
    provider: ActiveProviderId,
    authStatus?: string,
    profileId?: string
  ): string {
    if (authStatus !== 'unverified') return '';
    const idAttr = profileId ? ` data-profile-id="${escapeHtml(profileId)}"` : '';
    return `
      <div class="verify-banner" data-card-key="hero-verify" role="status">
        <div class="verify-copy">Verification needed: complete Google phone/QR verification in Antigravity to unlock quota.</div>
        <button class="btn-verify" data-action="VERIFY_ACCOUNT" data-provider="${provider}"${idAttr}>Verify Account</button>
      </div>`;
  }

  private renderPitstopBanner(
    provider: ActiveProviderId,
    bestStandby: BestStandbyRecommendation | null,
    activeMinPct: number | null,
    activeNeedsAction: boolean,
    activeBottleneck: { label: string; pct: number } | null = null
  ): string {
    if (!bestStandby) return '';
    const name = escapeHtml(bestStandby.profile.name);
    const id = escapeHtml(bestStandby.profile.id);
    const lead = activeNeedsAction
      ? 'Standby failover ready'
      : activeBottleneck
        ? activeBottleneck.pct === 0
          ? `${activeBottleneck.label} depleted (0%)`
          : `Low ${activeBottleneck.label} (${activeBottleneck.pct}%)`
        : activeMinPct !== null
          ? activeMinPct === 0
            ? 'Active pool depleted (0%)'
            : `Low reserve (${activeMinPct}%)`
          : 'Standby failover ready';
    const scoreTag = bestStandby.isFreeFallback
      ? `Free · ${bestStandby.scorePct}%`
      : `${bestStandby.scorePct}%`;
    return `
      <div class="pitstop-banner" data-card-key="hero-pitstop" role="status">
        <div class="pitstop-copy">${lead} · Best standby: <strong>${name}</strong> (${scoreTag})</div>
        <button class="btn-pitstop" data-action="SWITCH_PROFILE" data-provider="${provider}" data-profile-id="${id}" data-cli-only="false" title="Switch immediately to ${escapeHtml(bestStandby.profile.email || bestStandby.profile.name)}">⇄ Switch Best</button>
      </div>`;
  }

  private renderAntigravityHero(
    activeProfile: ProfileMetadata | null,
    sessionKind: SessionKind,
    liveSession: LiveSessionInfo,
    liveMetrics: CachedQuotaMetric | null,
    formatReset: (iso?: string) => string,
    isHeroClaimed = false,
    pitstopHtml = ''
  ): string {
    const unsavedBanner = sessionKind === 'unsaved'
      ? `
      <div class="unsaved-banner">
        <div class="unsaved-info">
          <span class="unsaved-title">UNSAVED ACTIVE SESSION</span>
          <span class="unsaved-email">${escapeHtml(liveSession.email)}</span>
        </div>
        <button class="btn-save-unsaved" data-card-key="save-unsaved" data-action="SAVE_ACTIVE" data-provider="antigravity">Save to Vault</button>
      </div>`
      : '';

    if (!activeProfile && sessionKind !== 'unsaved') {
      const message = sessionKind === 'unidentified'
        ? 'Antigravity credentials found, but the account identity is unavailable.'
        : 'No active Antigravity account signed in.';
      return `<div class="hero-card" data-card-key="hero-card"><div class="empty-state">${message}</div>${pitstopHtml}</div>`;
    }

    const authStatus = resolveEffectiveAuthStatus(activeProfile?.authStatus, liveSession.authStatus);
    const authErrorCode = activeProfile?.authErrorCode || liveSession.authErrorCode;
    const needsReauth = authStatus === 'revoked' || authStatus === 'expired';
    const needsVerify = !needsReauth && authStatus === 'unverified';
    const isMutedGauge = needsReauth || needsVerify;
    const rawMetric = liveMetrics || activeProfile?.cachedQuota;
    const planHint = pickKnownPlan(activeProfile?.planOverride, rawMetric?.plan, activeProfile?.cachedQuota?.plan);
    const m = isMutedGauge ? rawMetric : healExpiredAntigravityMetric(rawMetric, planHint);
    const plan = (
      pickKnownPlan(activeProfile?.planOverride, m?.plan, activeProfile?.cachedQuota?.plan) ||
      'UNKNOWN'
    ).toUpperCase();
    const planClass =
      plan === 'FREE' ? 'free' : plan === 'ULTRA' || plan === 'ULTRA_LITE' ? 'ultra' : '';
    const displayName = activeProfile
      ? activeProfile.name
      : (liveSession.email || 'Active').split('@')[0];
    const displayEmail = activeProfile ? activeProfile.email : liveSession.email || '';

    const gWin = resolveAntigravityPoolWindows(m, 'gemini');
    const cWin =
      plan === 'FREE'
        ? resolveAntigravityPoolWindows(null, 'claude')
        : resolveAntigravityPoolWindows(m, 'claude');
    const hasStandaloneCarbon =
      plan !== 'FREE' &&
      Boolean(m?.carbon && m.carbon !== '--' && m.carbon !== 'incl.');
    const cbRst = formatReset(m?.carbonReset);

    const wheelsList = [
      renderRadialWheel(
        'Gemini',
        gWin.effectiveText,
        formatAntigravityDialSub(gWin, formatReset),
        undefined,
        isMutedGauge
      ),
      renderRadialWheel(
        'Claude/GPT',
        plan === 'FREE' ? '--' : cWin.effectiveText,
        plan === 'FREE' ? 'Pro+ only' : formatAntigravityDialSub(cWin, formatReset),
        undefined,
        isMutedGauge
      )
    ];
    if (hasStandaloneCarbon && m?.carbon) {
      wheelsList.push(
        renderRadialWheel('Carbon', m.carbon, cbRst || 'Weekly', undefined, isMutedGauge)
      );
    }
    const wheels = wheelsList.join('');

    const geminiPoolRows: string[] = [];
    if (gWin.has5h && gWin.has7d) {
      geminiPoolRows.push(
        renderPoolBarRow(
          'Gemini · 5h Fast Pool',
          gWin.text5h,
          gWin.is5hCappedBy7d ? undefined : formatReset(gWin.reset5h),
          undefined,
          'In Gemini',
          isMutedGauge,
          gWin.is5hCappedBy7d ? '7d cap' : undefined
        ),
        renderPoolBarRow('Gemini · 7d Weekly Pool', gWin.text7d, formatReset(gWin.reset7d), undefined, 'In Gemini', isMutedGauge)
      );
    } else if (gWin.has7d) {
      geminiPoolRows.push(
        renderPoolBarRow('Gemini · 7d Weekly Pool', gWin.text7d, formatReset(gWin.reset7d), undefined, 'In Gemini', isMutedGauge)
      );
    } else if (gWin.has5h) {
      geminiPoolRows.push(
        renderPoolBarRow('Gemini · 5h Fast Pool', gWin.text5h, formatReset(gWin.reset5h), undefined, 'In Gemini', isMutedGauge)
      );
    } else if (gWin.effectivePct !== null) {
      geminiPoolRows.push(
        renderPoolBarRow('Gemini · Quota Pool', gWin.effectiveText, formatReset(gWin.effectiveReset), undefined, 'In Gemini', isMutedGauge)
      );
    } else {
      geminiPoolRows.push(
        renderPoolBarRow('Gemini · 5h Fast Pool', '--', '', undefined, 'In Gemini', isMutedGauge),
        renderPoolBarRow('Gemini · 7d Weekly Pool', '--', '', undefined, 'In Gemini', isMutedGauge)
      );
    }

    const claudePoolRows: string[] = [];
    if (plan !== 'FREE') {
      if (cWin.has5h && cWin.has7d) {
        claudePoolRows.push(
          renderPoolBarRow(
            'Claude & GPT · 5h Fast Pool',
            cWin.text5h,
            cWin.is5hCappedBy7d ? undefined : formatReset(cWin.reset5h),
            undefined,
            'In Gemini',
            isMutedGauge,
            cWin.is5hCappedBy7d ? '7d cap' : undefined
          ),
          renderPoolBarRow('Claude & GPT · 7d Pool', cWin.text7d, formatReset(cWin.reset7d), undefined, 'In Gemini', isMutedGauge)
        );
      } else if (cWin.has7d) {
        claudePoolRows.push(
          renderPoolBarRow('Claude & GPT · 7d Pool', cWin.text7d, formatReset(cWin.reset7d), undefined, 'In Gemini', isMutedGauge)
        );
      } else if (cWin.has5h) {
        claudePoolRows.push(
          renderPoolBarRow('Claude & GPT · 5h Fast Pool', cWin.text5h, formatReset(cWin.reset5h), undefined, 'In Gemini', isMutedGauge)
        );
      } else if (cWin.effectivePct !== null) {
        claudePoolRows.push(
          renderPoolBarRow('Claude & GPT · Quota Pool', cWin.effectiveText, formatReset(cWin.effectiveReset), undefined, 'In Gemini', isMutedGauge)
        );
      } else {
        claudePoolRows.push(
          renderPoolBarRow('Claude & GPT · 5h Fast Pool', '--', '', undefined, 'In Gemini', isMutedGauge),
          renderPoolBarRow('Claude & GPT · 7d Pool', '--', '', undefined, 'In Gemini', isMutedGauge)
        );
      }
      if (hasStandaloneCarbon && m?.carbon) {
        claudePoolRows.push(
          renderPoolBarRow('Gemini 4 Carbon · Extra Pool', m.carbon, cbRst, undefined, 'In Gemini', isMutedGauge)
        );
      }
    }

    const pools = [...geminiPoolRows, ...claudePoolRows].join('');

    const staleFreshness = m?.updatedAt
      ? `Stale snapshot (${escapeHtml(formatTimeAgo(m.updatedAt))}) · Re-auth for live quota`
      : 'Stale snapshot · Re-auth for live quota';
    const verifyFreshness = 'Verification needed · Complete Google check in Antigravity';

    return `
      ${unsavedBanner}
      <div class="hero-card ${needsReauth ? 'needs-reauth' : needsVerify ? 'needs-verify' : ''}" data-card-key="hero-card">
        <div class="hero-watermark" data-card-key="hero-watermark" aria-hidden="true">${antigravityGlyph}</div>
        <div class="live-cut-pill" data-card-key="live-cut-pill" data-live-cut-pill="1" role="status" aria-live="polite" hidden></div>
        <div class="hero-header" data-card-key="hero-header">
          <div class="hero-identity">
            <div class="hero-name-row">
              <span class="hero-name">${escapeHtml(displayName)}</span>
              ${plan !== 'UNKNOWN' && plan !== '--' ? `<span class="plan-badge ${planClass}">${escapeHtml(formatPlanBadgeLabel(plan))}</span>` : ''}
              ${needsReauth ? '<span class="reauth-badge">RE-AUTH</span><span class="stale-badge">STALE</span>' : needsVerify ? '<span class="verify-badge">VERIFY NEEDED</span>' : ''}
              ${isHeroClaimed ? '<span class="claimed-tag" title="Dedicated terminal session also claimed on this profile">CLI CLAIMED</span>' : ''}
            </div>
            <div class="hero-email">${escapeHtml(displayEmail)}</div>
            <div class="hero-freshness">${needsReauth ? staleFreshness : needsVerify ? verifyFreshness : liveMetrics ? 'Live quota' : m?.updatedAt ? `Cached · ${escapeHtml(formatTimeAgo(m.updatedAt))}` : 'Quota unavailable'}</div>
          </div>
        </div>
        ${this.renderReauthBanner('antigravity', authStatus, authErrorCode)}
        ${this.renderVerifyBanner('antigravity', authStatus, activeProfile?.id)}
        ${pitstopHtml}
        <div class="wheels-grid${wheelsList.length === 4 ? ' wheels-4' : ''}" data-card-key="hero-wheels" style="--gauge-count:${wheelsList.length}">${wheels}</div>
        <div class="pools-list" data-card-key="hero-pools">${pools}</div>
        ${this.renderHeroActions('antigravity', activeProfile)}
      </div>
    `;
  }

  private renderCodexHero(
    activeProfile: ProfileMetadata | null,
    sessionKind: SessionKind,
    liveSession: LiveSessionInfo,
    liveMetrics: CachedQuotaMetric | null,
    isHeroClaimed = false,
    pitstopHtml = ''
  ): string {
    const unsavedBanner = sessionKind === 'unsaved'
      ? `
      <div class="unsaved-banner">
        <div class="unsaved-info">
          <span class="unsaved-title">UNSAVED CODEX SESSION</span>
          <span class="unsaved-email">${escapeHtml(liveSession.email)}</span>
        </div>
        <button class="btn-save-unsaved" data-card-key="save-unsaved" data-action="SAVE_ACTIVE" data-provider="codex">Save to Vault</button>
      </div>`
      : '';

    if (!activeProfile && sessionKind !== 'unsaved') {
      const message = sessionKind === 'unidentified'
        ? 'Codex credentials found, but the account identity is unavailable. Refresh the Codex sign-in before saving.'
        : 'No active Codex account signed in.';
      return `<div class="hero-card" data-card-key="hero-card"><div class="empty-state">${message}</div>${pitstopHtml}</div>`;
    }

    const authStatus = resolveEffectiveAuthStatus(activeProfile?.authStatus, liveSession.authStatus);
    const authErrorCode = activeProfile?.authErrorCode || liveSession.authErrorCode;
    const needsReauth = authStatus === 'revoked' || authStatus === 'expired';
    const rawMetric = liveMetrics || activeProfile?.cachedQuota;
    const m = codexMetricForDisplay(
      needsReauth ? rawMetric : healExpiredCodexMetric(rawMetric),
      activeProfile?.authMode || liveSession.authMode
    );
    const isApiKey = activeProfile?.authMode === 'apikey' || liveSession.authMode === 'apikey' || m?.plan === 'API_KEY';
    const plan = (
      pickKnownPlan(
        activeProfile?.planOverride,
        m?.plan,
        activeProfile?.cachedQuota?.plan,
        liveSession.planTier
      ) || (isApiKey ? 'API_KEY' : 'UNKNOWN')
    ).toUpperCase();
    const planClass = plan === 'FREE' ? 'free' : plan === 'PRO_MAX' ? 'ultra' : '';
    const displayName = activeProfile
      ? activeProfile.name
      : isApiKey
        ? 'OpenAI API Key'
        : (liveSession.email || 'Active').split('@')[0];
    const displayEmail = activeProfile ? activeProfile.email : liveSession.email || '';

    const layout = resolveCodexWindowLayout(m, plan);
    const hasCodexLivePools = layout.has5h || layout.has7d;
    const hasExplicitCodeReview = Boolean(m?.codexCodeReview && m.codexCodeReview !== '--');
    const showIncludedCodeReview =
      !hasExplicitCodeReview &&
      plan !== 'FREE' &&
      plan !== 'GO' &&
      plan !== 'UNKNOWN' &&
      !isApiKey &&
      hasCodexLivePools;
    const linkedReviewVal = layout.has5h ? layout.text5h : layout.text7d;

    const wheelsList: string[] = [];
    const poolsList: string[] = [];

    if (!layout.has5h && layout.has7d) {
      const isDaily = layout.singleWindowKind === 'daily';
      wheelsList.push(
        renderRadialWheel(
          isDaily ? '24h Pool' : '7d Weekly',
          layout.text7d,
          layout.reset7d ? `Resets ${layout.reset7d}` : isDaily ? '24h Window' : '7d Window',
          undefined,
          needsReauth
        )
      );
      poolsList.push(
        renderPoolBarRow(
          isDaily ? 'Codex · 24-Hour Pool' : 'Codex · 7-Day Weekly Pool',
          layout.text7d,
          layout.reset7d,
          undefined,
          'In Gemini',
          needsReauth
        )
      );
    } else if (layout.has5h && !layout.has7d) {
      const isPrimary = layout.singleWindowKind === 'primary';
      wheelsList.push(
        renderRadialWheel(
          isPrimary ? 'Primary Pool' : '5h Fast Pool',
          layout.text5h,
          layout.reset5h ? `Resets ${layout.reset5h}` : isPrimary ? 'Active Window' : '5h Window',
          undefined,
          needsReauth
        )
      );
      poolsList.push(
        renderPoolBarRow(
          isPrimary ? 'Codex · Primary Allowance Pool' : 'Codex · 5-Hour Fast Pool',
          layout.text5h,
          layout.reset5h,
          undefined,
          'In Gemini',
          needsReauth
        )
      );
    } else {
      wheelsList.push(
        renderRadialWheel(
          '5h Fast Pool',
          layout.text5h,
          layout.reset5h ? `Resets ${layout.reset5h}` : '5h Window',
          undefined,
          needsReauth
        ),
        renderRadialWheel(
          '7d Weekly',
          layout.text7d,
          layout.reset7d ? `Resets ${layout.reset7d}` : '7d Window',
          undefined,
          needsReauth
        )
      );
      poolsList.push(
        renderPoolBarRow(
          'Codex · 5-Hour Fast Pool',
          layout.text5h,
          layout.reset5h,
          undefined,
          'In Gemini',
          needsReauth
        ),
        renderPoolBarRow(
          'Codex · 7-Day Weekly Pool',
          layout.text7d,
          layout.reset7d,
          undefined,
          'In Gemini',
          needsReauth
        )
      );
    }

    if (hasExplicitCodeReview && m?.codexCodeReview) {
      wheelsList.push(
        renderRadialWheel(
          'Code Review',
          m.codexCodeReview,
          m.codexCodeReviewReset ? `Resets ${m.codexCodeReviewReset}` : 'PR allowance',
          undefined,
          needsReauth
        )
      );
      poolsList.push(
        renderPoolBarRow('Codex · Code Review Pool', m.codexCodeReview, m.codexCodeReviewReset, undefined, 'In Gemini', needsReauth)
      );
    } else if (showIncludedCodeReview) {
      wheelsList.push(
        renderRadialWheel(
          'Code Review',
          'incl.',
          'On demand',
          linkedReviewVal,
          needsReauth
        )
      );
      poolsList.push(
        renderPoolBarRow(
          'Codex · Code Review Pool',
          'incl.',
          undefined,
          linkedReviewVal,
          'On demand',
          needsReauth
        )
      );
    }

    const extraBadges: string[] = [];
    if (typeof m?.codexResetCredits === 'number' && m.codexResetCredits > 0) {
      extraBadges.push(`<span class="plan-badge">⚡ ${m.codexResetCredits} Reset Credit${m.codexResetCredits > 1 ? 's' : ''}</span>`);
    }
    if (m?.codexCreditsBalance) {
      extraBadges.push(`<span class="plan-badge">${escapeHtml(m.codexCreditsBalance)}</span>`);
    }
    const resetCreditsNote = extraBadges.length
      ? `<div style="display:flex;flex-wrap:wrap;gap:4px;margin-left:auto;">${extraBadges.join('')}</div>`
      : '';
    const staleFreshness = m?.updatedAt
      ? `Stale snapshot (${escapeHtml(formatTimeAgo(m.updatedAt))}) · Re-auth for live quota`
      : 'Stale snapshot · Re-auth for live quota';

    return `
      ${unsavedBanner}
      <div class="hero-card ${needsReauth ? 'needs-reauth' : ''}" data-card-key="hero-card">
        <div class="hero-watermark" data-card-key="hero-watermark" aria-hidden="true">${codexRegularGlyph}</div>
        <div class="live-cut-pill" data-card-key="live-cut-pill" data-live-cut-pill="1" role="status" aria-live="polite" hidden></div>
        <div class="hero-header" data-card-key="hero-header">
          <div class="hero-identity">
            <div class="hero-name-row">
              <span class="hero-name">${escapeHtml(displayName)}</span>
              <span class="plan-badge ${planClass}">${plan !== 'UNKNOWN' && plan !== '--' ? `CODEX · ${escapeHtml(formatPlanBadgeLabel(plan))}` : 'CODEX'}</span>
              ${needsReauth ? '<span class="reauth-badge">RE-AUTH</span><span class="stale-badge">STALE</span>' : ''}
              ${isHeroClaimed ? '<span class="claimed-tag" title="Dedicated terminal session also claimed on this profile">CLI CLAIMED</span>' : ''}
            </div>
            <div class="hero-email">${escapeHtml(displayEmail)}</div>
            <div class="hero-freshness">${needsReauth ? staleFreshness : isApiKey ? 'Usage unavailable for API key' : m?.updatedAt ? `Updated ${escapeHtml(formatTimeAgo(m.updatedAt))}` : 'Quota not yet synced'}</div>
          </div>
          ${resetCreditsNote}
        </div>
        ${this.renderReauthBanner('codex', authStatus, authErrorCode)}
        ${pitstopHtml}
        ${isApiKey ? '<div class="quota-unavailable" data-card-key="hero-quota-unavailable">Codex rate windows are unavailable for API key sessions.</div>' : `<div class="wheels-grid" data-card-key="hero-wheels" style="--gauge-count:${wheelsList.length}">${wheelsList.join('')}</div><div class="pools-list" data-card-key="hero-pools">${poolsList.join('')}</div>`}
        ${this.renderHeroActions('codex', activeProfile)}
      </div>
    `;
  }

  private renderMiniMetricCell(
    label: string,
    valStr: string | undefined,
    linkedValStr?: string,
    isStale = false
  ): string {
    const safe = valStr && valStr !== '--' ? valStr : '--';
    const pct = safe === 'incl.' ? (parsePercent(linkedValStr) ?? 100) : parsePercent(safe);
    const colors = getGaugeColor(pct, isStale);
    const widthPct = pct !== null ? pct : 0;
    return `
      <div class="mini-metric">
        <div class="mini-metric-top">
          <span class="mini-label">${escapeHtml(label)}</span>
          <span class="mini-val" style="color:${colors.text};">${escapeHtml(safe)}</span>
        </div>
        <div class="mini-track">
          <div class="mini-fill" style="width:${widthPct}%; background:${colors.stroke};"></div>
        </div>
      </div>
    `;
  }

  private renderStandbyDrawer(
    provider: ActiveProviderId,
    p: ProfileMetadata,
    m: CachedQuotaMetric | undefined,
    plan: string,
    formatReset: (iso?: string) => string,
    isActive = false
  ): string {
    const id = escapeHtml(p.id);
    const needsReauth = p.authStatus === 'revoked' || p.authStatus === 'expired';
    const needsVerify = !needsReauth && p.authStatus === 'unverified';
    const isMutedGauge = needsReauth || needsVerify;
    const reauthHeadline = p.authStatus === 'expired'
      ? 'OAuth token expired'
      : 'OAuth session revoked or signed out';
    const reauthGuidance = isActive
      ? 'Click Start Re-Login above to re-authenticate.'
      : 'Click ⇄ Switch to load and re-authenticate.';
    const verifyGuidance = isActive
      ? 'Click Verify Account above to complete Google verification.'
      : 'CLI Only is locked until verified. Click ⇄ Switch to verify in Antigravity.';
    const reauthNote = needsReauth
      ? `<div class="drawer-reauth-note">${reauthHeadline}${p.authErrorCode ? ` (${escapeHtml(p.authErrorCode)})` : ''}. ${reauthGuidance}</div>`
      : needsVerify
        ? `<div class="drawer-verify-note">Verification needed${p.authErrorCode ? ` (${escapeHtml(p.authErrorCode)})` : ''}. ${verifyGuidance}</div>`
        : '';

    let bodyHtml = '';
    if (provider === 'codex') {
      const isApiKey = p.authMode === 'apikey' || plan === 'API_KEY';
      if (isApiKey) {
        bodyHtml = '<div class="drawer-note">Rate windows unavailable for API key sessions.</div>';
      } else {
        const layout = resolveCodexWindowLayout(m, plan);
        const hasCodexPools = layout.has5h || layout.has7d;
        const hasExplicitReview = Boolean(m?.codexCodeReview && m.codexCodeReview !== '--');
        const showIncludedReview =
          !hasExplicitReview &&
          plan !== 'FREE' &&
          plan !== 'GO' &&
          plan !== 'UNKNOWN' &&
          hasCodexPools;
        const linkedReviewVal = layout.has5h ? layout.text5h : layout.text7d;
        const rows: string[] = [];
        if (!layout.has5h && layout.has7d) {
          rows.push(
            renderPoolBarRow(
              layout.singleWindowKind === 'daily' ? 'Codex · 24-Hour Pool' : 'Codex · 7-Day Weekly Pool',
              layout.text7d,
              layout.reset7d,
              undefined,
              'In Gemini',
              needsReauth
            )
          );
        } else if (layout.has5h && !layout.has7d) {
          rows.push(
            renderPoolBarRow(
              layout.singleWindowKind === 'primary' ? 'Codex · Primary Allowance Pool' : 'Codex · 5-Hour Fast Pool',
              layout.text5h,
              layout.reset5h,
              undefined,
              'In Gemini',
              needsReauth
            )
          );
        } else {
          rows.push(
            renderPoolBarRow('Codex · 5-Hour Fast Pool', layout.text5h, layout.reset5h, undefined, 'In Gemini', needsReauth),
            renderPoolBarRow('Codex · 7-Day Weekly Pool', layout.text7d, layout.reset7d, undefined, 'In Gemini', needsReauth)
          );
        }
        if (hasExplicitReview && m?.codexCodeReview) {
          rows.push(
            renderPoolBarRow('Codex · Code Review Pool', m.codexCodeReview, m.codexCodeReviewReset, undefined, 'In Gemini', needsReauth)
          );
        } else if (showIncludedReview) {
          rows.push(
            renderPoolBarRow(
              'Codex · Code Review Pool',
              'incl.',
              undefined,
              linkedReviewVal,
              'On demand',
              needsReauth
            )
          );
        }
        bodyHtml = `<div class="pools-list drawer-pools">${rows.join('')}</div>`;
      }
    } else {
      const gWin = resolveAntigravityPoolWindows(m, 'gemini');
      const cWin =
        plan === 'FREE'
          ? resolveAntigravityPoolWindows(null, 'claude')
          : resolveAntigravityPoolWindows(m, 'claude');
      const hasStandaloneCarbon =
        plan !== 'FREE' &&
        plan !== 'UNKNOWN' &&
        Boolean(m?.carbon && m.carbon !== '--' && m.carbon !== 'incl.');

      const rows: string[] = [];
      if (gWin.has5h && gWin.has7d) {
        rows.push(
          renderPoolBarRow(
            'Gemini · 5h Fast Pool',
            gWin.text5h,
            gWin.is5hCappedBy7d ? undefined : formatReset(gWin.reset5h),
            undefined,
            'In Gemini',
            isMutedGauge,
            gWin.is5hCappedBy7d ? '7d cap' : undefined
          ),
          renderPoolBarRow('Gemini · 7d Weekly Pool', gWin.text7d, formatReset(gWin.reset7d), undefined, 'In Gemini', isMutedGauge)
        );
      } else if (gWin.has7d) {
        rows.push(
          renderPoolBarRow('Gemini · 7d Weekly Pool', gWin.text7d, formatReset(gWin.reset7d), undefined, 'In Gemini', isMutedGauge)
        );
      } else if (gWin.has5h) {
        rows.push(
          renderPoolBarRow('Gemini · 5h Fast Pool', gWin.text5h, formatReset(gWin.reset5h), undefined, 'In Gemini', isMutedGauge)
        );
      } else if (gWin.effectivePct !== null) {
        rows.push(
          renderPoolBarRow('Gemini · Quota Pool', gWin.effectiveText, formatReset(gWin.effectiveReset), undefined, 'In Gemini', isMutedGauge)
        );
      } else {
        rows.push(
          renderPoolBarRow('Gemini · 5h Fast Pool', '--', '', undefined, 'In Gemini', isMutedGauge),
          renderPoolBarRow('Gemini · 7d Weekly Pool', '--', '', undefined, 'In Gemini', isMutedGauge)
        );
      }
      if (plan !== 'FREE') {
        if (cWin.has5h && cWin.has7d) {
          rows.push(
            renderPoolBarRow(
              'Claude & GPT · 5h Fast Pool',
              cWin.text5h,
              cWin.is5hCappedBy7d ? undefined : formatReset(cWin.reset5h),
              undefined,
              'In Gemini',
              isMutedGauge,
              cWin.is5hCappedBy7d ? '7d cap' : undefined
            ),
            renderPoolBarRow('Claude & GPT · 7d Pool', cWin.text7d, formatReset(cWin.reset7d), undefined, 'In Gemini', isMutedGauge)
          );
        } else if (cWin.has7d) {
          rows.push(
            renderPoolBarRow('Claude & GPT · 7d Pool', cWin.text7d, formatReset(cWin.reset7d), undefined, 'In Gemini', isMutedGauge)
          );
        } else if (cWin.has5h) {
          rows.push(
            renderPoolBarRow('Claude & GPT · 5h Fast Pool', cWin.text5h, formatReset(cWin.reset5h), undefined, 'In Gemini', isMutedGauge)
          );
        } else if (cWin.effectivePct !== null) {
          rows.push(
            renderPoolBarRow('Claude & GPT · Quota Pool', cWin.effectiveText, formatReset(cWin.effectiveReset), undefined, 'In Gemini', isMutedGauge)
          );
        } else {
          rows.push(
            renderPoolBarRow('Claude & GPT · 5h Fast Pool', '--', '', undefined, 'In Gemini', isMutedGauge),
            renderPoolBarRow('Claude & GPT · 7d Pool', '--', '', undefined, 'In Gemini', isMutedGauge)
          );
        }
        if (hasStandaloneCarbon && m?.carbon) {
          rows.push(
            renderPoolBarRow('Gemini 4 Carbon · Extra Pool', m.carbon, formatReset(m.carbonReset), undefined, 'In Gemini', isMutedGauge)
          );
        }
      }
      bodyHtml = `<div class="pools-list drawer-pools">${rows.join('')}</div>`;
    }

    const extraMetaParts: string[] = [];
    if (typeof m?.codexResetCredits === 'number' && m.codexResetCredits > 0) {
      extraMetaParts.push(`⚡ ${m.codexResetCredits} reset credit${m.codexResetCredits > 1 ? 's' : ''}`);
    }
    if (m?.codexCreditsBalance) {
      extraMetaParts.push(m.codexCreditsBalance);
    }

    return `
      <div class="card-drawer" id="drawer-${id}" data-drawer-for="${id}" data-provider="${provider}" hidden>
        <div class="drawer-meta">
          <span class="drawer-email">${escapeHtml(p.email)}</span>
          ${extraMetaParts.length ? `<span class="drawer-extras">${escapeHtml(extraMetaParts.join(' · '))}</span>` : ''}
        </div>
        ${reauthNote}
        ${bodyHtml}
      </div>
    `;
  }

  private renderRelayRail(options: {
    provider: ActiveProviderId;
    profiles: ProfileMetadata[];
    activeProfile: ProfileMetadata | null;
    activePlan: string | null;
    activeAuthMode: 'chatgpt' | 'apikey' | null;
    activeModelPool?: AntigravityModelPool | null;
    claimedSet: ReadonlySet<string>;
    enabled: boolean;
    queue: string[];
    thresholdPct: number;
  }): string {
    const {
      provider,
      profiles,
      activeProfile,
      activePlan,
      activeAuthMode,
      activeModelPool,
      claimedSet,
      enabled,
      queue,
      thresholdPct
    } = options;
    const isCollapsedOff = !enabled && queue.length === 0;
    if (isCollapsedOff) {
      return `
  <div class="relay-rail is-collapsed" data-card-key="relay-rail">
    <div class="relay-header">
      <div class="relay-title-wrap">
        <span class="relay-title">Relay Rail</span>
        <span class="relay-meta" title="Auto-switches to queued successors when the active pool burns to <=${thresholdPct}%">Auto-cut &lt;=${thresholdPct}%</span>
      </div>
      <div class="relay-header-btns">
        <button class="relay-toggle" data-action="TOGGLE_FAILOVER_ENABLED" data-provider="${provider}" aria-pressed="false" title="Enable Autopilot Relay auto-switching at <=${thresholdPct}%">OFF</button>
      </div>
    </div>
  </div>`;
    }

    const byId = new Map(profiles.map((p) => [p.id, p]));
    const items = queue
      .map((id) => byId.get(id))
      .filter((p): p is ProfileMetadata => Boolean(p))
      .map((p) => {
        const elig = isProfileEligibleForFailoverRail({
          provider,
          activeProfile,
          activePlan,
          activeAuthMode,
          candidate: p,
          claimedProfileIds: claimedSet
        });
        const readiness = assessStandbyFailoverReadiness({
          provider,
          candidate: p,
          thresholdPct,
          activeModelPool: provider === 'antigravity' ? activeModelPool ?? null : null,
          normalizeCodexMetric:
            provider === 'codex'
              ? (cm, am) => codexMetricForDisplay(healExpiredCodexMetric(cm), am)
              : undefined
        });
        return { profile: p, elig, readiness };
      });

    const readyCount = items.filter((it) => it.elig.eligible && it.readiness.hasHeadroomNow).length;
    const waitingCount = items.filter(
      (it) => it.elig.eligible && !it.readiness.hasHeadroomNow
    ).length;
    const hasSharedCli = items.some((it) => it.elig.sharedCliWarning);
    const hasCliPaused = items.some((it) => it.elig.cliPaused);

    const statusPill = !enabled
      ? '<span class="relay-status-pill is-paused">PAUSED</span>'
      : items.length === 0
        ? '<span class="relay-status-pill is-empty">EMPTY</span>'
        : readyCount > 0
          ? '<span class="relay-status-pill is-armed">ARMED</span>'
          : waitingCount > 0
            ? '<span class="relay-status-pill is-waiting" title="Queued backups are currently waiting on quota reset or refresh - Autopilot arms automatically once headroom recovers">WAITING</span>'
            : '<span class="relay-status-pill is-paused" title="All queued successors are currently paused or incompatible with the active session">PAUSED</span>';

    const chipsHtml = items
      .map((it, idx) => {
        const id = escapeHtml(it.profile.id);
        const rank = idx + 1;
        const isDimmed = !it.elig.eligible || !it.readiness.hasHeadroomNow;
        const noteTags: string[] = [];
        if (!it.elig.eligible) {
          if (it.elig.cliPaused) {
            noteTags.push(
              '<span class="relay-chip-note is-paused" title="Paused while Codex CLI terminal is active (protects single-use Refresh Token Rotation) - auto-resumes on CLI exit">PAUSED · CLI</span>'
            );
          } else {
            noteTags.push(
              `<span class="relay-chip-note is-skip" title="${escapeHtml(it.elig.reason || 'Skipped for current session')}">SKIP</span>`
            );
          }
        } else {
          if (it.readiness.state === 'waiting') {
            noteTags.push(
              `<span class="relay-chip-note is-warn" title="${escapeHtml(it.readiness.detail)}">${escapeHtml(it.readiness.chipLabel || 'WAIT')}</span>`
            );
          } else if (it.readiness.state === 'unknown') {
            noteTags.push(
              `<span class="relay-chip-note is-check" title="${escapeHtml(it.readiness.detail)}">CHECK</span>`
            );
          } else if (
            it.readiness.state === 'partial-gemini' ||
            it.readiness.state === 'partial-claude'
          ) {
            noteTags.push(
              `<span class="relay-chip-note is-warn" title="${escapeHtml(it.readiness.detail)}">${escapeHtml(it.readiness.chipLabel || '')}</span>`
            );
          }
          if (it.elig.sharedCliWarning) {
            noteTags.push(
              '<span class="relay-chip-note is-warn" title="Active CLI shares this quota pool - may drain before fallback">CLI</span>'
            );
          }
        }
        const noteTag = noteTags.join('');
        const moveBtns =
          items.length > 1
            ? `<button class="relay-chip-btn" data-action="MOVE_FAILOVER_PROFILE" data-provider="${provider}" data-profile-id="${id}" data-direction="up"${idx === 0 ? ' disabled' : ''} title="Move up" aria-label="Move ${escapeHtml(it.profile.name)} up in Relay Rail">↑</button>` +
              `<button class="relay-chip-btn" data-action="MOVE_FAILOVER_PROFILE" data-provider="${provider}" data-profile-id="${id}" data-direction="down"${idx === items.length - 1 ? ' disabled' : ''} title="Move down" aria-label="Move ${escapeHtml(it.profile.name)} down in Relay Rail">↓</button>`
            : '';
        return `
      <div class="relay-chip ${isDimmed ? 'is-dimmed' : ''}" data-card-key="relay-chip-${id}">
        <span class="relay-rank">#${rank}</span>
        <span class="relay-name" title="${escapeHtml(it.profile.email)}">${escapeHtml(it.profile.name)}</span>
        ${noteTag}
        <span class="relay-chip-btns">
          ${moveBtns}
          <button class="relay-chip-btn is-remove" data-action="TOGGLE_FAILOVER_PROFILE" data-provider="${provider}" data-profile-id="${id}" title="Remove from Relay Rail" aria-label="Remove ${escapeHtml(it.profile.name)} from Relay Rail">×</button>
        </span>
      </div>`;
      })
      .join('');

    const infoParts: string[] = [];
    if (enabled && readyCount === 0 && waitingCount > 0) {
      const hasDepletedWaiting = items.some(
        (it) => it.elig.eligible && it.readiness.state === 'waiting'
      );
      infoParts.push(
        hasDepletedWaiting
          ? 'Waiting on queued backup quota to recover - Autopilot skips empty backups if active depletes first.'
          : 'Waiting on queued backup quota to verify - refresh limits to confirm headroom before Autopilot cuts.'
      );
    }
    if (hasSharedCli) {
      infoParts.push('Active CLI shares this quota pool and is pre-flight checked before fallback.');
    } else if (hasCliPaused) {
      infoParts.push(
        'CLI-claimed Codex accounts pause automatically to protect single-use Refresh Token Rotation.'
      );
    }
    const infoLine = infoParts.length
      ? `<div class="relay-info" data-card-key="relay-info">${infoParts.join(' ')}</div>`
      : '';

    const bodyHtml =
      items.length > 0
        ? `<div class="relay-chips" data-card-key="relay-chips">${chipsHtml}</div>${infoLine}`
        : '<div class="relay-empty" data-card-key="relay-empty">Click + Relay on any compatible standby card below to arm automatic failover.</div>';

    return `
  <div class="relay-rail ${enabled && readyCount > 0 ? 'is-armed' : 'is-paused'}" data-card-key="relay-rail">
    <div class="relay-header">
      <div class="relay-title-wrap">
        <span class="relay-title">Relay Rail</span>
        <span class="relay-meta">&lt;=${thresholdPct}%</span>
        ${statusPill}
      </div>
      <div class="relay-header-btns">
        ${items.length > 0 ? `<button class="relay-clear" data-action="CLEAR_FAILOVER_RAIL" data-provider="${provider}" title="Clear all queued successors">Clear</button>` : ''}
        <button class="relay-toggle ${enabled ? 'is-on' : ''}" data-action="TOGGLE_FAILOVER_ENABLED" data-provider="${provider}" aria-pressed="${enabled}" title="${enabled ? 'Pause Autopilot Relay without losing your queue' : 'Arm Autopilot Relay auto-switching'}">${enabled ? 'ON' : 'OFF'}</button>
      </div>
    </div>
    ${bodyHtml}
  </div>`;
  }

  private renderRelayCardButton(
    provider: ActiveProviderId,
    p: ProfileMetadata,
    railRank: number | null,
    railEligibility?: import('./quota-values').FailoverEligibilityResult,
    railReadiness?: StandbyFailoverReadiness
  ): string {
    const id = escapeHtml(p.id);
    if (railRank === null) {
      if (!railEligibility?.eligible) {
        if (!railEligibility?.showDisabledButton) {
          return '';
        }
        const reason = railEligibility.reason || 'Unavailable for Autopilot Relay right now.';
        return `<button class="btn-relay is-disabled" data-action="TOGGLE_FAILOVER_PROFILE" data-provider="${provider}" data-profile-id="${id}" aria-disabled="true" title="${escapeHtml(reason)}" aria-label="${escapeHtml(reason)}">+ Relay</button>`;
      }
      if (railReadiness && !railReadiness.hasHeadroomNow) {
        const reason = railEligibility.sharedCliWarning
          ? `${railReadiness.detail} Active CLI shares this quota pool.`
          : railReadiness.detail;
        return `<button class="btn-relay is-disabled" data-action="TOGGLE_FAILOVER_PROFILE" data-provider="${provider}" data-profile-id="${id}" aria-disabled="true" title="${escapeHtml(reason)}" aria-label="${escapeHtml(reason)}">+ Relay</button>`;
      }
      if (
        railReadiness?.state === 'partial-gemini' ||
        railReadiness?.state === 'partial-claude'
      ) {
        const title = railEligibility.sharedCliWarning
          ? `${railReadiness.detail} Active CLI shares this quota pool.`
          : railReadiness.detail;
        return `<button class="btn-relay is-partial" data-action="TOGGLE_FAILOVER_PROFILE" data-provider="${provider}" data-profile-id="${id}" title="${escapeHtml(title)}" aria-label="Add ${escapeHtml(p.name)} to Autopilot Relay Rail">+ Relay</button>`;
      }
      const title = railEligibility?.sharedCliWarning
        ? 'Add to Autopilot Relay Rail (active CLI shares this quota pool - pre-flight verified before cut)'
        : 'Add to Autopilot Relay Rail for automatic failover on depletion';
      return `<button class="btn-relay" data-action="TOGGLE_FAILOVER_PROFILE" data-provider="${provider}" data-profile-id="${id}" title="${escapeHtml(title)}" aria-label="Add ${escapeHtml(p.name)} to Autopilot Relay Rail">+ Relay</button>`;
    }

    const ineligible = Boolean(railEligibility && !railEligibility.eligible);
    if (ineligible) {
      const label = railEligibility?.cliPaused ? `#${railRank} · CLI` : `#${railRank}`;
      const title = railEligibility?.cliPaused
        ? `Queued #${railRank} (paused while Codex CLI is active - protects Refresh Token Rotation). Click to remove.`
        : `Queued #${railRank} (${railEligibility?.reason || 'skipped for active session'}). Click to remove.`;
      return `<button class="btn-relay is-queued is-paused" data-action="TOGGLE_FAILOVER_PROFILE" data-provider="${provider}" data-profile-id="${id}" title="${escapeHtml(title)}" aria-label="${escapeHtml(title)}">${label}</button>`;
    }
    if (railReadiness?.state === 'waiting') {
      const title = `Queued #${railRank} (${railReadiness.detail}). Click to remove.`;
      return `<button class="btn-relay is-queued is-paused" data-action="TOGGLE_FAILOVER_PROFILE" data-provider="${provider}" data-profile-id="${id}" title="${escapeHtml(title)}" aria-label="${escapeHtml(title)}">#${railRank} · Wait</button>`;
    }
    if (railReadiness?.state === 'unknown') {
      const title = `Queued #${railRank} (${railReadiness.detail}). Click to remove.`;
      return `<button class="btn-relay is-queued is-paused" data-action="TOGGLE_FAILOVER_PROFILE" data-provider="${provider}" data-profile-id="${id}" title="${escapeHtml(title)}" aria-label="${escapeHtml(title)}">#${railRank} · Check</button>`;
    }
    if (railReadiness?.state === 'partial-gemini' || railReadiness?.state === 'partial-claude') {
      const shortPool = railReadiness.state === 'partial-gemini' ? 'G' : 'C';
      const title = `Queued #${railRank} (${railReadiness.detail}). Click to remove.`;
      return `<button class="btn-relay is-queued is-partial" data-action="TOGGLE_FAILOVER_PROFILE" data-provider="${provider}" data-profile-id="${id}" title="${escapeHtml(title)}" aria-label="${escapeHtml(title)}">#${railRank} · ${shortPool}</button>`;
    }
    const title = railEligibility?.sharedCliWarning
      ? `Queued #${railRank} on Autopilot Relay (active CLI shares quota pool - pre-flight verified before cut). Click to remove.`
      : `Queued #${railRank} on Autopilot Relay. Click to remove.`;
    return `<button class="btn-relay is-queued" data-action="TOGGLE_FAILOVER_PROFILE" data-provider="${provider}" data-profile-id="${id}" title="${escapeHtml(title)}" aria-label="${escapeHtml(title)}">#${railRank}</button>`;
  }

  private renderAntigravityProfileCard(
    p: ProfileMetadata,
    isActive: boolean,
    liveMetrics: CachedQuotaMetric | null,
    formatReset: (iso?: string) => string,
    isCliReady: boolean = false,
    isCliClaimed: boolean = false,
    isNextUp: boolean = false,
    railRank: number | null = null,
    railEligibility?: import('./quota-values').FailoverEligibilityResult,
    railReadiness?: StandbyFailoverReadiness,
    isDrainQueued: boolean = false,
    isCrossWindowDrain: boolean = false
  ): string {
    const needsReauth = p.authStatus === 'revoked' || p.authStatus === 'expired';
    const needsVerify = !needsReauth && p.authStatus === 'unverified';
    const isMutedGauge = needsReauth || needsVerify;
    const rawMetric = isActive && liveMetrics ? liveMetrics : p.cachedQuota;
    const planHint = pickKnownPlan(p.planOverride, rawMetric?.plan, p.cachedQuota?.plan);
    const m = isMutedGauge ? rawMetric : healExpiredAntigravityMetric(rawMetric, planHint);
    const plan = (pickKnownPlan(p.planOverride, m?.plan, p.cachedQuota?.plan) || 'UNKNOWN').toUpperCase();
    const gWin = resolveAntigravityPoolWindows(m, 'gemini');
    const cWin =
      plan === 'FREE'
        ? resolveAntigravityPoolWindows(null, 'claude')
        : resolveAntigravityPoolWindows(m, 'claude');
    const snap = needsReauth
      ? (m?.updatedAt ? `stale · ${formatTimeAgo(m.updatedAt)}` : 'stale')
      : needsVerify
        ? 'verify needed'
        : isActive
          ? 'live'
          : formatTimeAgo(m?.updatedAt);
    const hasStandaloneCarbon =
      plan !== 'FREE' &&
      plan !== 'UNKNOWN' &&
      Boolean(m?.carbon && m.carbon !== '--' && m.carbon !== 'incl.');
    const id = escapeHtml(p.id);

    const cliBtn = isCliClaimed
      ? `<button class="btn-cli-only is-claimed" data-action="SWITCH_PROFILE" data-provider="antigravity" data-profile-id="${id}" data-cli-only="true" title="Focus the claimed Antigravity CLI terminal running this profile">&gt;_ Focus CLI</button>`
      : needsVerify
        ? `<button class="btn-cli-only is-disabled" data-action="SWITCH_PROFILE" data-provider="antigravity" data-profile-id="${id}" data-cli-only="true" title="CLI Only is locked until this account completes Google verification in the IDE">CLI Locked</button>`
        : `<button class="btn-cli-only" data-action="SWITCH_PROFILE" data-provider="antigravity" data-profile-id="${id}" data-cli-only="true" title="Stage credentials and spawn an isolated Antigravity CLI (agy) terminal without touching the IDE session">CLI Only</button>`;

    const relayBtn = isActive
      ? ''
      : this.renderRelayCardButton('antigravity', p, railRank, railEligibility, railReadiness);

    const switchBtns = isActive
      ? `<button class="btn-icon btn-drawer-toggle" data-toggle-drawer="${id}" data-provider="antigravity" aria-expanded="false" aria-controls="drawer-${id}">≡ Details</button>`
      : `${
          isDrainQueued
            ? isCrossWindowDrain
              ? `<button class="btn-switch is-queued-wait is-disabled" data-action="SWITCH_PROFILE" data-provider="antigravity" data-profile-id="${id}" data-cli-only="false" aria-disabled="true" title="Another Antigravity window has active work. Use Cut All Now in the banner above to switch and reload all Antigravity windows immediately.">Queued</button>`
              : `<button class="btn-switch is-cut-now" data-action="CUT_NOW_ANTIGRAVITY" data-provider="antigravity" data-profile-id="${id}" title="Cut active Antigravity turn now and switch to ${escapeHtml(p.name)} immediately (auto-resumes non-waiting runs after MCP servers are ready)">⚡ Cut Now</button>`
            : `<button class="btn-switch" data-action="SWITCH_PROFILE" data-provider="antigravity" data-profile-id="${id}" data-cli-only="false" title="${needsVerify ? 'Switch Antigravity IDE to this account to complete Google verification' : 'Switch Antigravity account (zero-kill hydration; defers cleanly if a chat is running)'}">⇄ Switch</button>`
        }
         ${cliBtn}
         ${relayBtn}`;

    const roleTag = isActive
      ? '<span class="active-tag">ACTIVE</span>'
      : isDrainQueued
        ? '<span class="queued-tag" title="Queued to take over cleanly as soon as active Antigravity turns finish">QUEUED</span>'
        : isCliClaimed
          ? '<span class="claimed-tag" title="Dedicated terminal session claimed on this profile">CLI CLAIMED</span>'
          : isNextUp
            ? '<span class="nextup-tag" title="Highest-headroom healthy standby account">NEXT UP</span>'
            : isCliReady
              ? '<span class="active-tag">CLI READY</span>'
              : '';
    const agyPlanBadgeHtml =
      plan !== 'UNKNOWN' && plan !== '--'
        ? `<span class="plan-badge ${plan === 'FREE' ? 'free' : plan === 'ULTRA' || plan === 'ULTRA_LITE' ? 'ultra' : ''}">${escapeHtml(formatPlanBadgeLabel(plan))}</span>`
        : '';

    return `
      <div class="account-card tone-${profileTone(p.id)} ${needsReauth ? 'needs-reauth' : needsVerify ? 'needs-verify' : isDrainQueued ? 'is-drain-queued' : isNextUp ? 'is-next-up' : ''}" data-card-key="${id}" data-profile-card data-search="${escapeHtml(`${p.name} ${p.email}`)}">
        <div class="card-top">
          <div class="card-title-group">
            <span class="card-name" title="${escapeHtml(p.email)}">${escapeHtml(p.name)}</span>
            ${agyPlanBadgeHtml}
            ${needsReauth ? '<span class="reauth-badge">RE-AUTH</span><span class="stale-badge">STALE</span>' : needsVerify ? '<span class="verify-badge">VERIFY NEEDED</span>' : ''}
            ${roleTag}
          </div>
          <span class="snap-age">${escapeHtml(snap)}</span>
        </div>
        <div class="card-metrics-strip">
          ${this.renderMiniMetricCell('Gemini', gWin.effectiveText, undefined, isMutedGauge)}
          ${this.renderMiniMetricCell('Claude', plan === 'FREE' ? '--' : cWin.effectiveText, undefined, isMutedGauge)}
          ${hasStandaloneCarbon ? this.renderMiniMetricCell('Carbon', m?.carbon, undefined, isMutedGauge) : ''}
        </div>
        <div class="card-actions">
          <div class="card-primary-btns">${switchBtns}</div>
          <div class="card-icon-btns">
            ${isActive ? '' : `<button class="btn-icon btn-drawer-toggle" data-toggle-drawer="${id}" data-provider="antigravity" aria-expanded="false" aria-controls="drawer-${id}" title="Toggle quota details" aria-label="Toggle quota details for ${escapeHtml(p.name)}">≡</button>`}
            <button class="btn-icon" data-action="REFRESH_SINGLE" data-provider="antigravity" data-profile-id="${id}" title="Refresh limits" aria-label="Refresh limits for ${escapeHtml(p.name)}">↻</button>
            <button class="btn-icon" data-action="RENAME_PROFILE" data-provider="antigravity" data-profile-id="${id}" title="Rename" aria-label="Rename ${escapeHtml(p.name)}">✎</button>
            ${isCliClaimed
              ? `<button class="btn-icon danger is-disabled" data-action="DELETE_PROFILE" data-provider="antigravity" data-profile-id="${id}" aria-disabled="true" title="Close the claimed CLI terminal before deleting" aria-label="Delete locked while CLI terminal is open for ${escapeHtml(p.name)}">✕</button>`
              : `<button class="btn-icon danger" data-action="DELETE_PROFILE" data-provider="antigravity" data-profile-id="${id}" title="Delete" aria-label="Delete ${escapeHtml(p.name)}">✕</button>`}
          </div>
        </div>
        ${this.renderStandbyDrawer('antigravity', p, m, plan, formatReset, isActive)}
      </div>
    `;
  }

  private renderDrainBanner(
    provider: ActiveProviderId,
    drain: {
      targetProfileId: string;
      targetProfileName: string;
      isAutoFailover: boolean;
      activeTurnCount: number;
      hasWaitingPrompt?: boolean;
      hasBackgroundOnly?: boolean;
      hasDaemonTasks?: boolean;
      siblingWindowCount?: number;
      hasLocalWork?: boolean;
      isExternalSync?: boolean;
    }
  ): string {
    const isCodex = provider === 'codex';
    const siblingWindows = !isCodex && !drain.isExternalSync ? Math.max(0, drain.siblingWindowCount || 0) : 0;
    const hasLocalWork = drain.hasLocalWork !== false;
    const turnNote =
      siblingWindows > 0
        ? hasLocalWork
          ? `after active work across ${1 + siblingWindows} windows`
          : siblingWindows > 1
            ? `after ${siblingWindows} other windows finish`
            : drain.hasWaitingPrompt && drain.activeTurnCount === 1
              ? 'after prompt in another window'
              : drain.hasBackgroundOnly
                ? 'after subagent/task in another window'
                : 'after another window finishes'
        : drain.hasWaitingPrompt && drain.activeTurnCount === 1
          ? 'after prompt reply'
          : drain.hasBackgroundOnly
            ? drain.activeTurnCount > 1
              ? `after ${drain.activeTurnCount} background tasks`
              : 'after background task'
            : drain.activeTurnCount > 1
              ? `after ${drain.activeTurnCount} active turns`
              : 'after current turn';
    const daemonSuffix =
      !isCodex && drain.hasDaemonTasks ? ' · resets bg tasks' : '';
    const lead = drain.isExternalSync
      ? 'Syncing'
      : drain.isAutoFailover
        ? 'Autopilot queued'
        : 'Switching';
    const cutAction = isCodex ? 'CUT_NOW_CODEX' : 'CUT_NOW_ANTIGRAVITY';
    const cancelAction = isCodex ? 'CANCEL_CODEX_DRAIN' : 'CANCEL_ANTIGRAVITY_DRAIN';
    const cutLabel = siblingWindows > 0 ? 'Cut All Now' : 'Cut Now';
    const cutTitle = isCodex
      ? drain.isExternalSync
        ? 'Sync this window onto the newly active Codex account now'
        : 'Interrupt the active Codex turn now and switch immediately'
      : drain.isExternalSync
        ? 'Sync this window onto the newly active Antigravity account now (auto-resumes running chats after MCP servers are ready)'
        : siblingWindows > 0
          ? `Switch and reload all ${1 + siblingWindows} Antigravity windows now (shared keyring; active chats and subagents auto-resume, running background scripts pause for safety)`
          : 'Cut active Antigravity turn now and switch immediately (auto-resumes running chats after MCP servers are ready)';
    const cancelTitle = isCodex
      ? 'Cancel the queued Codex switch'
      : 'Cancel the queued Antigravity switch';
    const cancelBtn = drain.isExternalSync
      ? ''
      : `\n      <button class="btn-drain-cancel" data-action="${cancelAction}" data-provider="${provider}" title="${cancelTitle}">Cancel</button>`;
    return `
  <div class="drain-banner" data-card-key="drain-banner" role="status" aria-live="polite">
    <div class="drain-main">
      <span class="drain-dot" aria-hidden="true"></span>
      <span class="drain-copy"><strong>${lead}</strong> -> ${escapeHtml(drain.targetProfileName)} ${turnNote}${daemonSuffix}</span>
    </div>
    <div class="drain-actions">
      <button class="btn-drain-cut" data-action="${cutAction}" data-provider="${provider}" title="${cutTitle}">${cutLabel}</button>${cancelBtn}
    </div>
  </div>`;
  }

  private renderCodexProfileCard(
    p: ProfileMetadata,
    isActive: boolean,
    liveMetrics: CachedQuotaMetric | null,
    isCliReady: boolean = false,
    isCliClaimed: boolean = false,
    isNextUp: boolean = false,
    railRank: number | null = null,
    railEligibility?: import('./quota-values').FailoverEligibilityResult,
    railReadiness?: StandbyFailoverReadiness,
    isDrainQueued: boolean = false
  ): string {
    const needsReauth = p.authStatus === 'revoked' || p.authStatus === 'expired';
    const rawMetric = isActive && liveMetrics ? liveMetrics : p.cachedQuota;
    const m = codexMetricForDisplay(
      needsReauth ? rawMetric : healExpiredCodexMetric(rawMetric),
      p.authMode
    );
    const plan = (
      pickKnownPlan(p.planOverride, m?.plan, p.cachedQuota?.plan) ||
      (p.authMode === 'apikey' ? 'API_KEY' : 'UNKNOWN')
    ).toUpperCase();
    const layout = resolveCodexWindowLayout(m, plan);
    const isApiKey = p.authMode === 'apikey' || plan === 'API_KEY';
    const cardMetricsHtml = isApiKey
      ? '<div class="quota-unavailable mini-unavailable">API key usage unavailable</div>'
      : !layout.has5h && layout.has7d
        ? this.renderMiniMetricCell(
            layout.singleWindowKind === 'daily' ? '24h Pool' : '7d Weekly',
            layout.text7d,
            undefined,
            needsReauth
          )
        : layout.has5h && !layout.has7d
          ? this.renderMiniMetricCell(
              layout.singleWindowKind === 'primary' ? 'Primary' : '5h Pool',
              layout.text5h,
              undefined,
              needsReauth
            )
          : `${this.renderMiniMetricCell('5h Pool', layout.text5h, undefined, needsReauth)}${this.renderMiniMetricCell('7d Pool', layout.text7d, undefined, needsReauth)}`;
    const snap = needsReauth
      ? (m?.updatedAt ? `stale · ${formatTimeAgo(m.updatedAt)}` : 'stale')
      : isActive
        ? 'live'
        : formatTimeAgo(m?.updatedAt);
    const id = escapeHtml(p.id);

    const cliBtn = isCliClaimed
      ? `<button class="btn-cli-only is-claimed" data-action="SWITCH_PROFILE" data-provider="codex" data-profile-id="${id}" data-cli-only="true" title="Focus the claimed Codex CLI terminal running this profile">&gt;_ Focus CLI</button>`
      : `<button class="btn-cli-only" data-action="SWITCH_PROFILE" data-provider="codex" data-profile-id="${id}" data-cli-only="true" title="Stage credentials and spawn an isolated Codex CLI (codex --no-daemon) terminal without touching the IDE session">CLI Only</button>`;

    const relayBtn = isActive
      ? ''
      : this.renderRelayCardButton('codex', p, railRank, railEligibility, railReadiness);

    const switchBtns = isActive
      ? `<button class="btn-icon btn-drawer-toggle" data-toggle-drawer="${id}" data-provider="codex" aria-expanded="false" aria-controls="drawer-${id}">≡ Details</button>`
      : `${
          isDrainQueued
            ? `<button class="btn-switch is-cut-now" data-action="CUT_NOW_CODEX" data-provider="codex" data-profile-id="${id}" title="Interrupt active Codex turn and switch to ${escapeHtml(p.name)} immediately">⚡ Cut Now</button>`
            : `<button class="btn-switch" data-action="SWITCH_PROFILE" data-provider="codex" data-profile-id="${id}" data-cli-only="false" title="Switch Codex account">⇄ Switch</button>`
        }
         ${cliBtn}
         ${relayBtn}`;

    const roleTag = isActive
      ? '<span class="active-tag">ACTIVE</span>'
      : isDrainQueued
        ? '<span class="queued-tag" title="Queued to take over as soon as the active Codex turn finishes">QUEUED</span>'
        : isCliClaimed
          ? '<span class="claimed-tag" title="Dedicated terminal session claimed on this profile">CLI CLAIMED</span>'
          : isNextUp
            ? '<span class="nextup-tag" title="Highest-headroom healthy standby account">NEXT UP</span>'
            : isCliReady
              ? '<span class="active-tag">CLI READY</span>'
              : '';
    const resetCreditTag =
      !isApiKey && typeof m?.codexResetCredits === 'number' && m.codexResetCredits > 0
        ? `<span class="credits-tag" title="${m.codexResetCredits} Codex rate-limit reset credit${m.codexResetCredits > 1 ? 's' : ''} available">⚡ ${m.codexResetCredits} Reset Credit${m.codexResetCredits > 1 ? 's' : ''}</span>`
        : '';
    const balanceTag =
      !isApiKey && m?.codexCreditsBalance
        ? `<span class="credits-tag balance-tag" title="Available Codex credit balance">${escapeHtml(m.codexCreditsBalance)}</span>`
        : '';
    const codexPlanBadgeHtml =
      plan !== 'UNKNOWN' && plan !== '--'
        ? `<span class="plan-badge ${plan === 'FREE' ? 'free' : plan === 'PRO_MAX' ? 'ultra' : ''}">${escapeHtml(formatPlanBadgeLabel(plan))}</span>`
        : '';

    return `
      <div class="account-card tone-${profileTone(p.id)} ${needsReauth ? 'needs-reauth' : isDrainQueued ? 'is-drain-queued' : isNextUp ? 'is-next-up' : ''}" data-card-key="${id}" data-profile-card data-search="${escapeHtml(`${p.name} ${p.email}`)}">
        <div class="card-top">
          <div class="card-title-group">
            <span class="card-name" title="${escapeHtml(p.email)}">${escapeHtml(p.name)}</span>
            ${codexPlanBadgeHtml}
            ${needsReauth ? '<span class="reauth-badge">RE-AUTH</span><span class="stale-badge">STALE</span>' : ''}
            ${roleTag}
            ${resetCreditTag}
            ${balanceTag}
          </div>
          <span class="snap-age">${escapeHtml(snap)}</span>
        </div>
        <div class="card-metrics-strip">
          ${cardMetricsHtml}
        </div>
        <div class="card-actions">
          <div class="card-primary-btns">${switchBtns}</div>
          <div class="card-icon-btns">
            ${isActive ? '' : `<button class="btn-icon btn-drawer-toggle" data-toggle-drawer="${id}" data-provider="codex" aria-expanded="false" aria-controls="drawer-${id}" title="Toggle quota details" aria-label="Toggle quota details for ${escapeHtml(p.name)}">≡</button>`}
            <button class="btn-icon" data-action="REFRESH_SINGLE" data-provider="codex" data-profile-id="${id}" title="Refresh limits" aria-label="Refresh limits for ${escapeHtml(p.name)}">↻</button>
            <button class="btn-icon" data-action="RENAME_PROFILE" data-provider="codex" data-profile-id="${id}" title="Rename" aria-label="Rename ${escapeHtml(p.name)}">✎</button>
            ${isCliClaimed
              ? `<button class="btn-icon danger is-disabled" data-action="DELETE_PROFILE" data-provider="codex" data-profile-id="${id}" aria-disabled="true" title="Close the claimed CLI terminal before deleting" aria-label="Delete locked while CLI terminal is open for ${escapeHtml(p.name)}">✕</button>`
              : `<button class="btn-icon danger" data-action="DELETE_PROFILE" data-provider="codex" data-profile-id="${id}" title="Delete" aria-label="Delete ${escapeHtml(p.name)}">✕</button>`}
          </div>
        </div>
        ${this.renderStandbyDrawer('codex', p, m, plan, () => '', isActive)}
      </div>
    `;
  }
}
