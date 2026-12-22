import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  ANTIGRAVITY_CUT_SIGNAL_MAX_MS,
  FAILOVER_COOLDOWN_MS,
  FailoverLockPayload,
  Vault,
  acquireFailoverLock,
  clearAntigravityCutSignal,
  clearCodexDrainLease,
  clearDrainLease,
  isFailoverLockOwned,
  readForeignAntigravityCutSignal,
  readForeignCodexDrainLease,
  readForeignDrainLease,
  readRecentFailoverStamp,
  recordFailoverStamp,
  releaseFailoverLock,
  writeAntigravityCutSignal,
  writeCodexDrainLease,
  writeDrainLease
} from './vault';
import {
  AntigravityCascadeInspection,
  QuotaService,
  formatTimeAgo,
  healExpiredAntigravityMetric
} from './quota';
import {
  CodexActiveWorkSummary,
  CodexHotSwapOptions,
  CodexVault,
  CodexQuotaService,
  CodexTurnLifecycleEvent,
  formatCodexTierLabel,
  healExpiredCodexMetric
} from './codex';
import {
  ActiveProviderId,
  AntigravityModelPool,
  CachedQuotaMetric,
  FailoverRailConfig,
  LiveSessionInfo,
  ProfileMetadata,
  QuotaSummary,
  UserPlanTier
} from './types';
import {
  detectDefaultProvider,
  confirmAndReloadForProviderSwitch,
  PROVIDER_RUNTIME_REGISTRY
} from './providers';
import { CharlierSidebarProvider, CockpitCallbacks } from './sidebar';
import {
  CliBinaryResolution,
  cleanupProfileCliHome,
  prepareAntigravityCliHome,
  prepareCodexCliHome,
  resolveCliBinary,
  syncAntigravityCliHomeToVault,
  syncCodexCliHomeToVault
} from './cli-isolation';
import {
  getActiveGoogleAccountsPath,
  getActiveOAuthCredsPath
} from './constants';
import {
  AntigravityMidTurnBehavior,
  AntigravitySwitchMode,
  CodexMidTurnBehavior,
  CodexSwitchMode,
  FAILOVER_DEFAULT_THRESHOLD_PCT,
  FailoverDepletionTrigger,
  assessStandbyFailoverReadiness,
  clampFailoverThreshold,
  codexMetricForDisplay,
  detectFailoverDepletionTrigger,
  detectProviderFromTerminalCommand,
  formatAntigravityStatusBarSummary,
  formatPlanBadgeLabel,
  formatUnifiedStatusBarText,
  hasUnconfirmedExpiredReset,
  isAntigravityAuthGateStatus,
  isCodexAuthGateStatus,
  isProfileEligibleForFailoverRail,
  isStandbyHealthyForFailover,
  isSyntheticCodexQuota,
  needsCodexLiveProbe,
  percentFromFraction,
  percentFromText,
  pickKnownPlan,
  quotaMatchesIdentity,
  resolveAntigravityMidTurnAutoContinue,
  resolveAntigravityPoolWindows,
  resolveAntigravityPrimaryPools,
  resolveAntigravityReconnectNeeded,
  resolveBestStandbyProfile,
  resolveCodexForcedCutAutoContinue,
  resolveCodexMidTurnAutoContinue,
  resolveCodexRemountNeeded,
  resolveCodexWindowLayout,
  resolveEffectiveAuthStatus,
  resolveFailoverPoolSnapshot,
  resolveQuotaTone,
  sanitizeFailoverRailQueue,
  sortProfilesForDisplay
} from './quota-values';

interface ProfileQuickPickItem extends vscode.QuickPickItem {
  action:
    | 'switch'
    | 'save'
    | 'addAccount'
    | 'delete'
    | 'quota'
    | 'refresh'
    | 'rename'
    | 'switchProvider'
    | 'openCockpit'
    | 'openHoverSettings'
    | 'verifyAccount'
    | 'noop';
  profileId?: string;
  provider?: ActiveProviderId;
}

interface DeckFrame {
  profiles: ProfileMetadata[];
  activeProfile: ProfileMetadata | null;
  live: LiveSessionInfo;
  authenticated: boolean;
  isUnsaved: boolean;
  metrics: CachedQuotaMetric | null;
  cliProfileId: string | null;
}

interface RenderFrame {
  showStatusBarQuota: boolean;
  agy: DeckFrame & { quota: QuotaSummary | null };
  codex: DeckFrame;
}

export class UIController implements vscode.Disposable {
  private statusBarItem: vscode.StatusBarItem;
  private vault: Vault;
  private quotaService: QuotaService;
  private codexVault: CodexVault;
  private codexQuotaService: CodexQuotaService;
  private workspaceState?: vscode.Memento;
  private sidebar: CharlierSidebarProvider | null = null;
  private selectedProvider: ActiveProviderId;
  private promptedEmails: Set<string> = new Set();
  private promptedCodexIdentities: Set<string> = new Set();
  private notifiedReauthKeys: Set<string> = new Set();
  private notifiedReauthRecoveryKeys: Set<string> = new Set();
  private inFlightPromptKeys: Set<string> = new Set();
  private sessionDismissedPromptKeys: Set<string> = new Set();
  private isAddingAccount = false;
  private suppressUnsavedPromptUntil = 0;
  private pendingReauthTarget: {
    provider: ActiveProviderId;
    profileId: string;
    email?: string;
    accountId?: string;
    startedAt?: number;
  } | null = null;
  private claimedTerminals = new Map<
    string,
    {
      terminal: vscode.Terminal;
      provider: ActiveProviderId;
      profileId: string;
      profileName: string;
      executableBasename?: string;
    }
  >();
  private launchedCliTerminals = new Map<
    vscode.Terminal,
    {
      provider: ActiveProviderId;
      profileId: string;
      profileName: string;
      executableBasename?: string;
    }
  >();
  private manualProviderPinUntil = 0;
  private cockpitStreamPinUntil = 0;
  private lastOwnedAgyStreamAt = 0;
  private autoSwitchDebounceTimer: NodeJS.Timeout | null = null;
  private lastAntigravityBackgroundRefreshAttempt = 0;
  private lastCodexBackgroundRefreshAttempt = 0;
  private lastProviderFullUpdateAt: Record<ActiveProviderId, number> = {
    antigravity: 0,
    codex: 0
  };
  private isUpdating = false;
  private pendingUpdate = false;
  private lastStatusBarText: string | undefined;
  private lastStatusBarColorId: string | undefined;
  private lastStatusBarBgId: string | undefined;
  private lastStatusBarA11y: string | undefined;
  private lastTooltipValue: string | undefined;
  private cliAntigravityProfileId: string | null = null;
  private cliCodexProfileId: string | null = null;
  private muteExternalWatcher: ((durationMs: number) => void) | null = null;
  private shortenExternalWatcherMute: ((maxRemainingMs: number) => void) | null = null;
  private onCredentialsMutated: (() => void) | null = null;
  private onCliTerminalLaunched:
    | ((terminal: vscode.Terminal, provider: ActiveProviderId) => void)
    | null = null;
  private lastFrame: RenderFrame | null = null;
  private lastFrameAt = 0;
  private scheduledUpdateTimer: NodeJS.Timeout | null = null;
  private loginFollowUpTimer: NodeJS.Timeout | null = null;
  private liveCutTimer: NodeJS.Timeout | null = null;
  private liveCutResolve: (() => void) | null = null;
  private disposed = false;
  private scheduledFast = false;
  private pendingFast = true;
  private switchesInFlight = new Set<string>();
  private antigravitySwitchSeq = 0;
  private awaitingLoginTimer: NodeJS.Timeout | null = null;
  private awaitingLoginUntil = 0;
  private awaitingLoginProvider: ActiveProviderId | null = null;
  private awaitingLoginPrevEmail: string | null = null;
  private awaitingLoginTriggerNow: (() => void) | null = null;
  private focusAuthGateFollowUpTimer: NodeJS.Timeout | null = null;
  private focusAuthGateProbeInFlight = false;
  private antigravityPanelOnAuthGate = false;
  private codexPanelOnAuthGate = false;
  private hasCompletedInitialUpdate = false;
  private activeUnsavedAgyEmail: string | null = null;
  private activeUnsavedCodexKey: string | null = null;
  private autoRefreshTimer: NodeJS.Timeout | null = null;
  private activityRefreshTimers: Partial<Record<ActiveProviderId, NodeJS.Timeout>> = {};
  private lastActivityRefreshAt: Record<ActiveProviderId, number> = {
    antigravity: 0,
    codex: 0
  };
  private lastStandbyAutoRefreshAt = Date.now();
  private autoRefreshTickInFlight = false;
  private windowFocused = true;
  private sidebarVisible = false;
  private lastUserInteractionAt = Date.now();
  private lastBlurAt = 0;
  private readonly failoverWindowId = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  private lastObservedFailoverPools: Partial<
    Record<ActiveProviderId, { identityKey: string; pools: Record<string, number> }>
  > = {};
  private lastBurnedAntigravityPool: {
    identityKey: string;
    pool: AntigravityModelPool;
    at: number;
  } | null = null;
  private lastAutoFailoverAt: Record<ActiveProviderId, number> = {
    antigravity: 0,
    codex: 0
  };
  private lastNoSuccessorWarnAt: Record<ActiveProviderId, number> = {
    antigravity: 0,
    codex: 0
  };
  private lastFailedFailoverProbeAt = new Map<string, number>();
  private lastFocusAuthGateProbeAt: Record<ActiveProviderId, number> = {
    antigravity: 0,
    codex: 0
  };
  private lastVerifyUrgentProbeAt = 0;
  private unsavedAgyEmptySince = 0;
  private unsavedCodexEmptySince = 0;
  private hijackOpenTimers = new Set<NodeJS.Timeout>();
  private lastAutoFailoverFromProfileId: Partial<Record<ActiveProviderId, string | null>> = {};
  private pendingCodexUsageLimitChats = new Set<string>();
  private pendingCodexUsageLimitGoals = new Set<string>();
  private pendingCodexUsageLimitAt = 0;
  private failoverInFlight = new Set<ActiveProviderId>();
  private unsubCodexTurnLifecycle: (() => void) | null = null;
  private unsubCodexExternalSync: (() => void) | null = null;
  private pendingCodexDrain: {
    targetProfileId: string;
    targetProfileName: string;
    fromProfileId?: string | null;
    isAutoFailover: boolean;
    autoFailoverReason?: string;
    isTestCut?: boolean;
    origin: 'cockpit' | 'external' | 'autopilot';
    queuedAt: number;
    drainedThreadIds: Set<string>;
    usageLimitThreadIds: Set<string>;
    usageLimitGoalIds: Set<string>;
    boundaryTimer: NodeJS.Timeout | null;
    reconcileTimer: NodeJS.Timeout | null;
    reconcileInFlight: boolean;
    skipCliClaimPrompt?: boolean;
  } | null = null;
  private pendingAntigravityDrain: {
    targetProfileId: string;
    targetProfileName: string;
    fromProfileId?: string | null;
    isAutoFailover: boolean;
    autoFailoverReason?: string;
    triggeredPoolKey?: string | null;
    isTestCut?: boolean;
    origin: 'cockpit' | 'external' | 'autopilot';
    queuedAt: number;
    activeCount: number;
    hasWaitingPrompt: boolean;
    hasDaemonTasks: boolean;
    hasBackgroundOnly: boolean;
    siblingWindowCount: number;
    hasLocalWork: boolean;
    trackedRunningCascades: Map<
      string,
      { httpPort: number; pid?: number; csrfToken: string }
    >;
    trackedSubagentParents: Map<
      string,
      { httpPort: number; pid?: number; csrfToken: string }
    >;
    pollTimer: NodeJS.Timeout | null;
    pollInFlight: boolean;
    skipCliClaimPrompt?: boolean;
  } | null = null;
  private pendingAntigravityExternalSync: {
    targetEmail: string;
    targetProfileId: string | null;
    targetProfileName: string;
    fromEmail: string | null;
    targetPlan: string | null;
    targetAuthStatus: string | null;
    localDaemon: { httpPort: number; pid?: number; csrfToken: string };
    queuedAt: number;
    activeCount: number;
    hasWaitingPrompt: boolean;
    hasDaemonTasks: boolean;
    hasBackgroundOnly: boolean;
    finiteBgTaskCount: number;
    trackedRunningCascades: Map<
      string,
      { httpPort: number; pid?: number; csrfToken: string }
    >;
    trackedSubagentParents: Map<
      string,
      { httpPort: number; pid?: number; csrfToken: string }
    >;
    trackedSubagentIds: Set<string>;
    lastFocusAt: number;
    lastIdentityPeekAt: number;
    hijackConfirmUntil: number | null;
    pollTimer: NodeJS.Timeout | null;
    pollInFlight: boolean;
  } | null = null;
  private lastHydratedAntigravityEmail: string | null = null;
  private externalAgySyncSeq = 0;
  private lastConsumedAgyCutSignalId: string | null = null;
  private flushingAntigravityExternalSyncEmail: string | null = null;
  private flushingAntigravityExternalSyncToken = 0;
  private cutSignalCleanupTimers = new Set<NodeJS.Timeout>();
  private linuxSecretToolWarned = false;

  constructor(
    vault: Vault,
    quotaService: QuotaService,
    codexVault: CodexVault,
    codexQuotaService: CodexQuotaService,
    workspaceState?: vscode.Memento
  ) {
    this.vault = vault;
    this.quotaService = quotaService;
    this.codexVault = codexVault;
    this.codexQuotaService = codexQuotaService;
    this.workspaceState = workspaceState;

    const savedState = this.vault.getState();
    const host = this.getHostKey();
    const workspaceSaved =
      host === 'vscode'
        ? this.workspaceState?.get<ActiveProviderId>('charlier.selectedProvider')
        : undefined;
    const hostSaved = savedState.selectedProviderByHost?.[host];
    const savedProvider =
      workspaceSaved === 'antigravity' || workspaceSaved === 'codex'
        ? workspaceSaved
        : savedState.selectedProviderByHost !== undefined
          ? host === 'antigravity'
            ? 'antigravity'
            : (hostSaved ?? savedState.selectedProvider)
          : savedState.selectedProvider;
    this.selectedProvider =
      savedProvider === 'antigravity' || savedProvider === 'codex'
        ? savedProvider
        : detectDefaultProvider();

    const savedAgyProfiles = this.vault.listProfiles?.() || [];
    const activeSavedAgy = savedState.activeProfileId
      ? savedAgyProfiles.find((p) => p.id === savedState.activeProfileId)
      : undefined;
    if (activeSavedAgy?.email && activeSavedAgy.email !== 'Unknown') {
      this.lastHydratedAntigravityEmail = activeSavedAgy.email.trim().toLowerCase();
    } else if (typeof this.vault.getLiveSessionInfoAsync === 'function') {
      // Non-blocking cross-OS prime (Windows wincred, macOS Keychain, Linux secret-tool /
      // headless fileTokenStorage) so a cold-boot OAuth refresh never looks like an account switch.
      void this.vault
        .getLiveSessionInfoAsync()
        .then((live) => {
          if (!this.disposed && !this.lastHydratedAntigravityEmail && live?.email) {
            this.lastHydratedAntigravityEmail = live.email.trim().toLowerCase();
          }
        })
        .catch(() => {});
    }
    const savedAgyEmails = new Set(
      savedAgyProfiles.map((p) => (p.email || '').trim().toLowerCase())
    );
    const savedCodexProfiles = this.codexVault.listProfiles?.() || [];
    if (Array.isArray(savedState.promptedUnsavedEmails)) {
      for (const em of savedState.promptedUnsavedEmails) {
        if (typeof em === 'string' && em.trim()) {
          const norm = em.trim().toLowerCase();
          if (!savedAgyEmails.has(norm)) {
            this.promptedEmails.add(norm);
          }
        }
      }
    }
    if (Array.isArray(savedState.promptedUnsavedCodexIdentities)) {
      for (const idKey of savedState.promptedUnsavedCodexIdentities) {
        if (typeof idKey === 'string' && idKey.trim()) {
          const norm = idKey.trim().toLowerCase();
          const [accPart, emailPart] = norm.split('::');
          const matchesSaved = savedCodexProfiles.some(
            (p) =>
              (accPart && (p.accountId || '').toLowerCase() === accPart) ||
              (emailPart && (p.email || '').trim().toLowerCase() === emailPart)
          );
          if (!matchesSaved) {
            this.promptedCodexIdentities.add(norm);
          }
        }
      }
    }

    this.statusBarItem = vscode.window.createStatusBarItem(
      vscode.StatusBarAlignment.Right,
      501
    );
    this.statusBarItem.command = 'charlier.switchProfile';
    this.statusBarItem.show();
    this.windowFocused = (vscode.window as any).state?.focused !== false;
    if (typeof (this.codexQuotaService as any).onTurnLifecycleEvent === 'function') {
      this.unsubCodexTurnLifecycle = (this.codexQuotaService as any).onTurnLifecycleEvent(
        (ev: CodexTurnLifecycleEvent) => this.handleCodexTurnLifecycleEvent(ev)
      );
    }
    if (typeof (this.codexQuotaService as any).onExternalAuthSyncStateChange === 'function') {
      this.unsubCodexExternalSync = (this.codexQuotaService as any).onExternalAuthSyncStateChange(
        () => {
          if (this.disposed) return;
          if (this.codexQuotaService.getPendingExternalAuthSync?.()) {
            if (this.lastFrame) {
              this.renderFrame(this.lastFrame);
            } else {
              this.scheduleUpdate(20, true);
            }
          } else {
            // External sync finished (or cleared): run a single fresh paint straight onto
            // the synced account without flashing stale Account A minus the banner first.
            this.scheduleUpdate(0, true);
            this.scheduleUpdate(60, false);
          }
        }
      );
    }
  }

  private clearCodexUnsavedDismissal(
    accountId?: string | null,
    email?: string | null
  ): void {
    const acc = (accountId || '').trim().toLowerCase();
    const em = (email || '').trim().toLowerCase();
    if (!acc && !em) return;
    const exactKey = `${acc}::${em}`;
    let changed = this.promptedCodexIdentities.delete(exactKey);
    this.sessionDismissedPromptKeys.delete(`codex:${exactKey}`);
    for (const k of Array.from(this.promptedCodexIdentities)) {
      if (
        (acc && k.startsWith(`${acc}::`)) ||
        (em && k.endsWith(`::${em}`))
      ) {
        this.promptedCodexIdentities.delete(k);
        this.sessionDismissedPromptKeys.delete(`codex:${k}`);
        changed = true;
      }
    }
    for (const sk of Array.from(this.sessionDismissedPromptKeys)) {
      if (
        sk.startsWith('codex:') &&
        ((acc && sk.includes(`${acc}::`)) || (em && sk.endsWith(`::${em}`)))
      ) {
        this.sessionDismissedPromptKeys.delete(sk);
      }
    }
    if (changed) {
      this.persistPromptedUnsavedState();
    }
  }

  public attachSidebar(sidebar: CharlierSidebarProvider): void {
    this.sidebar = sidebar;
  }

  public attachWatcherMuter(muter: (durationMs: number) => void): void {
    this.muteExternalWatcher = muter;
  }

  public attachWatcherShortener(
    shortener: (maxRemainingMs: number) => void
  ): void {
    this.shortenExternalWatcherMute = shortener;
  }

  public attachCredentialsMutatedListener(listener: () => void): void {
    this.onCredentialsMutated = listener;
  }

  public attachCliTerminalLaunchedListener(
    listener: (terminal: vscode.Terminal, provider: ActiveProviderId) => void
  ): void {
    this.onCliTerminalLaunched = listener;
  }

  public refreshForThemeChange(): void {
    this.lastTooltipValue = undefined;
    if (this.lastFrame) {
      this.renderFrame(this.lastFrame);
    }
  }

  public isUnsavedPromptSuppressed(): boolean {
    return Date.now() < this.suppressUnsavedPromptUntil;
  }

  public isSwitchInFlightOrSuppressed(): boolean {
    return this.switchesInFlight.size > 0 || this.isUnsavedPromptSuppressed();
  }

  public isAwaitingNewLogin(): boolean {
    return Date.now() < this.awaitingLoginUntil;
  }

  private stopAwaitingLoginWatch(): void {
    if (this.awaitingLoginTimer) {
      clearTimeout(this.awaitingLoginTimer);
      clearInterval(this.awaitingLoginTimer);
      this.awaitingLoginTimer = null;
    }
    this.awaitingLoginUntil = 0;
    this.awaitingLoginProvider = null;
    this.awaitingLoginPrevEmail = null;
    this.awaitingLoginTriggerNow = null;
  }

  private startAwaitingLoginWatch(
    provider: ActiveProviderId,
    previousEmail?: string | null,
    durationMs = 300000,
    options?: { verifyOnly?: boolean }
  ): void {
    this.stopAwaitingLoginWatch();
    if (this.disposed) return;
    const verifyOnly = Boolean(options?.verifyOnly);
    this.awaitingLoginProvider = provider;
    this.awaitingLoginPrevEmail = previousEmail
      ? previousEmail.trim().toLowerCase()
      : null;
    const startedAt = Date.now();
    let burstUntil = startedAt + (verifyOnly ? 8000 : 15000);
    this.awaitingLoginUntil = startedAt + durationMs;
    let notifiedInitialUnverified = false;
    let tickInFlight = false;
    let rerunRequested = false;

    const scheduleNext = (delayMs: number): void => {
      if (this.disposed || Date.now() >= this.awaitingLoginUntil) {
        this.stopAwaitingLoginWatch();
        return;
      }
      if (this.awaitingLoginTimer) {
        clearTimeout(this.awaitingLoginTimer);
        this.awaitingLoginTimer = null;
      }
      this.awaitingLoginTimer = setTimeout(() => {
        void runTick(false);
      }, delayMs);
      (this.awaitingLoginTimer as any)?.unref?.();
    };

    const runTick = async (urgentProbe: boolean): Promise<void> => {
      this.awaitingLoginTimer = null;
      if (this.disposed || Date.now() >= this.awaitingLoginUntil) {
        this.stopAwaitingLoginWatch();
        return;
      }
      if (tickInFlight || this.switchesInFlight.size > 0) {
        if (urgentProbe) {
          rerunRequested = true;
        }
        scheduleNext(Date.now() < burstUntil ? 250 : 900);
        return;
      }

      tickInFlight = true;
      rerunRequested = false;
      let detected = false;
      try {
        if (provider === 'codex') {
          this.codexQuotaService.ensureStdoutObserver?.();
          this.codexVault.invalidateLiveSessionCache?.();
          const live = this.codexVault.getLiveSessionInfo?.(true);
          const email = (live?.email || live?.accountId || '').trim().toLowerCase();
          if (email) {
            detected = true;
            this.codexPanelOnAuthGate = false;
            this.stopAwaitingLoginWatch();
            this.clearCodexUnsavedDismissal(live?.accountId, live?.email);
            this.codexQuotaService.invalidateCache?.();
            await this.update(true);
            void this.checkForNewUnsavedAccount('codex');
            return;
          }
        } else if (verifyOnly) {
          this.vault.invalidateLiveSessionCache?.();
          let summary = await this.quotaService.getQuotaSummary?.(Boolean(urgentProbe)).catch(() => null);
          if (this.disposed) return;
          if (
            summary &&
            Array.isArray(summary.groups) &&
            summary.groups.length > 0 &&
            summary.authStatus !== 'unverified'
          ) {
            detected = true;
            this.antigravityPanelOnAuthGate = false;
            this.stopAwaitingLoginWatch();
            await this.update(true);
            return;
          }
          // On window focus return (e.g. returning from Google verification in browser),
          // probe Cloud Code directly (throttled to >=5s) in case the local `agy` daemon
          // hasn't invalidated its cached VALIDATION_REQUIRED state yet.
          const nowVerify = Date.now();
          if (
            urgentProbe &&
            nowVerify - this.lastVerifyUrgentProbeAt >= 2500 &&
            typeof (this.quotaService as any).probeActiveAccountHealth === 'function'
          ) {
            this.lastVerifyUrgentProbeAt = nowVerify;
            const live = await this.vault.getLiveSessionInfoAsync?.().catch(() => null);
            const activeId = this.vault.getState?.()?.activeProfileId || null;
            const profilesBefore = this.vault.listProfiles?.() || [];
            const activeProf =
              (live?.email
                ? profilesBefore.find(
                    (p) => p.email.toLowerCase() === live.email!.toLowerCase()
                  )
                : null) ||
              (activeId ? profilesBefore.find((p) => p.id === activeId) : null) ||
              null;
            const wasUnverifiedBefore = activeProf?.authStatus === 'unverified';
            const probeStatus = await (this.quotaService as any)
              .probeActiveAccountHealth(this.vault, live?.email || null, activeProf?.id || activeId)
              .catch(() => null);
            if (this.disposed) return;
            if (probeStatus === 'ok') {
              this.lastVerifyUrgentProbeAt = 0;
              this.lastFocusAuthGateProbeAt.antigravity = 0;
              this.quotaService.invalidate?.();
              const freshProf = activeProf
                ? this.vault.listProfiles?.().find((p) => p.id === activeProf.id) || {
                    ...activeProf,
                    authStatus: 'ok' as const
                  }
                : null;
              if (
                freshProf &&
                typeof (this.quotaService as any).refreshInactiveProfile === 'function'
              ) {
                await (this.quotaService as any)
                  .refreshInactiveProfile(freshProf, this.vault, true)
                  .catch(() => null);
              }
              if (this.disposed) return;
              detected = true;
              this.antigravityPanelOnAuthGate = false;
              this.stopAwaitingLoginWatch();
              await this.update(true);
              if (wasUnverifiedBefore && activeProf) {
                vscode.window.showInformationMessage(
                  `Verified & synced Antigravity profile "${activeProf.name}" (${activeProf.email}). Live quota unlocked.`
                );
              }
              return;
            }
          }
        } else {
          this.vault.invalidateLiveSessionCache?.();
          const hasPeek =
            typeof (this.quotaService as any).peekDaemonIdentityAsync === 'function';
          const [live, peek] = await Promise.all([
            this.vault.getLiveSessionInfoAsync?.().catch(() => null),
            hasPeek
              ? (this.quotaService as any).peekDaemonIdentityAsync().catch(() => null)
              : this.quotaService.getQuotaSummary?.(true).catch(() => null)
          ]);
          if (this.disposed) return;

          const email = (live?.email || peek?.email || '').trim().toLowerCase();
          const sameAsLoggedOut = Boolean(
            email && this.awaitingLoginPrevEmail && email === this.awaitingLoginPrevEmail
          );
          const hasDiskEvidence = Boolean(live?.email || live?.hasOAuthCreds);

          if (email && (!sameAsLoggedOut || hasDiskEvidence || peek?.authStatus === 'unverified')) {
            if (peek?.authStatus === 'unverified') {
              this.antigravityPanelOnAuthGate = true;
              if (!notifiedInitialUnverified) {
                notifiedInitialUnverified = true;
                this.promptedEmails.delete(email);
                this.sessionDismissedPromptKeys.delete(`antigravity:${email}`);
                await this.update(true);
                void this.checkForNewUnsavedAccount('antigravity');
              }
            } else if (
              live?.email ||
              live?.hasOAuthCreds ||
              (peek && (!sameAsLoggedOut || !hasPeek))
            ) {
              detected = true;
              this.antigravityPanelOnAuthGate = false;
              this.stopAwaitingLoginWatch();
              this.promptedEmails.delete(email);
              this.sessionDismissedPromptKeys.delete(`antigravity:${email}`);
              await this.update(true);
              void this.checkForNewUnsavedAccount('antigravity');
              this.quotaService
                .getQuotaSummary?.(true)
                .then(() => {
                  if (!this.disposed) {
                    this.scheduleUpdate(40, true);
                  }
                })
                .catch(() => {});
              return;
            }
          }
        }
      } finally {
        tickInFlight = false;
        if (!detected && this.awaitingLoginUntil > Date.now() && !this.disposed) {
          if (rerunRequested) {
            rerunRequested = false;
            scheduleNext(60);
          } else {
            const inBurst = Date.now() < burstUntil;
            scheduleNext(
              verifyOnly ? (inBurst ? 350 : 1000) : inBurst ? 250 : 900
            );
          }
        }
      }
    };

    this.awaitingLoginTriggerNow = () => {
      if (this.disposed || Date.now() >= this.awaitingLoginUntil) return;
      burstUntil = Date.now() + (verifyOnly ? 8000 : 15000);
      if (this.awaitingLoginTimer) {
        clearTimeout(this.awaitingLoginTimer);
        this.awaitingLoginTimer = null;
      }
      if (tickInFlight) {
        rerunRequested = true;
        return;
      }
      void runTick(true);
    };

    scheduleNext(verifyOnly ? 450 : 150);
  }

  private getActiveAuthGateStatus(): { antigravity: boolean; codex: boolean } {
    const agyProfiles = this.vault.listProfiles?.() || [];
    const agyActiveId = this.lastFrame?.agy.activeProfile?.id || null;
    const agyActive = agyActiveId
      ? agyProfiles.find((p) => p.id === agyActiveId) || this.lastFrame?.agy.activeProfile || null
      : null;
    const agyStatus = resolveEffectiveAuthStatus(
      agyActive?.authStatus,
      this.lastFrame?.agy.live.authStatus
    );
    const agyGated = Boolean(
      this.antigravityPanelOnAuthGate || isAntigravityAuthGateStatus(agyStatus)
    );

    const codexProfiles = this.codexVault.listProfiles?.() || [];
    const codexActiveId = this.lastFrame?.codex.activeProfile?.id || null;
    const codexActive = codexActiveId
      ? codexProfiles.find((p) => p.id === codexActiveId) || this.lastFrame?.codex.activeProfile || null
      : null;
    const codexStatus = resolveEffectiveAuthStatus(
      codexActive?.authStatus,
      this.lastFrame?.codex.live.authStatus
    );
    const codexGated = Boolean(
      this.codexPanelOnAuthGate ||
        codexStatus === 'revoked' ||
        codexStatus === 'expired'
    );

    return { antigravity: agyGated, codex: codexGated };
  }

  private async probeFocusedAuthRecoveryNow(_allowFollowUp = true): Promise<void> {
    if (
      this.disposed ||
      this.switchesInFlight.size > 0 ||
      this.focusAuthGateProbeInFlight
    ) {
      return;
    }
    const gated = this.getActiveAuthGateStatus();
    if (!gated.antigravity && !gated.codex) {
      return;
    }

    const now = Date.now();
    const shouldProbeAgy =
      gated.antigravity && now - this.lastFocusAuthGateProbeAt.antigravity >= 5000;
    const shouldProbeCodex =
      gated.codex && now - this.lastFocusAuthGateProbeAt.codex >= 5000;
    if (!shouldProbeAgy && !shouldProbeCodex) {
      return;
    }

    this.focusAuthGateProbeInFlight = true;
    try {
      const tasks: Array<Promise<unknown>> = [];
      let recoveredAny = false;

      if (shouldProbeAgy) {
        this.lastFocusAuthGateProbeAt.antigravity = now;
        tasks.push(
          (async () => {
            this.vault.invalidateLiveSessionCache?.();
            let summary = await this.quotaService.getQuotaSummary?.(true).catch(() => null);
            if (this.disposed) return;
            if (
              summary &&
              Array.isArray(summary.groups) &&
              summary.groups.length > 0 &&
              !isAntigravityAuthGateStatus(summary.authStatus)
            ) {
              recoveredAny = true;
              this.antigravityPanelOnAuthGate = false;
              await this.detectAndSyncReauthenticatedSession('antigravity').catch(() => false);
              return;
            }
            if (typeof (this.quotaService as any).probeActiveAccountHealth === 'function') {
              const live = await this.vault.getLiveSessionInfoAsync?.().catch(() => null);
              const activeId = this.vault.getState?.()?.activeProfileId || null;
              const profilesBefore = this.vault.listProfiles?.() || [];
              const activeProf =
                (live?.email
                  ? profilesBefore.find(
                      (p) => p.email.toLowerCase() === live.email!.toLowerCase()
                    )
                  : null) ||
                (activeId ? profilesBefore.find((p) => p.id === activeId) : null) ||
                null;
              const wasUnverifiedBefore = activeProf?.authStatus === 'unverified';
              const status = await (this.quotaService as any)
                .probeActiveAccountHealth(this.vault, live?.email || null, activeProf?.id || activeId)
                .catch(() => null);
              if (this.disposed) return;
              if (status === 'ok') {
                this.lastFocusAuthGateProbeAt.antigravity = 0;
                this.quotaService.invalidate?.();
                const freshProf = activeProf
                  ? this.vault.listProfiles?.().find((p) => p.id === activeProf.id) || {
                      ...activeProf,
                      authStatus: 'ok' as const
                    }
                  : null;
                if (
                  freshProf &&
                  typeof (this.quotaService as any).refreshInactiveProfile === 'function'
                ) {
                  await (this.quotaService as any)
                    .refreshInactiveProfile(freshProf, this.vault, true)
                    .catch(() => null);
                }
                recoveredAny = true;
                this.antigravityPanelOnAuthGate = false;
                if (wasUnverifiedBefore && activeProf) {
                  vscode.window.showInformationMessage(
                    `Verified & synced Antigravity profile "${activeProf.name}" (${activeProf.email}). Live quota unlocked.`
                  );
                }
                return;
              }
            }
            if (await this.detectAndSyncReauthenticatedSession('antigravity').catch(() => false)) {
              recoveredAny = true;
            }
          })()
        );
      }

      if (shouldProbeCodex) {
        this.lastFocusAuthGateProbeAt.codex = now;
        tasks.push(
          (async () => {
            this.codexVault.invalidateLiveSessionCache?.();
            if (await this.detectAndSyncReauthenticatedSession('codex').catch(() => false)) {
              recoveredAny = true;
              return;
            }
            const live = this.codexVault.getLiveSessionInfo?.(true);
            if (live && live.authMode !== 'apikey' && (live.email || live.accountId || live.hasOAuthCreds)) {
              const res = await this.codexQuotaService
                .getActiveQuotaSummary?.(this.codexVault, true)
                .catch(() => null);
              if (res?.metric) {
                this.lastFocusAuthGateProbeAt.codex = 0;
                recoveredAny = true;
                this.codexPanelOnAuthGate = false;
              }
            }
          })()
        );
      }

      await Promise.allSettled(tasks);
      if (this.disposed) return;
      if (recoveredAny) {
        if (this.focusAuthGateFollowUpTimer) {
          clearTimeout(this.focusAuthGateFollowUpTimer);
          this.focusAuthGateFollowUpTimer = null;
        }
        await this.update(true);
      }
    } finally {
      this.focusAuthGateProbeInFlight = false;
    }
  }

  private syncIsolatedCliHomeToVault(
    provider: ActiveProviderId,
    profileId: string
  ): void {
    try {
      if (provider === 'codex') {
        if (syncCodexCliHomeToVault(profileId)) {
          this.codexVault.invalidateLiveSessionCache();
        }
      } else {
        if (syncAntigravityCliHomeToVault(profileId)) {
          this.vault.invalidateLiveSessionCache();
        }
      }
    } catch {}
  }

  private claimedTerminalKey(
    provider: ActiveProviderId,
    profileId: string
  ): string {
    return `${provider}:${profileId}`;
  }

  public getClaimedProfileIds(provider: ActiveProviderId): Set<string> {
    const activeTerminals = (vscode.window as any).terminals as
      | ReadonlyArray<vscode.Terminal>
      | undefined;
    const ids = new Set<string>();
    for (const [key, entry] of Array.from(this.claimedTerminals.entries())) {
      if (
        Array.isArray(activeTerminals) &&
        !activeTerminals.includes(entry.terminal)
      ) {
        this.syncIsolatedCliHomeToVault(entry.provider, entry.profileId);
        this.claimedTerminals.delete(key);
        continue;
      }
      if (entry.provider === provider) {
        ids.add(entry.profileId);
      }
    }
    return ids;
  }

  public handleTerminalClosed(terminal: vscode.Terminal): void {
    let changed = false;
    const launched = this.launchedCliTerminals.get(terminal);
    if (launched) {
      this.syncIsolatedCliHomeToVault(launched.provider, launched.profileId);
      this.launchedCliTerminals.delete(terminal);
    }
    const released: Array<{ provider: ActiveProviderId; profileId: string }> = [];
    for (const [key, entry] of Array.from(this.claimedTerminals.entries())) {
      if (entry.terminal === terminal) {
        if (!launched) {
          this.syncIsolatedCliHomeToVault(entry.provider, entry.profileId);
        }
        released.push({ provider: entry.provider, profileId: entry.profileId });
        this.claimedTerminals.delete(key);
        changed = true;
      }
    }
    if (changed) {
      this.scheduleUpdate(60, true);
      this.refreshReleasedCliProfiles(released);
    }
  }

  public handleTerminalCommandStarted(
    terminal: vscode.Terminal,
    commandLine: string
  ): void {
    const launched = this.launchedCliTerminals.get(terminal);
    if (!launched) return;
    const extraBins = launched.executableBasename
      ? { [launched.provider]: launched.executableBasename }
      : undefined;
    if (detectProviderFromTerminalCommand(commandLine, 0, extraBins) !== launched.provider) {
      return;
    }
    const stillExists =
      launched.provider === 'codex'
        ? this.codexVault.listProfiles().some((p) => p.id === launched.profileId)
        : Boolean(this.vault.getProfile(launched.profileId));
    if (!stillExists) {
      this.launchedCliTerminals.delete(terminal);
      return;
    }
    const key = this.claimedTerminalKey(launched.provider, launched.profileId);
    const existing = this.claimedTerminals.get(key);
    if (existing && existing.terminal !== terminal) {
      const openTerminals = (vscode.window as any).terminals as
        | ReadonlyArray<vscode.Terminal>
        | undefined;
      if (!Array.isArray(openTerminals) || openTerminals.includes(existing.terminal)) {
        // Another live terminal currently owns this profile claim; do not clobber it.
        return;
      }
    }
    if (!existing) {
      // Refresh the isolated CLI home from the vault before re-claiming so tokens rotated
      // in the IDE while this shell was idle do not replay a stale single-use RTR token.
      try {
        const inputs = this.getCliResolutionInputs();
        if (launched.provider === 'codex') {
          prepareCodexCliHome(launched.profileId, inputs);
        } else {
          prepareAntigravityCliHome(launched.profileId, inputs);
        }
      } catch {}
    }
    if (!existing || existing.terminal !== terminal) {
      this.claimedTerminals.set(key, {
        terminal,
        provider: launched.provider,
        profileId: launched.profileId,
        profileName: launched.profileName,
        executableBasename: launched.executableBasename
      });
      this.scheduleUpdate(60, true);
    }
  }

  public handleTerminalCommandEnded(
    terminal: vscode.Terminal,
    commandLine: string
  ): void {
    let changed = false;
    const released: Array<{ provider: ActiveProviderId; profileId: string }> = [];
    for (const [key, entry] of Array.from(this.claimedTerminals.entries())) {
      if (entry.terminal !== terminal) continue;
      const extraBins = entry.executableBasename
        ? { [entry.provider]: entry.executableBasename }
        : undefined;
      if (detectProviderFromTerminalCommand(commandLine, 0, extraBins) === entry.provider) {
        this.syncIsolatedCliHomeToVault(entry.provider, entry.profileId);
        released.push({ provider: entry.provider, profileId: entry.profileId });
        this.claimedTerminals.delete(key);
        changed = true;
      }
    }
    if (changed) {
      this.scheduleUpdate(60, true);
      this.refreshReleasedCliProfiles(released);
    }
  }

  private refreshReleasedCliProfiles(
    released: Array<{ provider: ActiveProviderId; profileId: string }>
  ): void {
    if (this.disposed || released.length === 0) return;
    const agyIds = new Set(
      released.filter((r) => r.provider === 'antigravity').map((r) => r.profileId)
    );
    const codexIds = new Set(
      released.filter((r) => r.provider === 'codex').map((r) => r.profileId)
    );
    const tasks: Array<Promise<unknown>> = [];
    if (agyIds.size > 0 && typeof (this.quotaService as any).refreshProfileIds === 'function') {
      tasks.push(
        (this.quotaService as any).refreshProfileIds(
          this.vault.listProfiles(),
          agyIds,
          this.vault,
          true
        )
      );
    }
    if (codexIds.size > 0 && typeof (this.codexQuotaService as any).refreshProfileIds === 'function') {
      tasks.push(
        (this.codexQuotaService as any).refreshProfileIds(codexIds, this.codexVault)
      );
    }
    if (tasks.length > 0) {
      Promise.allSettled(tasks)
        .then(() => {
          if (!this.disposed) {
            this.scheduleUpdate(60, true);
          }
        })
        .catch(() => {});
    }
  }

  private getAutoRefreshIntervalMs(): number {
    const raw = vscode.workspace
      ?.getConfiguration?.('charlier')
      ?.get<number>('autoRefreshInterval', 60);
    if (typeof raw !== 'number' || !Number.isFinite(raw)) {
      return 60_000;
    }
    if (raw <= 0) {
      return 0;
    }
    return Math.max(30, Math.min(3600, Math.round(raw))) * 1000;
  }

  private isActiveForAutoRefresh(): boolean {
    if (this.windowFocused) return true;
    // Cross-OS Linux/Wayland & macOS Spaces fallback: if focus event was missed
    // by the compositor but the user interacted inside VS Code after the last blur.
    const now = Date.now();
    return (
      this.lastUserInteractionAt > this.lastBlurAt &&
      now - this.lastUserInteractionAt < 90_000
    );
  }

  public noteUserActivity(): void {
    if (this.disposed) return;
    this.lastUserInteractionAt = Date.now();
  }

  public isAntigravityRelayBackgroundMonitorActive(): boolean {
    if (this.disposed) return false;
    return (
      this.isFailoverRailArmed('antigravity') ||
      Boolean(this.pendingAntigravityDrain) ||
      Boolean(this.pendingAntigravityExternalSync)
    );
  }

  public startAntigravityStateStream(): void {
    if (this.disposed) return;
    const startFn = (this.quotaService as any).startStateStream;
    if (typeof startFn !== 'function') return;
    startFn.call(this.quotaService, (nextPool: AntigravityModelPool | null | undefined) => {
      if (
        this.disposed ||
        this.switchesInFlight.has('antigravity') ||
        this.pendingAntigravityExternalSync
      ) {
        return;
      }
      if (this.lastFrame) {
        const agyTargetEmail =
          this.lastFrame.agy.activeProfile?.email || this.lastFrame.agy.live.email || null;
        if (
          this.lastFrame.agy.quota &&
          (!this.lastFrame.agy.quota.email ||
            !agyTargetEmail ||
            quotaMatchesIdentity(this.lastFrame.agy.quota.email, agyTargetEmail))
        ) {
          if (nextPool === undefined) {
            const { activeModelPool: _drop, ...restQuota } = this.lastFrame.agy.quota;
            this.lastFrame.agy.quota = restQuota;
          } else {
            this.lastFrame.agy.quota = {
              ...this.lastFrame.agy.quota,
              activeModelPool: nextPool
            };
          }
        } else if (!this.lastFrame.agy.quota && this.quotaService.getCachedSummary?.()) {
          if (this.selectedProvider === 'antigravity') {
            this.scheduleUpdate(25, false);
          }
          return;
        }
        if (this.selectedProvider === 'antigravity') {
          this.renderFrame(this.lastFrame);
        }
      } else if (this.selectedProvider === 'antigravity') {
        this.scheduleUpdate(25, false);
      }
    });
  }

  public startAutoRefreshLoop(): void {
    this.stopAutoRefreshLoop();
    if (this.disposed) return;
    const intervalMs = this.getAutoRefreshIntervalMs();
    if (intervalMs <= 0) return;

    this.autoRefreshTimer = setInterval(() => {
      if (this.disposed) {
        this.stopAutoRefreshLoop();
        return;
      }
      if (
        !this.isActiveForAutoRefresh() &&
        !this.isAntigravityRelayBackgroundMonitorActive()
      ) {
        return;
      }
      void this.runAutoRefreshTick();
    }, intervalMs);
    (this.autoRefreshTimer as any)?.unref?.();
  }

  public stopAutoRefreshLoop(): void {
    if (this.autoRefreshTimer) {
      clearInterval(this.autoRefreshTimer);
      this.autoRefreshTimer = null;
    }
  }

  public reconfigureAutoRefresh(): void {
    if (this.disposed) return;
    const intervalMs = this.getAutoRefreshIntervalMs();
    if (intervalMs <= 0) {
      this.stopAutoRefreshLoop();
      return;
    }
    this.startAutoRefreshLoop();
  }

  public handleCockpitVisibilityChanged(visible: boolean): void {
    if (this.disposed) return;
    this.sidebarVisible = visible;
    if (visible) {
      this.noteUserActivity();
      if (this.hasCompletedInitialUpdate) {
        void this.runAutoRefreshTick({ forceActive: true, maxActiveAgeMs: 15_000 });
      }
    }
  }

  public handleWindowFocusChanged(focused: boolean): void {
    if (this.disposed) return;
    this.windowFocused = focused;
    if (focused) {
      this.noteUserActivity();
      if (this.pendingAntigravityExternalSync) {
        // When a sibling window already wrote a new account to the shared OS keyring and this
        // window regains focus, `agy`'s own webview `focus` listener (`oCb -> hasAuthToken`) can
        // immediately cancel active turns/subagents and reload to `/`. Trigger a fast probe so
        // Charlier detects an external hijack and restores + resumes the interrupted chat cleanly.
        this.pendingAntigravityExternalSync.lastFocusAt = Date.now();
        this.scheduleAntigravityExternalSyncPoll(450);
      }
      if (!this.autoRefreshTimer && this.getAutoRefreshIntervalMs() > 0) {
        this.startAutoRefreshLoop();
      }
      if (this.isAwaitingNewLogin() && this.awaitingLoginTriggerNow) {
        // Returning from Google verification or browser OAuth: wake awaitingLoginWatch at 0ms
        // instead of sleeping through a 1-2s poll timer so Charlier updates ahead of the IDE.
        this.awaitingLoginTriggerNow();
      } else if (this.hasCompletedInitialUpdate) {
        const gated = this.getActiveAuthGateStatus();
        if (gated.antigravity || gated.codex) {
          void this.probeFocusedAuthRecoveryNow(true);
        } else {
          void this.runAutoRefreshTick({ forceActive: true, maxActiveAgeMs: 20_000 });
        }
      }
    } else {
      this.lastBlurAt = Date.now();
    }
  }

  public handleProviderActivity(
    provider: ActiveProviderId,
    event: 'stream' | 'turn/completed' | 'rateLimits/updated' = 'stream',
    options?: { unfocusedRelay?: boolean; unfocusedOwned?: boolean }
  ): void {
    if (this.disposed) return;
    if (!options?.unfocusedRelay && !options?.unfocusedOwned) {
      this.noteUserActivity();
      if (provider === 'antigravity' && event === 'stream') {
        this.lastOwnedAgyStreamAt = Date.now();
      }
    }

    if (provider === 'codex' && event === 'rateLimits/updated') {
      if (this.codexQuotaService.getPendingExternalAuthSync?.()) {
        return;
      }
      this.lastActivityRefreshAt.codex = Date.now();
      this.scheduleUpdate(40, true);
      const liveMetric = this.codexQuotaService.getCachedMetric?.() || null;
      if (liveMetric) {
        void this.evaluateAutoFailover('codex', { liveMetrics: liveMetric }).catch(() => {});
      }
      return;
    }

    const scheduleActivityProbe = (waitMs: number) => {
      const existing = this.activityRefreshTimers[provider];
      if (existing) {
        clearTimeout(existing);
      }
      const timer = setTimeout(() => {
        delete this.activityRefreshTimers[provider];
        if (this.disposed || this.switchesInFlight.size > 0 || this.isAwaitingNewLogin()) {
          return;
        }
        const now = Date.now();
        if (provider === 'codex') {
          if (this.codexQuotaService.getPendingExternalAuthSync?.()) {
            return;
          }
          const lastCodexFetch =
            typeof (this.codexQuotaService as any).getLastFetchTime === 'function'
              ? (this.codexQuotaService as any).getLastFetchTime()
              : 0;
          if (now - lastCodexFetch < 5000) {
            this.scheduleUpdate(40, true);
            return;
          }
          const elapsed = now - this.lastActivityRefreshAt.codex;
          if (elapsed < 12_000) {
            // Trailing reschedule so back-to-back turns never drop the final burn update.
            scheduleActivityProbe(12_000 - elapsed + 100);
            return;
          }
          this.lastActivityRefreshAt.codex = now;
          const live = this.codexVault.getLiveSessionInfo?.();
          if (!live || live.authMode === 'apikey' || (!live.email && !live.accountId && !live.hasOAuthCreds)) {
            return;
          }
          this.codexQuotaService
            .getActiveQuotaSummary?.(this.codexVault, true)
            ?.then((res) => {
              if (!this.disposed && res?.metric) {
                this.scheduleUpdate(50, true);
                void this.evaluateAutoFailover('codex', { liveMetrics: res.metric }).catch(() => {});
              }
            })
            .catch(() => {});
        } else {
          if (this.pendingAntigravityExternalSync) {
            void this.pollAntigravityExternalSyncOnce().catch(() => {});
            return;
          }
          if (this.pendingAntigravityDrain) {
            void this.pollAntigravityDrainOnce().catch(() => {});
          }
          void (this.quotaService as any).reconcileRunningModelLockNow?.().catch(() => {});
          const elapsed = now - this.lastActivityRefreshAt.antigravity;
          if (elapsed < 8_000) {
            // Trailing reschedule so a write at turn-start never drops the post-turn 5h burn sync.
            scheduleActivityProbe(8_000 - elapsed + 100);
            return;
          }
          this.lastActivityRefreshAt.antigravity = now;
          this.quotaService
            .getQuotaSummary?.(true)
            ?.then((summary) => {
              if (!this.disposed && summary) {
                this.scheduleUpdate(50, true);
                void this.evaluateAutoFailover('antigravity', { liveSummary: summary }).catch(() => {});
              }
            })
            .catch(() => {});
        }
      }, waitMs);
      (timer as any)?.unref?.();
      this.activityRefreshTimers[provider] = timer;
    };

    const delayMs = provider === 'codex' ? 1200 : 2500;
    scheduleActivityProbe(delayMs);
  }

  private syncFresherDiskMetadataIntoCaches(): boolean {
    if (this.disposed || !this.lastFrame) return false;
    const summarizeProfile = (p: ProfileMetadata): string => {
      const cq = p.cachedQuota;
      return [
        p.id,
        p.name,
        p.planOverride || '',
        p.authStatus || '',
        p.authErrorCode || '',
        cq?.plan || '',
        cq?.updatedAt || 0,
        cq?.gemini || '',
        cq?.gemini5h || '',
        cq?.gemini7d || '',
        cq?.claudeGpt || '',
        cq?.claude5h || '',
        cq?.claude7d || '',
        cq?.codex5h || '',
        cq?.codex7d || '',
        cq?.codexResetCredits ?? '',
        cq?.codexCreditsBalance || ''
      ].join('|');
    };
    const buildListSig = (list: ProfileMetadata[]): string =>
      list.map(summarizeProfile).sort().join('\n');

    const diskAgyProfiles = this.vault.listProfiles();
    const diskCodexProfiles = this.codexVault.listProfiles();

    const agyActiveId = this.lastFrame.agy.activeProfile?.id || null;
    if (agyActiveId) {
      const diskActiveAgy = diskAgyProfiles.find((p) => p.id === agyActiveId);
      const diskAgyUpdatedAt = diskActiveAgy?.cachedQuota?.updatedAt || 0;
      if (diskAgyUpdatedAt > 0) {
        (this.quotaService as any).invalidateSummaryIfOlderThan?.(diskAgyUpdatedAt);
      }
    }

    const codexActiveId = this.lastFrame.codex.activeProfile?.id || null;
    if (codexActiveId) {
      const diskActiveCodex = diskCodexProfiles.find((p) => p.id === codexActiveId);
      if (diskActiveCodex?.cachedQuota?.updatedAt) {
        (this.codexQuotaService as any).adoptFresherDiskMetric?.(
          diskActiveCodex.cachedQuota,
          {
            email: diskActiveCodex.email,
            accountId: diskActiveCodex.accountId
          }
        );
      }
    }

    const agyChanged = buildListSig(diskAgyProfiles) !== buildListSig(this.lastFrame.agy.profiles);
    const codexChanged =
      buildListSig(diskCodexProfiles) !== buildListSig(this.lastFrame.codex.profiles);
    return agyChanged || codexChanged;
  }

  public handleExternalMetadataSync(): void {
    if (this.disposed || this.switchesInFlight.size > 0 || this.isAwaitingNewLogin()) {
      return;
    }
    if (this.syncFresherDiskMetadataIntoCaches()) {
      this.scheduleUpdate(40, true);
    }
  }

  public async runAutoRefreshTick(options?: {
    forceActive?: boolean;
    forceStandby?: boolean;
    maxActiveAgeMs?: number;
  }): Promise<void> {
    if (
      this.disposed ||
      this.autoRefreshTickInFlight ||
      this.switchesInFlight.size > 0 ||
      this.isAwaitingNewLogin()
    ) {
      return;
    }
    const forceActive = Boolean(options?.forceActive);
    const forceStandby = Boolean(options?.forceStandby);
    const isFocusedOrRecent = this.isActiveForAutoRefresh();
    const armedUnfocusedAgyOnly =
      !forceActive &&
      !forceStandby &&
      !isFocusedOrRecent &&
      this.isAntigravityRelayBackgroundMonitorActive();
    if (!forceActive && !forceStandby && !isFocusedOrRecent && !armedUnfocusedAgyOnly) {
      return;
    }

    this.autoRefreshTickInFlight = true;
    try {
      const now = Date.now();
      const configuredMs = this.getAutoRefreshIntervalMs();
      const effectiveIntervalMs = configuredMs > 0 ? configuredMs : 60_000;
      const maxActiveAgeMs = options?.maxActiveAgeMs ?? Math.max(15_000, effectiveIntervalMs - 2000);
      const standbyIntervalMs = Math.max(300_000, effectiveIntervalMs * 5);

      const tasks: Array<Promise<unknown>> = [];
      let shouldRepaint = forceActive ? this.syncFresherDiskMetadataIntoCaches() : false;

      // Tier 1: Active Hero telemetry for selected provider (plus any non-selected provider
      // whose Autopilot Relay Rail is actively armed so background tasks never miss a cut)
      const agyRailArmed = this.isFailoverRailArmed('antigravity');
      const codexRailArmed = this.isFailoverRailArmed('codex');
      if (this.selectedProvider === 'antigravity' || agyRailArmed || armedUnfocusedAgyOnly) {
        const cachedAgy = this.quotaService.getCachedSummary?.();
        const agyAge = cachedAgy?.fetchedAt ? now - cachedAgy.fetchedAt : Infinity;
        if (agyAge >= maxActiveAgeMs && typeof this.quotaService.getQuotaSummary === 'function') {
          shouldRepaint = true;
          tasks.push(
            this.quotaService
              .getQuotaSummary(true)
              .then((summary) => {
                if (!this.disposed && summary) {
                  void this.evaluateAutoFailover('antigravity', { liveSummary: summary }).catch(() => {});
                }
                return summary;
              })
              .catch(() => null)
          );
        } else if (
          cachedAgy &&
          (forceActive || isFocusedOrRecent) &&
          typeof (this.quotaService as any).refreshActiveModelPoolFast === 'function'
        ) {
          const prevPool = cachedAgy.activeModelPool ?? null;
          tasks.push(
            (this.quotaService as any)
              .refreshActiveModelPoolFast(200)
              .then((nextPool: AntigravityModelPool | null) => {
                if (!this.disposed && nextPool !== prevPool) {
                  shouldRepaint = true;
                }
                return nextPool;
              })
              .catch(() => null)
          );
        }
      }
      if (armedUnfocusedAgyOnly) {
        await Promise.allSettled(tasks);
        if (shouldRepaint && !this.disposed) {
          this.scheduleUpdate(60, true);
        }
        return;
      }
      if (this.selectedProvider === 'codex' || codexRailArmed) {
        const codexLive = this.codexVault.getLiveSessionInfo?.();
        const hasCodexSession = Boolean(
          codexLive &&
            codexLive.authMode !== 'apikey' &&
            (codexLive.email || codexLive.accountId || codexLive.hasOAuthCreds)
        );
        const lastCodexFetch =
          typeof (this.codexQuotaService as any).getLastFetchTime === 'function'
            ? (this.codexQuotaService as any).getLastFetchTime()
            : 0;
        const codexAge = lastCodexFetch > 0 ? now - lastCodexFetch : Infinity;
        if (
          hasCodexSession &&
          codexAge >= maxActiveAgeMs &&
          typeof this.codexQuotaService.getActiveQuotaSummary === 'function'
        ) {
          shouldRepaint = true;
          tasks.push(
            this.codexQuotaService
              .getActiveQuotaSummary(this.codexVault, true)
              .then((res) => {
                if (!this.disposed && res?.metric) {
                  void this.evaluateAutoFailover('codex', { liveMetrics: res.metric }).catch(() => {});
                }
                return res;
              })
              .catch(() => null)
          );
        }
      }

      // Tier 2: CLI CLAIMED standby profiles refresh at active cadence so parallel terminal burn stays live
      const claimedAgy = this.getClaimedProfileIds('antigravity');
      const claimedCodex = this.getClaimedProfileIds('codex');
      if (
        claimedAgy.size > 0 &&
        typeof (this.quotaService as any).refreshProfileIds === 'function'
      ) {
        const agyProfiles = this.vault.listProfiles();
        shouldRepaint = true;
        tasks.push(
          (this.quotaService as any)
            .refreshProfileIds(agyProfiles, claimedAgy, this.vault, false)
            .catch(() => 0)
        );
      }
      if (
        claimedCodex.size > 0 &&
        typeof (this.codexQuotaService as any).refreshProfileIds === 'function'
      ) {
        shouldRepaint = true;
        tasks.push(
          (this.codexQuotaService as any)
            .refreshProfileIds(claimedCodex, this.codexVault, false)
            .catch(() => 0)
        );
      }

      // Tier 3: Unclaimed inactive standbys refresh gently (default every 5m while focused)
      const standbyDue =
        forceStandby ||
        (configuredMs > 0 && now - this.lastStandbyAutoRefreshAt >= standbyIntervalMs);
      if (standbyDue) {
        this.lastStandbyAutoRefreshAt = now;
        const agyProfiles = this.vault.listProfiles();
        const agyState = this.vault.getState();
        const agyLive = await this.vault.getLiveSessionInfoAsync().catch(() => null);
        if (agyProfiles.length > 0 && typeof this.quotaService.refreshAllInactiveProfiles === 'function') {
          this.lastAntigravityBackgroundRefreshAttempt = now;
          shouldRepaint = true;
          tasks.push(
            this.quotaService
              .refreshAllInactiveProfiles(
                agyProfiles,
                agyLive?.email ?? null,
                agyState.activeProfileId,
                this.vault,
                false
              )
              .catch(() => {})
          );
        }
        const codexProfiles = this.codexVault.listProfiles();
        if (
          codexProfiles.length > 0 &&
          typeof this.codexQuotaService.refreshAllProfiles === 'function'
        ) {
          this.lastCodexBackgroundRefreshAttempt = now;
          shouldRepaint = true;
          tasks.push(
            this.codexQuotaService.refreshAllProfiles(this.codexVault, false).catch(() => 0)
          );
        }
      }

      if (tasks.length > 0) {
        await Promise.allSettled(tasks);
      }
      if (!this.disposed && shouldRepaint) {
        this.scheduleUpdate(60, true);
      }
    } finally {
      this.autoRefreshTickInFlight = false;
    }
  }

  public handleLoginCompleted(provider: ActiveProviderId): void {
    if (this.disposed) return;
    this.suppressUnsavedPromptUntil = 0;
    if (provider === 'codex') {
      this.codexVault.invalidateLiveSessionCache();
      const live = this.codexVault.getLiveSessionInfo?.(true);
      this.clearCodexUnsavedDismissal(live?.accountId, live?.email);
      this.codexQuotaService.invalidateCache();
      if (this.loginFollowUpTimer) {
        clearTimeout(this.loginFollowUpTimer);
      }
      this.loginFollowUpTimer = setTimeout(() => {
        this.loginFollowUpTimer = null;
        if (this.disposed) return;
        this.codexVault.invalidateLiveSessionCache?.();
        const latest = this.codexVault.getLiveSessionInfo?.(true);
        this.clearCodexUnsavedDismissal(latest?.accountId, latest?.email);
        void this.update();
        void this.checkForNewUnsavedAccount('codex');
      }, 350);
      (this.loginFollowUpTimer as any)?.unref?.();
    } else {
      this.vault.invalidateLiveSessionCache();
      this.quotaService.invalidate();
    }
    void this.checkForNewUnsavedAccount(provider);
  }

  private pinDeckForCockpitInteraction(hardMs = 0, streamMs = 12_000): void {
    const now = Date.now();
    if (hardMs > 0) {
      this.manualProviderPinUntil = Math.max(this.manualProviderPinUntil, now + hardMs);
    }
    if (streamMs > 0) {
      this.cockpitStreamPinUntil = Math.max(this.cockpitStreamPinUntil, now + streamMs);
    }
  }

  public getSidebarCallbacks(): CockpitCallbacks {
    return {
      onSelectProvider: async (provider: ActiveProviderId) => {
        await this.switchProvider(provider);
      },
      onSwitchProfile: async (
        provider: ActiveProviderId,
        profileId: string,
        cliOnly?: boolean
      ) => {
        this.pinDeckForCockpitInteraction();
        await this.handleSwitch(profileId, provider, Boolean(cliOnly), {
          origin: 'cockpit'
        });
      },
      onRefreshAll: async (provider: ActiveProviderId) => {
        this.pinDeckForCockpitInteraction();
        await this.refreshQuota(provider);
      },
      onRefreshSingle: async (provider: ActiveProviderId, profileId: string) => {
        this.pinDeckForCockpitInteraction();
        if (provider === 'codex') {
          await this.codexQuotaService.refreshProfileQuota(
            profileId,
            this.codexVault
          );
        } else {
          const prof = this.vault.getProfile(profileId);
          if (prof) {
            const live = await this.vault.getLiveSessionInfoAsync();
            const isActive = live.email
              ? live.email.toLowerCase() === prof.email.toLowerCase()
              : live.hasOAuthCreds && this.vault.getState().activeProfileId === prof.id;
            if (isActive) {
              const summary = await this.quotaService.getQuotaSummary(true);
              const summaryHasNoGroups =
                !summary ||
                (typeof summary === 'object' &&
                  Array.isArray(summary.groups) &&
                  summary.groups.length === 0 &&
                  !isAntigravityAuthGateStatus(summary.authStatus));
              if (
                summaryHasNoGroups &&
                typeof (this.quotaService as any).probeActiveAccountHealth === 'function'
              ) {
                await (this.quotaService as any)
                  .probeActiveAccountHealth(
                    this.vault,
                    live.email || prof.email,
                    prof.id
                  )
                  .catch(() => null);
              }
            } else {
              await this.quotaService.refreshInactiveProfile(prof, this.vault, true);
            }
          }
        }
        await this.update(true);
      },
      onSaveActive: async (provider: ActiveProviderId) => {
        this.pinDeckForCockpitInteraction();
        await this.handleSaveCurrent(provider);
      },
      onAddAccount: async (provider: ActiveProviderId) => {
        this.pinDeckForCockpitInteraction();
        await this.handleAddAccount(provider);
      },
      onVerifyAccount: async (provider: ActiveProviderId, profileId?: string) => {
        this.pinDeckForCockpitInteraction();
        if (provider === 'antigravity') {
          await this.handleVerifyAccount(profileId);
        }
      },
      onRenameProfile: async (provider: ActiveProviderId, profileId: string) => {
        this.pinDeckForCockpitInteraction();
        await this.handleRename(profileId, provider);
      },
      onDeleteProfile: async (provider: ActiveProviderId, profileId: string) => {
        this.pinDeckForCockpitInteraction();
        await this.handleDelete(profileId, provider);
      },
      onViewDetails: async (provider: ActiveProviderId, profileId: string) => {
        this.pinDeckForCockpitInteraction();
        await this.showQuotaDetails(profileId, provider);
      },
      onToggleFailoverEnabled: async (provider: ActiveProviderId) => {
        this.pinDeckForCockpitInteraction();
        await this.handleToggleFailoverEnabled(provider);
      },
      onToggleFailoverProfile: async (provider: ActiveProviderId, profileId: string) => {
        this.pinDeckForCockpitInteraction();
        await this.handleToggleFailoverProfile(provider, profileId);
      },
      onMoveFailoverProfile: async (
        provider: ActiveProviderId,
        profileId: string,
        direction: 'up' | 'down'
      ) => {
        this.pinDeckForCockpitInteraction();
        await this.handleMoveFailoverProfile(provider, profileId, direction);
      },
      onClearFailoverRail: async (provider: ActiveProviderId) => {
        this.pinDeckForCockpitInteraction();
        await this.handleClearFailoverRail(provider);
      },
      onCutNowCodex: async () => {
        this.pinDeckForCockpitInteraction();
        await this.handleCutNowCodex();
      },
      onCancelCodexDrain: async () => {
        this.pinDeckForCockpitInteraction();
        await this.handleCancelCodexDrain();
      },
      onCutNowAntigravity: async () => {
        this.pinDeckForCockpitInteraction();
        await this.handleCutNowAntigravity();
      },
      onCancelAntigravityDrain: async () => {
        this.pinDeckForCockpitInteraction();
        await this.handleCancelAntigravityDrain();
      },
      onVisibilityChanged: (visible: boolean) => {
        this.handleCockpitVisibilityChanged(visible);
      }
    };
  }

  public getSelectedProvider(): ActiveProviderId {
    return this.selectedProvider;
  }

  /**
   * Flips the active view deck between Antigravity and Codex.
   * View-only: never restarts or reloads any extension.
   */
  public async switchProvider(
    target?: ActiveProviderId,
    options?: { manual?: boolean }
  ): Promise<void> {
    const next: ActiveProviderId =
      target === 'antigravity' || target === 'codex'
        ? target
        : this.selectedProvider === 'antigravity'
          ? 'codex'
          : 'antigravity';

    const isManual = options?.manual !== false;
    if (isManual) {
      this.pinDeckForCockpitInteraction(1200, 12_000);
    }

    if (this.selectedProvider === next && this.lastFrame) {
      return;
    }

    this.selectedProvider = next;
    const host = this.getHostKey();
    if (host === 'vscode' && typeof this.workspaceState?.update === 'function') {
      void Promise.resolve(
        this.workspaceState.update('charlier.selectedProvider', next)
      ).catch(() => {});
    }
    if (isManual) {
      if (typeof this.vault.setSelectedProviderForHost === 'function') {
        if (host === 'vscode') {
          this.vault.setSelectedProviderForHost('vscode', next);
        }
      } else {
        this.vault.setSelectedProvider(next);
      }
    }
    // Instant flip: repaint the last computed frame for the other deck synchronously
    // (no disk, daemon, or network wait); refresh in background when the target deck is stale or missing.
    if (this.lastFrame) {
      this.renderFrame(this.lastFrame);
      const targetMetrics =
        next === 'antigravity' ? this.lastFrame.agy.metrics : this.lastFrame.codex.metrics;
      const targetAgeMs = Date.now() - this.lastProviderFullUpdateAt[next];
      if (
        !targetMetrics ||
        targetAgeMs > 15_000 ||
        Date.now() - this.lastFrameAt > 30_000
      ) {
        this.scheduleUpdate(10, false);
      }
    } else {
      await this.update();
    }
  }

  private getHostKey(): 'antigravity' | 'vscode' {
    return (vscode.env?.appName || '').toLowerCase().includes('antigravity')
      ? 'antigravity'
      : 'vscode';
  }

  private isFocusAutoSwitchBlocked(
    source: 'editor' | 'terminal' | 'stream' | 'artifact'
  ): boolean {
    const now = Date.now();
    if (now < this.manualProviderPinUntil) return true;
    // Hard-lock the currently viewed deck during an active switch, mid-turn drain banner
    // (`Switching -> B` / `Cut Now`), pending external sync (`Syncing -> B`), or active login/verify
    // flow so background provider activity never flips Cockpit out from under the user.
    if (this.switchesInFlight.has(this.selectedProvider)) return true;
    if (
      this.selectedProvider === 'codex' &&
      (this.pendingCodexDrain || this.codexQuotaService.getPendingExternalAuthSync?.())
    ) {
      return true;
    }
    if (
      this.selectedProvider === 'antigravity' &&
      (this.pendingAntigravityDrain || this.pendingAntigravityExternalSync)
    ) {
      return true;
    }
    if (this.isAwaitingNewLogin() && this.awaitingLoginProvider === this.selectedProvider) {
      return true;
    }
    if (source === 'stream' || source === 'artifact') {
      if (now < this.cockpitStreamPinUntil) return true;
      if (
        this.selectedProvider === 'codex' &&
        (this.codexQuotaService.getActiveWorkSummary?.()?.totalBlockingCount || 0) > 0
      ) {
        return true;
      }
      if (
        source === 'stream' &&
        this.selectedProvider === 'antigravity' &&
        now - this.lastOwnedAgyStreamAt < 10_000
      ) {
        return true;
      }
    }
    return false;
  }

  public handleFocusSignal(
    target: ActiveProviderId,
    source: 'editor' | 'terminal' | 'stream' | 'artifact'
  ): void {
    if (this.disposed) return;
    const autoMode = vscode.workspace
      .getConfiguration('charlier')
      .get<string>('autoSwitchProvider', 'auto');
    if (autoMode === 'off') return;
    if (this.selectedProvider === target) return;
    if (this.isFocusAutoSwitchBlocked(source)) return;
    if (
      source !== 'terminal' &&
      source !== 'stream' &&
      !PROVIDER_RUNTIME_REGISTRY[target]?.isRunningOrActive?.()
    ) {
      return;
    }
    if (this.autoSwitchDebounceTimer) {
      clearTimeout(this.autoSwitchDebounceTimer);
    }
    this.autoSwitchDebounceTimer = setTimeout(() => {
      this.autoSwitchDebounceTimer = null;
      if (this.disposed) return;
      if (this.selectedProvider === target) return;
      if (this.isFocusAutoSwitchBlocked(source)) return;
      this.switchProvider(target, { manual: false }).catch(() => {});
    }, 15);
  }

  public async runStartupAuthHeartbeat(): Promise<void> {
    const agyLive = await this.vault.getLiveSessionInfoAsync().catch(() => ({
      email: null,
      hasOAuthCreds: false,
      tokenExpiryDate: null,
      isExpired: false
    }));
    const agyState = this.vault.getState();

    await Promise.allSettled([
      typeof (this.quotaService as any).probeAllAuthHealth === 'function'
        ? this.quotaService.probeAllAuthHealth(
            this.vault,
            agyLive.email,
            agyState.activeProfileId
          )
        : Promise.resolve(false),
      typeof (this.codexQuotaService as any).probeAllAuthHealth === 'function'
        ? this.codexQuotaService.probeAllAuthHealth(this.codexVault)
        : Promise.resolve(false)
    ]);

    this.scheduleUpdate(60, true);
    await this.maybeNotifyActiveReauth();
  }

  private async maybeNotifyActiveReauth(): Promise<void> {
    const codexLive = this.codexVault.getLiveSessionInfo();
    const codexMatched = this.codexVault.findMatchingProfile(codexLive);
    const codexHealth =
      (this.codexQuotaService as any).getActiveAuthHealth?.(codexLive) || null;
    const codexStatus = codexMatched?.authStatus || codexHealth?.authStatus;
    const codexKey = `codex:${codexMatched?.id || codexLive.accountId || codexLive.email || 'active'}`;
    if (codexStatus === 'revoked' || codexStatus === 'expired') {
      if (!this.notifiedReauthKeys.has(codexKey)) {
        this.notifiedReauthKeys.add(codexKey);
        const label = codexMatched?.name || codexLive.email || 'Codex account';
        this.promptActiveReauthAction('codex', label);
      }
    } else if (codexStatus === 'ok') {
      this.notifiedReauthKeys.delete(codexKey);
    }

    const agyLive = await this.vault.getLiveSessionInfoAsync().catch(() => null);
    if (agyLive?.email) {
      const agyMatched = this.vault
        .listProfiles()
        .find((p) => p.email.toLowerCase() === agyLive.email!.toLowerCase());
      const agyHealth =
        (this.quotaService as any).getActiveAuthHealth?.(agyLive.email) || null;
      const agyStatus = agyMatched?.authStatus || agyHealth?.authStatus;
      const agyKey = `antigravity:${agyMatched?.id || agyLive.email}`;
      if (agyStatus === 'revoked' || agyStatus === 'expired') {
        if (!this.notifiedReauthKeys.has(agyKey)) {
          this.notifiedReauthKeys.add(agyKey);
          const label = agyMatched?.name || agyLive.email;
          this.promptActiveReauthAction('antigravity', label);
        }
      } else if (agyStatus === 'ok') {
        this.notifiedReauthKeys.delete(agyKey);
      }
    }
  }

  private promptActiveReauthAction(
    provider: ActiveProviderId,
    accountLabel: string
  ): void {
    const providerTitle = provider === 'codex' ? 'Codex' : 'Antigravity';
    Promise.resolve(
      vscode.window.showWarningMessage(
        `Charlier: Active ${providerTitle} session "${accountLabel}" appears signed out or revoked. Start re-login or switch accounts?`,
        'Start Re-Login',
        'Switch Account'
      )
    )
      .then((choice) => {
        if (choice === 'Start Re-Login') {
          return this.handleAddAccount(provider);
        }
        if (choice === 'Switch Account') {
          return this.switchProvider(provider, { manual: true }).then(() =>
            this.showQuickPickMenu()
          );
        }
        return undefined;
      })
      .catch(() => {});
  }

  /**
   * Coalesces bursts of background-triggered refreshes (watcher, quota pulls, daemon
   * respawn callbacks) into a single trailing render so the UI never repaints in waves.
   */
  public scheduleUpdate(delayMs = 120, fast = false): void {
    if (this.disposed) return;
    if (this.scheduledUpdateTimer) {
      // A full update requested by anyone must never be downgraded to a fast one.
      this.scheduledFast = this.scheduledFast && fast;
      return;
    }
    this.scheduledFast = fast;
    this.scheduledUpdateTimer = setTimeout(() => {
      this.scheduledUpdateTimer = null;
      if (this.disposed) return;
      const useFast = this.scheduledFast;
      this.scheduledFast = false;
      this.update(useFast).catch(() => {});
    }, delayMs);
    (this.scheduledUpdateTimer as any)?.unref?.();
  }

  /**
   * Synchronizes both Antigravity and Codex vault states, updates the Status Bar
   * and rich Markdown hover tooltip for the selected provider, and pushes a live
   * render frame to the Activity Bar Cockpit Webview.
   * `fast` renders from disk and in-memory caches only (no daemon RPC or network wait).
   */
  public async update(fast = false): Promise<void> {
    if (this.disposed) return;
    if (this.isUpdating) {
      this.pendingUpdate = true;
      this.pendingFast = this.pendingFast && fast;
      return;
    }
    this.isUpdating = true;
    try {
      let runFast = fast;
      do {
        if (this.disposed) break;
        this.pendingUpdate = false;
        this.pendingFast = true;
        await this.performUpdate(runFast);
        runFast = this.pendingFast;
      } while (this.pendingUpdate);
    } finally {
      this.isUpdating = false;
    }
  }

  private async performUpdate(fast = false): Promise<void> {
    if (this.disposed) return;
    const providerAtStart = this.selectedProvider;
    // 1. Gather Antigravity state (skip blocking on daemon when Codex deck is active)
    const agyProfiles = this.vault.listProfiles();
    const agyState = this.vault.getState();
    const skipDaemonWait = fast || providerAtStart !== 'antigravity';
    const [agyLive, agyQuota] = await Promise.all([
      this.vault.getLiveSessionInfoAsync(),
      this.getAntigravityQuotaWithoutBlocking(skipDaemonWait)
    ]);
    if (this.disposed) return;

    if (!agyLive.email && agyQuota?.email) {
      agyLive.email = agyQuota.email;
      agyLive.hasOAuthCreds = true;
    }
    if (
      !agyLive.email &&
      !agyQuota?.email &&
      typeof (this.quotaService as any).peekDaemonIdentityAsync === 'function'
    ) {
      const peek = await (this.quotaService as any)
        .peekDaemonIdentityAsync()
        .catch(() => null);
      if (this.disposed) return;
      if (peek?.email) {
        agyLive.email = peek.email;
        agyLive.hasOAuthCreds = true;
        if (peek.authStatus) {
          agyLive.authStatus = peek.authStatus;
        }
        if (peek.validationUrl) {
          agyLive.validationUrl = peek.validationUrl;
        }
      }
    }

    // Strict N-window in-RAM Hero pinning: while a busy sibling window is draining its
    // outgoing Account A turn before syncing onto Account B (`pendingAntigravityExternalSync`),
    // pin `agyLive` to Account A BEFORE reading disk auth health so Account B's `unverified`/`revoked`
    // state on disk can never bleed onto Account A or mutate Account A's metadata.
    const pinnedAgyEmail = this.pendingAntigravityExternalSync?.fromEmail?.trim() || null;
    let agyActiveProfile: ProfileMetadata | null = null;
    let agyIsUnsavedSession = false;
    if (pinnedAgyEmail) {
      agyLive.email = pinnedAgyEmail;
      agyLive.hasOAuthCreds = true;
      const pinnedMatch = agyProfiles.find(
        (p) => p.email.toLowerCase() === pinnedAgyEmail.toLowerCase()
      );
      agyLive.authStatus = pinnedMatch?.authStatus;
      agyLive.authErrorCode = pinnedMatch?.authErrorCode;
      agyLive.authErrorMessage = pinnedMatch?.authErrorMessage;
      agyLive.validationUrl = pinnedMatch?.validationUrl;
      if (pinnedMatch) {
        agyActiveProfile = pinnedMatch;
      } else {
        agyIsUnsavedSession = true;
      }
    }

    const agyAuthHealth = (this.quotaService as any).getActiveAuthHealth?.(agyLive.email);
    if (agyAuthHealth) {
      agyLive.authStatus = agyAuthHealth.authStatus;
      agyLive.authErrorCode = agyAuthHealth.authErrorCode;
      agyLive.authErrorMessage = agyAuthHealth.authErrorMessage;
      if (agyAuthHealth.validationUrl) {
        agyLive.validationUrl = agyAuthHealth.validationUrl;
      }
    }
    if (
      isAntigravityAuthGateStatus(agyQuota?.authStatus) &&
      (!pinnedAgyEmail || !agyQuota?.email || quotaMatchesIdentity(agyQuota.email, pinnedAgyEmail))
    ) {
      agyLive.authStatus = agyQuota!.authStatus;
      agyLive.authErrorCode =
        agyQuota!.authErrorCode ||
        (agyQuota!.authStatus === 'unverified' ? 'VALIDATION_REQUIRED' : agyLive.authErrorCode);
      agyLive.authErrorMessage = agyQuota!.authErrorMessage || agyLive.authErrorMessage;
      if (agyQuota!.validationUrl) {
        agyLive.validationUrl = agyQuota!.validationUrl;
      }
    }

    const agyAuthenticated = Boolean(agyLive.email || agyLive.hasOAuthCreds);

    if (pinnedAgyEmail) {
      // Already pinned to in-RAM Account A above; never mutate disk `activeProfileId`.
    } else if (agyLive.email) {
      const matched = agyProfiles.find(
        (p) => p.email.toLowerCase() === agyLive.email!.toLowerCase()
      );
      if (matched) {
        const pinnedIdeId = this.vault.getState().activeProfileId;
        const pinnedIdeProfile =
          this.cliAntigravityProfileId &&
          matched.id === this.cliAntigravityProfileId &&
          pinnedIdeId &&
          pinnedIdeId !== matched.id
            ? agyProfiles.find((p) => p.id === pinnedIdeId) || null
            : null;
        if (pinnedIdeProfile) {
          // CLI Only staged `matched` for terminals; the IDE daemon still runs the pinned profile.
          agyActiveProfile = pinnedIdeProfile;
        } else {
          agyActiveProfile = matched;
          if (agyState.activeProfileId !== matched.id) {
            this.vault.saveState({ activeProfileId: matched.id });
          }
        }
      } else {
        agyIsUnsavedSession = true;
      }
    } else if (agyState.activeProfileId) {
      const stateProfile =
        agyProfiles.find((p) => p.id === agyState.activeProfileId) || null;
      if (agyAuthenticated || isAntigravityAuthGateStatus(stateProfile?.authStatus)) {
        agyActiveProfile = stateProfile;
      }
    }

    if (this.cliAntigravityProfileId && agyQuota?.email) {
      const daemonProfile = agyProfiles.find(
        (p) => p.email.toLowerCase() === agyQuota.email!.toLowerCase()
      );
      if (daemonProfile && daemonProfile.id !== this.cliAntigravityProfileId) {
        agyActiveProfile = daemonProfile;
        agyIsUnsavedSession = false;
        if (agyState.activeProfileId !== daemonProfile.id) {
          this.vault.saveState({ activeProfileId: daemonProfile.id });
        }
      } else if (daemonProfile && daemonProfile.id === this.cliAntigravityProfileId) {
        this.cliAntigravityProfileId = null;
      }
    }

    let agyLiveMetrics: CachedQuotaMetric | null = null;
    let agyQuotaForFrame: QuotaSummary | null = null;
    const agyQuotaMatchesLive =
      quotaMatchesIdentity(agyQuota?.email, agyLive.email) ||
      (this.cliAntigravityProfileId !== null &&
        quotaMatchesIdentity(agyQuota?.email, agyActiveProfile?.email ?? null));
    if (
      agyActiveProfile &&
      isAntigravityAuthGateStatus(agyLive.authStatus) &&
      (!agyQuota || agyQuota.groups.length === 0) &&
      (!agyLive.email || quotaMatchesIdentity(agyLive.email, agyActiveProfile.email))
    ) {
      const nextStatus = agyLive.authStatus as 'unverified' | 'revoked' | 'expired';
      const nextCode =
        agyLive.authErrorCode ||
        (nextStatus === 'unverified' ? 'VALIDATION_REQUIRED' : agyActiveProfile.authErrorCode);
      const nextMsg = agyLive.authErrorMessage || agyActiveProfile.authErrorMessage;
      const nextUrl = agyLive.validationUrl || agyActiveProfile.validationUrl;
      this.antigravityPanelOnAuthGate = true;
      if (
        agyActiveProfile.authStatus !== nextStatus ||
        agyActiveProfile.authErrorCode !== nextCode ||
        agyActiveProfile.validationUrl !== nextUrl
      ) {
        this.vault.updateProfileAuthHealth(agyActiveProfile.id, {
          authStatus: nextStatus,
          authErrorCode: nextCode,
          authErrorMessage: nextMsg,
          validationUrl: nextUrl,
          authCheckedAt: Date.now()
        });
      }
      agyActiveProfile.authStatus = nextStatus;
      agyActiveProfile.authErrorCode = nextCode;
      agyActiveProfile.authErrorMessage = nextMsg;
      if (nextUrl) {
        agyActiveProfile.validationUrl = nextUrl;
      }
    }
    if (agyQuotaMatchesLive && agyQuota && agyQuota.groups.length > 0) {
      const diskAgyQuota = agyActiveProfile?.cachedQuota || null;
      const diskAgyUpdatedAt = diskAgyQuota?.updatedAt || 0;
      const liveQuotaFetchedAt = agyQuota.fetchedAt || 0;
      const diskAgyIsFresher = Boolean(
        agyActiveProfile &&
          diskAgyQuota &&
          diskAgyUpdatedAt > liveQuotaFetchedAt &&
          agyQuota.email?.toLowerCase() === agyActiveProfile.email.toLowerCase()
      );
      if (diskAgyIsFresher && diskAgyQuota) {
        // Another window already wrote a fresher Antigravity quota snapshot to metadata.json
        // than this window's older in-memory QuotaSummary: render the fresher disk snapshot
        // across Cockpit, Hover Overlay, and Status Bar instead of reverting to stale RAM.
        agyLiveMetrics = diskAgyQuota;
        agyQuotaForFrame = null;
        (this.quotaService as any).invalidateSummaryIfOlderThan?.(diskAgyUpdatedAt);
      } else {
        agyLiveMetrics = this.quotaService.parseMetrics(
          agyQuota,
          agyActiveProfile?.planOverride
        );
        agyQuotaForFrame = agyQuota;
      }
      if (quotaMatchesIdentity(agyQuota.email, agyLive.email)) {
        agyLive.authStatus = 'ok';
        delete agyLive.authErrorCode;
        delete agyLive.authErrorMessage;
        delete agyLive.validationUrl;
        if (
          this.antigravityPanelOnAuthGate &&
          !isAntigravityAuthGateStatus(agyQuota.authStatus)
        ) {
          this.antigravityPanelOnAuthGate = false;
          if (this.awaitingLoginProvider === 'antigravity') {
            this.stopAwaitingLoginWatch();
          }
        }
        if (
          !this.pendingAntigravityExternalSync &&
          agyQuota.email &&
          agyLive.email &&
          quotaMatchesIdentity(agyQuota.email, agyLive.email)
        ) {
          this.lastHydratedAntigravityEmail = agyQuota.email.trim().toLowerCase();
        }
      }
      if (agyActiveProfile && agyQuota.email?.toLowerCase() === agyActiveProfile.email.toLowerCase()) {
        if (
          !diskAgyIsFresher &&
          agyLiveMetrics &&
          this.writeAntigravityCachedQuotaIfFresher(agyActiveProfile, agyLiveMetrics)
        ) {
          agyActiveProfile.cachedQuota = agyLiveMetrics;
        }
        if (!this.pendingAntigravityExternalSync && agyQuota.email) {
          this.lastHydratedAntigravityEmail = agyQuota.email.trim().toLowerCase();
        }
        const wasRevokedOrExpired =
          agyActiveProfile.authStatus === 'revoked' ||
          agyActiveProfile.authStatus === 'expired';
        const wasUnverified = agyActiveProfile.authStatus === 'unverified';
        if (wasRevokedOrExpired || wasUnverified) {
          this.antigravityPanelOnAuthGate = false;
          this.vault.updateProfileAuthHealth(agyActiveProfile.id, {
            authStatus: 'ok',
            authCheckedAt: Date.now()
          });
          agyActiveProfile.authStatus = 'ok';
          delete agyActiveProfile.authErrorCode;
          delete agyActiveProfile.authErrorMessage;
          delete agyActiveProfile.validationUrl;
          this.notifiedReauthKeys.delete(`antigravity:${agyActiveProfile.id}`);
          this.vault.syncActiveCredentialsToProfileAsync(agyActiveProfile.id).catch(() => {});
          if (wasRevokedOrExpired) {
            void this.notifyProfileReauthenticated('antigravity', agyActiveProfile);
          } else if (wasUnverified) {
            vscode.window.showInformationMessage(
              `Verified & synced Antigravity profile "${agyActiveProfile.name}" (${agyActiveProfile.email}). Live quota unlocked.`
            );
          }
        }
      }
    }

    const agyHasStale = agyProfiles.some((p) => {
      if (agyActiveProfile && p.id === agyActiveProfile.id) return false;
      const updated = p.cachedQuota?.updatedAt || 0;
      return Date.now() - updated > 120000;
    });
    if (agyHasStale && Date.now() - this.lastAntigravityBackgroundRefreshAttempt > 120000) {
      this.lastAntigravityBackgroundRefreshAttempt = Date.now();
      this.quotaService
        .refreshAllInactiveProfiles(
          agyProfiles,
          agyLive.email,
          agyActiveProfile?.id || agyState.activeProfileId,
          this.vault,
          false
        )
        .then(() => {
          if (!this.disposed) {
            this.scheduleUpdate(80, true);
          }
        })
        .catch(() => {});
    }

    // 2. Gather Codex state
    const codexProfiles = this.codexVault.listProfiles();
    let codexLive = this.codexVault.getLiveSessionInfo();
    const codexSvc = this.codexQuotaService as any;

    // Strict N-window in-RAM Hero pinning for Codex: resolve pending external sync BEFORE
    // reading `codexAuthHealth` from disk so Account B's `revoked`/`expired` health can never
    // bleed onto in-RAM Account A while draining behind `Syncing -> B`.
    const pendingCodexExt = this.codexQuotaService.getPendingExternalAuthSync?.() || null;
    const pinnedCodexIdentity =
      pendingCodexExt && (pendingCodexExt.prevEmail || pendingCodexExt.prevAccountId)
        ? {
            email: pendingCodexExt.prevEmail || undefined,
            accountId: pendingCodexExt.prevAccountId || undefined
          }
        : null;

    let codexAuthHealth: any = null;
    if (!pinnedCodexIdentity) {
      codexAuthHealth = codexSvc.getActiveAuthHealth?.(codexLive);
      if (codexAuthHealth) {
        codexLive.authStatus = codexAuthHealth.authStatus;
        codexLive.authErrorCode = codexAuthHealth.authErrorCode;
        codexLive.authErrorMessage = codexAuthHealth.authErrorMessage;
      }
    }
    const codexAuthenticated = Boolean(
      codexLive.email || codexLive.accountId || codexLive.hasOAuthCreds
    );
    const codexMatched = this.codexVault.findMatchingProfile(codexLive);

    let codexActiveProfile: ProfileMetadata | null = null;
    let codexIsUnsavedSession = false;

    if (pinnedCodexIdentity) {
      const pinnedCodexProfile = this.codexVault.findMatchingProfile(pinnedCodexIdentity);
      if (pinnedCodexProfile) {
        codexActiveProfile = pinnedCodexProfile;
        codexLive.email = pinnedCodexProfile.email;
        codexLive.accountId = pinnedCodexProfile.accountId;
        codexLive.authStatus = pinnedCodexProfile.authStatus;
        codexLive.authErrorCode = pinnedCodexProfile.authErrorCode;
        codexLive.authErrorMessage = pinnedCodexProfile.authErrorMessage;
        if (pinnedCodexProfile.authMode) {
          codexLive.authMode = pinnedCodexProfile.authMode;
        }
      } else {
        if (pinnedCodexIdentity.email) codexLive.email = pinnedCodexIdentity.email;
        if (pinnedCodexIdentity.accountId) codexLive.accountId = pinnedCodexIdentity.accountId;
        delete codexLive.authStatus;
        delete codexLive.authErrorCode;
        delete codexLive.authErrorMessage;
        codexIsUnsavedSession = Boolean(codexLive.email || codexLive.accountId);
      }
    } else if (codexAuthenticated) {
      if (codexMatched) {
        const pinnedIdeCodexId = this.vault.getState().activeCodexProfileId;
        const pinnedIdeCodexProfile =
          this.cliCodexProfileId &&
          codexMatched.id === this.cliCodexProfileId &&
          pinnedIdeCodexId &&
          pinnedIdeCodexId !== codexMatched.id
            ? codexProfiles.find((p) => p.id === pinnedIdeCodexId) || null
            : null;

        if (pinnedIdeCodexProfile) {
          codexActiveProfile = pinnedIdeCodexProfile;
        } else {
          codexActiveProfile = codexMatched;
          if (this.cliCodexProfileId && codexMatched.id !== this.cliCodexProfileId) {
            this.cliCodexProfileId = null;
          }
          if (this.vault.getState().activeCodexProfileId !== codexMatched.id) {
            this.vault.setActiveCodexProfileId(codexMatched.id);
          }
        }
      } else if (codexLive.email || codexLive.accountId) {
        codexIsUnsavedSession = true;
      }
    }

    const codexHasStale = codexProfiles.some((p) => {
      if (p.authMode === 'apikey') return false;
      if (isSyntheticCodexQuota(p.cachedQuota)) return true;
      const updated = p.cachedQuota?.updatedAt || 0;
      return Date.now() - updated > 120000;
    });
    if (codexHasStale && Date.now() - this.lastCodexBackgroundRefreshAttempt > 120000) {
      this.lastCodexBackgroundRefreshAttempt = Date.now();
      this.codexQuotaService
        .refreshAllProfiles(this.codexVault)
        .then((count) => {
          if (!this.disposed && count > 0) {
            this.scheduleUpdate(80, true);
          }
        })
        .catch(() => {});
    }

    let rawCodexLiveMetric = codexActiveProfile?.cachedQuota;
    const isCodexReauthPending =
      codexActiveProfile?.authStatus === 'revoked' ||
      codexActiveProfile?.authStatus === 'expired' ||
      codexAuthHealth?.authStatus === 'revoked' ||
      codexAuthHealth?.authStatus === 'expired';
    // Prefer fresher in-memory stdout push metric (`account/rateLimits/updated`) over disk snapshot
    if (!isCodexReauthPending && typeof codexSvc.getCachedMetric === 'function') {
      const pushSummary = codexSvc.getCachedSummary?.();
      const pushMetric = codexSvc.getCachedMetric?.();
      const pushMatchesLive = Boolean(
        pushMetric &&
          pushSummary &&
          ((codexLive.accountId && pushSummary.accountId === codexLive.accountId) ||
            (codexLive.email &&
              pushSummary.email?.toLowerCase() === codexLive.email.toLowerCase()))
      );
      if (
        pushMatchesLive &&
        pushMetric &&
        (!rawCodexLiveMetric ||
          (pushMetric.updatedAt || 0) >= (rawCodexLiveMetric.updatedAt || 0))
      ) {
        rawCodexLiveMetric = pushMetric;
      }
    }
    const needsLiveCodexMetric =
      !pendingCodexExt &&
      ((codexIsUnsavedSession && codexLive.authMode !== 'apikey') ||
        (Boolean(
          codexActiveProfile &&
            codexActiveProfile.authMode !== 'apikey'
        ) &&
          needsCodexLiveProbe(
            rawCodexLiveMetric,
            codexActiveProfile?.authStatus,
            codexAuthHealth?.authStatus,
            Date.now(),
            45000
          )));
    if (needsLiveCodexMetric && typeof codexSvc.getActiveQuotaSummary === 'function') {
      const cachedSummary = codexSvc.getCachedSummary?.();
      const cachedMetric = codexSvc.getCachedMetric?.();
      const cacheMatchesLive =
        !isCodexReauthPending &&
        Boolean(
          cachedSummary &&
            cachedMetric &&
            ((codexLive.accountId && cachedSummary.accountId === codexLive.accountId) ||
              (codexLive.email &&
                cachedSummary.email?.toLowerCase() === codexLive.email.toLowerCase()))
        );
      if (
        cacheMatchesLive &&
        cachedMetric &&
        (!rawCodexLiveMetric ||
          (cachedMetric.updatedAt || 0) >= (rawCodexLiveMetric.updatedAt || 0))
      ) {
        rawCodexLiveMetric = cachedMetric;
      } else if (
        !rawCodexLiveMetric &&
        !isCodexReauthPending &&
        this.lastFrame?.codex.metrics &&
        ((codexLive.accountId &&
          this.lastFrame.codex.live.accountId === codexLive.accountId) ||
          (codexLive.email &&
            this.lastFrame.codex.live.email?.toLowerCase() ===
              codexLive.email.toLowerCase()))
      ) {
        rawCodexLiveMetric = this.lastFrame.codex.metrics;
      }

      const cacheIsFresh =
        cacheMatchesLive &&
        (typeof codexSvc.isCacheFresh === 'function'
          ? codexSvc.isCacheFresh()
          : true);

      if (codexIsUnsavedSession && !rawCodexLiveMetric) {
        const wasBrokenInitial = Boolean(
          isCodexReauthPending ||
            (codexActiveProfile &&
              (codexActiveProfile.authStatus === 'revoked' ||
                codexActiveProfile.authStatus === 'expired' ||
                (this.pendingReauthTarget?.provider === 'codex' &&
                  this.pendingReauthTarget.profileId === codexActiveProfile.id)))
        );
        // First render of a brand-new unsaved Codex session: resolve its ~120ms wham/usage
        // snapshot immediately (even on a fast update) so the Hero dial mounts at its real capacity
        // instead of flashing empty.
        const initialRes = await Promise.race([
          this.codexQuotaService
            .getActiveQuotaSummary(this.codexVault, isCodexReauthPending)
            .catch(() => null),
          new Promise<null>((resolve) => {
            const t = setTimeout(() => resolve(null), 1200);
            (t as any)?.unref?.();
          })
        ]);
        if (initialRes?.metric) {
          rawCodexLiveMetric = initialRes.metric;
          if (codexActiveProfile && wasBrokenInitial) {
            this.notifiedReauthKeys.delete(`codex:${codexActiveProfile.id}`);
            const latestProfile =
              this.codexVault
                .listProfiles()
                .find((p) => p.id === codexActiveProfile.id) || codexActiveProfile;
            this.notifyProfileReauthenticated('codex', latestProfile);
          }
          void this.evaluateAutoFailover('codex', { liveMetrics: initialRes.metric }).catch(() => {});
        } else if (!isCodexReauthPending) {
          const freshHealth =
            typeof codexSvc.getActiveAuthHealth === 'function'
              ? codexSvc.getActiveAuthHealth(codexLive)
              : null;
          if (freshHealth && (freshHealth.authStatus === 'revoked' || freshHealth.authStatus === 'expired')) {
            codexLive = {
              ...codexLive,
              authStatus: freshHealth.authStatus,
              authErrorCode: freshHealth.authErrorCode,
              authErrorMessage: freshHealth.authErrorMessage
            };
          }
        }
      } else if (!fast && !cacheIsFresh) {
        const wasBrokenBeforeProbe = Boolean(
          isCodexReauthPending ||
            (codexActiveProfile &&
              this.pendingReauthTarget?.provider === 'codex' &&
              this.pendingReauthTarget.profileId === codexActiveProfile.id)
        );
        // Never block rendering on the network: fetch in the background, repaint once it lands.
        this.codexQuotaService
          .getActiveQuotaSummary(this.codexVault, isCodexReauthPending)
          .then((res) => {
            if (!this.disposed && res?.metric) {
              if (this.codexPanelOnAuthGate && this.awaitingLoginProvider !== 'codex') {
                this.codexPanelOnAuthGate = false;
              }
              if (codexActiveProfile) {
                this.notifiedReauthKeys.delete(`codex:${codexActiveProfile.id}`);
                if (wasBrokenBeforeProbe) {
                  const latestProfile =
                    this.codexVault
                      .listProfiles()
                      .find((p) => p.id === codexActiveProfile.id) ||
                    codexActiveProfile;
                  this.notifyProfileReauthenticated('codex', latestProfile);
                }
              }
              this.scheduleUpdate(60, true);
              void this.evaluateAutoFailover('codex', { liveMetrics: res.metric }).catch(() => {});
            } else if (!this.disposed && !isCodexReauthPending) {
              const latestHealth = codexSvc.getActiveAuthHealth?.(codexLive);
              if (
                latestHealth &&
                (latestHealth.authStatus === 'revoked' ||
                  latestHealth.authStatus === 'expired') &&
                latestHealth.authStatus !== codexLive.authStatus
              ) {
                this.scheduleUpdate(60, true);
              }
            }
          })
          .catch(() => {});
      }
    }

    const codexLiveMetrics = codexMetricForDisplay(
      isCodexReauthPending
        ? rawCodexLiveMetric
        : healExpiredCodexMetric(rawCodexLiveMetric),
      codexActiveProfile?.authMode || codexLive.authMode
    ) || null;

    // 3. Snapshot a complete frame for both decks so provider flips can repaint instantly
    const config = vscode.workspace.getConfiguration('charlier');
    const showStatusBarQuota = config.get<boolean>('showStatusBarQuota', true);

    const frame: RenderFrame = {
      showStatusBarQuota,
      agy: {
        profiles: agyProfiles,
        activeProfile: agyActiveProfile,
        live: agyLive,
        authenticated: agyAuthenticated,
        quota: agyQuotaForFrame ?? (agyQuotaMatchesLive && !agyLiveMetrics ? agyQuota : null),
        isUnsaved: agyIsUnsavedSession,
        metrics: agyLiveMetrics,
        cliProfileId:
          this.cliAntigravityProfileId &&
          this.cliAntigravityProfileId !== agyActiveProfile?.id
            ? this.cliAntigravityProfileId
            : null
      },
      codex: {
        profiles: codexProfiles,
        activeProfile: codexActiveProfile,
        live: codexLive,
        authenticated: codexAuthenticated,
        isUnsaved: codexIsUnsavedSession,
        metrics: codexLiveMetrics,
        cliProfileId:
          this.cliCodexProfileId && this.cliCodexProfileId !== codexActiveProfile?.id
            ? this.cliCodexProfileId
            : null
      }
    };
    this.lastFrame = frame;
    this.lastFrameAt = Date.now();
    if (!fast && !this.disposed) {
      this.lastProviderFullUpdateAt[providerAtStart] = Date.now();
    }
    this.renderFrame(frame);

    if (!fast && !this.disposed) {
      if (
        !this.pendingAntigravityExternalSync &&
        agyQuotaMatchesLive &&
        agyQuotaForFrame &&
        agyQuotaForFrame.groups.length > 0
      ) {
        void this.evaluateAutoFailover('antigravity', {
          liveSummary: agyQuotaForFrame,
          liveMetrics: agyLiveMetrics
        }).catch(() => {});
      }
      if (!pendingCodexExt && codexLiveMetrics && !isCodexReauthPending) {
        const codexSvcCached = (this.codexQuotaService as any).getCachedMetric?.();
        if (codexSvcCached && codexSvcCached.updatedAt === rawCodexLiveMetric?.updatedAt) {
          void this.evaluateAutoFailover('codex', { liveMetrics: codexLiveMetrics }).catch(() => {});
        }
      }
    }

    if (agyIsUnsavedSession && agyLive.email) {
      this.unsavedAgyEmptySince = 0;
      const normAgyEmail = agyLive.email.trim().toLowerCase();
      if (
        this.hasCompletedInitialUpdate &&
        this.activeUnsavedAgyEmail !== normAgyEmail
      ) {
        if (this.promptedEmails.delete(normAgyEmail)) {
          this.persistPromptedUnsavedState();
        }
        this.sessionDismissedPromptKeys.delete(`antigravity:${normAgyEmail}`);
      }
      this.activeUnsavedAgyEmail = normAgyEmail;
      void this.checkForNewUnsavedAccount('antigravity');
    } else if (agyActiveProfile) {
      this.unsavedAgyEmptySince = 0;
      this.activeUnsavedAgyEmail = null;
    } else if (this.activeUnsavedAgyEmail) {
      const nowEmpty = Date.now();
      if (!this.unsavedAgyEmptySince) {
        this.unsavedAgyEmptySince = nowEmpty;
      } else if (nowEmpty - this.unsavedAgyEmptySince >= 10_000) {
        this.activeUnsavedAgyEmail = null;
        this.unsavedAgyEmptySince = 0;
      }
    }

    if (codexIsUnsavedSession && (codexLive.email || codexLive.accountId)) {
      this.unsavedCodexEmptySince = 0;
      const codexIdKey = `${(codexLive.accountId || '').toLowerCase()}::${(codexLive.email || '').toLowerCase()}`;
      if (
        this.hasCompletedInitialUpdate &&
        this.activeUnsavedCodexKey !== codexIdKey
      ) {
        this.clearCodexUnsavedDismissal(codexLive.accountId, codexLive.email);
      }
      this.activeUnsavedCodexKey = codexIdKey;
      void this.checkForNewUnsavedAccount('codex');
    } else if (codexActiveProfile) {
      this.unsavedCodexEmptySince = 0;
      this.activeUnsavedCodexKey = null;
    } else if (this.activeUnsavedCodexKey) {
      const nowEmpty = Date.now();
      if (!this.unsavedCodexEmptySince) {
        this.unsavedCodexEmptySince = nowEmpty;
      } else if (nowEmpty - this.unsavedCodexEmptySince >= 10_000) {
        this.activeUnsavedCodexKey = null;
        this.unsavedCodexEmptySince = 0;
      }
    }

    this.hasCompletedInitialUpdate = true;
  }

  private async getAntigravityQuotaWithoutBlocking(
    fast: boolean
  ): Promise<QuotaSummary | null> {
    const svc = this.quotaService as any;
    const cached: QuotaSummary | null =
      typeof svc.getCachedSummary === 'function' ? svc.getCachedSummary() : null;
    if (fast) {
      return cached;
    }
    const pending: Promise<QuotaSummary | null> = this.quotaService.getQuotaSummary();
    const waitMs = cached ? 600 : 900;
    let timedOut = false;
    const result = await Promise.race([
      pending,
      new Promise<QuotaSummary | null>((resolve) =>
        setTimeout(() => {
          timedOut = true;
          resolve(cached);
        }, waitMs)
      )
    ]);
    if (timedOut) {
      // The daemon is slow (respawning or busy): repaint cleanly once it finally answers.
      pending
        .then((late) => {
          if (!this.disposed && late) {
            this.scheduleUpdate(60, true);
            void this.evaluateAutoFailover('antigravity', { liveSummary: late }).catch(() => {});
          }
        })
        .catch(() => {});
    }
    return result;
  }

  private resolveActiveAntigravityModelPool(
    summary?: QuotaSummary | null,
    activeEmail?: string | null,
    identityKey?: string | null,
    activePlan?: string | null
  ): AntigravityModelPool | null {
    if ((activePlan || '').trim().toUpperCase() === 'FREE') {
      return 'gemini';
    }
    const candidateSummary = summary ?? this.quotaService.getCachedSummary?.() ?? null;
    const validSummary =
      candidateSummary &&
      (!candidateSummary.email ||
        !activeEmail ||
        quotaMatchesIdentity(candidateSummary.email, activeEmail))
        ? candidateSummary
        : null;
    if (validSummary && validSummary.activeModelPool !== undefined) {
      return validSummary.activeModelPool;
    }
    if (!candidateSummary || validSummary) {
      const liveStreamPool = (this.quotaService as any).getLiveActiveModelPool?.(activeEmail);
      if (liveStreamPool !== undefined) {
        return liveStreamPool;
      }
    }
    const maxBurnAgeMs = 90 * 60 * 1000;
    if (
      this.lastBurnedAntigravityPool &&
      identityKey &&
      this.lastBurnedAntigravityPool.identityKey === identityKey &&
      Date.now() - this.lastBurnedAntigravityPool.at <= maxBurnAgeMs
    ) {
      return this.lastBurnedAntigravityPool.pool;
    }
    if (validSummary?.defaultModelPool) {
      return validSummary.defaultModelPool;
    }
    return null;
  }

  private renderFrame(frame: RenderFrame): void {
    const { agy, codex, showStatusBarQuota } = frame;
    const agyIdentityKey =
      agy.activeProfile?.id || (agy.live.email || agy.quota?.email || '').trim().toLowerCase();
    const agyActivePlan = pickKnownPlan(
      agy.activeProfile?.planOverride,
      agy.quota?.planTier,
      agy.metrics?.plan,
      agy.activeProfile?.cachedQuota?.plan
    );
    const agyActiveModelPool = this.resolveActiveAntigravityModelPool(
      agy.quota,
      agy.activeProfile?.email || agy.live.email || null,
      agyIdentityKey,
      agyActivePlan
    );

    if (this.selectedProvider === 'codex') {
      this.updateCodexStatusBar(
        codex.profiles,
        codex.activeProfile,
        codex.live,
        codex.authenticated,
        codex.isUnsaved,
        codex.metrics,
        showStatusBarQuota
      );
    } else {
      this.updateAntigravityStatusBar(
        agy.profiles,
        agy.activeProfile,
        agy.live,
        agy.authenticated,
        agy.quota,
        agy.isUnsaved,
        showStatusBarQuota,
        agy.metrics,
        agyActiveModelPool
      );
    }

    if (this.sidebar) {
      const agyRail = this.getFailoverRailSafe('antigravity');
      const codexRail = this.getFailoverRailSafe('codex');
      const failoverThresholdPct = this.getFailoverThresholdPct();
      this.sidebar.render({
        selectedProvider: this.selectedProvider,
        antigravity: {
          profiles: agy.profiles,
          activeProfileId: agy.activeProfile?.id || null,
          cliProfileId: agy.cliProfileId,
          claimedProfileIds: Array.from(this.getClaimedProfileIds('antigravity')),
          failoverEnabled: agyRail.enabled,
          failoverQueue: agyRail.queue,
          failoverThresholdPct,
          activeModelPool: agyActiveModelPool,
          pendingDrain: this.pendingAntigravityDrain
            ? {
                targetProfileId: this.pendingAntigravityDrain.targetProfileId,
                targetProfileName: this.pendingAntigravityDrain.targetProfileName,
                isAutoFailover: this.pendingAntigravityDrain.isAutoFailover,
                activeTurnCount: Math.max(1, this.pendingAntigravityDrain.activeCount),
                hasWaitingPrompt: this.pendingAntigravityDrain.hasWaitingPrompt,
                hasDaemonTasks: this.pendingAntigravityDrain.hasDaemonTasks,
                hasBackgroundOnly: this.pendingAntigravityDrain.hasBackgroundOnly,
                siblingWindowCount: this.pendingAntigravityDrain.siblingWindowCount,
                hasLocalWork: this.pendingAntigravityDrain.hasLocalWork
              }
            : this.pendingAntigravityExternalSync
              ? {
                  targetProfileId: '__external_sync__',
                  targetProfileName: this.pendingAntigravityExternalSync.targetProfileName,
                  isAutoFailover: false,
                  activeTurnCount: Math.max(1, this.pendingAntigravityExternalSync.activeCount),
                  hasWaitingPrompt: this.pendingAntigravityExternalSync.hasWaitingPrompt,
                  hasDaemonTasks: this.pendingAntigravityExternalSync.hasDaemonTasks,
                  hasBackgroundOnly: this.pendingAntigravityExternalSync.hasBackgroundOnly,
                  isExternalSync: true
                }
              : null,
          sessionKind: agy.activeProfile ? 'saved' : agy.isUnsaved ? 'unsaved' : agy.authenticated ? 'unidentified' : 'none',
          liveSession: agy.live,
          liveMetrics: agy.metrics,
          formatReset: (iso?: string) => this.quotaService.formatResetCompact(iso)
        },
        codex: {
          profiles: codex.profiles,
          activeProfileId: codex.activeProfile?.id || null,
          cliProfileId: codex.cliProfileId,
          claimedProfileIds: Array.from(this.getClaimedProfileIds('codex')),
          failoverEnabled: codexRail.enabled,
          failoverQueue: codexRail.queue,
          failoverThresholdPct,
          pendingDrain: (() => {
            const codexWork = this.getCodexActiveWorkSummary();
            const activeTurnCount = Math.max(1, codexWork.totalBlockingCount);
            const hasWaitingPrompt = codexWork.waitingThreadIds.length > 0;
            const hasBackgroundOnly = codexWork.hasBackgroundOnly;
            if (this.pendingCodexDrain) {
              return {
                targetProfileId: this.pendingCodexDrain.targetProfileId,
                targetProfileName: this.pendingCodexDrain.targetProfileName,
                isAutoFailover: this.pendingCodexDrain.isAutoFailover,
                activeTurnCount,
                hasWaitingPrompt,
                hasBackgroundOnly
              };
            }
            const extSync = this.codexQuotaService.getPendingExternalAuthSync?.();
            if (extSync) {
              return {
                targetProfileId: '__external_sync__',
                targetProfileName: extSync.targetName,
                isAutoFailover: false,
                activeTurnCount,
                hasWaitingPrompt,
                hasBackgroundOnly,
                isExternalSync: true
              };
            }
            return null;
          })(),
          sessionKind: codex.activeProfile ? 'saved' : codex.isUnsaved ? 'unsaved' : codex.authenticated ? 'unidentified' : 'none',
          liveSession: codex.live,
          liveMetrics: codex.metrics
        }
      });
    }
  }

  private applyUnifiedStatusBar(
    provider: ActiveProviderId,
    label: string,
    needsReauth: boolean,
    needsVerification: boolean,
    showStatusBarQuota: boolean,
    quotaText: string,
    minPct: number | null,
    nextTooltip: vscode.MarkdownString | string,
    claimedCount = 0,
    queuedDrainTargetName?: string | null,
    allPoolsDepleted = true
  ): void {
    const providerTitle = provider === 'codex' ? 'Codex' : 'Antigravity';
    const baseText = formatUnifiedStatusBarText({
      provider,
      label,
      needsReauth,
      needsVerification,
      showStatusBarQuota,
      quotaText,
      claimedCount,
      includeHoverCue: false
    });
    const nextText =
      queuedDrainTargetName && !needsReauth && !needsVerification
        ? `${baseText} · $(sync~spin) → ${this.truncate(queuedDrainTargetName, 10)}`
        : baseText;
    const tone = resolveQuotaTone(
      showStatusBarQuota ? minPct : null,
      provider,
      needsReauth,
      needsVerification,
      allPoolsDepleted
    );
    const resolvedColorId = tone.bgId ? undefined : tone.colorId;
    const statusSuffix = needsReauth
      ? ', re-authentication required'
      : needsVerification
        ? ', verification needed'
        : showStatusBarQuota && minPct === 0
          ? allPoolsDepleted
            ? ', quota depleted'
            : ', pool depleted'
          : showStatusBarQuota && minPct !== null && minPct < 15
            ? ', low quota'
            : '';
    const cliSuffix =
      claimedCount > 0
        ? `, ${claimedCount} CLI terminal${claimedCount > 1 ? 's' : ''} claimed`
        : '';
    const nextA11y = `Charlier ${providerTitle}, ${label}${showStatusBarQuota && quotaText && !needsReauth && !needsVerification ? `, ${quotaText}` : ''}${cliSuffix}${statusSuffix}. Hover for live overlay or click to switch.`;

    if (this.lastStatusBarText !== nextText) {
      this.lastStatusBarText = nextText;
      this.statusBarItem.text = nextText;
    }

    const applyStatusBarColor = (): void => {
      if (this.lastStatusBarColorId !== resolvedColorId) {
        this.lastStatusBarColorId = resolvedColorId;
        this.statusBarItem.color = resolvedColorId
          ? new vscode.ThemeColor(resolvedColorId)
          : undefined;
      }
    };
    const applyStatusBarBg = (): void => {
      if (this.lastStatusBarBgId !== tone.bgId) {
        this.lastStatusBarBgId = tone.bgId;
        this.statusBarItem.backgroundColor = tone.bgId
          ? new vscode.ThemeColor(tone.bgId)
          : undefined;
      }
    };
    if (tone.bgId) {
      applyStatusBarBg();
      applyStatusBarColor();
    } else {
      applyStatusBarColor();
      applyStatusBarBg();
    }

    if (this.lastStatusBarA11y !== nextA11y) {
      this.lastStatusBarA11y = nextA11y;
      this.statusBarItem.accessibilityInformation = {
        label: nextA11y,
        role: 'button'
      };
    }

    const nextTooltipVal =
      typeof nextTooltip === 'string'
        ? nextTooltip
        : (nextTooltip as vscode.MarkdownString)?.value;
    if (
      this.lastTooltipValue === undefined ||
      nextTooltipVal === undefined ||
      this.lastTooltipValue !== nextTooltipVal
    ) {
      this.lastTooltipValue = nextTooltipVal;
      this.statusBarItem.tooltip = nextTooltip;
    }
  }

  private updateAntigravityStatusBar(
    profiles: ProfileMetadata[],
    activeProfile: ProfileMetadata | null,
    live: LiveSessionInfo,
    authenticated: boolean,
    quota: QuotaSummary | null,
    isUnsavedSession: boolean,
    showStatusBarQuota: boolean,
    liveMetrics: CachedQuotaMetric | null = null,
    activeModelPool?: AntigravityModelPool | null
  ): void {
    let label: string;
    if (activeProfile) {
      label = this.truncate(activeProfile.name, 14);
    } else if (isUnsavedSession && live.email) {
      const handle = live.email.includes('@')
        ? live.email.split('@')[0]
        : live.email;
      label = `${this.truncate(handle, 12)}*`;
    } else if (authenticated) {
      label = 'Online*';
    } else if (profiles.length > 0) {
      label = 'Switch';
    } else {
      label = 'Charlier';
    }

    const activeStatus = resolveEffectiveAuthStatus(
      activeProfile?.authStatus,
      live.authStatus,
      quota?.authStatus
    );
    const needsReauth =
      activeStatus === 'revoked' || activeStatus === 'expired';
    const needsVerification =
      !needsReauth && activeStatus === 'unverified';
    const { quotaText, minPct, allPoolsDepleted } = showStatusBarQuota
      ? formatAntigravityStatusBarSummary({
          activeProfile,
          liveEmail: live.email,
          quota,
          liveMetrics,
          activeAuthStatus: activeStatus
        })
      : { quotaText: '', minPct: null, allPoolsDepleted: false };

    const agyClaimedIds = this.getClaimedProfileIds('antigravity');
    const agyFailoverRail = this.getFailoverRailSafe('antigravity');
    const nextTooltip = this.quotaService.buildAccountsHoverTooltip(
      profiles,
      activeProfile?.id || null,
      live.email,
      quota,
      agyClaimedIds,
      agyFailoverRail,
      this.getFailoverThresholdPct(),
      activeModelPool
    );
    this.applyUnifiedStatusBar(
      'antigravity',
      label,
      needsReauth,
      needsVerification,
      showStatusBarQuota,
      quotaText,
      minPct,
      nextTooltip,
      agyClaimedIds.size,
      this.pendingAntigravityDrain?.targetProfileName ??
        this.pendingAntigravityExternalSync?.targetProfileName ??
        null,
      allPoolsDepleted
    );
  }

  private updateCodexStatusBar(
    profiles: ProfileMetadata[],
    activeProfile: ProfileMetadata | null,
    live: LiveSessionInfo,
    authenticated: boolean,
    isUnsavedSession: boolean,
    liveMetrics: CachedQuotaMetric | null,
    showStatusBarQuota: boolean
  ): void {
    let label: string;
    if (activeProfile) {
      label = this.truncate(activeProfile.name, 14);
    } else if (isUnsavedSession && live.authMode === 'apikey') {
      label = 'API Key*';
    } else if (isUnsavedSession && live.email) {
      const handle = live.email.includes('@')
        ? live.email.split('@')[0]
        : live.email;
      label = `${this.truncate(handle, 12)}*`;
    } else if (authenticated) {
      label = 'Codex*';
    } else {
      label = 'Codex';
    }

    const activeStatus = resolveEffectiveAuthStatus(
      activeProfile?.authStatus,
      live.authStatus
    );
    const needsReauth =
      activeStatus === 'revoked' || activeStatus === 'expired';
    const needsVerification =
      !needsReauth && activeStatus === 'unverified';
    const activeCodexPlan =
      pickKnownPlan(
        activeProfile?.planOverride,
        liveMetrics?.plan,
        activeProfile?.cachedQuota?.plan,
        live.planTier
      ) || (activeProfile?.authMode === 'apikey' || live.authMode === 'apikey' ? 'API_KEY' : null);
    const codexLayout =
      showStatusBarQuota && liveMetrics
        ? resolveCodexWindowLayout(liveMetrics, activeCodexPlan)
        : null;
    const minPct = codexLayout ? codexLayout.effectivePct : null;
    const quotaText = codexLayout ? codexLayout.statusBarText : '';

    const codexClaimedIds = this.getClaimedProfileIds('codex');
    const codexFailoverRail = this.getFailoverRailSafe('codex');
    const nextTooltip = this.codexQuotaService.buildCodexHoverTooltip(
      profiles,
      activeProfile?.id || null,
      liveMetrics,
      live,
      codexClaimedIds,
      codexFailoverRail,
      this.getFailoverThresholdPct()
    );
    this.applyUnifiedStatusBar(
      'codex',
      label,
      needsReauth,
      needsVerification,
      showStatusBarQuota,
      quotaText,
      minPct,
      nextTooltip,
      codexClaimedIds.size,
      this.pendingCodexDrain?.targetProfileName ??
        this.codexQuotaService.getPendingExternalAuthSync?.()?.targetName ??
        null
    );
  }

  private persistPromptedUnsavedState(): void {
    try {
      this.vault.saveState({
        promptedUnsavedEmails: Array.from(this.promptedEmails).slice(-50),
        promptedUnsavedCodexIdentities: Array.from(this.promptedCodexIdentities).slice(-50)
      });
    } catch {}
  }

  private notifyProfileReauthenticated(
    provider: ActiveProviderId,
    profile: ProfileMetadata
  ): void {
    const recoveryKey = `${provider}:${profile.id}`;
    if (this.notifiedReauthRecoveryKeys.has(recoveryKey)) {
      return;
    }
    this.notifiedReauthRecoveryKeys.add(recoveryKey);
    this.notifiedReauthKeys.delete(recoveryKey);
    if (
      this.pendingReauthTarget?.provider === provider &&
      this.pendingReauthTarget.profileId === profile.id
    ) {
      this.pendingReauthTarget = null;
    }
    const providerTitle = provider === 'codex' ? 'Codex' : 'Antigravity';
    vscode.window.showInformationMessage(
      `Re-authenticated & synced ${providerTitle} profile "${profile.name}" (${profile.email}). Live quota restored.`
    );
  }

  private async detectAndSyncReauthenticatedSession(
    provider: ActiveProviderId
  ): Promise<boolean> {
    if (provider === 'codex') {
      const decoded = this.codexVault.readDecodedActiveAuth();
      if (!decoded || (!decoded.email && !decoded.accountId)) {
        return false;
      }
      const matched = this.codexVault.findMatchingProfile({
        accountId: decoded.accountId,
        email: decoded.email
      });
      if (!matched) {
        if (
          this.pendingReauthTarget?.provider === 'codex' &&
          decoded.email?.toLowerCase() !==
            this.pendingReauthTarget.email?.toLowerCase()
        ) {
          this.pendingReauthTarget = null;
        }
        return false;
      }

      const pendingMatches =
        this.pendingReauthTarget?.provider === 'codex' &&
        this.pendingReauthTarget.profileId === matched.id;
      const wasBroken =
        matched.authStatus === 'revoked' ||
        matched.authStatus === 'expired' ||
        pendingMatches;
      if (!wasBroken) {
        return false;
      }

      const synced = this.codexVault.syncActiveCredentialsToProfile(
        matched.id,
        decoded.rawAuthJson,
        decoded
      );
      const verifiedOkAfterPending =
        matched.authStatus === 'ok' &&
        pendingMatches &&
        (matched.authCheckedAt || 0) >= (this.pendingReauthTarget?.startedAt || 0);
      if (!synced && !verifiedOkAfterPending) {
        return false;
      }

      if (!this.cliCodexProfileId || this.cliCodexProfileId === matched.id) {
        this.vault.setActiveCodexProfileId(matched.id);
      }
      this.codexPanelOnAuthGate = false;
      const updatedProfile =
        this.codexVault.listProfiles().find((p) => p.id === matched.id) || matched;
      this.notifyProfileReauthenticated('codex', updatedProfile);
      this.codexQuotaService
        .refreshProfileQuota(matched.id, this.codexVault, true)
        .then(() => this.scheduleUpdate(60, true))
        .catch(() => {});
      this.scheduleUpdate(60, true);
      return true;
    }

    const agyLive = await this.vault.getLiveSessionInfoAsync();
    let liveEmail = agyLive.email || null;
    if (!liveEmail && typeof (this.quotaService as any).peekDaemonIdentityAsync === 'function') {
      const peek = await (this.quotaService as any).peekDaemonIdentityAsync().catch(() => null);
      if (peek?.email) {
        liveEmail = peek.email;
      }
    }
    if (!liveEmail) {
      return false;
    }
    const matched = this.vault
      .listProfiles()
      .find((p) => p.email.toLowerCase() === liveEmail!.toLowerCase());
    if (!matched) {
      if (
        this.pendingReauthTarget?.provider === 'antigravity' &&
        liveEmail.toLowerCase() !==
          this.pendingReauthTarget.email?.toLowerCase()
      ) {
        this.pendingReauthTarget = null;
      }
      return false;
    }

    const pendingMatches =
      this.pendingReauthTarget?.provider === 'antigravity' &&
      this.pendingReauthTarget.profileId === matched.id;
    const wasUnverified = matched.authStatus === 'unverified';
    const wasBroken =
      matched.authStatus === 'revoked' ||
      matched.authStatus === 'expired' ||
      wasUnverified ||
      pendingMatches;
    if (!wasBroken) {
      return false;
    }

    const summary = await this.quotaService.getQuotaSummary(true).catch(() => null);
    if (
      summary &&
      summary.authStatus === 'unverified' &&
      summary.email?.toLowerCase() === matched.email.toLowerCase()
    ) {
      // User re-authenticated a previously revoked/expired account into Google's verification
      // gate: persist the freshly rotated OAuth token and transition cleanly to `unverified`.
      await this.vault.syncActiveCredentialsToProfileAsync(matched.id, {
        ...agyLive,
        email: matched.email,
        authStatus: 'unverified',
        authErrorCode: summary.authErrorCode || 'VALIDATION_REQUIRED',
        authErrorMessage: summary.authErrorMessage,
        validationUrl: summary.validationUrl
      });
      this.vault.updateProfileAuthHealth(matched.id, {
        authStatus: 'unverified',
        authErrorCode: summary.authErrorCode || 'VALIDATION_REQUIRED',
        authErrorMessage: summary.authErrorMessage,
        validationUrl: summary.validationUrl,
        authCheckedAt: Date.now()
      });
      this.scheduleUpdate(60, true);
      return false;
    }
    if (
      !summary ||
      !summary.groups?.length ||
      summary.email?.toLowerCase() !== matched.email.toLowerCase()
    ) {
      return false;
    }

    await this.vault.syncActiveCredentialsToProfileAsync(matched.id);
    this.vault.updateProfileAuthHealth(matched.id, {
      authStatus: 'ok',
      authCheckedAt: Date.now()
    });
    this.antigravityPanelOnAuthGate = false;
    if (this.awaitingLoginProvider === 'antigravity') {
      this.stopAwaitingLoginWatch();
    }
    const updatedProfile = this.vault.getProfile(matched.id) || matched;
    if (wasUnverified && !pendingMatches) {
      vscode.window.showInformationMessage(
        `Verified & synced Antigravity profile "${updatedProfile.name}" (${updatedProfile.email}). Live quota unlocked.`
      );
    } else {
      this.notifyProfileReauthenticated('antigravity', updatedProfile);
    }
    this.scheduleUpdate(20, true);
    return true;
  }

  /**
   * Detects when a user logs into a brand-new Antigravity or Codex account that isn't
   * saved in the Charlier vault yet (or re-authenticates a previously broken profile),
   * showing independent non-blocking notifications per provider.
   */
  public async checkForNewUnsavedAccount(
    providerFilter?: ActiveProviderId
  ): Promise<void> {
    const checkAntigravity = providerFilter !== 'codex';
    const checkCodex = providerFilter !== 'antigravity';

    const tasks: Array<Promise<void>> = [];
    if (checkAntigravity) {
      tasks.push(this.checkAntigravityUnsavedOrRecovered());
    }
    if (checkCodex) {
      tasks.push(this.checkCodexUnsavedOrRecovered());
    }
    await Promise.allSettled(tasks);
  }

  private async checkAntigravityUnsavedOrRecovered(): Promise<void> {
    if (await this.detectAndSyncReauthenticatedSession('antigravity')) {
      return;
    }
    if (Date.now() < this.suppressUnsavedPromptUntil) {
      return;
    }

    const agyLive = await this.vault.getLiveSessionInfoAsync();
    if (!agyLive.email && typeof (this.quotaService as any).peekDaemonIdentityAsync === 'function') {
      const peek = await (this.quotaService as any).peekDaemonIdentityAsync().catch(() => null);
      if (peek?.email) {
        agyLive.email = peek.email;
        agyLive.hasOAuthCreds = true;
      }
    }
    if (!agyLive.email) {
      const liveQ = await this.quotaService.getQuotaSummary().catch(() => null);
      if (liveQ?.email) {
        agyLive.email = liveQ.email;
        agyLive.hasOAuthCreds = true;
      }
    }
    if (!agyLive.email) return;

    const normalizedEmail = agyLive.email.toLowerCase();
    const promptKey = `antigravity:${normalizedEmail}`;
    if (
      this.inFlightPromptKeys.has(promptKey) ||
      this.sessionDismissedPromptKeys.has(promptKey) ||
      this.promptedEmails.has(normalizedEmail)
    ) {
      return;
    }

    const existing = this.vault
      .listProfiles()
      .find((p) => p.email.toLowerCase() === normalizedEmail);
    if (existing) return;

    this.inFlightPromptKeys.add(promptKey);
    try {
      const agyGate = resolveEffectiveAuthStatus(
        agyLive.authStatus,
        this.quotaService.getCachedSummary?.()?.authStatus,
        (this.quotaService as any).getActiveAuthHealth?.(agyLive.email)?.authStatus
      );
      const agyGateNote =
        agyGate === 'unverified'
          ? ' - verification needed'
          : agyGate === 'revoked' || agyGate === 'expired'
            ? ' - re-auth required'
            : '';
      const action = await vscode.window.showInformationMessage(
        `New Antigravity account online (${agyLive.email}${agyGateNote}). Save it as a profile in your vault?`,
        'Save Profile',
        'Later'
      );
      if (action === 'Save Profile') {
        await this.handleSaveCurrent('antigravity');
      } else if (action === 'Later') {
        this.promptedEmails.add(normalizedEmail);
        this.persistPromptedUnsavedState();
      } else {
        this.sessionDismissedPromptKeys.add(promptKey);
      }
    } finally {
      this.inFlightPromptKeys.delete(promptKey);
    }
  }

  private async checkCodexUnsavedOrRecovered(): Promise<void> {
    if (await this.detectAndSyncReauthenticatedSession('codex')) {
      return;
    }
    if (Date.now() < this.suppressUnsavedPromptUntil) {
      return;
    }

    const codexLive = this.codexVault.getLiveSessionInfo(true);
    if (!codexLive.email && !codexLive.accountId) return;

    const existingCodex = this.codexVault.findMatchingProfile(codexLive);
    if (existingCodex) return;

    const identityKey = `${(codexLive.accountId || '').toLowerCase()}::${(codexLive.email || '').toLowerCase()}`;
    const promptKey = `codex:${identityKey}`;
    if (
      this.inFlightPromptKeys.has(promptKey) ||
      this.sessionDismissedPromptKeys.has(promptKey) ||
      this.promptedCodexIdentities.has(identityKey)
    ) {
      return;
    }

    this.inFlightPromptKeys.add(promptKey);
    try {
      const displayLabel =
        codexLive.authMode === 'apikey'
          ? `OpenAI API Key ${codexLive.email || ''}`.trim()
          : codexLive.email || codexLive.accountId || 'Codex Account';
      const codexGate = resolveEffectiveAuthStatus(
        codexLive.authStatus,
        (this.codexQuotaService as any).getActiveAuthHealth?.(codexLive)?.authStatus
      );
      const codexGateNote =
        codexGate === 'revoked' || codexGate === 'expired' ? ' - re-auth required' : '';
      const action = await vscode.window.showInformationMessage(
        `New OpenAI Codex account online (${displayLabel}${codexGateNote}). Save it as a profile in your vault?`,
        'Save Profile',
        'Later'
      );
      if (action === 'Save Profile') {
        await this.handleSaveCurrent('codex');
      } else if (action === 'Later') {
        this.promptedCodexIdentities.add(identityKey);
        this.persistPromptedUnsavedState();
      } else {
        this.sessionDismissedPromptKeys.add(promptKey);
      }
    } finally {
      this.inFlightPromptKeys.delete(promptKey);
    }
  }

  public async showQuickPickMenu(): Promise<void> {
    if (this.selectedProvider === 'codex') {
      await this.showCodexQuickPickMenu();
    } else {
      await this.showAntigravityQuickPickMenu();
    }
  }

  private buildAntigravityQuickPickItems(
    profiles: ProfileMetadata[],
    activeProfile: ProfileMetadata | null,
    live: LiveSessionInfo,
    authenticated: boolean,
    quota: QuotaSummary | null
  ): ProfileQuickPickItem[] {
    const items: ProfileQuickPickItem[] = [];

    const quotaMatchesLive = Boolean(
      quota &&
        quota.email &&
        live.email &&
        quotaMatchesIdentity(quota.email, live.email)
    );
    const liveQuotaPlan =
      quotaMatchesLive && quota?.planTier && quota.planTier !== 'UNKNOWN'
        ? formatPlanBadgeLabel(quota.planTier)
        : null;

    if (authenticated && !activeProfile && live.email) {
      items.push({
        label: '$(sparkle) Unsaved Antigravity Session',
        kind: vscode.QuickPickItemKind.Separator,
        action: 'noop'
      });

      items.push({
        label: `$(add) Save "${live.email}" to Vault`,
        description: liveQuotaPlan ? `${liveQuotaPlan} Plan` : 'Active now',
        detail:
          ' Snapshot your current Google login so you can switch back in 1 click',
        action: 'save',
        provider: 'antigravity'
      });
    }

    if (profiles.length > 0) {
      items.push({
        label: `Antigravity Vault (${profiles.length})`,
        kind: vscode.QuickPickItemKind.Separator,
        action: 'noop'
      });

      const agyClaimedIds = this.getClaimedProfileIds('antigravity');
      const sortedProfiles = sortProfilesForDisplay(
        profiles,
        activeProfile?.id || null,
        agyClaimedIds,
        live.email,
        'antigravity'
      );
      const activeAgyPools = resolveAntigravityPrimaryPools(
        activeProfile,
        null,
        quota,
        live.email
      );
      const activeAgyStatus = resolveEffectiveAuthStatus(
        activeProfile?.authStatus,
        live.authStatus,
        quota?.authStatus
      );
      const bestAgyStandby = resolveBestStandbyProfile({
        provider: 'antigravity',
        profiles,
        activeProfileId: activeProfile?.id || null,
        activeMinPct: activeAgyPools.minPct,
        activeNeedsAction:
          activeAgyStatus === 'revoked' ||
          activeAgyStatus === 'expired' ||
          activeAgyStatus === 'unverified' ||
          (!activeProfile && !authenticated),
        activePlan: activeAgyPools.plan,
        activePrimaryPools: { gemini: activeAgyPools.gPct, claude: activeAgyPools.cPct },
        claimedProfileIds: agyClaimedIds
      });

      for (const prof of sortedProfiles) {
        const isCurrent = Boolean(
          activeProfile && prof.id === activeProfile.id
        );
        const isClaimed = agyClaimedIds.has(prof.id);
        const isBestNext = Boolean(
          bestAgyStandby && bestAgyStandby.profile.id === prof.id
        );
        const profBroken = isAntigravityAuthGateStatus(prof.authStatus);
        const planName =
          pickKnownPlan(
            prof.planOverride,
            prof.cachedQuota?.plan,
            isCurrent && quotaMatchesLive ? quota?.planTier : null
          ) || 'UNKNOWN';
        const cq = profBroken
          ? prof.cachedQuota
          : healExpiredAntigravityMetric(prof.cachedQuota, planName);

        const buttons: vscode.QuickInputButton[] = [
          ...(!isCurrent && prof.authStatus !== 'unverified'
            ? [
                {
                  iconPath: new vscode.ThemeIcon('terminal'),
                  tooltip: isClaimed
                    ? `Focus claimed CLI terminal for "${prof.name}"`
                    : `Switch CLI Only for "${prof.name}" (Isolated agy terminal)`
                }
              ]
            : []),
          {
            iconPath: new vscode.ThemeIcon('graph'),
            tooltip: `Inspect Quota Pools for "${prof.name}"`
          },
          {
            iconPath: new vscode.ThemeIcon('edit'),
            tooltip: `Rename or Set Plan Tier for "${prof.name}"`
          },
          ...(!isCurrent && !isClaimed
            ? [
                {
                  iconPath: new vscode.ThemeIcon('trash'),
                  tooltip: `Delete "${prof.name}"`
                }
              ]
            : [])
        ];

        const detailLine =
          prof.authStatus === 'unverified'
            ? `${isCurrent ? 'Active' : 'Switch IDE to verify'}  ·  Verification needed`
            : this.formatProfileDetailLine(cq, planName, isCurrent);
        const cliTag = isClaimed ? '  ·  $(terminal) CLI CLAIMED' : '';
        const nextTag = isBestNext
          ? `  ·  $(zap) NEXT UP (${bestAgyStandby!.isFreeFallback ? `Free · ${bestAgyStandby!.scorePct}%` : `${bestAgyStandby!.scorePct}%`})`
          : '';
        const reauthTag =
          prof.authStatus === 'revoked' || prof.authStatus === 'expired'
            ? '  ·  $(warning) RE-AUTH'
            : prof.authStatus === 'unverified'
              ? '  ·  $(shield) VERIFY NEEDED'
              : '';

        const planBadgeDesc =
          planName !== 'UNKNOWN' ? `  ·  ${formatPlanBadgeLabel(planName)}` : '';
        items.push({
          label: `${isCurrent ? '$(check)' : '$(charlier-antigravity-star)'} ${prof.name}`,
          description: `${prof.email}${planBadgeDesc}${reauthTag}${cliTag}${nextTag}`,
          detail: `    ${detailLine}`,
          action: isCurrent ? 'quota' : 'switch',
          profileId: prof.id,
          provider: 'antigravity',
          buttons
        });
      }
    }

    items.push({
      label: 'Deck & Actions',
      kind: vscode.QuickPickItemKind.Separator,
      action: 'noop'
    });

    items.push({
      label: '$(arrow-swap) Switch Deck to OpenAI Codex',
      description: `${this.codexVault.listProfiles().length} saved`,
      detail: '    View and switch Codex accounts without restarting extensions',
      action: 'switchProvider',
      provider: 'codex'
    });

    items.push({
      label: '$(layout-sidebar-left) Open Charlier Cockpit Sidebar',
      description: 'Visual gauges & multi-provider deck',
      action: 'openCockpit'
    });

    items.push({
      label:
        profiles.length === 0 && !authenticated
          ? '$(person-add) Add Antigravity Account'
          : '$(person-add) Add Another Antigravity Account',
      description: activeProfile
        ? `Auto-updates "${activeProfile.name}" & opens Google sign-in`
        : authenticated
          ? 'Auto-saves active session & opens Google sign-in'
          : 'Open Google sign-in in Antigravity',
      action: 'addAccount',
      provider: 'antigravity'
    });

    if (
      live.authStatus === 'unverified' ||
      activeProfile?.authStatus === 'unverified'
    ) {
      items.push({
        label: '$(shield) Complete Google Account Verification',
        description: live.email || activeProfile?.email || 'VERIFY NEEDED',
        detail:
          '    Open Google verification (QR code / phone check) so Antigravity can unlock quota',
        action: 'verifyAccount',
        profileId: activeProfile?.id,
        provider: 'antigravity'
      });
    }

    if (authenticated && live.email) {
      items.push({
        label: activeProfile
          ? `$(cloud-upload) Update "${activeProfile.name}" Snapshot`
          : '$(add) Save Current Session as New Profile',
        description: live.email || 'Active session',
        action: 'save',
        provider: 'antigravity'
      });
    }

    if ((quota && quota.groups.length > 0) || profiles.length > 0) {
      items.push({
        label: '$(pulse) Inspect Active Pool Limits & Reset Clocks',
        description: liveQuotaPlan ? `${liveQuotaPlan} Plan` : 'Saved pools',
        action: 'quota',
        provider: 'antigravity'
      });
    }

    if (profiles.length > 0 || authenticated) {
      items.push({
        label: '$(sync) Refresh All Antigravity Quotas',
        description: 'Sync active daemon and background vault profiles',
        action: 'refresh',
        provider: 'antigravity'
      });
    }

    items.push({
      label: '$(chevron-up) Hover Status Bar Pill for Live Quota Overlay',
      description: 'Adjust workbench.hover.delay in Settings if needed',
      action: 'openHoverSettings'
    });

    return items;
  }

  private async showAntigravityQuickPickMenu(): Promise<void> {
    const resolveSessionState = (
      currentProfiles: ProfileMetadata[],
      currentLive: LiveSessionInfo,
      currentQuota: QuotaSummary | null
    ) => {
      const normalizedLive: LiveSessionInfo = { ...currentLive };
      if (!normalizedLive.email && currentQuota?.email) {
        normalizedLive.email = currentQuota.email;
        normalizedLive.hasOAuthCreds = true;
      }
      const authenticated = Boolean(
        normalizedLive.email || normalizedLive.hasOAuthCreds
      );
      const state = this.vault.getState();
      const matched = normalizedLive.email
        ? currentProfiles.find(
            (p) => p.email.toLowerCase() === normalizedLive.email!.toLowerCase()
          ) || null
        : state.activeProfileId
          ? currentProfiles.find((p) => p.id === state.activeProfileId) || null
          : null;
      const activeProfile =
        matched && (authenticated || matched.authStatus === 'unverified')
          ? matched
          : null;
      return { live: normalizedLive, authenticated, activeProfile };
    };

    let profiles = this.vault.listProfiles();
    const cachedSummary =
      typeof (this.quotaService as any).getCachedSummary === 'function'
        ? this.quotaService.getCachedSummary()
        : null;
    const seedLive: LiveSessionInfo = this.lastFrame?.agy.live
      ? { ...this.lastFrame.agy.live }
      : {
          email: null,
          hasOAuthCreds: false,
          tokenExpiryDate: null,
          isExpired: false
        };
    let currentQuota: QuotaSummary | null =
      cachedSummary ?? this.lastFrame?.agy.quota ?? null;
    let session = resolveSessionState(profiles, seedLive, currentQuota);

    const fingerprintFor = (
      profs: ProfileMetadata[],
      sess: { live: LiveSessionInfo; authenticated: boolean; activeProfile: ProfileMetadata | null },
      q: QuotaSummary | null
    ) =>
      `${sess.activeProfile?.id || ''}|${sess.live.email || ''}|${sess.live.authStatus || ''}|${q?.email || ''}|${q?.groups?.length || 0}|${profs.map((p) => `${p.id}:${p.authStatus || ''}:${p.cachedQuota?.updatedAt || 0}`).join(',')}`;

    const quickPick = vscode.window.createQuickPick<ProfileQuickPickItem>();
    const applyItems = () => {
      quickPick.title = session.activeProfile
        ? `Charlier · Antigravity · ${session.activeProfile.name} (${session.activeProfile.email})`
        : session.live.email
          ? `Charlier · Antigravity · ${session.live.email} (Unsaved Session)`
          : 'Charlier · Google Antigravity Deck';
      quickPick.items = this.buildAntigravityQuickPickItems(
        profiles,
        session.activeProfile,
        session.live,
        session.authenticated,
        currentQuota
      );
    };

    quickPick.placeholder =
      'Select an Antigravity account to switch, click ">_" for CLI-only swap, or flip to Codex';
    quickPick.matchOnDescription = true;
    quickPick.matchOnDetail = true;
    let lastFingerprint = fingerprintFor(profiles, session, currentQuota);
    applyItems();

    let closed = false;

    quickPick.onDidTriggerItemButton(async (event) => {
      const item = event.item;
      if (!item.profileId) return;
      const prof =
        this.vault.listProfiles().find((p) => p.id === item.profileId) ||
        profiles.find((p) => p.id === item.profileId);
      if (!prof) return;

      const tooltip = event.button.tooltip || '';
      quickPick.hide();

      if (tooltip.startsWith('Switch CLI Only') || tooltip.startsWith('Focus claimed CLI')) {
        await this.handleSwitch(prof.id, 'antigravity', true);
      } else if (tooltip.startsWith('Inspect')) {
        await this.showQuotaDetails(prof.id, 'antigravity');
      } else if (tooltip.startsWith('Rename')) {
        await this.handleRename(prof, 'antigravity');
      } else if (tooltip.startsWith('Delete')) {
        await this.handleDelete(prof.id, 'antigravity');
      }
    });

    quickPick.onDidAccept(async () => {
      const picked = quickPick.selectedItems[0];
      quickPick.hide();
      if (!picked || picked.action === 'noop') return;

      switch (picked.action) {
        case 'switch':
          if (picked.profileId) {
            await this.handleSwitch(picked.profileId, 'antigravity');
          }
          break;
        case 'switchProvider':
          await this.switchProvider('codex');
          await this.showQuickPickMenu();
          break;
        case 'openCockpit':
          await vscode.commands.executeCommand('charlier.openCockpit');
          break;
        case 'save':
          await this.handleSaveCurrent('antigravity');
          break;
        case 'addAccount':
          await this.handleAddAccount('antigravity');
          break;
        case 'quota':
          await this.showQuotaDetails(picked.profileId, 'antigravity');
          break;
        case 'refresh':
          await this.refreshQuota('antigravity');
          break;
        case 'verifyAccount':
          await this.handleVerifyAccount(picked.profileId);
          break;
        case 'openHoverSettings':
          await vscode.commands.executeCommand(
            'workbench.action.openSettings',
            'workbench.hover.delay'
          );
          break;
      }
    });

    quickPick.onDidHide(() => {
      closed = true;
      quickPick.dispose();
    });
    quickPick.show();

    void Promise.all([
      this.vault.getLiveSessionInfoAsync(),
      this.quotaService.getQuotaSummary()
    ])
      .then(([freshLive, freshQuota]) => {
        if (closed || this.disposed) return;
        profiles = this.vault.listProfiles();
        currentQuota = freshQuota ?? currentQuota;
        session = resolveSessionState(profiles, freshLive, currentQuota);
        if (
          session.activeProfile &&
          currentQuota &&
          currentQuota.groups.length > 0 &&
          quotaMatchesIdentity(currentQuota.email, session.activeProfile.email)
        ) {
          const parsed = this.quotaService.parseMetrics(
            currentQuota,
            session.activeProfile.planOverride
          );
          if (this.writeAntigravityCachedQuotaIfFresher(session.activeProfile, parsed)) {
            session.activeProfile.cachedQuota = parsed;
          }
        }
        const nextFingerprint = fingerprintFor(profiles, session, currentQuota);
        if (nextFingerprint !== lastFingerprint) {
          lastFingerprint = nextFingerprint;
          applyItems();
        }
      })
      .catch(() => {});
  }

  private async showCodexQuickPickMenu(): Promise<void> {
    const mergeActiveCodexHealth = (info: LiveSessionInfo): LiveSessionInfo => {
      const merged: LiveSessionInfo = { ...info };
      const health = (this.codexQuotaService as any).getActiveAuthHealth?.(merged);
      if (health) {
        merged.authStatus = health.authStatus;
        merged.authErrorCode = health.authErrorCode;
        merged.authErrorMessage = health.authErrorMessage;
      }
      return merged;
    };
    let profiles = this.codexVault.listProfiles();
    let live = mergeActiveCodexHealth(this.codexVault.getLiveSessionInfo());
    let activeProfile = this.codexVault.findMatchingProfile(live);
    let cachedCodexMetric =
      this.codexQuotaService.getCachedMetric() ||
      this.lastFrame?.codex.metrics ||
      null;

    const buildCodexItems = (): {
      items: ProfileQuickPickItem[];
      fingerprint: string;
      title: string;
    } => {
      const authenticated = Boolean(
        live.email || live.accountId || live.hasOAuthCreds
      );
      const items: ProfileQuickPickItem[] = [];

      if (authenticated && !activeProfile && (live.email || live.accountId)) {
        items.push({
          label: '$(sparkle) Unsaved Codex Session',
          kind: vscode.QuickPickItemKind.Separator,
          action: 'noop'
        });

        const liveEmail =
          live.email || live.accountId || 'Authenticated Codex Session';
        items.push({
          label: `$(add) Save "${liveEmail}" to Vault`,
          description: formatCodexTierLabel(live.planTier || 'UNKNOWN'),
          detail:
            ' Snapshot your current ~/.codex/auth.json login so you can switch back in 1 click',
          action: 'save',
          provider: 'codex'
        });
      }

      if (profiles.length > 0) {
        items.push({
          label: `OpenAI Codex Vault (${profiles.length})`,
          kind: vscode.QuickPickItemKind.Separator,
          action: 'noop'
        });

        const codexClaimedIds = this.getClaimedProfileIds('codex');
        const sortedProfiles = sortProfilesForDisplay(
          profiles,
          activeProfile?.id || null,
          codexClaimedIds,
          null,
          'codex'
        );
        const activeCodexStatus = resolveEffectiveAuthStatus(
          activeProfile?.authStatus,
          live.authStatus
        );
        const activeCodexNeedsAction =
          activeCodexStatus === 'revoked' ||
          activeCodexStatus === 'expired' ||
          (!activeProfile && !authenticated);
        const activeCodexRaw = cachedCodexMetric || activeProfile?.cachedQuota;
        const activeCodexMetric = codexMetricForDisplay(
          activeCodexNeedsAction
            ? activeCodexRaw
            : healExpiredCodexMetric(activeCodexRaw),
          activeProfile?.authMode || live.authMode
        );
        const activeCodexPlan =
          activeProfile?.planOverride ||
          activeCodexMetric?.plan ||
          live.planTier ||
          ((activeProfile?.authMode || live.authMode) === 'apikey' ? 'API_KEY' : null);
        const activeCodexLayout = resolveCodexWindowLayout(
          activeCodexMetric,
          activeCodexPlan
        );
        const bestCodexStandby = resolveBestStandbyProfile({
          provider: 'codex',
          profiles,
          activeProfileId: activeProfile?.id || null,
          activeMinPct: activeCodexLayout.effectivePct,
          activeNeedsAction: activeCodexNeedsAction,
          activePlan: activeCodexPlan,
          claimedProfileIds: codexClaimedIds,
          normalizeCodexMetric: (cm, am) =>
            codexMetricForDisplay(healExpiredCodexMetric(cm), am)
        });

        for (const prof of sortedProfiles) {
          const isCurrent = Boolean(
            activeProfile && prof.id === activeProfile.id
          );
          const isClaimed = codexClaimedIds.has(prof.id);
          const isBestNext = Boolean(
            bestCodexStandby && bestCodexStandby.profile.id === prof.id
          );
          const profNeedsReauth =
            prof.authStatus === 'revoked' || prof.authStatus === 'expired';
          const rawMetric = isCurrent
            ? cachedCodexMetric &&
              (!prof.cachedQuota?.updatedAt ||
                (cachedCodexMetric.updatedAt || 0) >= prof.cachedQuota.updatedAt)
              ? cachedCodexMetric
              : prof.cachedQuota
            : prof.cachedQuota;
          const cq = codexMetricForDisplay(
            profNeedsReauth ? rawMetric : healExpiredCodexMetric(rawMetric),
            prof.authMode
          );
          const planName =
            prof.planOverride ||
            cq?.plan ||
            (prof.authMode === 'apikey'
              ? 'API_KEY'
              : isCurrent && live.planTier
                ? live.planTier
                : 'PLUS');

          const buttons: vscode.QuickInputButton[] = [
            ...(!isCurrent
              ? [
                  {
                    iconPath: new vscode.ThemeIcon('terminal'),
                    tooltip: isClaimed
                      ? `Focus claimed CLI terminal for "${prof.name}"`
                      : `Switch CLI Only for "${prof.name}" (Zero Extension Reload)`
                  }
                ]
              : []),
            {
              iconPath: new vscode.ThemeIcon('graph'),
              tooltip: `Inspect 5h & Weekly Pools for "${prof.name}"`
            },
            {
              iconPath: new vscode.ThemeIcon('edit'),
              tooltip: `Rename "${prof.name}"`
            },
            ...(!isCurrent && !isClaimed
              ? [
                  {
                    iconPath: new vscode.ThemeIcon('trash'),
                    tooltip: `Delete "${prof.name}"`
                  }
                ]
              : [])
          ];

          const detailLine = this.formatCodexProfileDetailLine(
            cq,
            planName,
            isCurrent
          );
          const cliTag = isClaimed ? '  ·  $(terminal) CLI CLAIMED' : '';
          const nextTag = isBestNext
            ? `  ·  $(zap) NEXT UP (${bestCodexStandby!.isFreeFallback ? `Free · ${bestCodexStandby!.scorePct}%` : `${bestCodexStandby!.scorePct}%`})`
            : '';
          const reauthTag =
            prof.authStatus === 'revoked' || prof.authStatus === 'expired'
              ? '  ·  $(warning) RE-AUTH'
              : '';

          items.push({
            label: `${isCurrent ? '$(check)' : '$(charlier-codex-prompt)'} ${prof.name}`,
            description: `${prof.email}  ·  ${formatPlanBadgeLabel(planName)}${reauthTag}${cliTag}${nextTag}`,
            detail: `    ${detailLine}`,
            action: isCurrent ? 'quota' : 'switch',
            profileId: prof.id,
            provider: 'codex',
            buttons
          });
        }
      }

      items.push({
        label: 'Deck & Actions',
        kind: vscode.QuickPickItemKind.Separator,
        action: 'noop'
      });

      items.push({
        label: '$(arrow-swap) Switch Deck to Google Antigravity',
        description: `${this.vault.listProfiles().length} saved`,
        detail:
          '    View and switch Antigravity accounts without restarting extensions',
        action: 'switchProvider',
        provider: 'antigravity'
      });

      items.push({
        label: '$(layout-sidebar-left) Open Charlier Cockpit Sidebar',
        description: 'Visual gauges & multi-provider deck',
        action: 'openCockpit'
      });

      items.push({
        label:
          profiles.length === 0 && !authenticated
            ? '$(person-add) Add Codex Account'
            : '$(person-add) Add Another Codex Account',
        description: activeProfile
          ? `Backs up "${activeProfile.name}" & prepares new Codex login`
          : authenticated
            ? 'Backs up ~/.codex/auth.json & prepares new Codex login'
            : 'Open OpenAI Codex sign-in or run "codex login"',
        action: 'addAccount',
        provider: 'codex'
      });

      if (authenticated) {
        items.push({
          label: activeProfile
            ? `$(cloud-upload) Update "${activeProfile.name}" Snapshot`
            : '$(add) Save Current ~/.codex/auth.json as New Profile',
          description: live.email || 'Active Codex session',
          action: 'save',
          provider: 'codex'
        });
      }

      if (profiles.length > 0 || authenticated) {
        items.push({
          label: '$(sync) Refresh All Codex Quotas',
          description:
            'Query live 5h & 7d wham/usage across all saved Codex profiles',
          action: 'refresh',
          provider: 'codex'
        });
      }

      items.push({
        label: '$(chevron-up) Hover Status Bar Pill for Live Quota Overlay',
        description: 'Adjust workbench.hover.delay in Settings if needed',
        action: 'openHoverSettings'
      });

      const title = activeProfile
        ? `Charlier · OpenAI Codex · ${activeProfile.name} (${activeProfile.email})`
        : live.email
          ? `Charlier · OpenAI Codex · ${live.email} (Unsaved Session)`
          : 'Charlier · OpenAI Codex Deck';
      const fingerprint = JSON.stringify(
        items.map((it) => [it.label, it.description, it.detail, it.action, it.profileId])
      );
      return { items, fingerprint, title };
    };

    const quickPick = vscode.window.createQuickPick<ProfileQuickPickItem>();
    let closed = false;
    const initial = buildCodexItems();
    let lastFingerprint = initial.fingerprint;
    quickPick.title = initial.title;
    quickPick.placeholder =
      'Select a Codex account to switch, click ">_" for CLI-only swap, or flip to Antigravity';
    quickPick.items = initial.items;
    quickPick.matchOnDescription = true;
    quickPick.matchOnDetail = true;

    quickPick.onDidTriggerItemButton(async (event) => {
      const item = event.item;
      if (!item.profileId) return;
      const prof = profiles.find((p) => p.id === item.profileId);
      if (!prof) return;

      const tooltip = event.button.tooltip || '';
      quickPick.hide();

      if (tooltip.startsWith('Switch CLI Only') || tooltip.startsWith('Focus claimed CLI')) {
        await this.handleSwitch(prof.id, 'codex', true);
      } else if (tooltip.startsWith('Inspect')) {
        await this.showQuotaDetails(prof.id, 'codex');
      } else if (tooltip.startsWith('Rename')) {
        await this.handleRename(prof, 'codex');
      } else if (tooltip.startsWith('Delete')) {
        await this.handleDelete(prof.id, 'codex');
      }
    });

    quickPick.onDidAccept(async () => {
      const picked = quickPick.selectedItems[0];
      quickPick.hide();
      if (!picked || picked.action === 'noop') return;

      switch (picked.action) {
        case 'switch':
          if (picked.profileId) {
            await this.handleSwitch(picked.profileId, 'codex', false);
          }
          break;
        case 'switchProvider':
          await this.switchProvider('antigravity');
          await this.showQuickPickMenu();
          break;
        case 'openCockpit':
          await vscode.commands.executeCommand('charlier.openCockpit');
          break;
        case 'save':
          await this.handleSaveCurrent('codex');
          break;
        case 'addAccount':
          await this.handleAddAccount('codex');
          break;
        case 'quota':
          await this.showQuotaDetails(picked.profileId, 'codex');
          break;
        case 'refresh':
          await this.refreshQuota('codex');
          break;
        case 'verifyAccount':
          await this.handleVerifyAccount(picked.profileId);
          break;
        case 'openHoverSettings':
          await vscode.commands.executeCommand(
            'workbench.action.openSettings',
            'workbench.hover.delay'
          );
          break;
      }
    });

    quickPick.onDidHide(() => {
      closed = true;
      quickPick.dispose();
    });
    quickPick.show();

    const activeAgeMs = cachedCodexMetric?.updatedAt
      ? Date.now() - cachedCodexMetric.updatedAt
      : Infinity;
    if (
      (live.email || live.accountId || live.hasOAuthCreds) &&
      live.authMode !== 'apikey' &&
      activeAgeMs > 45_000
    ) {
      void this.codexQuotaService
        .getActiveQuotaSummary(this.codexVault, false)
        .then((res) => {
          if (closed || this.disposed) return;
          profiles = this.codexVault.listProfiles();
          live = mergeActiveCodexHealth(this.codexVault.getLiveSessionInfo());
          activeProfile = this.codexVault.findMatchingProfile(live);
          cachedCodexMetric = res?.metric || cachedCodexMetric;
          const next = buildCodexItems();
          if (next.fingerprint !== lastFingerprint) {
            lastFingerprint = next.fingerprint;
            quickPick.title = next.title;
            quickPick.items = next.items;
          }
        })
        .catch(() => {});
    }
  }

  public async handleRename(
    profileOrId: ProfileMetadata | string,
    providerOverride?: ActiveProviderId
  ): Promise<void> {
    const provider: ActiveProviderId =
      providerOverride ||
      (typeof profileOrId !== 'string' &&
      (profileOrId.provider === 'antigravity' || profileOrId.provider === 'codex')
        ? profileOrId.provider
        : undefined) ||
      this.selectedProvider;

    const profile =
      typeof profileOrId === 'string'
        ? (provider === 'codex'
            ? this.codexVault.listProfiles()
            : this.vault.listProfiles()
          ).find((p) => p.id === profileOrId)
        : profileOrId;

    if (!profile) return;

    const newName = await vscode.window.showInputBox({
      title: `Rename ${provider === 'codex' ? 'Codex' : 'Antigravity'} Profile (${profile.email})`,
      prompt: 'Enter a clean display label for this account',
      value: profile.name,
      validateInput: (val) =>
        !val || !val.trim() ? 'Profile name cannot be empty.' : null
    });

    if (!newName) return;

    if (provider === 'codex') {
      const updated = this.codexVault.renameProfile(profile.id, newName.trim());
      if (updated) {
        await this.update(true);
        vscode.window.setStatusBarMessage(
          `$(check) Updated Codex profile "${updated.name}"`,
          3500
        );
      }
      return;
    }

    const currentPlan =
      profile.planOverride || profile.cachedQuota?.plan || 'FREE';
    const planPick = await vscode.window.showQuickPick(
      [
        {
          label: 'Auto-Detect from Daemon',
          description: `Currently ${profile.cachedQuota?.plan || 'FREE'} (refreshes immediately)`,
          tier: null as UserPlanTier | null
        },
        {
          label: 'FREE',
          description:
            'Google AI Free tier (Gemini starter quota; hides Claude & GPT)',
          tier: 'FREE' as UserPlanTier
        },
        {
          label: 'PLUS',
          description:
            'Google AI Plus tier (expanded Gemini + Claude & GPT pools)',
          tier: 'PLUS' as UserPlanTier
        },
        {
          label: 'PRO',
          description:
            'Google AI Pro tier (unified Gemini 4 + Claude & GPT 5h and weekly pools)',
          tier: 'PRO' as UserPlanTier
        },
        {
          label: 'TEAM',
          description: 'Google AI Team tier (workspace seat pools)',
          tier: 'TEAM' as UserPlanTier
        },
        {
          label: 'ENTERPRISE',
          description: 'Google AI Enterprise tier (enterprise workspace pools)',
          tier: 'ENTERPRISE' as UserPlanTier
        },
        {
          label: 'ULTRA LITE',
          description:
            'Google AI Ultra Lite tier (high-capacity Gemini 4 + Claude & GPT pools)',
          tier: 'ULTRA_LITE' as UserPlanTier
        },
        {
          label: 'ULTRA',
          description:
            'Google AI Ultra tier (highest-capacity Gemini 4 + Claude & GPT pools)',
          tier: 'ULTRA' as UserPlanTier
        }
      ],
      {
        title: `Plan Tier for "${newName.trim()}"`,
        placeHolder: `Current tier: ${formatPlanBadgeLabel(currentPlan)} (choose Auto-Detect or lock a specific tier)`
      }
    );

    const nextOverride =
      planPick === undefined ? profile.planOverride : planPick.tier;

    const updated = this.vault.renameProfile(
      profile.id,
      newName.trim(),
      nextOverride
    );
    if (updated) {
      await this.update(true);
      if (planPick && planPick.tier === null) {
        const live = await this.vault.getLiveSessionInfoAsync().catch(() => null);
        const isActive = Boolean(
          (live?.email && live.email.toLowerCase() === updated.email.toLowerCase()) ||
            (!live?.email && this.vault.getState().activeProfileId === updated.id)
        );
        const refreshTask = isActive
          ? this.quotaService.getQuotaSummary(true)
          : this.quotaService.refreshInactiveProfile(updated, this.vault, true);
        void Promise.resolve(refreshTask)
          .then(() => this.scheduleUpdate(60, true))
          .catch(() => {});
      }
      vscode.window.setStatusBarMessage(
        `$(check) Updated profile "${updated.name}"`,
        3500
      );
    }
  }

  private resolveProfileProvider(
    profileId: string,
    providerOverride?: ActiveProviderId
  ): ActiveProviderId {
    let provider: ActiveProviderId = providerOverride || this.selectedProvider;
    if (!providerOverride) {
      const inCurrent =
        provider === 'codex'
          ? this.codexVault.listProfiles().some((p) => p.id === profileId)
          : this.vault.listProfiles().some((p) => p.id === profileId);
      if (!inCurrent) {
        const other: ActiveProviderId =
          provider === 'codex' ? 'antigravity' : 'codex';
        const inOther =
          other === 'codex'
            ? this.codexVault.listProfiles().some((p) => p.id === profileId)
            : this.vault.listProfiles().some((p) => p.id === profileId);
        if (inOther) {
          provider = other;
        }
      }
    }
    return provider;
  }

  private getCodexActiveWorkSummary(): CodexActiveWorkSummary {
    const fn = (this.codexQuotaService as any).getActiveWorkSummary;
    if (typeof fn === 'function') {
      return fn.call(this.codexQuotaService);
    }
    const active = this.codexQuotaService.getActiveTurnThreadIds?.() || [];
    const waiting = this.codexQuotaService.getWaitingForUserThreadIds?.() || [];
    return {
      totalBlockingCount: active.length,
      activeRootThreadIds: active,
      activeSubagentThreadIds: [],
      activeBackgroundProcessCount: 0,
      waitingThreadIds: waiting,
      hasBackgroundOnly: false
    };
  }

  private scheduleCodexDrainReconcile(delayMs = 1500): void {
    const drain = this.pendingCodexDrain;
    if (this.disposed || !drain) return;
    if (drain.reconcileTimer) {
      clearTimeout(drain.reconcileTimer);
    }
    const timer = setTimeout(() => {
      if (this.pendingCodexDrain !== drain) return;
      drain.reconcileTimer = null;
      void this.reconcilePendingCodexDrainOnce(drain).catch(() => {});
    }, delayMs);
    (timer as any)?.unref?.();
    drain.reconcileTimer = timer;
  }

  private async reconcilePendingCodexDrainOnce(
    drain: NonNullable<UIController['pendingCodexDrain']>
  ): Promise<void> {
    if (this.disposed || this.pendingCodexDrain !== drain || drain.reconcileInFlight) {
      return;
    }
    const reconcileFn = (this.codexQuotaService as any).reconcileActiveCodexWorkAsync;
    if (typeof reconcileFn !== 'function') return;
    drain.reconcileInFlight = true;
    try {
      const rec = await reconcileFn.call(this.codexQuotaService, 400).catch(() => null);
      if (this.disposed || this.pendingCodexDrain !== drain) return;
      if (rec && rec.totalBlockingCount === 0) {
        await this.executePendingCodexDrain('boundary', { skipPreReconcile: true });
        return;
      }
      if (rec && (rec.prunedThreadIds?.length > 0 || rec.discoveredThreadIds?.length > 0)) {
        if (this.lastFrame) {
          this.renderFrame(this.lastFrame);
        }
      }
      this.scheduleCodexDrainReconcile(1500);
    } finally {
      if (this.pendingCodexDrain === drain) {
        drain.reconcileInFlight = false;
      }
    }
  }

  private clearPendingCodexDrain(repaint = true): void {
    clearCodexDrainLease(this.failoverWindowId);
    if (!this.pendingCodexDrain) return;
    if (this.pendingCodexDrain.boundaryTimer) {
      clearTimeout(this.pendingCodexDrain.boundaryTimer);
      this.pendingCodexDrain.boundaryTimer = null;
    }
    if (this.pendingCodexDrain.reconcileTimer) {
      clearTimeout(this.pendingCodexDrain.reconcileTimer);
      this.pendingCodexDrain.reconcileTimer = null;
    }
    this.pendingCodexDrain = null;
    if (repaint && !this.disposed) {
      if (this.lastFrame) {
        this.renderFrame(this.lastFrame);
      } else {
        this.scheduleUpdate(20, true);
      }
    }
  }

  public handleExternalCodexAuthSwitched(): void {
    delete this.lastObservedFailoverPools.codex;
    this.pendingCodexUsageLimitChats.clear();
    this.pendingCodexUsageLimitGoals.clear();
    this.pendingCodexUsageLimitAt = 0;
    this.codexPanelOnAuthGate = false;
    if (this.pendingCodexDrain) {
      this.clearPendingCodexDrain(false);
    }
  }

  public getPendingCodexDrain(): {
    targetProfileId: string;
    targetProfileName: string;
    isAutoFailover: boolean;
  } | null {
    if (!this.pendingCodexDrain) return null;
    return {
      targetProfileId: this.pendingCodexDrain.targetProfileId,
      targetProfileName: this.pendingCodexDrain.targetProfileName,
      isAutoFailover: this.pendingCodexDrain.isAutoFailover
    };
  }

  private queueCodexDrain(params: {
    targetProfileId: string;
    targetProfileName: string;
    isAutoFailover: boolean;
    autoFailoverReason?: string;
    isTestCut?: boolean;
    origin: 'cockpit' | 'external' | 'autopilot';
    skipCliClaimPrompt?: boolean;
  }): void {
    const drainCtx = this.resolveFailoverContext('codex');
    const currentFromProfileId = drainCtx.activeProfile?.id || null;
    const initialWork = this.getCodexActiveWorkSummary();
    const initialActive = Array.from(
      new Set([...initialWork.activeRootThreadIds, ...initialWork.activeSubagentThreadIds])
    );
    const existing = this.pendingCodexDrain;
    if (existing) {
      const sameTarget = existing.targetProfileId === params.targetProfileId;
      existing.targetProfileId = params.targetProfileId;
      existing.targetProfileName = params.targetProfileName;
      existing.fromProfileId = existing.fromProfileId ?? currentFromProfileId;
      existing.isAutoFailover = params.isAutoFailover;
      existing.autoFailoverReason = params.autoFailoverReason;
      existing.isTestCut = params.isTestCut;
      existing.origin = params.origin;
      existing.skipCliClaimPrompt = sameTarget
        ? Boolean(params.skipCliClaimPrompt || existing.skipCliClaimPrompt)
        : Boolean(params.skipCliClaimPrompt);
      for (const tid of initialActive) {
        existing.drainedThreadIds.add(tid);
      }
    } else {
      this.pendingCodexDrain = {
        targetProfileId: params.targetProfileId,
        targetProfileName: params.targetProfileName,
        fromProfileId: currentFromProfileId,
        isAutoFailover: params.isAutoFailover,
        autoFailoverReason: params.autoFailoverReason,
        isTestCut: params.isTestCut,
        origin: params.origin,
        queuedAt: Date.now(),
        drainedThreadIds: new Set(initialActive),
        usageLimitThreadIds: new Set(),
        usageLimitGoalIds: new Set(),
        boundaryTimer: null,
        reconcileTimer: null,
        reconcileInFlight: false,
        skipCliClaimPrompt: params.skipCliClaimPrompt
      };
    }

    if (params.isAutoFailover && !params.isTestCut) {
      writeCodexDrainLease({
        windowId: this.failoverWindowId,
        pid: process.pid,
        fromProfileId: currentFromProfileId,
        toProfileId: params.targetProfileId,
        leasedAt: Date.now()
      });
    } else {
      clearCodexDrainLease(this.failoverWindowId);
    }

    if (this.lastFrame) {
      this.renderFrame(this.lastFrame);
    } else {
      this.scheduleUpdate(10, true);
    }

    const codexWaitHint = initialWork.hasBackgroundOnly
      ? initialWork.totalBlockingCount > 1
        ? `after ${initialWork.totalBlockingCount} background tasks`
        : 'after background task'
      : initialWork.waitingThreadIds.length > 0 && initialWork.totalBlockingCount <= 1
        ? 'after prompt reply'
        : initialWork.totalBlockingCount > 1
          ? `after ${initialWork.totalBlockingCount} active turns`
          : 'after current turn';
    vscode.window.setStatusBarMessage(
      `$(sync~spin) Queued Codex switch to "${params.targetProfileName}" ${codexWaitHint}...`,
      4000
    );

    if (params.origin !== 'cockpit' && typeof vscode.window.showInformationMessage === 'function') {
      const lead = params.isTestCut
        ? `Charlier · Autopilot test queued Codex switch to "${params.targetProfileName}" ${codexWaitHint} (simulates <=${this.getFailoverThresholdPct()}% burn). Wait for clean boundary cut or click Cut Now.`
        : params.isAutoFailover
          ? `Charlier · Autopilot queued Codex switch to "${params.targetProfileName}"${params.autoFailoverReason ? ` (${params.autoFailoverReason})` : ''} ${codexWaitHint}.`
          : `Charlier: Queued Codex switch to "${params.targetProfileName}" ${codexWaitHint}.`;
      Promise.resolve(
        vscode.window.showInformationMessage(lead, 'Cut Now', 'Cancel')
      )
        .then((choice) => {
          if (choice === 'Cut Now') {
            return this.handleCutNowCodex();
          }
          if (choice === 'Cancel') {
            return this.handleCancelCodexDrain();
          }
          return undefined;
        })
        .catch(() => {});
    }

    this.scheduleCodexDrainReconcile(1500);
  }

  public async handleCancelCodexDrain(): Promise<void> {
    if (!this.pendingCodexDrain) return;
    const name = this.pendingCodexDrain.targetProfileName;
    this.clearPendingCodexDrain(true);
    vscode.window.setStatusBarMessage(
      `$(close) Cancelled queued Codex switch to "${name}".`,
      2500
    );
  }

  public async handleCutNowCodex(): Promise<void> {
    if (this.disposed) return;
    if (this.pendingCodexDrain) {
      await this.executePendingCodexDrain('cut_now');
      return;
    }
    if (this.codexQuotaService.getPendingExternalAuthSync?.()) {
      await this.codexQuotaService.flushPendingExternalAuthSync('cut_now');
      this.scheduleUpdate(40, true);
    }
  }

  private handleCodexTurnLifecycleEvent(ev: CodexTurnLifecycleEvent): void {
    if (this.disposed) return;
    if (
      (ev.type === 'usage_limit' || ev.type === 'goal_usage_limited') &&
      ev.threadId &&
      (Boolean(this.pendingCodexDrain) || this.isFailoverRailArmed('codex'))
    ) {
      // Accumulate hard-0% thread IDs immediately when Relay is armed or a drain is active,
      // even if `failoverInFlight` is busy probing a standby (`10% -> 0%` cliff race).
      if (this.pendingCodexUsageLimitAt > 0 && Date.now() - this.pendingCodexUsageLimitAt > 30_000) {
        this.pendingCodexUsageLimitChats.clear();
        this.pendingCodexUsageLimitGoals.clear();
      }
      this.pendingCodexUsageLimitAt = Date.now();
      if (ev.type === 'goal_usage_limited') {
        this.pendingCodexUsageLimitGoals.add(ev.threadId);
      } else {
        this.pendingCodexUsageLimitChats.add(ev.threadId);
      }
    }
    if (this.pendingCodexDrain) {
      if (ev.threadId) {
        this.pendingCodexDrain.drainedThreadIds.add(ev.threadId);
      }
      if (ev.type === 'usage_limit' || ev.type === 'goal_usage_limited') {
        if (ev.threadId) {
          this.pendingCodexDrain.usageLimitThreadIds.add(ev.threadId);
          if (ev.type === 'goal_usage_limited') {
            this.pendingCodexDrain.usageLimitGoalIds.add(ev.threadId);
          }
        }
        if (this.pendingCodexDrain.boundaryTimer) {
          clearTimeout(this.pendingCodexDrain.boundaryTimer);
          this.pendingCodexDrain.boundaryTimer = null;
        }
        void this.executePendingCodexDrain('usage_limit').catch(() => {});
        return;
      }
      if (ev.type === 'turn_started' || ev.remainingActiveCount > 0) {
        if (this.pendingCodexDrain.boundaryTimer) {
          clearTimeout(this.pendingCodexDrain.boundaryTimer);
          this.pendingCodexDrain.boundaryTimer = null;
        }
        return;
      }
      if (
        (ev.type === 'turn_settled' || ev.type === 'process_exited') &&
        ev.remainingActiveCount === 0
      ) {
        if (!this.pendingCodexDrain.boundaryTimer) {
          const timer = setTimeout(() => {
            if (this.pendingCodexDrain) {
              this.pendingCodexDrain.boundaryTimer = null;
            }
            void this.executePendingCodexDrain('boundary').catch(() => {});
          }, 35);
          (timer as any)?.unref?.();
          this.pendingCodexDrain.boundaryTimer = timer;
        }
      }
      return;
    }

    // Even without a prior `<= threshold%` tick (e.g. sudden 12% -> 0% jump), catch hard 0%
    // `usageLimitExceeded` / Goal `usageLimited` immediately when Codex Autopilot Relay is armed.
    if (
      (ev.type === 'usage_limit' || ev.type === 'goal_usage_limited') &&
      this.isFailoverRailArmed('codex')
    ) {
      const cxMetric = this.codexQuotaService.getCachedMetric?.() ?? null;
      const cxLayout = resolveCodexWindowLayout(cxMetric, cxMetric?.plan);
      const poolKey = !cxLayout.has5h && cxLayout.has7d ? 'codex7d' : 'codex5h';
      const poolLabel =
        !cxLayout.has5h && cxLayout.has7d
          ? cxLayout.singleWindowKind === 'daily'
            ? '24h Window'
            : '7d Weekly'
          : 'Codex limit';
      void this.evaluateAutoFailover('codex', {
        forceDepletedTrigger: {
          poolKey,
          poolLabel,
          currPct: 0,
          prevPct: 1
        },
        usageLimitThreadId: ev.threadId,
        isGoalUsageLimited: ev.type === 'goal_usage_limited'
      }).catch(() => {});
    }
  }

  private async executePendingCodexDrain(
    triggerKind: 'boundary' | 'usage_limit' | 'cut_now',
    opts?: { skipPreReconcile?: boolean }
  ): Promise<void> {
    if (this.disposed) return;
    const drain = this.pendingCodexDrain;
    if (!drain) return;

    // On a clean boundary cut, verify live ground truth before tearing down so a brand-new
    // turn, subagent, or background script started in the debounce window re-defers cleanly.
    if (triggerKind === 'boundary' && !opts?.skipPreReconcile) {
      const reconcileFn = (this.codexQuotaService as any).reconcileActiveCodexWorkAsync;
      if (typeof reconcileFn === 'function') {
        await reconcileFn.call(this.codexQuotaService, 180).catch(() => null);
      }
      if (this.disposed || this.pendingCodexDrain !== drain) return;
      if (this.getCodexActiveWorkSummary().totalBlockingCount > 0) {
        if (this.lastFrame) {
          this.renderFrame(this.lastFrame);
        }
        this.scheduleCodexDrainReconcile(1500);
        return;
      }
    }

    this.clearPendingCodexDrain(false);

    const isUsageLimitRecovery = triggerKind === 'usage_limit';
    const boundaryDrainedThreadIds = Array.from(drain.drainedThreadIds);
    const usageLimitChatThreadIds = isUsageLimitRecovery
      ? Array.from(new Set([...drain.usageLimitThreadIds, ...this.pendingCodexUsageLimitChats]))
      : [];
    const usageLimitGoalThreadIds = isUsageLimitRecovery
      ? Array.from(new Set([...drain.usageLimitGoalIds, ...this.pendingCodexUsageLimitGoals]))
      : [];
    this.pendingCodexUsageLimitChats.clear();
    this.pendingCodexUsageLimitGoals.clear();

    if (drain.isAutoFailover) {
      await this.executeDeferredCodexAutoFailover(drain, {
        triggerKind,
        boundaryDrainedThreadIds,
        usageLimitChatThreadIds,
        usageLimitGoalThreadIds,
        isUsageLimitRecovery
      });
      return;
    }

    // Re-check target still exists before switching
    const targetExists = this.codexVault
      .listProfiles()
      .some((p) => p.id === drain.targetProfileId);
    if (!targetExists) {
      if (this.lastFrame) this.renderFrame(this.lastFrame);
      return;
    }

    await this.handleSwitch(drain.targetProfileId, 'codex', false, {
      forceImmediate: true,
      origin: drain.origin,
      skipCliClaimPrompt: drain.skipCliClaimPrompt,
      codexTriggerKind: triggerKind,
      boundaryDrainedThreadIds,
      usageLimitChatThreadIds,
      usageLimitGoalThreadIds,
      isUsageLimitRecovery
    });
  }

  private async executeDeferredCodexAutoFailover(
    drain: NonNullable<UIController['pendingCodexDrain']>,
    exec: {
      triggerKind: 'boundary' | 'usage_limit' | 'cut_now';
      boundaryDrainedThreadIds: string[];
      usageLimitChatThreadIds: string[];
      usageLimitGoalThreadIds: string[];
      isUsageLimitRecovery: boolean;
    }
  ): Promise<void> {
    if (this.disposed || this.switchesInFlight.has('codex') || this.failoverInFlight.has('codex')) {
      if (!this.disposed && this.lastFrame) {
        this.renderFrame(this.lastFrame);
      }
      return;
    }
    const now = Date.now();
    const ctx = this.resolveFailoverContext('codex');
    // Abort cleanly if the active profile already changed externally during the turn drain
    // (e.g. sibling manual switch A -> C, which writes no failover cooldown stamp).
    if (
      drain.fromProfileId &&
      ctx.activeProfile?.id &&
      ctx.activeProfile.id !== drain.fromProfileId
    ) {
      if (this.lastFrame) this.renderFrame(this.lastFrame);
      return;
    }
    const isHardZeroEmergency = Boolean(!drain.isTestCut && exec.isUsageLimitRecovery);
    if (!drain.isTestCut) {
      const preRail = this.getFailoverRailSafe('codex');
      if (!preRail.enabled) {
        if (this.lastFrame) this.renderFrame(this.lastFrame);
        return;
      }
      const sameLocalOrigin =
        !isHardZeroEmergency ||
        !ctx.activeProfile?.id ||
        this.lastAutoFailoverFromProfileId.codex === ctx.activeProfile.id;
      if (sameLocalOrigin && now - this.lastAutoFailoverAt.codex < FAILOVER_COOLDOWN_MS) {
        if (this.lastFrame) this.renderFrame(this.lastFrame);
        return;
      }
      const recentStamp = readRecentFailoverStamp('codex');
      const sameStampOrigin =
        !isHardZeroEmergency ||
        !ctx.activeProfile?.id ||
        !recentStamp?.fromProfileId ||
        recentStamp.fromProfileId === ctx.activeProfile.id;
      if (recentStamp && sameStampOrigin && now - recentStamp.completedAt < FAILOVER_COOLDOWN_MS) {
        if (this.lastFrame) this.renderFrame(this.lastFrame);
        return;
      }
    }

    this.failoverInFlight.add('codex');
    let lock: FailoverLockPayload | null = null;
    try {
      lock = acquireFailoverLock(
        'codex',
        {
          windowId: this.failoverWindowId,
          fromProfileId: ctx.activeProfile?.id || null
        },
        now
      );
      if (!lock) {
        if (this.lastFrame) this.renderFrame(this.lastFrame);
        return;
      }

      const claimedIds = this.getClaimedProfileIds('codex');
      const rail = this.getFailoverRailSafe('codex');
      if (!drain.isTestCut && !rail.enabled) {
        if (this.lastFrame) this.renderFrame(this.lastFrame);
        return;
      }
      const thresholdPct = this.getFailoverThresholdPct();
      const queue = sanitizeFailoverRailQueue({
        rawQueue: drain.isTestCut ? [drain.targetProfileId, ...rail.queue] : rail.queue,
        profiles: ctx.profiles,
        activeProfileId: ctx.activeProfile?.id || null
      });
      let selectedTarget: ProfileMetadata | null = null;
      for (const candId of queue) {
        const candidate = this.codexVault.listProfiles().find((p) => p.id === candId);
        if (!candidate) continue;
        const elig = isProfileEligibleForFailoverRail({
          provider: 'codex',
          activeProfile: ctx.activeProfile,
          activePlan: ctx.activePlan,
          activeAuthMode: ctx.activeAuthMode,
          candidate,
          claimedProfileIds: claimedIds
        });
        if (!elig.eligible) continue;
        const checkHealth = (prof: ProfileMetadata) =>
          isStandbyHealthyForFailover({
            provider: 'codex',
            candidate: prof,
            thresholdPct,
            triggeredPoolKey: null,
            normalizeCodexMetric: (m, authMode) =>
              codexMetricForDisplay(healExpiredCodexMetric(m), authMode)
          });
        const cachedHealth = checkHealth(candidate);
        const updatedAt = candidate.cachedQuota?.updatedAt || 0;
        const isStaleSnapshot = updatedAt <= 0 || now - updatedAt > 90_000;
        const unconfirmedReset = hasUnconfirmedExpiredReset('codex', candidate.cachedQuota, now, {
          thresholdPct,
          plan: candidate.planOverride || candidate.cachedQuota?.plan || null
        });
        if (cachedHealth === 'depleted' && !isStaleSnapshot && !unconfirmedReset) continue;
        if (!isStaleSnapshot && !unconfirmedReset && cachedHealth === 'healthy') {
          selectedTarget = candidate;
          break;
        }
        // After a >90s turn drain or locally healed expired reset, run a bounded 3.5s pre-flight
        // probe so Autopilot never cuts blindly onto a 0% or revoked account.
        if (typeof this.codexQuotaService.refreshProfileQuota === 'function') {
          let probeTimer: NodeJS.Timeout | null = null;
          const probeTimeout = new Promise<null>((resolve) => {
            probeTimer = setTimeout(() => resolve(null), 3500);
            (probeTimer as any)?.unref?.();
          });
          try {
            await Promise.race([
              this.codexQuotaService
                .refreshProfileQuota(candidate.id, this.codexVault, false)
                .catch(() => null),
              probeTimeout
            ]);
          } finally {
            if (probeTimer) clearTimeout(probeTimer);
          }
          if (this.disposed) return;
        }
        const refreshed =
          this.codexVault.listProfiles().find((p) => p.id === candidate.id) || candidate;
        const postElig = isProfileEligibleForFailoverRail({
          provider: 'codex',
          activeProfile: ctx.activeProfile,
          activePlan: ctx.activePlan,
          activeAuthMode: ctx.activeAuthMode,
          candidate: refreshed,
          claimedProfileIds: this.getClaimedProfileIds('codex')
        });
        if (!postElig.eligible) continue;
        const postUnconfirmedReset = hasUnconfirmedExpiredReset(
          'codex',
          refreshed.cachedQuota,
          Date.now(),
          {
            thresholdPct,
            plan: refreshed.planOverride || refreshed.cachedQuota?.plan || null
          }
        );
        const postHealth = checkHealth(refreshed);
        if (
          (postHealth === 'healthy' && !postUnconfirmedReset) ||
          (postHealth === 'unknown' && cachedHealth === 'healthy' && !unconfirmedReset)
        ) {
          selectedTarget = refreshed;
          break;
        }
      }
      if (!selectedTarget) {
        vscode.window.showWarningMessage(
          drain.isTestCut
            ? 'Charlier · Autopilot test could not switch Codex after turn drain: no eligible healthy standby left on the Relay Rail.'
            : 'Charlier · Autopilot could not switch Codex after turn drain: no eligible healthy successor left on the Relay Rail.'
        );
        if (this.lastFrame) this.renderFrame(this.lastFrame);
        return;
      }

      // Re-verify invariants after any 3.5s pre-flight standby probe so a sibling switch,
      // rail pause, lock expiry, or freshly started turn during the probe is respected.
      if (this.disposed || this.switchesInFlight.has('codex')) {
        return;
      }
      if (!isFailoverLockOwned('codex', lock.token)) {
        if (this.lastFrame) this.renderFrame(this.lastFrame);
        return;
      }
      const postProbeCtx = this.resolveFailoverContext('codex');
      if (
        postProbeCtx.activeProfile?.id === selectedTarget.id ||
        (ctx.activeProfile?.id &&
          postProbeCtx.activeProfile?.id &&
          postProbeCtx.activeProfile.id !== ctx.activeProfile.id)
      ) {
        if (this.lastFrame) this.renderFrame(this.lastFrame);
        return;
      }
      if (!drain.isTestCut && !this.getFailoverRailSafe('codex').enabled) {
        if (this.lastFrame) this.renderFrame(this.lastFrame);
        return;
      }
      const mergedUsageChats = Array.from(
        new Set([...exec.usageLimitChatThreadIds, ...this.pendingCodexUsageLimitChats])
      );
      const mergedUsageGoals = Array.from(
        new Set([...exec.usageLimitGoalThreadIds, ...this.pendingCodexUsageLimitGoals])
      );
      const effectiveUsageLimitRecovery =
        exec.isUsageLimitRecovery || mergedUsageChats.length > 0 || mergedUsageGoals.length > 0;
      if (exec.triggerKind === 'boundary' && !effectiveUsageLimitRecovery) {
        const reconcileFn = (this.codexQuotaService as any).reconcileActiveCodexWorkAsync;
        if (typeof reconcileFn === 'function') {
          await reconcileFn.call(this.codexQuotaService, 350).catch(() => null);
        }
        if (this.disposed || this.switchesInFlight.has('codex')) {
          return;
        }
        if (this.getCodexActiveWorkSummary().totalBlockingCount > 0) {
          // A brand-new Codex turn, subagent, or background script started while the 3.5s standby
          // probe was running; re-queue boundary drain cleanly instead of interrupting fresh work.
          if (lock) {
            releaseFailoverLock('codex', lock.token);
            lock = null;
          }
          this.queueCodexDrain({
            targetProfileId: selectedTarget.id,
            targetProfileName: selectedTarget.name,
            isAutoFailover: true,
            autoFailoverReason: drain.autoFailoverReason,
            isTestCut: drain.isTestCut,
            origin: 'autopilot'
          });
          return;
        }
      }
      this.pendingCodexUsageLimitChats.clear();
      this.pendingCodexUsageLimitGoals.clear();
      this.pendingCodexUsageLimitAt = 0;

      const reason =
        effectiveUsageLimitRecovery && !drain.isTestCut
          ? 'Codex limit hit 0%'
          : drain.autoFailoverReason || 'autopilot relay';

      this.switchesInFlight.add('codex');
      try {
        await this.performSwitch(selectedTarget.id, 'codex', false, {
          isAutoFailover: true,
          isTestCut: drain.isTestCut,
          autoFailoverReason: reason,
          forceImmediate: true,
          codexTriggerKind: exec.triggerKind,
          boundaryDrainedThreadIds: exec.boundaryDrainedThreadIds,
          usageLimitChatThreadIds: mergedUsageChats,
          usageLimitGoalThreadIds: mergedUsageGoals,
          isUsageLimitRecovery: effectiveUsageLimitRecovery
        });
      } finally {
        this.switchesInFlight.delete('codex');
      }

      const completedAt = Date.now();
      if (!drain.isTestCut) {
        this.lastAutoFailoverAt.codex = completedAt;
        this.lastAutoFailoverFromProfileId.codex = ctx.activeProfile?.id || null;
        try {
          recordFailoverStamp('codex', {
            windowId: this.failoverWindowId,
            pid: process.pid,
            fromProfileId: ctx.activeProfile?.id || null,
            toProfileId: selectedTarget.id,
            reason,
            completedAt
          });
        } catch {}
      }
    } finally {
      if (lock) {
        releaseFailoverLock('codex', lock.token);
      }
      this.failoverInFlight.delete('codex');
    }
  }

  private clearPendingAntigravityDrain(repaint = true): void {
    clearDrainLease('antigravity', this.failoverWindowId);
    if (!this.pendingAntigravityDrain) return;
    if (this.pendingAntigravityDrain.pollTimer) {
      clearTimeout(this.pendingAntigravityDrain.pollTimer);
      this.pendingAntigravityDrain.pollTimer = null;
    }
    this.pendingAntigravityDrain = null;
    if (repaint && !this.disposed) {
      if (this.lastFrame) {
        this.renderFrame(this.lastFrame);
      } else {
        this.scheduleUpdate(20, true);
      }
    }
  }

  private writeAntigravityCachedQuotaIfFresher(
    profile: ProfileMetadata,
    metrics: CachedQuotaMetric
  ): boolean {
    const freshDisk =
      typeof (this.vault as any).getProfile === 'function'
        ? this.vault.getProfile(profile.id)
        : null;
    const existingUpdatedAt =
      freshDisk?.cachedQuota?.updatedAt ?? profile.cachedQuota?.updatedAt ?? 0;
    const incomingUpdatedAt = metrics.updatedAt ?? 0;
    if (existingUpdatedAt > 0 && incomingUpdatedAt > 0 && incomingUpdatedAt < existingUpdatedAt) {
      return false;
    }
    this.vault.updateProfileCachedQuota(profile.id, metrics);
    return true;
  }

  private clearPendingAntigravityExternalSync(repaint = true): void {
    if (!this.pendingAntigravityExternalSync) return;
    if (this.pendingAntigravityExternalSync.pollTimer) {
      clearTimeout(this.pendingAntigravityExternalSync.pollTimer);
      this.pendingAntigravityExternalSync.pollTimer = null;
    }
    this.pendingAntigravityExternalSync = null;
    if (repaint && !this.disposed) {
      if (this.lastFrame) {
        this.renderFrame(this.lastFrame);
      } else {
        this.scheduleUpdate(20, true);
      }
    }
  }

  private computeAntigravityBackgroundOnly(inspection: AntigravityCascadeInspection): boolean {
    return (
      inspection.blockingCascades.length > 0 &&
      inspection.blockingCascades.every(
        (c) =>
          !c.isWaitingOnUser &&
          (c.isSubagent || c.isBackgroundTask || !c.isRunning)
      )
    );
  }

  /**
   * Shared local-daemon hydration, reconnect, respawn, and optimistic MCP-ready auto-resume core
   * used by regular switches, Autopilot Relay cuts, and sibling-window external auth syncs.
   * Callers own any disk/keyring writes, failover locks, and user-facing cues/modals; this core
   * stays strictly local-process scoped so multi-window paths never tangle or cross-contaminate.
   */
  private async executeLocalAntigravityHydrationAndResume(params: {
    targetEmail: string;
    daemonHint?: { httpPort: number; pid?: number; csrfToken: string };
    shouldReconnectUi: boolean;
    restoreCascadeId: string | null;
    respawnRestoreCascadeId: string | null;
    shouldAutoResume: boolean;
    resumeCascades: Array<{
      cascadeId: string;
      daemon: { httpPort: number; pid?: number; csrfToken: string };
      reason?: 'usage_limit' | 'cut_now' | 'autopilot' | 'subagent_cut';
    }>;
    resumeReason: 'usage_limit' | 'cut_now' | 'autopilot' | 'subagent_cut';
    preSwitchMcpCount: number;
    isSeqCurrent: () => boolean;
    isStillValid: () => boolean;
    onDaemonSynced: () => void;
    onBeforeMismatchRespawn?: () => void;
    onMismatchRespawnDone?: (
      status: 'respawned' | 'not-running' | 'failed' | 'budget-exhausted'
    ) => void;
    concurrentTask?: Promise<unknown>;
  }): Promise<'hydrated' | 'respawned' | 'not-running' | 'failed' | 'budget-exhausted'> {
    let autoResumeStarted = false;
    let autoResumeGen = 0;
    let mismatchRespawnTriggered = false;

    // Optimistic instant auto-resume: `HasAuthToken` completes `syncWithStoredToken()`
    // synchronously inside `agy` before returning 200 OK. Start `waitForMcpServersReady`
    // immediately (80ms polling) without blocking on outbound cloud `GetUserStatus` (~1-2.5s)
    // so the cascade resumes right as the UI finishes repainting. `verifyHydrationInBackground`
    // remains active as the mismatch-respawn safety net (cancelling stale gen and re-invoking
    // resume against the fresh local daemon if respawn occurs).
    const triggerPostReadyAutoResume = (useFreshDaemon: boolean) => {
      if (!params.shouldAutoResume || params.resumeCascades.length === 0 || autoResumeStarted) {
        return;
      }
      autoResumeStarted = true;
      const myGen = ++autoResumeGen;
      void (async () => {
        if (this.disposed || !params.isStillValid()) return;
        const freshLocalDaemon =
          useFreshDaemon &&
          typeof (this.quotaService as any).resolveLocalWindowDaemonAsync === 'function'
            ? await (this.quotaService as any).resolveLocalWindowDaemonAsync().catch(() => null)
            : null;
        if (this.disposed || myGen !== autoResumeGen || !params.isStillValid()) {
          return;
        }
        const targetDaemons = useFreshDaemon
          ? freshLocalDaemon
            ? [freshLocalDaemon]
            : undefined
          : params.resumeCascades.map((c) => c.daemon);
        await this.quotaService.waitForMcpServersReady?.(
          targetDaemons,
          8000,
          params.preSwitchMcpCount
        );
        if (this.disposed || myGen !== autoResumeGen || !params.isStillValid()) {
          return;
        }
        for (const entry of params.resumeCascades) {
          if (myGen !== autoResumeGen || this.disposed || !params.isStillValid()) return;
          await this.quotaService
            .resumeAntigravityCascade?.(
              entry.cascadeId,
              entry.reason || params.resumeReason,
              useFreshDaemon ? freshLocalDaemon || undefined : entry.daemon,
              useFreshDaemon ? { skipIfAlreadyRunning: true } : undefined
            )
            .catch(() => {});
        }
      })().catch(() => {});
    };

    const onRespawnReady = () => {
      params.onDaemonSynced();
      if (params.shouldAutoResume) {
        triggerPostReadyAutoResume(true);
      }
    };

    const onDaemonMismatch = () => {
      if (this.disposed || !params.isStillValid()) return;
      mismatchRespawnTriggered = true;
      autoResumeGen++;
      autoResumeStarted = false;
      params.onBeforeMismatchRespawn?.();
      if (typeof this.quotaService.respawnActiveDaemon !== 'function') return;
      this.quotaService
        .respawnActiveDaemon(onRespawnReady, params.respawnRestoreCascadeId, params.daemonHint)
        .then((fallbackStatus) => {
          if (this.disposed || !params.isStillValid()) return;
          params.onMismatchRespawnDone?.(fallbackStatus);
        })
        .catch(() => {});
    };

    const hydrateFn = (this.quotaService as any).hydrateActiveDaemonInPlace;
    const hasLocalDaemonResolver =
      typeof (this.quotaService as any).resolveLocalWindowDaemonAsync === 'function';
    const hydratePromise: Promise<'hydrated' | 'not-running' | 'needs-respawn'> =
      typeof hydrateFn === 'function'
        ? hydrateFn
            .call(this.quotaService, params.targetEmail, params.onDaemonSynced, {
              localOnly: hasLocalDaemonResolver ? true : undefined,
              ...(params.daemonHint ? { daemonHint: params.daemonHint } : {}),
              reconnect: params.shouldReconnectUi,
              restoreCascadeId: params.restoreCascadeId,
              onMismatch: onDaemonMismatch
            })
            .catch(() => 'needs-respawn')
        : Promise.resolve('needs-respawn');

    let hydrateStatus: 'hydrated' | 'not-running' | 'needs-respawn';
    if (params.concurrentTask) {
      const [, status] = await Promise.all([params.concurrentTask, hydratePromise]);
      hydrateStatus = status;
    } else {
      hydrateStatus = await hydratePromise;
    }

    if (hydrateStatus === 'hydrated') {
      if (
        params.shouldAutoResume &&
        !mismatchRespawnTriggered &&
        !this.disposed &&
        params.isSeqCurrent()
      ) {
        triggerPostReadyAutoResume(false);
      }
      return 'hydrated';
    }
    if (hydrateStatus === 'not-running') {
      return 'not-running';
    }
    if (
      !this.disposed &&
      params.isSeqCurrent() &&
      typeof this.quotaService.respawnActiveDaemon === 'function'
    ) {
      return this.quotaService
        .respawnActiveDaemon(onRespawnReady, params.respawnRestoreCascadeId, params.daemonHint)
        .catch(() => 'failed');
    }
    return 'failed';
  }

  public getPendingAntigravityExternalSync(): {
    targetEmail: string;
    targetProfileName: string;
    activeCount: number;
    hasWaitingPrompt: boolean;
    hasDaemonTasks: boolean;
    hasBackgroundOnly: boolean;
  } | null {
    if (!this.pendingAntigravityExternalSync) return null;
    return {
      targetEmail: this.pendingAntigravityExternalSync.targetEmail,
      targetProfileName: this.pendingAntigravityExternalSync.targetProfileName,
      activeCount: this.pendingAntigravityExternalSync.activeCount,
      hasWaitingPrompt: this.pendingAntigravityExternalSync.hasWaitingPrompt,
      hasDaemonTasks: this.pendingAntigravityExternalSync.hasDaemonTasks,
      hasBackgroundOnly: this.pendingAntigravityExternalSync.hasBackgroundOnly
    };
  }

  private async inspectOwnAntigravityCascades(): Promise<AntigravityCascadeInspection | null> {
    const localFn = (this.quotaService as any).inspectLocalAntigravityCascades;
    if (typeof localFn === 'function') {
      return localFn.call(this.quotaService).catch(() => null);
    }
    if (typeof this.quotaService.inspectAllActiveAntigravityCascades === 'function') {
      return this.quotaService.inspectAllActiveAntigravityCascades().catch(() => null);
    }
    return null;
  }

  /**
   * Inspects ALL live `agy --hub` daemons before mutating the global OS Keyring / `~/.gemini/oauth_creds.json`
   * on `agy >= 1.5.26`. Because every Antigravity webview (`main.js` `focus`/`visibilitychange`) and
   * background token refresh calls `syncWithStoredToken` against that single shared store, holding
   * shared credential writes while any sibling window has an active turn, subagent, handoff gap,
   * waiting prompt, or finite script prevents sibling windows from being canceled on focus/refresh.
   */
  private async inspectAntigravityCascadesForSharedKeyringWrite(): Promise<AntigravityCascadeInspection | null> {
    if (typeof this.quotaService.inspectAllActiveAntigravityCascades === 'function') {
      return this.quotaService.inspectAllActiveAntigravityCascades().catch(() => null);
    }
    return this.inspectOwnAntigravityCascades();
  }

  private resolveAntigravityCrossWindowCounts(inspection: AntigravityCascadeInspection): {
    siblingWindowCount: number;
    hasLocalWork: boolean;
  } {
    const siblingWindowCount =
      typeof inspection.siblingWindowCount === 'number'
        ? Math.max(0, inspection.siblingWindowCount)
        : 0;
    const hasLocalWork =
      typeof inspection.localBlockingCount === 'number'
        ? inspection.localBlockingCount > 0
        : siblingWindowCount === 0
          ? inspection.blockingCascades.length > 0
          : inspection.blockingCascades.some((c) => !c.isSiblingDaemon);
    return { siblingWindowCount, hasLocalWork };
  }

  private countFiniteBackgroundTasks(
    inspection: AntigravityCascadeInspection | null | undefined,
    localOnly = false
  ): number {
    if (!inspection || !Array.isArray(inspection.blockingCascades)) return 0;
    const subagentParentIds = new Set<string>(
      (inspection.subagentParentCandidates || []).map((p) => p.cascadeId)
    );
    for (const c of inspection.blockingCascades) {
      if (c.isSubagent && c.parentRootCascadeId) {
        subagentParentIds.add(c.parentRootCascadeId);
      }
    }
    let count = 0;
    for (const c of inspection.blockingCascades) {
      if (localOnly && c.isSiblingDaemon) continue;
      if (c.isFiniteBackgroundTask === true) {
        count++;
      } else if (
        c.isFiniteBackgroundTask !== false &&
        c.isBackgroundTask &&
        !c.isSubagent &&
        !subagentParentIds.has(c.cascadeId)
      ) {
        count++;
      }
    }
    return count;
  }

  private notifyStoppedFiniteBackgroundTasks(
    targetProfileName: string,
    stoppedCount: number,
    options?: { acrossWindows?: boolean; alsoResumingChat?: boolean }
  ): void {
    if (stoppedCount <= 0) return;
    const taskNoun =
      stoppedCount > 1
        ? `${stoppedCount} running background tasks were`
        : 'A running background task was';
    const scopeSuffix = options?.acrossWindows ? ' across windows' : '';
    vscode.window.setStatusBarMessage(
      options?.alsoResumingChat
        ? `$(sync) Antigravity switched to "${targetProfileName}" · Chat resuming; background task paused for safety`
        : `$(sync) Antigravity switched to "${targetProfileName}" · Background task paused for safety`,
      5500
    );
    if (typeof vscode.window.showInformationMessage === 'function') {
      void Promise.resolve(
        vscode.window.showInformationMessage(
          `Charlier: Antigravity switched to "${targetProfileName}"${scopeSuffix}. ${taskNoun} stopped by agy and left paused for safety.`
        )
      ).catch(() => {});
    }
  }

  private recordAntigravityTrackedCandidates(
    inspection: AntigravityCascadeInspection,
    trackedRunning: Map<string, { httpPort: number; pid?: number; csrfToken: string }>,
    trackedSubagentParents: Map<string, { httpPort: number; pid?: number; csrfToken: string }>,
    trackedSubagentIds?: Set<string>,
    localOnly = false
  ): void {
    for (const c of inspection.resumeCandidates) {
      if (localOnly && c.isSiblingDaemon) continue;
      trackedRunning.set(c.cascadeId, c.daemon);
    }
    if (Array.isArray(inspection.subagentParentCandidates)) {
      for (const p of inspection.subagentParentCandidates) {
        if (localOnly && p.isSiblingDaemon) continue;
        trackedSubagentParents.set(p.cascadeId, p.daemon);
      }
    }
    if (trackedSubagentIds) {
      for (const b of inspection.blockingCascades) {
        if (localOnly && b.isSiblingDaemon) continue;
        if (b.isSubagent) {
          trackedSubagentIds.add(b.cascadeId);
          if (b.parentRootCascadeId && !trackedRunning.has(b.parentRootCascadeId)) {
            trackedSubagentParents.set(b.parentRootCascadeId, b.daemon);
          }
        }
      }
    }
  }

  private resolveAntigravityOutgoingPlan(
    fromEmail: string | null | undefined,
    profiles: readonly ProfileMetadata[]
  ): string | null {
    const matchedFrom = fromEmail
      ? profiles.find((p) => quotaMatchesIdentity(p.email, fromEmail)) || null
      : null;
    if (matchedFrom?.planOverride || matchedFrom?.cachedQuota?.plan) {
      return matchedFrom.planOverride || matchedFrom.cachedQuota?.plan || null;
    }
    const cachedSummary = this.quotaService.getCachedSummary?.();
    if (
      cachedSummary &&
      cachedSummary.groups.length > 0 &&
      (!fromEmail || quotaMatchesIdentity(cachedSummary.email, fromEmail))
    ) {
      return cachedSummary.planTier || null;
    }
    return null;
  }

  private getRecentAntigravityAuthWriteMs(nowTs = Date.now()): number {
    let newest = 0;
    for (const filePath of [getActiveOAuthCredsPath(), getActiveGoogleAccountsPath()]) {
      try {
        const mtime = fs.statSync(filePath).mtimeMs;
        if (Number.isFinite(mtime) && mtime > newest) {
          newest = mtime;
        }
      } catch {}
    }
    return newest > 0 && nowTs - newest <= 15_000 ? newest : 0;
  }

  private computeCoordinatedSiblingStaggerMs(
    signalCreatedAt: number,
    localDaemonPort: number
  ): number {
    if (process.env.CHARLIER_DISABLE_SIBLING_STAGGER === '1') {
      return 0;
    }
    const elapsed = Math.max(0, Date.now() - signalCreatedAt);
    // Deterministic 450..850ms stagger from the origin switch timestamp: de-correlates
    // sibling hubs' post-boot `antigravity_state.pbtxt` and `loadCodeAssist` writes
    // while still finishing ~3.5-4s before Google's ~5s `antigravity.authSync` broadcast.
    const seed = Math.abs(process.pid * 73 + (localDaemonPort || 0));
    const targetOffsetMs = 450 + (seed % 401);
    return Math.max(0, targetOffsetMs - elapsed);
  }

  public handleExternalAntigravityAuthSwitched(): Promise<'synced' | 'deferred' | false> {
    // Do NOT clear `pendingAntigravityDrain` or `lastObservedFailoverPools.antigravity` here:
    // routine same-account 1h OAuth refreshes also trigger the credential watcher and must be
    // treated as a strict no-op inside `syncExternalAntigravityAuthChange`.
    return this.syncExternalAntigravityAuthChange().catch(() => false);
  }

  public async syncExternalAntigravityAuthChange(): Promise<'synced' | 'deferred' | false> {
    const wasAuthGate = this.antigravityPanelOnAuthGate;
    const entrySeq = this.externalAgySyncSeq;
    if (this.disposed || this.switchesInFlight.has('antigravity') || this.isAwaitingNewLogin()) {
      return false;
    }

    const live =
      typeof this.vault.getLiveSessionInfoAsync === 'function'
        ? await this.vault
            .getLiveSessionInfoAsync()
            .catch(() => this.vault.getLiveSessionInfo?.() || null)
        : this.vault.getLiveSessionInfo?.() || null;
    if (
      entrySeq !== this.externalAgySyncSeq ||
      this.disposed ||
      this.switchesInFlight.has('antigravity') ||
      this.isAwaitingNewLogin()
    ) {
      return false;
    }

    const nextEmail = live?.email ? live.email.trim().toLowerCase() : null;
    if (!nextEmail) {
      // If a sibling window temporarily cleared `oauth_creds.json` for Add Account while THIS
      // window's local daemon is still authenticated in RAM, preserve `lastHydratedAntigravityEmail`
      // without setting `antigravityPanelOnAuthGate = true` so cancelling login in the sibling
      // window and restoring Account A does not force a destructive reconnect here.
      const resolveFn = (this.quotaService as any).resolveLocalWindowDaemonAsync;
      const peekFn = (this.quotaService as any).peekDaemonIdentityAsync;
      if (typeof resolveFn === 'function' && typeof peekFn === 'function') {
        const localD = await resolveFn.call(this.quotaService).catch(() => null);
        if (
          entrySeq !== this.externalAgySyncSeq ||
          this.disposed ||
          this.switchesInFlight.has('antigravity') ||
          this.isAwaitingNewLogin()
        ) {
          return false;
        }
        if (localD) {
          const snap = await peekFn.call(this.quotaService, localD).catch(() => null);
          if (
            entrySeq !== this.externalAgySyncSeq ||
            this.disposed ||
            this.switchesInFlight.has('antigravity') ||
            this.isAwaitingNewLogin()
          ) {
            return false;
          }
          const aliveEmail = snap?.email ? String(snap.email).trim().toLowerCase() : null;
          if (aliveEmail) {
            this.lastHydratedAntigravityEmail = aliveEmail;
            if (this.pendingAntigravityExternalSync) {
              this.externalAgySyncSeq++;
              this.clearPendingAntigravityExternalSync(true);
            }
            return false;
          }
        }
      }
      this.externalAgySyncSeq++;
      delete this.lastObservedFailoverPools.antigravity;
      this.lastBurnedAntigravityPool = null;
      if (this.pendingAntigravityDrain) {
        this.clearPendingAntigravityDrain(false);
      }
      this.clearPendingAntigravityExternalSync(true);
      this.lastHydratedAntigravityEmail = null;
      this.antigravityPanelOnAuthGate = true;
      return false;
    }

    if (
      this.flushingAntigravityExternalSyncEmail &&
      quotaMatchesIdentity(this.flushingAntigravityExternalSyncEmail, nextEmail)
    ) {
      // Already flushing this exact external target email; ignore duplicate watcher burst so
      // `flushPendingAntigravityExternalSync`'s hydrate + chat restore is not cancelled.
      return false;
    }

    const prevEmail =
      this.pendingAntigravityExternalSync?.fromEmail ??
      this.lastHydratedAntigravityEmail ??
      this.lastFrame?.agy.live.email?.trim().toLowerCase() ??
      null;
    if (prevEmail && quotaMatchesIdentity(prevEmail, nextEmail) && !wasAuthGate) {
      // Routine same-account OAuth token refresh or A -> B -> A revert: never reconnect or interrupt
      // UNLESS a pending external sync was active and `agy`'s own focus probe already flipped
      // `localDaemon` onto B before the revert (in which case we must re-hydrate back onto A).
      let daemonDriftedDuringPendingSync = false;
      const pendingBeforeRevert = this.pendingAntigravityExternalSync;
      if (
        pendingBeforeRevert &&
        typeof (this.quotaService as any).peekDaemonIdentityAsync === 'function'
      ) {
        const snap = await (this.quotaService as any)
          .peekDaemonIdentityAsync(pendingBeforeRevert.localDaemon)
          .catch(() => null);
        if (
          entrySeq !== this.externalAgySyncSeq ||
          this.pendingAntigravityExternalSync !== pendingBeforeRevert ||
          this.disposed ||
          this.switchesInFlight.has('antigravity') ||
          this.isAwaitingNewLogin()
        ) {
          return false;
        }
        const curDaemonEmail = snap?.email ? String(snap.email).trim().toLowerCase() : null;
        if (curDaemonEmail && !quotaMatchesIdentity(curDaemonEmail, nextEmail)) {
          daemonDriftedDuringPendingSync = true;
        }
      }
      if (!daemonDriftedDuringPendingSync) {
        if (this.pendingAntigravityExternalSync) {
          this.externalAgySyncSeq++;
          this.clearPendingAntigravityExternalSync(true);
        }
        return false;
      }
    }

    const seq = ++this.externalAgySyncSeq;

    const resolveLocalFn = (this.quotaService as any).resolveLocalWindowDaemonAsync;
    if (typeof resolveLocalFn !== 'function') {
      delete this.lastObservedFailoverPools.antigravity;
      this.lastBurnedAntigravityPool = null;
      if (this.pendingAntigravityDrain) {
        this.clearPendingAntigravityDrain(false);
      }
      this.antigravityPanelOnAuthGate = false;
      return false;
    }
    const localDaemon = await resolveLocalFn.call(this.quotaService).catch(() => null);
    if (seq !== this.externalAgySyncSeq || this.disposed || this.switchesInFlight.has('antigravity')) {
      return false;
    }
    if (!localDaemon) {
      delete this.lastObservedFailoverPools.antigravity;
      this.lastBurnedAntigravityPool = null;
      if (this.pendingAntigravityDrain) {
        this.clearPendingAntigravityDrain(false);
      }
      this.lastHydratedAntigravityEmail = nextEmail;
      this.antigravityPanelOnAuthGate = false;
      this.clearPendingAntigravityExternalSync(true);
      return false;
    }

    let effectiveFromEmail = prevEmail;
    if (!effectiveFromEmail && typeof (this.quotaService as any).peekDaemonIdentityAsync === 'function') {
      const snap = await (this.quotaService as any)
        .peekDaemonIdentityAsync(localDaemon)
        .catch(() => null);
      if (seq !== this.externalAgySyncSeq || this.disposed || this.switchesInFlight.has('antigravity')) {
        return false;
      }
      const daemonEmail = snap?.email ? String(snap.email).trim().toLowerCase() : null;
      if (!wasAuthGate && (!daemonEmail || quotaMatchesIdentity(daemonEmail, nextEmail))) {
        // Either the local daemon is already on `nextEmail` or it is still cold-booting after a
        // reload (`daemonEmail === null`): adopt `nextEmail` as baseline instead of reconnecting.
        this.lastHydratedAntigravityEmail = nextEmail;
        return false;
      }
      effectiveFromEmail = daemonEmail;
    }

    // Confirmed external identity change (or auth-gate recovery): now safe to drop stale local
    // drain / Autopilot baseline from the previous account without breaking 1h OAuth refreshes.
    delete this.lastObservedFailoverPools.antigravity;
    this.lastBurnedAntigravityPool = null;
    if (this.pendingAntigravityDrain) {
      this.clearPendingAntigravityDrain(false);
    }

    const profiles = this.vault.listProfiles?.() || [];
    const matchedTarget =
      profiles.find((p) => quotaMatchesIdentity(p.email, nextEmail)) || null;
    const outgoingPlan = this.resolveAntigravityOutgoingPlan(effectiveFromEmail, profiles);
    const targetName = matchedTarget?.name || live?.email || 'new Antigravity account';
    const targetPlan = matchedTarget?.planOverride || matchedTarget?.cachedQuota?.plan || null;
    const targetAuthStatus = matchedTarget?.authStatus || live?.authStatus || null;
    const config = vscode.workspace.getConfiguration('charlier');
    const useSurgical = config.get<boolean>('antigravitySurgicalReload', true);
    if (!useSurgical) {
      this.lastHydratedAntigravityEmail = nextEmail;
      this.antigravityPanelOnAuthGate = isAntigravityAuthGateStatus(targetAuthStatus);
      return false;
    }

    const inspectLocalFn = (this.quotaService as any).inspectLocalAntigravityCascades;
    const [agyVer, localInspection] = await Promise.all([
      typeof this.quotaService.detectAgyVersionAsync === 'function'
        ? this.quotaService
            .detectAgyVersionAsync()
            .catch(() => ({ version: null, forcesSessionEpochReload: true }))
        : Promise.resolve({ version: null, forcesSessionEpochReload: true }),
      typeof inspectLocalFn === 'function'
        ? inspectLocalFn.call(this.quotaService, localDaemon).catch(() => null)
        : Promise.resolve(null)
    ]);
    if (seq !== this.externalAgySyncSeq || this.disposed || this.switchesInFlight.has('antigravity')) {
      return false;
    }

    const confirmedSafeLegacyAgy = Boolean(agyVer.version && !agyVer.forcesSessionEpochReload);
    const targetOnAuthGate = isAntigravityAuthGateStatus(targetAuthStatus);
    const prevExternalSync = this.pendingAntigravityExternalSync;

    let cutSignal =
      !confirmedSafeLegacyAgy && !wasAuthGate && !targetOnAuthGate
        ? readForeignAntigravityCutSignal(
            this.failoverWindowId,
            nextEmail,
            this.lastConsumedAgyCutSignalId
          )
        : null;
    if (cutSignal && !cutSignal.committed && Date.now() - cutSignal.createdAt <= 5000) {
      // Origin window wrote the prepared signal and just swapped oauth_creds/keyring; wait
      // briefly for the atomic `committed: true` update (~1ms away) so sibling windows execute
      // the coordinated cut in one clean shot without a transient `Syncing -> B` flicker.
      await new Promise((resolve) => setTimeout(resolve, 90));
      if (seq !== this.externalAgySyncSeq || this.disposed || this.switchesInFlight.has('antigravity')) {
        return false;
      }
      cutSignal = readForeignAntigravityCutSignal(
        this.failoverWindowId,
        nextEmail,
        this.lastConsumedAgyCutSignalId
      );
    }
    const activeCoordinatedCut = cutSignal && cutSignal.committed ? cutSignal : null;

    if (activeCoordinatedCut) {
      const preSnap =
        typeof (this.quotaService as any).peekDaemonIdentityAsync === 'function'
          ? await (this.quotaService as any)
              .peekDaemonIdentityAsync(localDaemon)
              .catch(() => null)
          : null;
      if (seq !== this.externalAgySyncSeq || this.disposed || this.switchesInFlight.has('antigravity')) {
        return false;
      }
      const preDaemonEmail = preSnap?.email ? String(preSnap.email).trim().toLowerCase() : null;
      const stoppedFiniteBgTaskCount = Math.max(
        this.countFiniteBackgroundTasks(localInspection, false),
        prevExternalSync?.finiteBgTaskCount || 0
      );

      if (preDaemonEmail && quotaMatchesIdentity(preDaemonEmail, nextEmail)) {
        // Consume the cut signal only after pre-flush awaits pass the `seq` guard so an aborted
        // concurrent call never burns the signal ID for the superseding call.
        this.lastConsumedAgyCutSignalId = activeCoordinatedCut.id;
        // Rare race where `agy`'s own focus/authSync probe flipped `localDaemon` before the
        // 45ms watcher fired: rescue via hijack recovery without double-reloading.
        const nowTs = Date.now();
        const rescuedTargets = new Map<
          string,
          { daemon: { httpPort: number; pid?: number; csrfToken: string }; reason: 'cut_now' | 'subagent_cut' }
        >();
        if (prevExternalSync) {
          for (const [cid, d] of prevExternalSync.trackedRunningCascades.entries()) {
            rescuedTargets.set(cid, { daemon: d, reason: 'cut_now' });
          }
          for (const [pid, d] of prevExternalSync.trackedSubagentParents.entries()) {
            if (!rescuedTargets.has(pid)) {
              rescuedTargets.set(pid, { daemon: d, reason: 'subagent_cut' });
            }
          }
        }
        if (localInspection) {
          for (const c of localInspection.resumeCandidates) {
            rescuedTargets.set(c.cascadeId, { daemon: localDaemon, reason: 'cut_now' });
          }
          if (Array.isArray(localInspection.subagentParentCandidates)) {
            for (const p of localInspection.subagentParentCandidates) {
              if (!rescuedTargets.has(p.cascadeId)) {
                rescuedTargets.set(p.cascadeId, { daemon: localDaemon, reason: 'subagent_cut' });
              }
            }
          }
          if (Array.isArray(localInspection.userCanceledEntries)) {
            for (const c of localInspection.userCanceledEntries) {
              if (
                !(
                  c.lastModifiedMs > 0 &&
                  c.lastModifiedMs >= activeCoordinatedCut.createdAt - 1000 &&
                  nowTs - c.lastModifiedMs <= 15_000
                )
              ) {
                continue;
              }
              if (c.isSubagent && c.parentRootCascadeId) {
                if (!rescuedTargets.has(c.parentRootCascadeId)) {
                  rescuedTargets.set(c.parentRootCascadeId, { daemon: localDaemon, reason: 'subagent_cut' });
                }
              } else if (!c.isSubagent && !c.isWaitingOnUser) {
                rescuedTargets.set(c.cascadeId, { daemon: localDaemon, reason: 'cut_now' });
              }
            }
          }
        }
        const hijackList = Array.from(rescuedTargets.entries()).map(([cascadeId, info]) => ({
          cascadeId,
          daemon: info.daemon,
          reason: info.reason
        }));
        await this.recoverExternallyHijackedAntigravityWindow({
          targetEmail: nextEmail,
          targetProfileName: targetName,
          fromEmail: effectiveFromEmail,
          outgoingPlan,
          targetPlan,
          targetAuthStatus,
          localDaemon,
          resumeTargets: hijackList,
          skipOpenIfIdle: hijackList.length === 0,
          stoppedFiniteBgTaskCount
        });
        return 'synced';
      }

      // Coordinated immediate cut across all Antigravity windows: hydrate THIS window's own
      // local daemon + reconnect + auto-resume running chats/subagents in parallel with the
      // initiating window so Google's `antigravity.authSync` (~5s later) sees an already-synced
      // hub (zero-op) instead of blindsiding this window. Finite background scripts and waiting
      // `/grill-me`/`/plan` prompts are kept cleanly paused for safety.
      const defaultCutReason: 'usage_limit' | 'cut_now' =
        activeCoordinatedCut.triggerKind === 'usage_limit' ? 'usage_limit' : 'cut_now';
      const resumeMap = new Map<
        string,
        {
          daemon: { httpPort: number; pid?: number; csrfToken: string };
          reason: 'usage_limit' | 'cut_now' | 'subagent_cut';
        }
      >();
      if (localInspection) {
        for (const c of localInspection.resumeCandidates) {
          resumeMap.set(c.cascadeId, { daemon: localDaemon, reason: defaultCutReason });
        }
        if (Array.isArray(localInspection.subagentParentCandidates)) {
          for (const p of localInspection.subagentParentCandidates) {
            if (!resumeMap.has(p.cascadeId)) {
              resumeMap.set(p.cascadeId, { daemon: localDaemon, reason: 'subagent_cut' });
            }
          }
        }
        for (const e of localInspection.errorTerminatedRoots) {
          const tracked =
            prevExternalSync?.trackedRunningCascades.has(e.cascadeId) ||
            prevExternalSync?.trackedSubagentParents.has(e.cascadeId);
          if (
            tracked ||
            (e.lastModifiedMs > 0 && e.lastModifiedMs >= activeCoordinatedCut.createdAt - 10_000)
          ) {
            resumeMap.set(e.cascadeId, { daemon: localDaemon, reason: 'usage_limit' });
          }
        }
      }
      const coordinatedResumeTargets = Array.from(resumeMap.entries()).map(([cascadeId, info]) => ({
        cascadeId,
        daemon: info.daemon,
        reason: info.reason
      }));

      this.lastConsumedAgyCutSignalId = activeCoordinatedCut.id;
      const flushToken = ++this.flushingAntigravityExternalSyncToken;
      this.flushingAntigravityExternalSyncEmail = nextEmail;
      this.clearPendingAntigravityExternalSync(false);
      this.lastHydratedAntigravityEmail = nextEmail;
      this.antigravityPanelOnAuthGate = false;
      try {
        const agySwitchMode = config.get<AntigravitySwitchMode>('antigravitySwitchMode', 'smart');
        const agyMidTurnMode = config.get<AntigravityMidTurnBehavior>(
          'antigravityMidTurnBehavior',
          'smart'
        );
        const shouldReconnectUi = resolveAntigravityReconnectNeeded(
          agySwitchMode,
          outgoingPlan,
          targetPlan,
          targetAuthStatus,
          null,
          false,
          agyVer.version === null || agyVer.forcesSessionEpochReload
        );
        const shouldAutoResume = Boolean(
          coordinatedResumeTargets.length > 0 &&
            resolveAntigravityMidTurnAutoContinue(agyMidTurnMode, outgoingPlan, targetPlan)
        );
        const restoreCascadeId = coordinatedResumeTargets[0]?.cascadeId || null;

        const [preSwitchMcpCount, capturedWorkspaceCascadeId] = await Promise.all([
          coordinatedResumeTargets.length > 0 &&
          typeof this.quotaService.getMcpServerCountSnapshot === 'function'
            ? this.quotaService.getMcpServerCountSnapshot([localDaemon]).catch(() => 0)
            : Promise.resolve(0),
          typeof this.quotaService.getMostRecentWorkspaceCascadeId === 'function'
            ? this.quotaService.getMostRecentWorkspaceCascadeId(localDaemon).catch(() => null)
            : Promise.resolve(null)
        ]);
        if (seq !== this.externalAgySyncSeq || this.disposed || this.switchesInFlight.has('antigravity')) {
          return false;
        }
        if (shouldReconnectUi) {
          const staggerMs = this.computeCoordinatedSiblingStaggerMs(
            activeCoordinatedCut.createdAt,
            localDaemon.httpPort
          );
          if (staggerMs > 0) {
            await new Promise((resolve) => {
              const t = setTimeout(resolve, staggerMs);
              (t as any)?.unref?.();
            });
            if (seq !== this.externalAgySyncSeq || this.disposed || this.switchesInFlight.has('antigravity')) {
              return false;
            }
          }
        }
        const hydrateFn = (this.quotaService as any).hydrateActiveDaemonInPlace;
        let hydrateStatus: 'hydrated' | 'respawned' | 'not-running' | 'budget-exhausted' | 'failed' = 'not-running';
        if (typeof hydrateFn === 'function') {
          hydrateStatus = await this.executeLocalAntigravityHydrationAndResume({
            targetEmail: live!.email!,
            daemonHint: localDaemon,
            shouldReconnectUi,
            restoreCascadeId,
            respawnRestoreCascadeId: restoreCascadeId || capturedWorkspaceCascadeId || null,
            shouldAutoResume,
            resumeCascades: coordinatedResumeTargets,
            resumeReason: defaultCutReason,
            preSwitchMcpCount,
            isSeqCurrent: () =>
              seq === this.externalAgySyncSeq &&
              !this.disposed &&
              !this.switchesInFlight.has('antigravity'),
            isStillValid: () =>
              seq === this.externalAgySyncSeq &&
              !this.disposed &&
              !this.switchesInFlight.has('antigravity'),
            onDaemonSynced: () => {
              if (!this.disposed) {
                this.scheduleUpdate(60, false);
              }
            }
          });
        }
        if (seq !== this.externalAgySyncSeq || this.disposed) {
          return false;
        }
        const didSwitchLocalDaemon =
          hydrateStatus === 'hydrated' || hydrateStatus === 'respawned';
        if (didSwitchLocalDaemon && stoppedFiniteBgTaskCount > 0) {
          this.notifyStoppedFiniteBackgroundTasks(targetName, stoppedFiniteBgTaskCount, {
            acrossWindows: true,
            alsoResumingChat: shouldAutoResume
          });
        } else if (didSwitchLocalDaemon && shouldAutoResume) {
          vscode.window.setStatusBarMessage(
            `$(sync) Antigravity synced to "${targetName}" · Resuming chat after MCP ready`,
            4500
          );
        } else if (
          didSwitchLocalDaemon &&
          localInspection &&
          localInspection.blockingCascades.some((c: any) => c.isWaitingOnUser)
        ) {
          vscode.window.setStatusBarMessage(
            `$(sync) Antigravity synced to "${targetName}" · Open prompt left paused`,
            4000
          );
        }
        this.scheduleUpdate(40, false);
        return 'synced';
      } finally {
        if (flushToken === this.flushingAntigravityExternalSyncToken) {
          this.flushingAntigravityExternalSyncEmail = null;
        }
      }
    }

    if (
      !confirmedSafeLegacyAgy &&
      localInspection &&
      localInspection.blockingCascades.length > 0
    ) {
      // Busy sibling Window B on `agy >= 1.5.26` (no coordinated cut signal): defer local
      // HasAuthToken + reconnect until THIS window's turn/subagent/prompt settles (or cut +
      // auto-resume on 0%, Cut Now, or external `agy` focus/authSync hijack).
      const existing = this.pendingAntigravityExternalSync;
      const tracked =
        existing?.trackedRunningCascades ||
        new Map<string, { httpPort: number; pid?: number; csrfToken: string }>();
      const trackedParents =
        existing?.trackedSubagentParents ||
        new Map<string, { httpPort: number; pid?: number; csrfToken: string }>();
      const trackedSubs = existing?.trackedSubagentIds || new Set<string>();
      this.recordAntigravityTrackedCandidates(localInspection, tracked, trackedParents, trackedSubs, false);
      const activeCount = Math.max(1, localInspection.blockingCascades.length);
      const hasWaitingPrompt = localInspection.blockingCascades.some((c: any) => c.isWaitingOnUser);
      const hasDaemonTasks = localInspection.idleDaemonTaskCount > 0;
      const hasBackgroundOnly = this.computeAntigravityBackgroundOnly(localInspection);
      const finiteBgTaskCount = this.countFiniteBackgroundTasks(localInspection, false);
      this.pendingAntigravityExternalSync = {
        targetEmail: nextEmail,
        targetProfileId: matchedTarget?.id || null,
        targetProfileName: targetName,
        fromEmail: existing?.fromEmail ?? effectiveFromEmail,
        targetPlan,
        targetAuthStatus,
        localDaemon,
        queuedAt: existing?.queuedAt ?? Date.now(),
        activeCount,
        hasWaitingPrompt,
        hasDaemonTasks,
        hasBackgroundOnly,
        finiteBgTaskCount,
        trackedRunningCascades: tracked,
        trackedSubagentParents: trackedParents,
        trackedSubagentIds: trackedSubs,
        lastFocusAt: existing?.lastFocusAt ?? 0,
        lastIdentityPeekAt: existing?.lastIdentityPeekAt ?? 0,
        hijackConfirmUntil: existing?.hijackConfirmUntil ?? null,
        pollTimer: existing?.pollTimer ?? null,
        pollInFlight: existing?.pollInFlight ?? false
      };
      if (this.lastFrame) {
        this.renderFrame(this.lastFrame);
      } else {
        this.scheduleUpdate(10, true);
      }
      this.scheduleAntigravityExternalSyncPoll(1200);
      return 'deferred';
    }

    // Idle Window B (or confirmed legacy `agy <= 1.5.25`): check first whether `agy`'s own
    // webview `focus`/`visibilitychange` probe already flipped `localDaemon` onto `nextEmail`
    // before the 150ms watcher debounce fired. If so, skip firing a duplicate `HasAuthToken` +
    // `antigravity.reconnect` (no double iframe reload) and rescue any just-canceled subagent parent.
    if (
      !confirmedSafeLegacyAgy &&
      !wasAuthGate &&
      typeof (this.quotaService as any).peekDaemonIdentityAsync === 'function'
    ) {
      const preSnap = await (this.quotaService as any)
        .peekDaemonIdentityAsync(localDaemon)
        .catch(() => null);
      if (seq !== this.externalAgySyncSeq || this.disposed || this.switchesInFlight.has('antigravity')) {
        return false;
      }
      const preDaemonEmail = preSnap?.email ? String(preSnap.email).trim().toLowerCase() : null;
      if (preDaemonEmail && quotaMatchesIdentity(preDaemonEmail, nextEmail)) {
        const nowTs = Date.now();
        const rescuedTargets = new Map<
          string,
          { daemon: { httpPort: number; pid?: number; csrfToken: string }; reason: 'cut_now' | 'subagent_cut' }
        >();
        if (prevExternalSync) {
          for (const [cid, d] of prevExternalSync.trackedRunningCascades.entries()) {
            rescuedTargets.set(cid, { daemon: d, reason: 'cut_now' });
          }
          for (const [pid, d] of prevExternalSync.trackedSubagentParents.entries()) {
            if (!rescuedTargets.has(pid)) {
              rescuedTargets.set(pid, { daemon: d, reason: 'subagent_cut' });
            }
          }
        }
        if (Array.isArray(localInspection?.userCanceledEntries)) {
          const recentAuthWriteMs = this.getRecentAntigravityAuthWriteMs(nowTs);
          for (const c of localInspection!.userCanceledEntries) {
            const withinSwitchWindow =
              c.lastModifiedMs > 0 &&
              (recentAuthWriteMs > 0
                ? c.lastModifiedMs >= recentAuthWriteMs - 1000 && nowTs - c.lastModifiedMs <= 10_000
                : nowTs - c.lastModifiedMs <= 4500);
            if (!withinSwitchWindow) continue;
            if (c.isSubagent && c.parentRootCascadeId) {
              if (!rescuedTargets.has(c.parentRootCascadeId)) {
                rescuedTargets.set(c.parentRootCascadeId, { daemon: localDaemon, reason: 'subagent_cut' });
              }
            } else if (!c.isSubagent && !c.isWaitingOnUser) {
              rescuedTargets.set(c.cascadeId, { daemon: localDaemon, reason: 'cut_now' });
            }
          }
        }
        const hijackList = Array.from(rescuedTargets.entries()).map(([cascadeId, info]) => ({
          cascadeId,
          daemon: info.daemon,
          reason: info.reason
        }));
        await this.recoverExternallyHijackedAntigravityWindow({
          targetEmail: nextEmail,
          targetProfileName: targetName,
          fromEmail: effectiveFromEmail,
          outgoingPlan,
          targetPlan,
          targetAuthStatus,
          localDaemon,
          resumeTargets: hijackList,
          skipOpenIfIdle: hijackList.length === 0,
          stoppedFiniteBgTaskCount: prevExternalSync?.finiteBgTaskCount || 0
        });
        return 'synced';
      }
    }

    // Hydrate local daemon only (no sibling fan-out back to Window A). Trust `antigravity.reconnect`'s
    // own `workspaceState["lastConversationId"]` (`restoreCascadeId: null`) so blank New Chat,
    // non-project chats, and older open chats stay put.
    this.clearPendingAntigravityExternalSync(false);
    this.lastHydratedAntigravityEmail = nextEmail;
    this.antigravityPanelOnAuthGate = targetOnAuthGate;
    const agySwitchMode = config.get<AntigravitySwitchMode>('antigravitySwitchMode', 'smart');
    const shouldReconnectUi = resolveAntigravityReconnectNeeded(
      agySwitchMode,
      outgoingPlan,
      targetPlan,
      targetAuthStatus,
      wasAuthGate ? 'revoked' : null,
      wasAuthGate,
      agyVer.version === null || agyVer.forcesSessionEpochReload
    );

    const hydrateFn = (this.quotaService as any).hydrateActiveDaemonInPlace;
    if (typeof hydrateFn === 'function') {
      const capturedWorkspaceCascadeId =
        !targetOnAuthGate &&
        typeof this.quotaService.getMostRecentWorkspaceCascadeId === 'function'
          ? await this.quotaService.getMostRecentWorkspaceCascadeId(localDaemon).catch(() => null)
          : null;
      if (seq !== this.externalAgySyncSeq || this.disposed || this.switchesInFlight.has('antigravity')) {
        return false;
      }
      const status = await this.executeLocalAntigravityHydrationAndResume({
        targetEmail: live!.email!,
        daemonHint: localDaemon,
        shouldReconnectUi,
        restoreCascadeId: null,
        respawnRestoreCascadeId: !targetOnAuthGate ? capturedWorkspaceCascadeId : null,
        shouldAutoResume: false,
        resumeCascades: [],
        resumeReason: 'cut_now',
        preSwitchMcpCount: 0,
        isSeqCurrent: () =>
          seq === this.externalAgySyncSeq &&
          !this.disposed &&
          !this.switchesInFlight.has('antigravity'),
        isStillValid: () =>
          seq === this.externalAgySyncSeq &&
          !this.disposed &&
          !this.switchesInFlight.has('antigravity'),
        onDaemonSynced: () => {
          if (!this.disposed) {
            this.scheduleUpdate(60, false);
          }
        }
      });
      if (status === 'hydrated' || status === 'respawned') {
        return 'synced';
      }
      return false;
    }
    return 'synced';
  }

  private scheduleAntigravityExternalSyncPoll(delayMs = 1200): void {
    if (this.disposed || !this.pendingAntigravityExternalSync) return;
    if (this.pendingAntigravityExternalSync.pollTimer) {
      clearTimeout(this.pendingAntigravityExternalSync.pollTimer);
    }
    const timer = setTimeout(() => {
      if (this.pendingAntigravityExternalSync) {
        this.pendingAntigravityExternalSync.pollTimer = null;
      }
      void this.pollAntigravityExternalSyncOnce().catch(() => {});
    }, delayMs);
    (timer as any)?.unref?.();
    this.pendingAntigravityExternalSync.pollTimer = timer;
  }

  /**
   * Recovers a busy sibling window after `agy`'s own webview `focus`/`visibilitychange` probe
   * (`oCb -> hasAuthToken`) or background OAuth refresh (`handleTokenRefreshed`) already flipped
   * `localDaemon` onto Account B and ran `CancelAllActive` + `window.location.reload()` to `/`.
   * Avoids firing a duplicate `HasAuthToken`/`antigravity.reconnect`, rescues the open chat via
   * idempotent `antigravity.openConversation`, waits for MCP ready, and auto-resumes interrupted
   * running roots and subagent-waiting parents on Account B.
   */
  private async recoverExternallyHijackedAntigravityWindow(params: {
    targetEmail: string;
    targetProfileName: string;
    fromEmail: string | null;
    outgoingPlan: string | null;
    targetPlan: string | null;
    targetAuthStatus: string | null;
    localDaemon: { httpPort: number; pid?: number; csrfToken: string };
    resumeTargets: Array<{
      cascadeId: string;
      daemon: { httpPort: number; pid?: number; csrfToken: string };
      reason: 'cut_now' | 'subagent_cut';
    }>;
    skipOpenIfIdle?: boolean;
    stoppedFiniteBgTaskCount?: number;
  }): Promise<void> {
    if (this.disposed) return;
    const seq = ++this.externalAgySyncSeq;
    const flushToken = ++this.flushingAntigravityExternalSyncToken;
    this.flushingAntigravityExternalSyncEmail = params.targetEmail;
    this.clearPendingAntigravityExternalSync(false);
    this.lastHydratedAntigravityEmail = params.targetEmail;
    const targetOnAuthGate = isAntigravityAuthGateStatus(params.targetAuthStatus);
    this.antigravityPanelOnAuthGate = targetOnAuthGate;
    this.quotaService.invalidate();
    this.scheduleUpdate(20, true);

    try {
      const config = vscode.workspace.getConfiguration('charlier');
      const agyMidTurnMode = config.get<AntigravityMidTurnBehavior>(
        'antigravityMidTurnBehavior',
        'smart'
      );
      const shouldAutoResume = Boolean(
        params.resumeTargets.length > 0 &&
          !targetOnAuthGate &&
          resolveAntigravityMidTurnAutoContinue(
            agyMidTurnMode,
            params.outgoingPlan,
            params.targetPlan
          )
      );
      const restoreCascadeId = !targetOnAuthGate
        ? params.resumeTargets[0]?.cascadeId ||
          (!params.skipOpenIfIdle &&
          typeof this.quotaService.getMostRecentWorkspaceCascadeId === 'function'
            ? await this.quotaService
                .getMostRecentWorkspaceCascadeId(params.localDaemon)
                .catch(() => null)
            : null)
        : null;
      const isRecoveryValid = () =>
        seq === this.externalAgySyncSeq &&
        !this.disposed &&
        !this.switchesInFlight.has('antigravity');

      if (!isRecoveryValid()) return;

      const openTargetConversation = () => {
        if (!restoreCascadeId || !isRecoveryValid()) return;
        if (typeof vscode.commands?.executeCommand === 'function') {
          void Promise.resolve(
            vscode.commands.executeCommand('antigravity.openConversation', restoreCascadeId)
          ).then(undefined, () => {});
        }
      };

      let earlyOpen: NodeJS.Timeout | null = null;
      if (restoreCascadeId) {
        // Rescue Window 1 from `qCb()`'s `/` redirect cleanly: arm an early reopen for fast
        // reloads (cleared if post-MCP opens first so it never double-fires) and assert again
        // after MCP reload / ~3s settle for slower iframe reloads.
        earlyOpen = setTimeout(() => {
          if (earlyOpen) this.hijackOpenTimers.delete(earlyOpen);
          earlyOpen = null;
          openTargetConversation();
        }, 450);
        this.hijackOpenTimers.add(earlyOpen);
        (earlyOpen as any)?.unref?.();
      }

      if (shouldAutoResume) {
        const preMcpCount =
          typeof this.quotaService.getMcpServerCountSnapshot === 'function'
            ? await this.quotaService
                .getMcpServerCountSnapshot([params.localDaemon])
                .catch(() => 0)
            : 0;
        if (!isRecoveryValid()) {
          if (earlyOpen) {
            clearTimeout(earlyOpen);
            this.hijackOpenTimers.delete(earlyOpen);
          }
          return;
        }
        await this.quotaService.waitForMcpServersReady?.(
          [params.localDaemon],
          8000,
          preMcpCount
        );
        if (!isRecoveryValid()) {
          if (earlyOpen) {
            clearTimeout(earlyOpen);
            this.hijackOpenTimers.delete(earlyOpen);
          }
          return;
        }
        if (earlyOpen) {
          clearTimeout(earlyOpen);
          this.hijackOpenTimers.delete(earlyOpen);
          earlyOpen = null;
        }
        openTargetConversation();
        for (const entry of params.resumeTargets) {
          if (!isRecoveryValid()) return;
          await this.quotaService
            .resumeAntigravityCascade?.(
              entry.cascadeId,
              entry.reason,
              params.localDaemon,
              { skipIfAlreadyRunning: true }
            )
            .catch(() => {});
        }
        if (!isRecoveryValid()) return;
        vscode.window.setStatusBarMessage(
          `$(sync) Antigravity synced to "${params.targetProfileName}" · Restored and resumed chat`,
          4500
        );
      } else if (restoreCascadeId) {
        const settleOpen = setTimeout(() => {
          this.hijackOpenTimers.delete(settleOpen);
          openTargetConversation();
        }, 3000);
        this.hijackOpenTimers.add(settleOpen);
        (settleOpen as any)?.unref?.();
      }
      const stoppedBgCount = params.stoppedFiniteBgTaskCount || 0;
      if (stoppedBgCount > 0 && isRecoveryValid()) {
        this.notifyStoppedFiniteBackgroundTasks(params.targetProfileName, stoppedBgCount, {
          acrossWindows: true,
          alsoResumingChat: shouldAutoResume
        });
      }
      this.scheduleUpdate(60, false);
    } finally {
      if (flushToken === this.flushingAntigravityExternalSyncToken) {
        this.flushingAntigravityExternalSyncEmail = null;
      }
    }
  }

  private async pollAntigravityExternalSyncOnce(): Promise<void> {
    if (this.disposed || !this.pendingAntigravityExternalSync) return;
    const pending = this.pendingAntigravityExternalSync;
    if (pending.pollInFlight) return;
    pending.pollInFlight = true;
    try {
      const inspectLocalFn = (this.quotaService as any).inspectLocalAntigravityCascades;
      if (typeof inspectLocalFn !== 'function') {
        await this.flushPendingAntigravityExternalSync('boundary', []);
        return;
      }
      const inspection: AntigravityCascadeInspection | null = await inspectLocalFn
        .call(this.quotaService, pending.localDaemon)
        .catch(() => null);
      if (this.disposed || this.pendingAntigravityExternalSync !== pending) return;
      if (!inspection) {
        this.scheduleAntigravityExternalSyncPoll(1500);
        return;
      }
      if (inspection.daemonsQueried === 0) {
        const refreshedDaemon =
          typeof (this.quotaService as any).resolveLocalWindowDaemonAsync === 'function'
            ? await (this.quotaService as any).resolveLocalWindowDaemonAsync().catch(() => null)
            : null;
        if (this.disposed || this.pendingAntigravityExternalSync !== pending) return;
        if (refreshedDaemon) {
          pending.localDaemon = refreshedDaemon;
          this.scheduleAntigravityExternalSyncPoll(1500);
          return;
        }
        if (
          typeof (this.quotaService as any).hasLiveDaemons === 'function' &&
          (this.quotaService as any).hasLiveDaemons()
        ) {
          this.clearPendingAntigravityExternalSync(true);
          return;
        }
        this.scheduleAntigravityExternalSyncPoll(1500);
        return;
      }

      this.recordAntigravityTrackedCandidates(
        inspection,
        pending.trackedRunningCascades,
        pending.trackedSubagentParents,
        pending.trackedSubagentIds,
        false
      );

      // Safe read-only identity check (`GetUserStatus`, NEVER `HasAuthToken`) whenever active
      // work clears, right after window focus, or every 3s so an external `agy` focus-probe or
      // 1h token-refresh hijack (`CancelAllActive` + reload to `/`) is detected and recovered.
      const nowMs = Date.now();
      const shouldPeekIdentity =
        typeof (this.quotaService as any).peekDaemonIdentityAsync === 'function' &&
        (inspection.blockingCascades.length === 0 ||
          (pending.lastFocusAt > 0 && nowMs - pending.lastFocusAt <= 5000) ||
          nowMs - pending.lastIdentityPeekAt >= 3000 ||
          pending.hijackConfirmUntil !== null);

      let daemonEmail: string | null = null;
      let peekedIdentity = false;
      if (shouldPeekIdentity) {
        pending.lastIdentityPeekAt = nowMs;
        const snap = await (this.quotaService as any)
          .peekDaemonIdentityAsync(pending.localDaemon)
          .catch(() => null);
        if (this.disposed || this.pendingAntigravityExternalSync !== pending) return;
        peekedIdentity = true;
        daemonEmail = snap?.email ? String(snap.email).trim().toLowerCase() : null;
      }

      if (daemonEmail && quotaMatchesIdentity(daemonEmail, pending.targetEmail)) {
        const profiles = this.vault.listProfiles?.() || [];
        const outgoingPlan = this.resolveAntigravityOutgoingPlan(pending.fromEmail, profiles);
        const alreadyRunningIds = new Set(inspection.resumeCandidates.map((c) => c.cascadeId));
        const hijackMap = new Map<
          string,
          { daemon: { httpPort: number; pid?: number; csrfToken: string }; reason: 'cut_now' | 'subagent_cut' }
        >();
        for (const [cid, d] of pending.trackedRunningCascades.entries()) {
          if (!alreadyRunningIds.has(cid)) {
            hijackMap.set(cid, { daemon: d, reason: 'cut_now' });
          }
        }
        for (const [pid, d] of pending.trackedSubagentParents.entries()) {
          if (!alreadyRunningIds.has(pid) && !hijackMap.has(pid)) {
            hijackMap.set(pid, { daemon: d, reason: 'subagent_cut' });
          }
        }
        const resumeTargets = Array.from(hijackMap.entries()).map(([cascadeId, info]) => ({
          cascadeId,
          daemon: info.daemon,
          reason: info.reason
        }));
        await this.recoverExternallyHijackedAntigravityWindow({
          targetEmail: pending.targetEmail,
          targetProfileName: pending.targetProfileName,
          fromEmail: pending.fromEmail,
          outgoingPlan,
          targetPlan: pending.targetPlan,
          targetAuthStatus: pending.targetAuthStatus,
          localDaemon: pending.localDaemon,
          resumeTargets,
          stoppedFiniteBgTaskCount: pending.finiteBgTaskCount
        });
        return;
      }

      // Prune cascades that finished naturally while other tabs/prompts kept `pending` alive,
      // retaining only currently active cascades plus any freshly USER_CANCELED or ERROR entries
      // so a later focus hijack never falsely resumes an already-completed chat.
      if (inspection.blockingCascades.length > 0) {
        const liveRunningIds = new Set(inspection.resumeCandidates.map((c) => c.cascadeId));
        const liveParentIds = new Set<string>(
          (inspection.subagentParentCandidates || []).map((p) => p.cascadeId)
        );
        const liveSubagentIds = new Set<string>();
        for (const b of inspection.blockingCascades) {
          if (b.isSubagent) {
            liveSubagentIds.add(b.cascadeId);
            if (b.parentRootCascadeId) liveParentIds.add(b.parentRootCascadeId);
          }
        }
        const keepTerminatedIds = new Set<string>();
        for (const e of inspection.errorTerminatedRoots) {
          keepTerminatedIds.add(e.cascadeId);
        }
        if (Array.isArray(inspection.userCanceledEntries)) {
          for (const u of inspection.userCanceledEntries) {
            keepTerminatedIds.add(u.cascadeId);
            if (u.parentRootCascadeId) keepTerminatedIds.add(u.parentRootCascadeId);
          }
        }
        for (const cid of Array.from(pending.trackedRunningCascades.keys())) {
          if (!liveRunningIds.has(cid) && !keepTerminatedIds.has(cid)) {
            pending.trackedRunningCascades.delete(cid);
          }
        }
        for (const pid of Array.from(pending.trackedSubagentParents.keys())) {
          if (!liveParentIds.has(pid) && !keepTerminatedIds.has(pid)) {
            pending.trackedSubagentParents.delete(pid);
          }
        }
        for (const sid of Array.from(pending.trackedSubagentIds)) {
          if (!liveSubagentIds.has(sid) && !keepTerminatedIds.has(sid)) {
            pending.trackedSubagentIds.delete(sid);
          }
        }
      }

      const errorStoppedTracked = inspection.errorTerminatedRoots
        .filter(
          (e) =>
            pending.trackedRunningCascades.has(e.cascadeId) ||
            pending.trackedSubagentParents.has(e.cascadeId) ||
            (e.lastModifiedMs > 0 && e.lastModifiedMs >= pending.queuedAt - 2000)
        )
        .map((e) => ({ cascadeId: e.cascadeId, daemon: e.daemon }));
      const onlyWaitingPromptsRemain =
        inspection.blockingCascades.length > 0 &&
        inspection.blockingCascades.every((c) => c.isWaitingOnUser);

      if (inspection.blockingCascades.length === 0) {
        // If `CancelAllActive` just killed a tracked cascade or subagent while `GetUserStatus`
        // (`loadCodeAssist`) is temporarily `null` mid-refresh, wait up to 3s polling every 350ms
        // so we accurately distinguish an `agy` focus-probe hijack (`daemonEmail === targetEmail`)
        // from a genuine manual user Stop (`daemonEmail === fromEmail`).
        const hasRecentTrackedUserCancel =
          Array.isArray(inspection.userCanceledEntries) &&
          inspection.userCanceledEntries.some(
            (e) =>
              (pending.trackedRunningCascades.has(e.cascadeId) ||
                pending.trackedSubagentParents.has(e.cascadeId) ||
                pending.trackedSubagentIds.has(e.cascadeId)) &&
              (!e.lastModifiedMs || e.lastModifiedMs >= pending.queuedAt - 2500)
          );
        if (peekedIdentity && daemonEmail === null && hasRecentTrackedUserCancel) {
          if (pending.hijackConfirmUntil === null) {
            pending.hijackConfirmUntil = nowMs + 3000;
          }
          if (nowMs < pending.hijackConfirmUntil) {
            this.scheduleAntigravityExternalSyncPoll(350);
            return;
          }
        }
        pending.hijackConfirmUntil = null;

        if (errorStoppedTracked.length > 0) {
          await this.flushPendingAntigravityExternalSync('usage_limit', errorStoppedTracked);
          return;
        }
        await this.flushPendingAntigravityExternalSync('boundary', []);
        return;
      }

      pending.hijackConfirmUntil = null;

      if (errorStoppedTracked.length > 0 && onlyWaitingPromptsRemain) {
        await this.flushPendingAntigravityExternalSync('usage_limit', errorStoppedTracked);
        return;
      }

      const nextCount = inspection.blockingCascades.length;
      const nextWaiting = inspection.blockingCascades.some((c) => c.isWaitingOnUser);
      const nextDaemonTasks = inspection.idleDaemonTaskCount > 0;
      const nextBackgroundOnly = this.computeAntigravityBackgroundOnly(inspection);
      pending.finiteBgTaskCount = this.countFiniteBackgroundTasks(inspection, false);
      if (
        pending.activeCount !== nextCount ||
        pending.hasWaitingPrompt !== nextWaiting ||
        pending.hasDaemonTasks !== nextDaemonTasks ||
        pending.hasBackgroundOnly !== nextBackgroundOnly
      ) {
        pending.activeCount = nextCount;
        pending.hasWaitingPrompt = nextWaiting;
        pending.hasDaemonTasks = nextDaemonTasks;
        pending.hasBackgroundOnly = nextBackgroundOnly;
        if (this.lastFrame) {
          this.renderFrame(this.lastFrame);
        }
      }
      this.scheduleAntigravityExternalSyncPoll(1200);
    } finally {
      if (this.pendingAntigravityExternalSync === pending) {
        pending.pollInFlight = false;
      }
    }
  }

  public async flushPendingAntigravityExternalSync(
    triggerKind: 'boundary' | 'usage_limit' | 'cut_now',
    resumeCascades: Array<{
      cascadeId: string;
      daemon: { httpPort: number; pid?: number; csrfToken: string };
      reason?: 'usage_limit' | 'cut_now' | 'autopilot' | 'subagent_cut';
    }>
  ): Promise<boolean> {
    if (this.disposed) return false;
    const pending = this.pendingAntigravityExternalSync;
    if (!pending) return false;
    if (this.switchesInFlight.has('antigravity')) {
      this.scheduleAntigravityExternalSyncPoll(800);
      return false;
    }
    const seq = ++this.externalAgySyncSeq;
    const flushToken = ++this.flushingAntigravityExternalSyncToken;
    this.flushingAntigravityExternalSyncEmail = pending.targetEmail;
    // Clear silently before hydrating so Window B transitions straight from pinned Account A +
    // `Syncing -> B` to Account B in a single repaint with zero intermediate flicker.
    this.clearPendingAntigravityExternalSync(false);

    try {
      // Re-read current disk/keyring auth so if Window A switched again (or flipped back), we honor the latest.
      const live =
        typeof this.vault.getLiveSessionInfoAsync === 'function'
          ? await this.vault
              .getLiveSessionInfoAsync()
              .catch(() => this.vault.getLiveSessionInfo?.() || null)
          : this.vault.getLiveSessionInfo?.() || null;
      if (seq !== this.externalAgySyncSeq || this.disposed || this.switchesInFlight.has('antigravity')) {
        if (!this.disposed && this.lastFrame) this.renderFrame(this.lastFrame);
        return false;
      }
      const nextEmail = live?.email ? live.email.trim().toLowerCase() : null;
      if (!nextEmail) {
        this.lastHydratedAntigravityEmail = null;
        this.antigravityPanelOnAuthGate = true;
        this.scheduleUpdate(20, true);
        return false;
      }
      this.flushingAntigravityExternalSyncEmail = nextEmail;
      if (pending.fromEmail && quotaMatchesIdentity(pending.fromEmail, nextEmail)) {
        this.lastHydratedAntigravityEmail = nextEmail;
        if (this.lastFrame) this.renderFrame(this.lastFrame);
        return false;
      }

      const profiles = this.vault.listProfiles?.() || [];
      const matchedTarget =
        profiles.find((p) => quotaMatchesIdentity(p.email, nextEmail)) || null;
      const outgoingPlan = this.resolveAntigravityOutgoingPlan(pending.fromEmail, profiles);
      const targetPlan =
        matchedTarget?.planOverride || matchedTarget?.cachedQuota?.plan || pending.targetPlan;
      const targetAuthStatus =
        matchedTarget?.authStatus || live?.authStatus || pending.targetAuthStatus;
      const targetOnAuthGate = isAntigravityAuthGateStatus(targetAuthStatus);
      const config = vscode.workspace.getConfiguration('charlier');
      const agySwitchMode = config.get<AntigravitySwitchMode>('antigravitySwitchMode', 'smart');
      const agyMidTurnMode = config.get<AntigravityMidTurnBehavior>(
        'antigravityMidTurnBehavior',
        'smart'
      );

      const inspectLocalFn = (this.quotaService as any).inspectLocalAntigravityCascades;
      const [agyVer, preSwitchMcpCount, capturedWorkspaceCascadeId, preFlushInspection] =
        await Promise.all([
          typeof this.quotaService.detectAgyVersionAsync === 'function'
            ? this.quotaService
                .detectAgyVersionAsync()
                .catch(() => ({ version: null, forcesSessionEpochReload: true }))
            : Promise.resolve({ version: null, forcesSessionEpochReload: true }),
          resumeCascades.length > 0 &&
          typeof this.quotaService.getMcpServerCountSnapshot === 'function'
            ? this.quotaService
                .getMcpServerCountSnapshot([pending.localDaemon])
                .catch(() => 0)
            : Promise.resolve(0),
          !targetOnAuthGate &&
          typeof this.quotaService.getMostRecentWorkspaceCascadeId === 'function'
            ? this.quotaService.getMostRecentWorkspaceCascadeId(pending.localDaemon).catch(() => null)
            : Promise.resolve(null),
          triggerKind === 'boundary' && typeof inspectLocalFn === 'function'
            ? inspectLocalFn.call(this.quotaService, pending.localDaemon).catch(() => null)
            : Promise.resolve(null)
        ]);
      if (seq !== this.externalAgySyncSeq || this.disposed || this.switchesInFlight.has('antigravity')) {
        return false;
      }

      // Live ground-truth guard on boundary flush: if a brand-new turn, subagent, or finite
      // background script started while awaiting auth/version checks, re-defer cleanly.
      if (
        triggerKind === 'boundary' &&
        preFlushInspection &&
        preFlushInspection.blockingCascades.length > 0
      ) {
        this.recordAntigravityTrackedCandidates(
          preFlushInspection,
          pending.trackedRunningCascades,
          pending.trackedSubagentParents,
          pending.trackedSubagentIds,
          false
        );
        this.pendingAntigravityExternalSync = {
          ...pending,
          targetEmail: nextEmail,
          targetProfileId: matchedTarget?.id || pending.targetProfileId,
          targetProfileName: matchedTarget?.name || live?.email || pending.targetProfileName,
          targetPlan,
          targetAuthStatus,
          activeCount: Math.max(1, preFlushInspection.blockingCascades.length),
          hasWaitingPrompt: preFlushInspection.blockingCascades.some((c: any) => c.isWaitingOnUser),
          hasDaemonTasks: preFlushInspection.idleDaemonTaskCount > 0,
          hasBackgroundOnly: this.computeAntigravityBackgroundOnly(preFlushInspection),
          finiteBgTaskCount: this.countFiniteBackgroundTasks(preFlushInspection, false),
          hijackConfirmUntil: null,
          pollTimer: null,
          pollInFlight: false
        };
        if (this.lastFrame) {
          this.renderFrame(this.lastFrame);
        }
        this.scheduleAntigravityExternalSyncPoll(1200);
        return false;
      }

      const shouldReconnectUi = resolveAntigravityReconnectNeeded(
        agySwitchMode,
        outgoingPlan,
        targetPlan,
        targetAuthStatus,
        null,
        false,
        agyVer.version === null || agyVer.forcesSessionEpochReload
      );
      // Only force openConversation when explicitly resuming a running/0% cascade; on boundary
      // drains trust `antigravity.reconnect`'s own `workspaceState["lastConversationId"]`.
      const restoreCascadeId = !targetOnAuthGate
        ? resumeCascades[0]?.cascadeId || null
        : null;
      const respawnRestoreCascadeId = !targetOnAuthGate
        ? restoreCascadeId || capturedWorkspaceCascadeId || null
        : null;
      const shouldAutoResume = Boolean(
        triggerKind !== 'boundary' &&
          resumeCascades.length > 0 &&
          !targetOnAuthGate &&
          resolveAntigravityMidTurnAutoContinue(agyMidTurnMode, outgoingPlan, targetPlan)
      );
      this.lastHydratedAntigravityEmail = nextEmail;
      this.antigravityPanelOnAuthGate = targetOnAuthGate;

      const hydrateFn = (this.quotaService as any).hydrateActiveDaemonInPlace;
      let hydrateStatus: 'hydrated' | 'respawned' | 'not-running' | 'budget-exhausted' | 'failed' = 'not-running';
      if (typeof hydrateFn === 'function') {
        hydrateStatus = await this.executeLocalAntigravityHydrationAndResume({
          targetEmail: live!.email!,
          daemonHint: pending.localDaemon,
          shouldReconnectUi,
          restoreCascadeId,
          respawnRestoreCascadeId,
          shouldAutoResume,
          resumeCascades,
          resumeReason: triggerKind === 'usage_limit' ? 'usage_limit' : 'cut_now',
          preSwitchMcpCount,
          isSeqCurrent: () =>
            seq === this.externalAgySyncSeq &&
            !this.disposed &&
            !this.switchesInFlight.has('antigravity'),
          isStillValid: () =>
            seq === this.externalAgySyncSeq &&
            !this.disposed &&
            !this.switchesInFlight.has('antigravity'),
          onDaemonSynced: () => {
            if (!this.disposed) {
              this.scheduleUpdate(60, false);
            }
          }
        });
      }
      if (
        triggerKind !== 'boundary' &&
        pending.finiteBgTaskCount > 0 &&
        (hydrateStatus === 'hydrated' || hydrateStatus === 'respawned') &&
        seq === this.externalAgySyncSeq &&
        !this.disposed
      ) {
        this.notifyStoppedFiniteBackgroundTasks(
          matchedTarget?.name || live?.email || pending.targetProfileName,
          pending.finiteBgTaskCount,
          { acrossWindows: true, alsoResumingChat: shouldAutoResume }
        );
      }
      this.scheduleUpdate(40, false);
      return true;
    } finally {
      if (flushToken === this.flushingAntigravityExternalSyncToken) {
        this.flushingAntigravityExternalSyncEmail = null;
      }
    }
  }

  public getPendingAntigravityDrain(): {
    targetProfileId: string;
    targetProfileName: string;
    isAutoFailover: boolean;
    activeCount: number;
    hasWaitingPrompt: boolean;
    hasDaemonTasks: boolean;
    hasBackgroundOnly: boolean;
    siblingWindowCount: number;
    hasLocalWork: boolean;
  } | null {
    if (!this.pendingAntigravityDrain) return null;
    return {
      targetProfileId: this.pendingAntigravityDrain.targetProfileId,
      targetProfileName: this.pendingAntigravityDrain.targetProfileName,
      isAutoFailover: this.pendingAntigravityDrain.isAutoFailover,
      activeCount: this.pendingAntigravityDrain.activeCount,
      hasWaitingPrompt: this.pendingAntigravityDrain.hasWaitingPrompt,
      hasDaemonTasks: this.pendingAntigravityDrain.hasDaemonTasks,
      hasBackgroundOnly: this.pendingAntigravityDrain.hasBackgroundOnly,
      siblingWindowCount: this.pendingAntigravityDrain.siblingWindowCount,
      hasLocalWork: this.pendingAntigravityDrain.hasLocalWork
    };
  }

  private scheduleAntigravityDrainPoll(delayMs = 1200): void {
    if (this.disposed || !this.pendingAntigravityDrain) return;
    if (this.pendingAntigravityDrain.pollTimer) {
      clearTimeout(this.pendingAntigravityDrain.pollTimer);
    }
    const timer = setTimeout(() => {
      if (this.pendingAntigravityDrain) {
        this.pendingAntigravityDrain.pollTimer = null;
      }
      void this.pollAntigravityDrainOnce().catch(() => {});
    }, delayMs);
    (timer as any)?.unref?.();
    this.pendingAntigravityDrain.pollTimer = timer;
  }

  private queueAntigravityDrain(
    params: {
      targetProfileId: string;
      targetProfileName: string;
      isAutoFailover: boolean;
      autoFailoverReason?: string;
      triggeredPoolKey?: string | null;
      isTestCut?: boolean;
      origin: 'cockpit' | 'external' | 'autopilot';
      skipCliClaimPrompt?: boolean;
    },
    inspection: AntigravityCascadeInspection
  ): void {
    const activeCount = Math.max(1, inspection.blockingCascades.length);
    const hasWaitingPrompt = inspection.blockingCascades.some((c) => c.isWaitingOnUser);
    const hasDaemonTasks = inspection.idleDaemonTaskCount > 0;
    const hasBackgroundOnly = this.computeAntigravityBackgroundOnly(inspection);
    const { siblingWindowCount, hasLocalWork } = this.resolveAntigravityCrossWindowCounts(inspection);
    const agyDrainCtx = this.resolveFailoverContext('antigravity');
    const currentFromProfileId = agyDrainCtx.activeProfile?.id || null;
    const existing = this.pendingAntigravityDrain;
    if (existing) {
      const sameTarget = existing.targetProfileId === params.targetProfileId;
      existing.targetProfileId = params.targetProfileId;
      existing.targetProfileName = params.targetProfileName;
      existing.fromProfileId = existing.fromProfileId ?? currentFromProfileId;
      existing.isAutoFailover = params.isAutoFailover;
      existing.autoFailoverReason = params.autoFailoverReason;
      existing.triggeredPoolKey = params.triggeredPoolKey ?? existing.triggeredPoolKey ?? null;
      existing.isTestCut = params.isTestCut;
      existing.origin = params.origin;
      existing.activeCount = activeCount;
      existing.hasWaitingPrompt = hasWaitingPrompt;
      existing.hasDaemonTasks = hasDaemonTasks;
      existing.hasBackgroundOnly = hasBackgroundOnly;
      existing.siblingWindowCount = siblingWindowCount;
      existing.hasLocalWork = hasLocalWork;
      existing.skipCliClaimPrompt = sameTarget
        ? Boolean(params.skipCliClaimPrompt || existing.skipCliClaimPrompt)
        : Boolean(params.skipCliClaimPrompt);
      this.recordAntigravityTrackedCandidates(
        inspection,
        existing.trackedRunningCascades,
        existing.trackedSubagentParents,
        undefined,
        true
      );
    } else {
      const tracked = new Map<string, { httpPort: number; pid?: number; csrfToken: string }>();
      const trackedParents = new Map<string, { httpPort: number; pid?: number; csrfToken: string }>();
      this.recordAntigravityTrackedCandidates(inspection, tracked, trackedParents, undefined, true);
      this.pendingAntigravityDrain = {
        targetProfileId: params.targetProfileId,
        targetProfileName: params.targetProfileName,
        fromProfileId: currentFromProfileId,
        isAutoFailover: params.isAutoFailover,
        autoFailoverReason: params.autoFailoverReason,
        triggeredPoolKey: params.triggeredPoolKey ?? null,
        isTestCut: params.isTestCut,
        origin: params.origin,
        queuedAt: Date.now(),
        activeCount,
        hasWaitingPrompt,
        hasDaemonTasks,
        hasBackgroundOnly,
        siblingWindowCount,
        hasLocalWork,
        trackedRunningCascades: tracked,
        trackedSubagentParents: trackedParents,
        pollTimer: null,
        pollInFlight: false,
        skipCliClaimPrompt: params.skipCliClaimPrompt
      };
    }

    if (params.isAutoFailover && !params.isTestCut) {
      writeDrainLease('antigravity', {
        windowId: this.failoverWindowId,
        pid: process.pid,
        fromProfileId: currentFromProfileId,
        toProfileId: params.targetProfileId,
        leasedAt: Date.now()
      });
    } else {
      clearDrainLease('antigravity', this.failoverWindowId);
    }

    if (this.lastFrame) {
      this.renderFrame(this.lastFrame);
    } else {
      this.scheduleUpdate(10, true);
    }

    const waitHint =
      siblingWindowCount > 0
        ? hasLocalWork
          ? `after active work across ${1 + siblingWindowCount} windows`
          : siblingWindowCount > 1
            ? `after ${siblingWindowCount} other windows finish`
            : hasBackgroundOnly
              ? 'after subagent/task in another window'
              : hasWaitingPrompt && activeCount === 1
                ? 'after prompt in another window'
                : 'after another window finishes'
        : hasBackgroundOnly
          ? activeCount > 1
            ? `after ${activeCount} background tasks`
            : 'after background task'
          : hasWaitingPrompt && activeCount === 1
            ? 'after prompt reply'
            : activeCount > 1
              ? `after ${activeCount} active turns`
              : 'after current turn';
    const cutBtnLabel = siblingWindowCount > 0 ? 'Cut All Now' : 'Cut Now';
    vscode.window.setStatusBarMessage(
      `$(sync~spin) Queued Antigravity switch to "${params.targetProfileName}" ${waitHint}...`,
      4000
    );

    if (params.origin !== 'cockpit' && typeof vscode.window.showInformationMessage === 'function') {
      const daemonNote = hasDaemonTasks ? ' (idle background tasks will reset on switch)' : '';
      const lead = params.isTestCut
        ? `Charlier · Autopilot test queued Antigravity switch to "${params.targetProfileName}" ${waitHint} (simulates <=${this.getFailoverThresholdPct()}% burn). Wait for clean boundary cut or click ${cutBtnLabel}.${daemonNote}`
        : params.isAutoFailover
          ? `Charlier · Autopilot queued Antigravity switch to "${params.targetProfileName}"${params.autoFailoverReason ? ` (${params.autoFailoverReason})` : ''} ${waitHint}.${daemonNote}`
          : siblingWindowCount > 0
            ? `Charlier: Queued Antigravity switch to "${params.targetProfileName}" ${waitHint} so active work stays untouched. Click Cut All Now to switch and reload all ${1 + siblingWindowCount} Antigravity windows immediately (chats and subagents auto-resume; running background scripts pause).${daemonNote}`
            : `Charlier: Queued Antigravity switch to "${params.targetProfileName}" ${waitHint} so running chats, subagents, and MCP servers stay safe.${daemonNote}`;
      Promise.resolve(
        vscode.window.showInformationMessage(lead, cutBtnLabel, 'Cancel')
      )
        .then((choice) => {
          if (choice === cutBtnLabel || choice === 'Cut Now') {
            return this.handleCutNowAntigravity();
          }
          if (choice === 'Cancel') {
            return this.handleCancelAntigravityDrain();
          }
          return undefined;
        })
        .catch(() => {});
    }

    this.scheduleAntigravityDrainPoll(1200);
  }

  public async handleCancelAntigravityDrain(): Promise<void> {
    if (!this.pendingAntigravityDrain) return;
    const name = this.pendingAntigravityDrain.targetProfileName;
    this.clearPendingAntigravityDrain(true);
    vscode.window.setStatusBarMessage(
      `$(close) Cancelled queued Antigravity switch to "${name}".`,
      2500
    );
  }

  public async handleCutNowAntigravity(): Promise<void> {
    if (this.disposed) return;
    const drain = this.pendingAntigravityDrain;
    if (!drain) {
      const extSync = this.pendingAntigravityExternalSync;
      if (!extSync) return;
      const inspectLocalFn = (this.quotaService as any).inspectLocalAntigravityCascades;
      const peekFn = (this.quotaService as any).peekDaemonIdentityAsync;
      const [localInspection, daemonSnap]: [AntigravityCascadeInspection | null, { email?: string | null } | null] =
        await Promise.all([
          typeof inspectLocalFn === 'function'
            ? inspectLocalFn.call(this.quotaService, extSync.localDaemon).catch(() => null)
            : Promise.resolve(null),
          typeof peekFn === 'function'
            ? peekFn.call(this.quotaService, extSync.localDaemon).catch(() => null)
            : Promise.resolve(null)
        ]);
      if (this.disposed || this.pendingAntigravityExternalSync !== extSync) return;

      const curDaemonEmail = daemonSnap?.email ? String(daemonSnap.email).trim().toLowerCase() : null;
      if (curDaemonEmail && quotaMatchesIdentity(curDaemonEmail, extSync.targetEmail)) {
        // `agy`'s own focus probe already flipped `localDaemon` onto `targetEmail` just before
        // Cut Now was clicked: route through hijack recovery so we restore + resume tracked chats
        // without firing a duplicate `HasAuthToken` + `antigravity.reconnect`.
        const profiles = this.vault.listProfiles?.() || [];
        const outgoingPlan = this.resolveAntigravityOutgoingPlan(extSync.fromEmail, profiles);
        const alreadyRunning = new Set((localInspection?.resumeCandidates || []).map((c) => c.cascadeId));
        const hijackMap = new Map<
          string,
          { daemon: { httpPort: number; pid?: number; csrfToken: string }; reason: 'cut_now' | 'subagent_cut' }
        >();
        for (const [cid, d] of extSync.trackedRunningCascades.entries()) {
          if (!alreadyRunning.has(cid)) hijackMap.set(cid, { daemon: d, reason: 'cut_now' });
        }
        for (const [pid, d] of extSync.trackedSubagentParents.entries()) {
          if (!alreadyRunning.has(pid) && !hijackMap.has(pid)) {
            hijackMap.set(pid, { daemon: d, reason: 'subagent_cut' });
          }
        }
        await this.recoverExternallyHijackedAntigravityWindow({
          targetEmail: extSync.targetEmail,
          targetProfileName: extSync.targetProfileName,
          fromEmail: extSync.fromEmail,
          outgoingPlan,
          targetPlan: extSync.targetPlan,
          targetAuthStatus: extSync.targetAuthStatus,
          localDaemon: extSync.localDaemon,
          resumeTargets: Array.from(hijackMap.entries()).map(([cascadeId, info]) => ({
            cascadeId,
            daemon: info.daemon,
            reason: info.reason
          })),
          stoppedFiniteBgTaskCount: extSync.finiteBgTaskCount
        });
        return;
      }

      const resumeMap = new Map<
        string,
        { daemon: { httpPort: number; pid?: number; csrfToken: string }; reason?: 'usage_limit' | 'cut_now' | 'subagent_cut' }
      >();
      if (localInspection) {
        for (const c of localInspection.resumeCandidates) {
          resumeMap.set(c.cascadeId, { daemon: c.daemon, reason: 'cut_now' });
        }
        if (Array.isArray(localInspection.subagentParentCandidates)) {
          for (const p of localInspection.subagentParentCandidates) {
            if (!resumeMap.has(p.cascadeId)) {
              resumeMap.set(p.cascadeId, { daemon: p.daemon, reason: 'subagent_cut' });
            }
          }
        }
        for (const e of localInspection.errorTerminatedRoots) {
          if (
            extSync.trackedRunningCascades.has(e.cascadeId) ||
            extSync.trackedSubagentParents.has(e.cascadeId) ||
            (e.lastModifiedMs > 0 && e.lastModifiedMs >= extSync.queuedAt - 2000)
          ) {
            resumeMap.set(e.cascadeId, { daemon: e.daemon, reason: 'usage_limit' });
          }
        }
      }
      const resumeList = Array.from(resumeMap.entries()).map(([cascadeId, info]) => ({
        cascadeId,
        daemon: info.daemon,
        reason: info.reason
      }));
      await this.flushPendingAntigravityExternalSync('cut_now', resumeList);
      return;
    }
    const inspection = await this.inspectAntigravityCascadesForSharedKeyringWrite();
    if (this.disposed || this.pendingAntigravityDrain !== drain) return;
    // Only include THIS window's own local cascades for Window A's resume pipeline; sibling
    // windows sync and recover independently via `pendingAntigravityExternalSync`.
    const resumeMap = new Map<
      string,
      { daemon: { httpPort: number; pid?: number; csrfToken: string }; reason?: 'usage_limit' | 'cut_now' | 'subagent_cut' }
    >();
    if (inspection) {
      for (const c of inspection.resumeCandidates) {
        if (c.isSiblingDaemon) continue;
        resumeMap.set(c.cascadeId, { daemon: c.daemon, reason: 'cut_now' });
      }
      if (Array.isArray(inspection.subagentParentCandidates)) {
        for (const p of inspection.subagentParentCandidates) {
          if (p.isSiblingDaemon || resumeMap.has(p.cascadeId)) continue;
          resumeMap.set(p.cascadeId, { daemon: p.daemon, reason: 'subagent_cut' });
        }
      }
      // Also include tracked or recent 0%-stopped local cascades if Cut Now fires between 1200ms polls.
      for (const e of inspection.errorTerminatedRoots) {
        if (e.isSiblingDaemon) continue;
        if (
          drain.trackedRunningCascades.has(e.cascadeId) ||
          drain.trackedSubagentParents.has(e.cascadeId) ||
          (e.lastModifiedMs > 0 && e.lastModifiedMs >= drain.queuedAt - 2000)
        ) {
          resumeMap.set(e.cascadeId, { daemon: e.daemon, reason: 'usage_limit' });
        }
      }
    }
    const resumeList = Array.from(resumeMap.entries()).map(([cascadeId, info]) => ({
      cascadeId,
      daemon: info.daemon,
      reason: info.reason
    }));
    await this.executePendingAntigravityDrain('cut_now', resumeList, inspection);
  }

  private async pollAntigravityDrainOnce(): Promise<void> {
    if (this.disposed || !this.pendingAntigravityDrain) return;
    const drain = this.pendingAntigravityDrain;
    if (drain.pollInFlight) return;
    drain.pollInFlight = true;
    try {
      const hasInspect =
        typeof this.quotaService.inspectAllActiveAntigravityCascades === 'function' ||
        typeof (this.quotaService as any).inspectLocalAntigravityCascades === 'function';
      if (!hasInspect) {
        await this.executePendingAntigravityDrain('boundary', [], null);
        return;
      }
      const inspection = await this.inspectAntigravityCascadesForSharedKeyringWrite();
      if (this.disposed || this.pendingAntigravityDrain !== drain) return;
      if (!inspection) {
        this.scheduleAntigravityDrainPoll(1500);
        return;
      }
      if (
        inspection.daemonsQueried === 0 &&
        typeof (this.quotaService as any).hasLiveDaemons === 'function' &&
        (this.quotaService as any).hasLiveDaemons()
      ) {
        // Transient daemon RPC timeout while live daemons exist: retry instead of prematurely cutting.
        this.scheduleAntigravityDrainPoll(1500);
        return;
      }

      this.recordAntigravityTrackedCandidates(
        inspection,
        drain.trackedRunningCascades,
        drain.trackedSubagentParents,
        undefined,
        true
      );

      // Include BOTH previously observed local running cascades AND any local root cascade that
      // started and hit EXECUTOR_TERMINATION_REASON_ERROR between 1200ms drain polls.
      const errorStoppedTracked = inspection.errorTerminatedRoots
        .filter(
          (e) =>
            !e.isSiblingDaemon &&
            (drain.trackedRunningCascades.has(e.cascadeId) ||
              drain.trackedSubagentParents.has(e.cascadeId) ||
              (e.lastModifiedMs > 0 && e.lastModifiedMs >= drain.queuedAt - 2000))
        )
        .map((e) => ({ cascadeId: e.cascadeId, daemon: e.daemon, reason: 'usage_limit' as const }));

      const onlyWaitingPromptsRemain =
        inspection.blockingCascades.length > 0 &&
        inspection.blockingCascades.every((c) => c.isWaitingOnUser);

      if (inspection.blockingCascades.length === 0) {
        if (errorStoppedTracked.length > 0) {
          // A tracked chat or /goal stopped with EXECUTOR_TERMINATION_REASON_ERROR while
          // draining (e.g. Account A hit 0% quota). Swap cleanly and auto-resume it on Account B.
          await this.executePendingAntigravityDrain(
            'usage_limit',
            errorStoppedTracked,
            inspection
          );
          return;
        }
        await this.executePendingAntigravityDrain('boundary', [], inspection);
        return;
      }

      // Multi-tab /grill-me fix: if Tab 1's active chat or /goal hit 0% quota while draining
      // and the ONLY remaining blocking cascades are idle waiting prompts (e.g. an untouched
      // /grill-me or /plan approval card in Tab 2), cut immediately so Tab 1 resumes on
      // Account B while Tab 2 stays cleanly paused (never auto-answered).
      if (errorStoppedTracked.length > 0 && onlyWaitingPromptsRemain) {
        await this.executePendingAntigravityDrain(
          'usage_limit',
          errorStoppedTracked,
          inspection
        );
        return;
      }
      const nextCount = inspection.blockingCascades.length;
      const nextWaiting = inspection.blockingCascades.some((c) => c.isWaitingOnUser);
      const nextDaemonTasks = inspection.idleDaemonTaskCount > 0;
      const nextBackgroundOnly = this.computeAntigravityBackgroundOnly(inspection);
      const { siblingWindowCount: nextSiblings, hasLocalWork: nextHasLocal } =
        this.resolveAntigravityCrossWindowCounts(inspection);
      if (
        drain.activeCount !== nextCount ||
        drain.hasWaitingPrompt !== nextWaiting ||
        drain.hasDaemonTasks !== nextDaemonTasks ||
        drain.hasBackgroundOnly !== nextBackgroundOnly ||
        drain.siblingWindowCount !== nextSiblings ||
        drain.hasLocalWork !== nextHasLocal
      ) {
        drain.activeCount = nextCount;
        drain.hasWaitingPrompt = nextWaiting;
        drain.hasDaemonTasks = nextDaemonTasks;
        drain.hasBackgroundOnly = nextBackgroundOnly;
        drain.siblingWindowCount = nextSiblings;
        drain.hasLocalWork = nextHasLocal;
        if (this.lastFrame) {
          this.renderFrame(this.lastFrame);
        }
      }

      this.scheduleAntigravityDrainPoll(1200);
    } finally {
      if (this.pendingAntigravityDrain === drain) {
        drain.pollInFlight = false;
      }
    }
  }

  private async executePendingAntigravityDrain(
    triggerKind: 'boundary' | 'usage_limit' | 'cut_now',
    resumeCascades: Array<{
      cascadeId: string;
      daemon: { httpPort: number; pid?: number; csrfToken: string };
      reason?: 'usage_limit' | 'cut_now' | 'autopilot' | 'subagent_cut';
    }>,
    inspection: AntigravityCascadeInspection | null
  ): Promise<void> {
    if (this.disposed) return;
    const drain = this.pendingAntigravityDrain;
    if (!drain) return;
    if (
      this.switchesInFlight.has('antigravity') ||
      (drain.isAutoFailover && this.failoverInFlight.has('antigravity'))
    ) {
      // Do not drop a queued drain while a 0% escalation probe or switch is in flight; retry soon.
      this.scheduleAntigravityDrainPoll(800);
      return;
    }
    this.clearPendingAntigravityDrain(false);

    const isUsageLimitRecovery = triggerKind === 'usage_limit';
    const idleDaemonTaskCount = inspection?.idleDaemonTaskCount || 0;
    const skipSiblingDaemonPids =
      (triggerKind === 'cut_now' || triggerKind === 'usage_limit') &&
      inspection?.busyDaemonPids?.size
        ? new Set<number>(inspection.busyDaemonPids)
        : undefined;

    const coordinatedAntigravityCut: 'cut_now' | 'usage_limit' | undefined =
      triggerKind === 'usage_limit'
        ? 'usage_limit'
        : triggerKind === 'cut_now'
          ? 'cut_now'
          : undefined;
    const localStoppedFiniteBgTasks =
      triggerKind === 'cut_now' || triggerKind === 'usage_limit'
        ? this.countFiniteBackgroundTasks(inspection, true)
        : 0;

    if (drain.isAutoFailover) {
      await this.executeDeferredAntigravityAutoFailover(drain, {
        triggerKind,
        resumeCascades,
        isUsageLimitRecovery,
        idleDaemonTaskCount,
        skipSiblingDaemonPids,
        coordinatedAntigravityCut,
        localStoppedFiniteBgTasks
      });
      return;
    }

    const targetExists = this.vault
      .listProfiles()
      .some((p) => p.id === drain.targetProfileId);
    if (!targetExists) {
      if (this.lastFrame) this.renderFrame(this.lastFrame);
      return;
    }

    await this.handleSwitch(drain.targetProfileId, 'antigravity', false, {
      forceImmediate: true,
      origin: drain.origin,
      skipCliClaimPrompt: drain.skipCliClaimPrompt,
      isUsageLimitRecovery,
      resumeAntigravityCascades: resumeCascades,
      idleDaemonTaskCount,
      skipSiblingDaemonPids,
      coordinatedAntigravityCut,
      localStoppedFiniteBgTasks
    });
  }

  private async executeDeferredAntigravityAutoFailover(
    drain: NonNullable<UIController['pendingAntigravityDrain']>,
    exec: {
      triggerKind: 'boundary' | 'usage_limit' | 'cut_now';
      resumeCascades: Array<{
        cascadeId: string;
        daemon: { httpPort: number; pid?: number; csrfToken: string };
        reason?: 'usage_limit' | 'cut_now' | 'autopilot' | 'subagent_cut';
      }>;
      isUsageLimitRecovery: boolean;
      idleDaemonTaskCount: number;
      skipSiblingDaemonPids?: Set<number>;
      coordinatedAntigravityCut?: 'cut_now' | 'usage_limit' | 'autopilot';
      localStoppedFiniteBgTasks?: number;
    }
  ): Promise<void> {
    if (
      this.disposed ||
      this.switchesInFlight.has('antigravity') ||
      this.failoverInFlight.has('antigravity')
    ) {
      if (!this.disposed && this.lastFrame) {
        this.renderFrame(this.lastFrame);
      }
      return;
    }
    const now = Date.now();
    const ctx = this.resolveFailoverContext('antigravity');
    if (
      drain.fromProfileId &&
      ctx.activeProfile?.id &&
      ctx.activeProfile.id !== drain.fromProfileId
    ) {
      if (this.lastFrame) this.renderFrame(this.lastFrame);
      return;
    }
    const isHardZeroEmergency = Boolean(!drain.isTestCut && exec.isUsageLimitRecovery);
    if (!drain.isTestCut) {
      const preRail = this.getFailoverRailSafe('antigravity');
      if (!preRail.enabled) {
        if (this.lastFrame) this.renderFrame(this.lastFrame);
        return;
      }
      const sameLocalOrigin =
        !isHardZeroEmergency ||
        !ctx.activeProfile?.id ||
        this.lastAutoFailoverFromProfileId.antigravity === ctx.activeProfile.id;
      if (sameLocalOrigin && now - this.lastAutoFailoverAt.antigravity < FAILOVER_COOLDOWN_MS) {
        if (this.lastFrame) this.renderFrame(this.lastFrame);
        return;
      }
      const recentStamp = readRecentFailoverStamp('antigravity');
      const sameStampOrigin =
        !isHardZeroEmergency ||
        !ctx.activeProfile?.id ||
        !recentStamp?.fromProfileId ||
        recentStamp.fromProfileId === ctx.activeProfile.id;
      if (recentStamp && sameStampOrigin && now - recentStamp.completedAt < FAILOVER_COOLDOWN_MS) {
        if (this.lastFrame) this.renderFrame(this.lastFrame);
        return;
      }
    }

    this.failoverInFlight.add('antigravity');
    let lock: FailoverLockPayload | null = null;
    try {
      lock = acquireFailoverLock(
        'antigravity',
        {
          windowId: this.failoverWindowId,
          fromProfileId: ctx.activeProfile?.id || null
        },
        now
      );
      if (!lock) {
        if (this.lastFrame) this.renderFrame(this.lastFrame);
        return;
      }

      const claimedIds = this.getClaimedProfileIds('antigravity');
      const rail = this.getFailoverRailSafe('antigravity');
      if (!drain.isTestCut && !rail.enabled) {
        if (this.lastFrame) this.renderFrame(this.lastFrame);
        return;
      }
      const thresholdPct = this.getFailoverThresholdPct();
      const queue = sanitizeFailoverRailQueue({
        rawQueue: drain.isTestCut ? [drain.targetProfileId, ...rail.queue] : rail.queue,
        profiles: ctx.profiles,
        activeProfileId: ctx.activeProfile?.id || null
      });
      let selectedTarget: ProfileMetadata | null = null;
      for (const candId of queue) {
        const candidate = this.vault.listProfiles().find((p) => p.id === candId);
        if (!candidate) continue;
        const elig = isProfileEligibleForFailoverRail({
          provider: 'antigravity',
          activeProfile: ctx.activeProfile,
          activePlan: ctx.activePlan,
          activeAuthMode: ctx.activeAuthMode,
          candidate,
          claimedProfileIds: claimedIds
        });
        if (!elig.eligible) continue;
        const checkHealth = (prof: ProfileMetadata) =>
          isStandbyHealthyForFailover({
            provider: 'antigravity',
            candidate: prof,
            thresholdPct,
            triggeredPoolKey: drain.triggeredPoolKey ?? null,
            metricOverride: healExpiredAntigravityMetric(
              prof.cachedQuota,
              prof.planOverride || prof.cachedQuota?.plan || null
            )
          });
        const cachedHealth = checkHealth(candidate);
        const updatedAt = candidate.cachedQuota?.updatedAt || 0;
        const isStaleSnapshot = updatedAt <= 0 || now - updatedAt > 90_000;
        const unconfirmedReset = hasUnconfirmedExpiredReset(
          'antigravity',
          candidate.cachedQuota,
          now,
          {
            thresholdPct,
            triggeredPoolKey: drain.triggeredPoolKey ?? null,
            plan: candidate.planOverride || candidate.cachedQuota?.plan || null
          }
        );
        if (cachedHealth === 'depleted' && !isStaleSnapshot && !unconfirmedReset && !elig.sharedCliWarning) {
          continue;
        }
        const needsProbe =
          cachedHealth === 'unknown' ||
          isStaleSnapshot ||
          unconfirmedReset ||
          Boolean(elig.sharedCliWarning);
        if (!needsProbe && cachedHealth === 'healthy') {
          selectedTarget = candidate;
          break;
        }
        if (typeof this.quotaService.refreshInactiveProfile === 'function') {
          let probeTimer: NodeJS.Timeout | null = null;
          const probeTimeout = new Promise<null>((resolve) => {
            probeTimer = setTimeout(() => resolve(null), 3500);
            (probeTimer as any)?.unref?.();
          });
          try {
            await Promise.race([
              this.quotaService
                .refreshInactiveProfile(candidate, this.vault, true)
                .catch(() => null),
              probeTimeout
            ]);
          } finally {
            if (probeTimer) clearTimeout(probeTimer);
          }
          if (this.disposed) return;
        }
        const refreshed =
          this.vault.listProfiles().find((p) => p.id === candidate.id) || candidate;
        const postElig = isProfileEligibleForFailoverRail({
          provider: 'antigravity',
          activeProfile: ctx.activeProfile,
          activePlan: ctx.activePlan,
          activeAuthMode: ctx.activeAuthMode,
          candidate: refreshed,
          claimedProfileIds: this.getClaimedProfileIds('antigravity')
        });
        if (!postElig.eligible) continue;
        const postUnconfirmedReset = hasUnconfirmedExpiredReset(
          'antigravity',
          refreshed.cachedQuota,
          Date.now(),
          {
            thresholdPct,
            triggeredPoolKey: drain.triggeredPoolKey ?? null,
            plan: refreshed.planOverride || refreshed.cachedQuota?.plan || null
          }
        );
        const postHealth = checkHealth(refreshed);
        if (
          (postHealth === 'healthy' && !postUnconfirmedReset) ||
          (postHealth === 'unknown' && cachedHealth === 'healthy' && !unconfirmedReset)
        ) {
          selectedTarget = refreshed;
          break;
        }
      }
      if (!selectedTarget) {
        vscode.window.showWarningMessage(
          drain.isTestCut
            ? 'Charlier · Autopilot test could not switch Antigravity after turn drain: no eligible healthy standby left on the Relay Rail.'
            : 'Charlier · Autopilot could not switch Antigravity after turn drain: no eligible healthy successor left on the Relay Rail.'
        );
        if (this.lastFrame) this.renderFrame(this.lastFrame);
        return;
      }

      if (this.disposed || this.switchesInFlight.has('antigravity')) {
        return;
      }
      if (!isFailoverLockOwned('antigravity', lock.token)) {
        if (this.lastFrame) this.renderFrame(this.lastFrame);
        return;
      }
      const postProbeCtx = this.resolveFailoverContext('antigravity');
      if (
        postProbeCtx.activeProfile?.id === selectedTarget.id ||
        (ctx.activeProfile?.id &&
          postProbeCtx.activeProfile?.id &&
          postProbeCtx.activeProfile.id !== ctx.activeProfile.id)
      ) {
        if (this.lastFrame) this.renderFrame(this.lastFrame);
        return;
      }
      if (!drain.isTestCut && !this.getFailoverRailSafe('antigravity').enabled) {
        if (this.lastFrame) this.renderFrame(this.lastFrame);
        return;
      }
      if (exec.triggerKind === 'boundary' && !exec.isUsageLimitRecovery) {
        const postProbeInsp = await this.inspectAntigravityCascadesForSharedKeyringWrite();
        if (this.disposed || this.switchesInFlight.has('antigravity')) {
          return;
        }
        if (postProbeInsp && postProbeInsp.blockingCascades.length > 0) {
          if (lock) {
            releaseFailoverLock('antigravity', lock.token);
            lock = null;
          }
          this.queueAntigravityDrain(
            {
              targetProfileId: selectedTarget.id,
              targetProfileName: selectedTarget.name,
              isAutoFailover: true,
              autoFailoverReason: drain.autoFailoverReason,
              triggeredPoolKey: drain.triggeredPoolKey ?? null,
              isTestCut: drain.isTestCut,
              origin: 'autopilot'
            },
            postProbeInsp
          );
          return;
        }
      }

      const reason =
        exec.isUsageLimitRecovery && !drain.isTestCut
          ? 'Antigravity quota hit 0%'
          : drain.autoFailoverReason || 'autopilot relay';

      this.switchesInFlight.add('antigravity');
      try {
        await this.performSwitch(selectedTarget.id, 'antigravity', false, {
          isAutoFailover: true,
          autoFailoverReason: reason,
          isTestCut: drain.isTestCut,
          forceImmediate: true,
          isUsageLimitRecovery: exec.isUsageLimitRecovery,
          resumeAntigravityCascades: exec.resumeCascades,
          idleDaemonTaskCount: exec.idleDaemonTaskCount,
          skipSiblingDaemonPids: exec.skipSiblingDaemonPids,
          coordinatedAntigravityCut: exec.coordinatedAntigravityCut,
          localStoppedFiniteBgTasks: exec.localStoppedFiniteBgTasks
        });
      } finally {
        this.switchesInFlight.delete('antigravity');
      }

      const completedAt = Date.now();
      if (!drain.isTestCut) {
        this.lastAutoFailoverAt.antigravity = completedAt;
        this.lastAutoFailoverFromProfileId.antigravity = ctx.activeProfile?.id || null;
        try {
          recordFailoverStamp('antigravity', {
            windowId: this.failoverWindowId,
            pid: process.pid,
            fromProfileId: ctx.activeProfile?.id || null,
            toProfileId: selectedTarget.id,
            reason,
            completedAt
          });
        } catch {}
      }
    } finally {
      if (lock) {
        releaseFailoverLock('antigravity', lock.token);
      }
      this.failoverInFlight.delete('antigravity');
    }
  }

  public async handleSwitch(
    profileId: string,
    providerOverride?: ActiveProviderId,
    cliOnly: boolean = false,
    switchOptions?: {
      isAutoFailover?: boolean;
      autoFailoverReason?: string;
      forceImmediate?: boolean;
      origin?: 'cockpit' | 'external' | 'autopilot';
      skipCliClaimPrompt?: boolean;
      codexTriggerKind?: 'immediate' | 'boundary' | 'cut_now' | 'usage_limit';
      boundaryDrainedThreadIds?: string[];
      usageLimitChatThreadIds?: string[];
      usageLimitGoalThreadIds?: string[];
      isUsageLimitRecovery?: boolean;
      resumeAntigravityCascades?: Array<{
        cascadeId: string;
        daemon: { httpPort: number; pid?: number; csrfToken: string };
        reason?: 'usage_limit' | 'cut_now' | 'autopilot' | 'subagent_cut';
      }>;
      idleDaemonTaskCount?: number;
      skipSiblingDaemonPids?: Set<number>;
      coordinatedAntigravityCut?: 'cut_now' | 'usage_limit' | 'autopilot';
      localStoppedFiniteBgTasks?: number;
    }
  ): Promise<void> {
    // Resolve the actual target provider BEFORE taking the per-provider switch lock so
    // an Antigravity switch from the other deck cannot collide with a Codex switch.
    const provider = this.resolveProfileProvider(profileId, providerOverride);
    if (this.switchesInFlight.has(provider)) {
      if (!switchOptions?.isAutoFailover) {
        vscode.window.setStatusBarMessage('$(sync~spin) Still finishing the previous switch...', 1800);
      }
      return;
    }

    // Deferred Turn-Boundary Drain for Antigravity (`agy v1.5.30+`): swapping credentials
    // triggers `onAuthSessionReplaced` (`CancelAllActive` + `McpManager.ResetForSession` +
    // `sessionGeneration` web UI reload). Defer all keyring/disk writes and `HasAuthToken`
    // while ANY chat, `/grill-me`, `/plan`, `/goal`, or subagent is active across live IDE
    // windows so zero chats or in-flight MCP calls are killed mid-turn.
    if (provider === 'antigravity' && !cliOnly && !switchOptions?.forceImmediate) {
      const useAgySurgical = vscode.workspace
        .getConfiguration('charlier')
        .get<boolean>('antigravitySurgicalReload', true);
      const targetMeta = this.vault.listProfiles().find((p) => p.id === profileId);
      const liveInfo = this.vault.getLiveSessionInfo?.();
      const activeByEmail = liveInfo?.email
        ? this.vault
            .listProfiles()
            .find((p) => p.email.toLowerCase() === liveInfo.email!.toLowerCase())
        : undefined;
      const activeId = activeByEmail?.id || this.vault.getState().activeProfileId;
      const targetNeedsAuthGate = Boolean(
        targetMeta && isAntigravityAuthGateStatus(targetMeta.authStatus)
      );

      if (
        useAgySurgical &&
        targetMeta &&
        activeId !== profileId &&
        !targetNeedsAuthGate &&
        !this.antigravityPanelOnAuthGate &&
        (typeof (this.quotaService as any).inspectLocalAntigravityCascades === 'function' ||
          typeof this.quotaService.inspectAllActiveAntigravityCascades === 'function')
      ) {
        if (this.pendingAntigravityDrain?.targetProfileId === profileId) {
          if (this.pendingAntigravityDrain.siblingWindowCount > 0) {
            vscode.window.setStatusBarMessage(
              `$(info) Use "Cut All Now" in the banner to switch all ${1 + this.pendingAntigravityDrain.siblingWindowCount} Antigravity windows immediately.`,
              4000
            );
            return;
          }
          await this.handleCutNowAntigravity();
          return;
        }
        // Confirmed `agy <= 1.5.25` has zero `CancelAllActive` / `McpManager.ResetForSession`:
        // skip Deferred Turn-Boundary Drain so pinned `<= 1.5.25` runs pure ~15ms zero-reload
        // Ghost Cut immediately even mid-turn; unknown or `>= 1.5.26` fails safe into drain.
        // Inspect ALL live `agy --hub` daemons before writing the shared OS Keyring so an active
        // turn, subagent, handoff gap, waiting prompt, or finite script in ANY open window is
        // never exposed to `agy`'s shared-keyring focus/visibility `CancelAllActive` bomb.
        const agyVer =
          typeof this.quotaService.detectAgyVersionAsync === 'function'
            ? await this.quotaService
                .detectAgyVersionAsync()
                .catch(() => ({ version: null, forcesSessionEpochReload: false }))
            : { version: null, forcesSessionEpochReload: false };
        const confirmedSafeLegacyAgy = Boolean(
          agyVer.version && !agyVer.forcesSessionEpochReload
        );
        const inspection = confirmedSafeLegacyAgy
          ? null
          : await this.inspectAntigravityCascadesForSharedKeyringWrite();
        if (this.disposed || this.switchesInFlight.has(provider)) {
          return;
        }
        if (inspection && inspection.blockingCascades.length > 0) {
          let confirmedClaimed = false;
          const liveClaimedIds = this.getClaimedProfileIds('antigravity');
          if (
            !switchOptions?.isAutoFailover &&
            !switchOptions?.skipCliClaimPrompt &&
            liveClaimedIds.has(profileId) &&
            typeof vscode.window.showWarningMessage === 'function'
          ) {
            const claim = this.claimedTerminals.get(
              this.claimedTerminalKey('antigravity', profileId)
            );
            if (claim) {
              const cliChoice = await vscode.window.showWarningMessage(
                `Charlier: "${claim.profileName}" is currently claimed by an open Antigravity CLI terminal. Focus that terminal or also switch the IDE onto "${claim.profileName}"?`,
                { modal: true },
                'Focus Claimed Terminal',
                'Switch IDE Anyway'
              );
              if (cliChoice === 'Focus Claimed Terminal') {
                claim.terminal.show?.(false);
                return;
              }
              if (cliChoice !== 'Switch IDE Anyway') {
                return;
              }
              confirmedClaimed = true;
            }
          }
          if (this.disposed || this.switchesInFlight.has(provider)) {
            return;
          }
          const postModalInspection = confirmedClaimed
            ? (await this.inspectAntigravityCascadesForSharedKeyringWrite()) || inspection
            : inspection;
          if (postModalInspection && postModalInspection.blockingCascades.length > 0) {
            this.queueAntigravityDrain(
              {
                targetProfileId: targetMeta.id,
                targetProfileName: targetMeta.name,
                isAutoFailover: Boolean(switchOptions?.isAutoFailover),
                autoFailoverReason: switchOptions?.autoFailoverReason,
                origin:
                  switchOptions?.origin ||
                  (switchOptions?.isAutoFailover ? 'autopilot' : 'external'),
                skipCliClaimPrompt: confirmedClaimed || switchOptions?.skipCliClaimPrompt
              },
              postModalInspection
            );
            return;
          }
          if (confirmedClaimed || (postModalInspection?.idleDaemonTaskCount || 0) > 0) {
            switchOptions = {
              ...switchOptions,
              skipCliClaimPrompt: confirmedClaimed || switchOptions?.skipCliClaimPrompt,
              idleDaemonTaskCount: postModalInspection?.idleDaemonTaskCount || 0
            };
          }
        } else if (inspection && inspection.idleDaemonTaskCount > 0) {
          switchOptions = {
            ...switchOptions,
            idleDaemonTaskCount: inspection.idleDaemonTaskCount
          };
        }
      }
    }

    // Deferred Turn-Boundary Drain for Codex: when a Codex turn is actively generating,
    // wait cleanly for `turn/completed` before swapping `~/.codex/auth.json` and `codex app-server`
    // so thought chains never tear and partial sentences never duplicate. Clicking the already-queued
    // target again (or passing `forceImmediate: true` via Cut Now) interrupts immediately and honestly.
    if (provider === 'codex' && !cliOnly && !switchOptions?.forceImmediate) {
      const useCodexSurgical = vscode.workspace
        .getConfiguration('charlier')
        .get<boolean>('codexSurgicalReload', true);
      const targetMeta = this.codexVault.listProfiles().find((p) => p.id === profileId);
      const liveInfo = this.codexVault.getLiveSessionInfo?.();
      const activeMatched = liveInfo ? this.codexVault.findMatchingProfile?.(liveInfo) : null;
      const activeId = activeMatched?.id || this.vault.getState().activeCodexProfileId;
      const targetNeedsAuthGate = Boolean(
        targetMeta && isCodexAuthGateStatus(targetMeta.authStatus)
      );

      if (
        useCodexSurgical &&
        targetMeta &&
        activeId !== profileId &&
        !targetNeedsAuthGate &&
        !this.codexPanelOnAuthGate
      ) {
        if (this.pendingCodexDrain?.targetProfileId === profileId) {
          await this.handleCutNowCodex();
          return;
        }
        const reconcileFn = (this.codexQuotaService as any).reconcileActiveCodexWorkAsync;
        if (typeof reconcileFn === 'function') {
          await reconcileFn.call(this.codexQuotaService, 350).catch(() => null);
        }
        if (this.disposed || this.switchesInFlight.has(provider)) {
          return;
        }
        const activeWork = this.getCodexActiveWorkSummary();
        if (activeWork.totalBlockingCount > 0) {
          let confirmedClaimed = false;
          const liveClaimedIds = this.getClaimedProfileIds('codex');
          if (
            !switchOptions?.isAutoFailover &&
            !switchOptions?.skipCliClaimPrompt &&
            liveClaimedIds.has(profileId) &&
            typeof vscode.window.showWarningMessage === 'function'
          ) {
            const claim = this.claimedTerminals.get(this.claimedTerminalKey('codex', profileId));
            if (claim) {
              const cliChoice = await vscode.window.showWarningMessage(
                `Charlier: "${claim.profileName}" is currently claimed by an open Codex CLI terminal. Focus that terminal or also switch the IDE onto "${claim.profileName}"?`,
                { modal: true },
                'Focus Claimed Terminal',
                'Switch IDE Anyway'
              );
              if (cliChoice === 'Focus Claimed Terminal') {
                claim.terminal.show?.(false);
                return;
              }
              if (cliChoice !== 'Switch IDE Anyway') {
                return;
              }
              confirmedClaimed = true;
            }
          }
          if (this.disposed || this.switchesInFlight.has(provider)) {
            return;
          }

          // Re-check after any modal prompt: if the turn/background task already finished, cut at 0ms now!
          if (this.getCodexActiveWorkSummary().totalBlockingCount > 0) {
            this.queueCodexDrain({
              targetProfileId: targetMeta.id,
              targetProfileName: targetMeta.name,
              isAutoFailover: Boolean(switchOptions?.isAutoFailover),
              autoFailoverReason: switchOptions?.autoFailoverReason,
              origin: switchOptions?.origin || (switchOptions?.isAutoFailover ? 'autopilot' : 'external'),
              skipCliClaimPrompt: confirmedClaimed || switchOptions?.skipCliClaimPrompt
            });
            return;
          }
          if (confirmedClaimed) {
            switchOptions = { ...switchOptions, skipCliClaimPrompt: true };
          }
        }
      }
    }

    this.switchesInFlight.add(provider);
    try {
      await this.performSwitch(profileId, provider, cliOnly, switchOptions);
    } finally {
      this.switchesInFlight.delete(provider);
    }
  }

  private async autoSaveActiveBeforeSwitch(
    provider: ActiveProviderId
  ): Promise<ProfileMetadata | null> {
    if (provider === 'codex') {
      const cachedMetric = this.codexQuotaService.getCachedMetric();
      const liveCodex = this.codexVault.getLiveSessionInfo();
      const activeCodexHealth = (this.codexQuotaService as any).getActiveAuthHealth?.(liveCodex);
      const saved = this.codexVault.autoSaveUnsavedActiveSession(
        cachedMetric,
        activeCodexHealth || undefined
      );
      if (saved) {
        this.clearCodexUnsavedDismissal(saved.accountId, saved.email);
        vscode.window.showInformationMessage(
          `Auto-saved "${saved.name}" (${saved.email}) to your Codex vault before switching.`
        );
      }
      return saved;
    }

    const cachedSummary = this.quotaService.getCachedSummary();
    const live = await this.vault.getLiveSessionInfoAsync();
    const resolvedEmail = (
      live.email ||
      cachedSummary?.email ||
      this.lastFrame?.agy.live.email ||
      ''
    ).trim();
    const activeHealth = (this.quotaService as any).getActiveAuthHealth?.(resolvedEmail || null);
    const resolvedAuthStatus =
      live.authStatus ||
      cachedSummary?.authStatus ||
      activeHealth?.authStatus ||
      this.lastFrame?.agy.live.authStatus;
    const liveMetric =
      !isAntigravityAuthGateStatus(resolvedAuthStatus) &&
      cachedSummary &&
      cachedSummary.groups.length > 0 &&
      quotaMatchesIdentity(cachedSummary.email, resolvedEmail || null)
        ? this.quotaService.parseMetrics(cachedSummary)
        : null;
    const saved = await this.vault.autoSaveUnsavedActiveSessionAsync(liveMetric, {
      email: resolvedEmail || undefined,
      authStatus: resolvedAuthStatus,
      authErrorCode:
        live.authErrorCode ||
        cachedSummary?.authErrorCode ||
        activeHealth?.authErrorCode ||
        this.lastFrame?.agy.live.authErrorCode,
      authErrorMessage:
        live.authErrorMessage ||
        cachedSummary?.authErrorMessage ||
        activeHealth?.authErrorMessage ||
        this.lastFrame?.agy.live.authErrorMessage,
      validationUrl:
        live.validationUrl ||
        cachedSummary?.validationUrl ||
        activeHealth?.validationUrl ||
        this.lastFrame?.agy.live.validationUrl
    });
    if (saved) {
      if (saved.email && saved.email !== 'Unknown') {
        const lower = saved.email.toLowerCase();
        if (this.promptedEmails.delete(lower)) {
          this.persistPromptedUnsavedState();
        }
        this.sessionDismissedPromptKeys.delete(`antigravity:${lower}`);
      }
      vscode.window.showInformationMessage(
        `Auto-saved "${saved.name}" (${saved.email}) to your Antigravity vault before switching.`
      );
    }
    return saved;
  }

  private getCliResolutionInputs(): {
    configuredExecutable?: string;
    extensionPaths?: string[];
  } {
    let configuredExecutable: string | undefined;
    try {
      const chatgptCfg = vscode.workspace?.getConfiguration?.('chatgpt');
      const raw = chatgptCfg?.get?.<string>('cliExecutable');
      if (typeof raw === 'string' && raw.trim()) {
        configuredExecutable = raw.trim();
      }
    } catch {}
    const extensionPaths: string[] = [];
    try {
      const extPath = vscode.extensions?.getExtension?.('openai.chatgpt')?.extensionPath;
      if (typeof extPath === 'string' && extPath.trim()) {
        extensionPaths.push(extPath.trim());
      }
    } catch {}
    return { configuredExecutable, extensionPaths };
  }

  private resolveCliBinaryForProvider(
    provider: ActiveProviderId
  ): CliBinaryResolution | null {
    const inputs = this.getCliResolutionInputs();
    return resolveCliBinary(provider === 'codex' ? 'codex' : 'agy', inputs);
  }

  private promptMissingCliBinary(provider: ActiveProviderId): void {
    const isCodex = provider === 'codex';
    const message = isCodex
      ? 'Codex CLI ("codex") was not found in PATH, the OpenAI Codex extension bundle, or standard install locations. Install the Codex CLI (or set "chatgpt.cliExecutable") to use isolated Codex CLI sessions.'
      : 'Antigravity CLI ("agy") was not found in PATH or ~/.gemini/bin. Install the "agy" shell command from Antigravity to use isolated Antigravity CLI sessions.';
    const actionLabel = isCodex ? 'Install Codex CLI' : 'Install agy CLI';

    vscode.window.setStatusBarMessage(
      `$(warning) ${isCodex ? 'codex' : 'agy'} CLI not found`,
      5000
    );

    if (typeof vscode.window.showErrorMessage === 'function') {
      void Promise.resolve(
        vscode.window.showErrorMessage(message, { modal: true }, actionLabel)
      )
        .then((choice) => {
          if (choice !== actionLabel) return;
          if (!isCodex) {
            void Promise.resolve(
              vscode.commands.executeCommand?.('antigravity.installInPATH')
            ).then(undefined, () => {
              if (typeof vscode.env?.openExternal === 'function' && vscode.Uri?.parse) {
                void vscode.env.openExternal(vscode.Uri.parse('https://antigravity.google/'));
              }
            });
          } else if (typeof vscode.env?.openExternal === 'function' && vscode.Uri?.parse) {
            void vscode.env.openExternal(
              vscode.Uri.parse('https://developers.openai.com/codex/cli')
            );
          }
        })
        .catch(() => {});
    }
  }

  private resolveCliInvocationToken(
    binaryName: 'codex' | 'agy',
    resolved: CliBinaryResolution
  ): string {
    if (resolved.source === 'config' && resolved.executablePath) {
      const base = path.basename(resolved.executablePath);
      if (base && /^[A-Za-z0-9._-]+$/.test(base)) {
        const strippedWin =
          process.platform === 'win32' && /\.(exe|cmd|bat)$/i.test(base)
            ? base.slice(0, -4)
            : base;
        if (strippedWin.toLowerCase() === binaryName) {
          return binaryName;
        }
        return base;
      }
      // Custom configured path with spaces or special characters in its basename:
      // invoke the exact executable quoted for the active shell instead of falling back to bare PATH.
      const escaped = resolved.executablePath.replace(/"/g, '\\"');
      const shell = String((vscode.env as any)?.shell || '').toLowerCase();
      if (process.platform === 'win32' && (shell.includes('powershell') || shell.includes('pwsh'))) {
        return `& "${escaped}"`;
      }
      return `"${escaped}"`;
    }
    return binaryName;
  }

  private launchClaimedCliTerminal(
    provider: ActiveProviderId,
    meta: ProfileMetadata
  ): boolean {
    const inputs = this.getCliResolutionInputs();
    const binaryName = provider === 'codex' ? 'codex' : 'agy';
    const resolved = resolveCliBinary(binaryName, inputs);
    if (!resolved) {
      this.promptMissingCliBinary(provider);
      return false;
    }
    const invokeCmd = this.resolveCliInvocationToken(binaryName, resolved);
    const executableBasename =
      resolved.source === 'config' && resolved.executablePath
        ? path.basename(resolved.executablePath)
        : undefined;

    const providerTitle = provider === 'codex' ? 'Codex' : 'Antigravity';
    const isolated =
      provider === 'codex'
        ? prepareCodexCliHome(meta.id, inputs)
        : prepareAntigravityCliHome(meta.id, inputs);

    if (typeof vscode.window.createTerminal === 'function') {
      const term = vscode.window.createTerminal({
        name: `Charlier · ${providerTitle} (${meta.name})`,
        isTransient: true,
        env: isolated.env
      });
      this.onCliTerminalLaunched?.(term, provider);
      term.show?.(false);
      term.sendText?.(
        provider === 'codex' ? `${invokeCmd} --no-daemon` : invokeCmd,
        true
      );
      this.claimedTerminals.set(this.claimedTerminalKey(provider, meta.id), {
        terminal: term,
        provider,
        profileId: meta.id,
        profileName: meta.name,
        executableBasename
      });
      this.launchedCliTerminals.set(term, {
        provider,
        profileId: meta.id,
        profileName: meta.name,
        executableBasename
      });
      return true;
    }
    return false;
  }

  private async startTargetScopedReauth(
    provider: ActiveProviderId,
    targetMeta: ProfileMetadata
  ): Promise<void> {
    if (this.isAddingAccount) return;
    this.isAddingAccount = true;
    try {
      await this.autoSaveActiveBeforeSwitch(provider);
      this.pendingReauthTarget = {
        provider,
        profileId: targetMeta.id,
        email: targetMeta.email,
        accountId: targetMeta.accountId,
        startedAt: Date.now()
      };
      this.notifiedReauthRecoveryKeys.delete(`${provider}:${targetMeta.id}`);
      this.suppressUnsavedPromptUntil = Date.now() + 2500;

      if (provider === 'codex') {
        this.clearPendingCodexDrain(false);
        this.muteExternalWatcher?.(4000);
        this.cliCodexProfileId = null;
        this.vault.setActiveCodexProfileId(null);
        this.codexQuotaService.markLoggingOut();
        await this.codexVault.prepareNewLoginAsync({
          deferFileUnlink: false,
          liveMetric: this.codexQuotaService.getCachedMetric()
        });
        await this.codexQuotaService.hotSwapCodexAppServer(null);
        this.codexPanelOnAuthGate = true;
        this.codexVault.unlinkActiveAuthFileIfPresent?.();
        this.codexQuotaService.invalidateCache();
        this.suppressUnsavedPromptUntil = 0;
        this.onCredentialsMutated?.();
        this.shortenExternalWatcherMute?.(250);
        delete this.lastObservedFailoverPools.codex;
        await this.update(true);
        this.startAwaitingLoginWatch('codex', targetMeta.email);
        await vscode.commands
          .executeCommand('chatgpt.openSidebar')
          .then(undefined, () => {});

        vscode.window.setStatusBarMessage(
          `$(key) Ready to re-authenticate "${targetMeta.name}"...`,
          5000
        );
        // Non-blocking toast so `isAddingAccount` unlocks immediately instead of dropping
        // subsequent `+ Add Account` / re-login clicks while the toast stays open.
        void Promise.resolve(
          vscode.window.showInformationMessage(
            `Backed up your previous session. Sign back into Codex profile "${targetMeta.name}" (${targetMeta.email}) in the Codex sidebar or via "codex login".`,
            'Open Terminal (codex login)',
            'Got It'
          )
        ).then((action) => {
          if (
            action === 'Open Terminal (codex login)' &&
            typeof vscode.window.createTerminal === 'function'
          ) {
            const resolvedCodex = this.resolveCliBinaryForProvider('codex');
            if (!resolvedCodex) {
              this.promptMissingCliBinary('codex');
              return;
            }
            const term = vscode.window.createTerminal({
              name: `Charlier · Re-Auth (${targetMeta.name})`,
              env: resolvedCodex.pathOverride
            });
            this.onCliTerminalLaunched?.(term, 'codex');
            term.show?.();
            const invokeCodex = this.resolveCliInvocationToken('codex', resolvedCodex);
            term.sendText?.(`${invokeCodex} login`);
          }
        });
        return;
      }

      this.muteExternalWatcher?.(4000);
      this.cliAntigravityProfileId = null;
      const cachedSummary = this.quotaService.getCachedSummary();
      const agyLive = await this.vault.getLiveSessionInfoAsync();
      const prevEmail =
        (agyLive.email && agyLive.email !== 'Unknown' ? agyLive.email : undefined) ||
        (cachedSummary?.email && cachedSummary.email !== 'Unknown'
          ? cachedSummary.email
          : undefined) ||
        (this.lastFrame?.agy.live.email &&
        this.lastFrame.agy.live.email !== 'Unknown'
          ? this.lastFrame.agy.live.email
          : undefined);
      const liveMetric =
        cachedSummary &&
        cachedSummary.groups.length > 0 &&
        quotaMatchesIdentity(cachedSummary.email, prevEmail || agyLive.email)
          ? this.quotaService.parseMetrics(cachedSummary)
          : null;
      const sessionHint: Partial<LiveSessionInfo> = {
        email: prevEmail,
        authStatus:
          agyLive.authStatus ||
          cachedSummary?.authStatus ||
          this.lastFrame?.agy.live.authStatus,
        authErrorCode:
          agyLive.authErrorCode ||
          cachedSummary?.authErrorCode ||
          this.lastFrame?.agy.live.authErrorCode,
        authErrorMessage:
          agyLive.authErrorMessage ||
          cachedSummary?.authErrorMessage ||
          this.lastFrame?.agy.live.authErrorMessage,
        validationUrl:
          agyLive.validationUrl ||
          cachedSummary?.validationUrl ||
          this.lastFrame?.agy.live.validationUrl
      };
      (this.quotaService as any).markLoggingOut?.(prevEmail, 4000);
      await this.vault.prepareNewLoginAsync({ liveMetric, sessionHint });
      this.vault.saveState({ activeProfileId: null, lastUpdated: Date.now() });
      this.quotaService.invalidate();
      this.suppressUnsavedPromptUntil = 0;
      this.onCredentialsMutated?.();
      this.shortenExternalWatcherMute?.(250);
      await this.update(true);
      this.antigravityPanelOnAuthGate = true;
      this.startAwaitingLoginWatch('antigravity', prevEmail);

      await Promise.race([
        Promise.allSettled([
          vscode.commands
            .executeCommand('antigravity.internal.logout')
            .then(undefined, () =>
              vscode.commands.executeCommand('antigravity.signOut')
            ),
          vscode.commands
            .executeCommand('antigravity.prioritized.chat.open')
            .then(undefined, () =>
              vscode.commands.executeCommand('antigravity.panel.focus')
            )
        ]),
        new Promise((resolve) => setTimeout(resolve, 400))
      ]).catch(() => {});

      this.quotaService.invalidate();

      vscode.window.setStatusBarMessage(
        `$(key) Ready to re-authenticate "${targetMeta.name}"...`,
        5000
      );
      vscode.window.showInformationMessage(
        `Backed up your previous session. Sign back into Antigravity profile "${targetMeta.name}" (${targetMeta.email}) in the Antigravity sidebar.`
      );
    } catch (err: any) {
      vscode.window.showErrorMessage(
        `Failed to start re-authentication: ${err.message}`
      );
    } finally {
      this.isAddingAccount = false;
    }
  }

  private async performSwitch(
    profileId: string,
    provider: ActiveProviderId,
    cliOnly: boolean = false,
    switchOptions?: {
      isAutoFailover?: boolean;
      isTestCut?: boolean;
      autoFailoverReason?: string;
      forceImmediate?: boolean;
      origin?: 'cockpit' | 'external' | 'autopilot';
      skipCliClaimPrompt?: boolean;
      codexTriggerKind?: 'immediate' | 'boundary' | 'cut_now' | 'usage_limit';
      boundaryDrainedThreadIds?: string[];
      usageLimitChatThreadIds?: string[];
      usageLimitGoalThreadIds?: string[];
      isUsageLimitRecovery?: boolean;
      resumeAntigravityCascades?: Array<{
        cascadeId: string;
        daemon: { httpPort: number; pid?: number; csrfToken: string };
        reason?: 'usage_limit' | 'cut_now' | 'autopilot' | 'subagent_cut';
      }>;
      idleDaemonTaskCount?: number;
      skipSiblingDaemonPids?: Set<number>;
      coordinatedAntigravityCut?: 'cut_now' | 'usage_limit' | 'autopilot';
      localStoppedFiniteBgTasks?: number;
    }
  ): Promise<void> {
    const isAutoFailover = Boolean(switchOptions?.isAutoFailover);
    const autoFailoverReason = switchOptions?.autoFailoverReason;
    // Prune closed terminals before checking live CLI claims
    const liveClaimedIds = this.getClaimedProfileIds(provider);
    if (cliOnly && liveClaimedIds.has(profileId)) {
      const existingClaim = this.claimedTerminals.get(
        this.claimedTerminalKey(provider, profileId)
      );
      if (existingClaim) {
        existingClaim.terminal.show?.(false);
        const providerTitle = provider === 'codex' ? 'Codex' : 'Antigravity';
        vscode.window.setStatusBarMessage(
          `$(terminal) Focused active ${providerTitle} CLI terminal for "${existingClaim.profileName}"`,
          4000
        );
        return;
      }
    }

    const targetProfiles =
      provider === 'codex'
        ? this.codexVault.listProfiles()
        : this.vault.listProfiles();
    const targetMeta = targetProfiles.find((p) => p.id === profileId);

    if (
      isAutoFailover &&
      targetMeta &&
      (provider === 'codex'
        ? isCodexAuthGateStatus(targetMeta.authStatus)
        : isAntigravityAuthGateStatus(targetMeta.authStatus))
    ) {
      return;
    }

    if (
      cliOnly &&
      targetMeta &&
      targetMeta.authStatus === 'unverified'
    ) {
      if (typeof vscode.window.showWarningMessage === 'function') {
        const verifyChoice = await vscode.window.showWarningMessage(
          `Charlier: "${targetMeta.name}" (${targetMeta.email}) requires Google verification before Antigravity can use it. CLI Only is locked until verified. Switch the IDE to this account to complete verification first?`,
          { modal: true },
          'Switch IDE to Verify'
        );
        if (verifyChoice === 'Switch IDE to Verify') {
          await this.performSwitch(profileId, provider, false);
        }
      }
      return;
    }

    if (
      !cliOnly &&
      !isAutoFailover &&
      !switchOptions?.skipCliClaimPrompt &&
      liveClaimedIds.has(profileId) &&
      typeof vscode.window.showWarningMessage === 'function'
    ) {
      const claim = this.claimedTerminals.get(
        this.claimedTerminalKey(provider, profileId)
      );
      if (claim) {
        const providerTitle = provider === 'codex' ? 'Codex' : 'Antigravity';
        const cliChoice = await vscode.window.showWarningMessage(
          `Charlier: "${claim.profileName}" is currently claimed by an open ${providerTitle} CLI terminal. Focus that terminal or also switch the IDE onto "${claim.profileName}"?`,
          { modal: true },
          'Focus Claimed Terminal',
          'Switch IDE Anyway'
        );
        if (cliChoice === 'Focus Claimed Terminal') {
          claim.terminal.show?.(false);
          return;
        }
        if (cliChoice !== 'Switch IDE Anyway') {
          return;
        }
      }
    }

    if (
      !cliOnly &&
      !isAutoFailover &&
      targetMeta &&
      (targetMeta.authStatus === 'revoked' ||
        targetMeta.authStatus === 'expired') &&
      typeof vscode.window.showWarningMessage === 'function'
    ) {
      const choice = await vscode.window.showWarningMessage(
        `Charlier: "${targetMeta.name}" (${targetMeta.email}) appears signed out or revoked (${targetMeta.authErrorCode || targetMeta.authStatus}). Switching now will show a login screen until you re-authenticate.`,
        { modal: true },
        'Switch & Start Re-Login',
        'Switch Only (Manual Login)'
      );
      if (choice === 'Switch & Start Re-Login') {
        await this.startTargetScopedReauth(provider, targetMeta);
        return;
      }
      if (choice !== 'Switch Only (Manual Login)') {
        return;
      }
      this.pendingReauthTarget = {
        provider,
        profileId: targetMeta.id,
        email: targetMeta.email,
        accountId: targetMeta.accountId,
        startedAt: Date.now()
      };
      this.notifiedReauthRecoveryKeys.delete(`${provider}:${targetMeta.id}`);
    }

    if (
      cliOnly &&
      targetMeta &&
      (targetMeta.authStatus === 'revoked' ||
        targetMeta.authStatus === 'expired') &&
      typeof vscode.window.showWarningMessage === 'function'
    ) {
      const cliReauthChoice = await vscode.window.showWarningMessage(
        `Charlier: "${targetMeta.name}" (${targetMeta.email}) appears signed out or revoked (${targetMeta.authErrorCode || targetMeta.authStatus}). Launching an isolated CLI terminal may show a login prompt.`,
        { modal: true },
        'Launch CLI Anyway'
      );
      if (cliReauthChoice !== 'Launch CLI Anyway') {
        return;
      }
    }

    if (cliOnly) {
      if (provider === 'codex') {
        try {
          const codexProfiles = this.codexVault.listProfiles();
          const meta = codexProfiles.find((p) => p.id === profileId);
          if (!meta) {
            throw new Error(`Codex profile "${profileId}" does not exist.`);
          }
          const activeIdeId = this.vault.getState().activeCodexProfileId;
          const ideName =
            activeIdeId && activeIdeId !== meta.id
              ? codexProfiles.find((p) => p.id === activeIdeId)?.name || null
              : null;

          const launched = this.launchClaimedCliTerminal('codex', meta);
          if (!launched) {
            return;
          }
          vscode.window.setStatusBarMessage(
            `$(terminal) Launched isolated Codex CLI terminal for "${meta.name}"`,
            5000
          );
          vscode.window.showInformationMessage(
            `Launched isolated Codex CLI terminal for "${meta.name}" (${meta.email}).${
              ideName ? ` Your IDE stays on "${ideName}".` : ''
            }`
          );
          await this.update(true);

          if (!meta.cachedQuota?.updatedAt || Date.now() - meta.cachedQuota.updatedAt > 45000) {
            this.codexQuotaService
              .refreshProfileQuota(meta.id, this.codexVault, false)
              .then(() => this.scheduleUpdate(60, true))
              .catch(() => {});
          }
        } catch (err: any) {
          vscode.window.showErrorMessage(`Switch failed: ${err.message}`);
        }
        return;
      }

      try {
        const profiles = this.vault.listProfiles();
        const meta = profiles.find((p) => p.id === profileId);
        if (!meta) {
          throw new Error(`Profile "${profileId}" does not exist.`);
        }
        const activeIdeId = this.vault.getState().activeProfileId;
        const ideName =
          activeIdeId && activeIdeId !== meta.id
            ? profiles.find((p) => p.id === activeIdeId)?.name || null
            : null;

        const launched = this.launchClaimedCliTerminal('antigravity', meta);
        if (!launched) {
          return;
        }
        vscode.window.setStatusBarMessage(
          `$(terminal) Launched isolated Antigravity CLI terminal for "${meta.name}"`,
          5000
        );
        vscode.window.showInformationMessage(
          `Launched isolated Antigravity CLI terminal for "${meta.name}" (${meta.email}).${
            ideName ? ` Your IDE stays on "${ideName}".` : ''
          }`
        );
        await this.update(true);

        if (!meta.cachedQuota?.updatedAt || Date.now() - meta.cachedQuota.updatedAt > 45000) {
          this.quotaService
            .refreshInactiveProfile(meta, this.vault, false)
            .then(() => this.scheduleUpdate(60, true))
            .catch(() => {});
        }
      } catch (err: any) {
        vscode.window.showErrorMessage(`Switch failed: ${err.message}`);
      }
      return;
    }

    // Clear any queued drain only AFTER all modal guards (CLI Claimed / RE-AUTH) have been confirmed.
    if (provider === 'codex') {
      this.clearPendingCodexDrain(false);
      if (!switchOptions?.isTestCut) {
        this.pendingCodexUsageLimitChats.clear();
        this.pendingCodexUsageLimitGoals.clear();
        this.pendingCodexUsageLimitAt = 0;
      }
    } else {
      this.externalAgySyncSeq++;
      this.flushingAntigravityExternalSyncEmail = null;
      this.clearPendingAntigravityDrain(false);
      this.clearPendingAntigravityExternalSync(false);
    }

    this.suppressUnsavedPromptUntil = Date.now() + 3000;

    if (provider === 'codex') {
      try {
        this.muteExternalWatcher?.(4000);
        await this.autoSaveActiveBeforeSwitch('codex');
        const prevLiveInfo = this.codexVault.getLiveSessionInfo();
        const prevMatched = this.codexVault.findMatchingProfile(prevLiveInfo);
        const prevCodexHealth = (this.codexQuotaService as any).getActiveAuthHealth?.(prevLiveInfo);
        const outgoingCodexAuthStatus =
          prevCodexHealth?.authStatus ||
          prevLiveInfo?.authStatus ||
          prevMatched?.authStatus ||
          null;
        const outgoingCodexAuthMode =
          prevLiveInfo?.authMode || prevMatched?.authMode || null;
        const hasPrevCodexLive = Boolean(prevLiveInfo && typeof prevLiveInfo === 'object');
        const outgoingCodexSignedOut = Boolean(
          !prevMatched &&
            hasPrevCodexLive &&
            !prevLiveInfo.authMode &&
            prevLiveInfo.hasOAuthCreds === false &&
            !prevLiveInfo.email &&
            !prevLiveInfo.accountId
        );
        const forceCodexAuthGateRemount =
          this.codexPanelOnAuthGate ||
          outgoingCodexSignedOut ||
          (this.awaitingLoginProvider === 'codex' && this.isAwaitingNewLogin());
        const cachedActiveMetric = this.codexQuotaService.getCachedMetric();
        if (prevMatched && prevMatched.id !== profileId) {
          const existingDiskUpdatedAt = prevMatched.cachedQuota?.updatedAt || 0;
          const memUpdatedAt = cachedActiveMetric?.updatedAt || 0;
          if (cachedActiveMetric && memUpdatedAt >= existingDiskUpdatedAt) {
            this.codexVault.updateProfileCachedQuota(prevMatched.id, cachedActiveMetric);
          }
          if (
            isCodexAuthGateStatus(outgoingCodexAuthStatus) &&
            prevMatched.authStatus !== outgoingCodexAuthStatus
          ) {
            this.codexVault.updateProfileAuthHealth(prevMatched.id, {
              authStatus: outgoingCodexAuthStatus as 'revoked' | 'expired',
              authErrorCode:
                prevCodexHealth?.authErrorCode ||
                prevLiveInfo?.authErrorCode ||
                prevMatched.authErrorCode,
              authErrorMessage:
                prevCodexHealth?.authErrorMessage ||
                prevLiveInfo?.authErrorMessage ||
                prevMatched.authErrorMessage,
              authCheckedAt: Date.now()
            });
          }
        }

        const meta = await this.codexVault.switchProfile(profileId, cachedActiveMetric);
        this.codexQuotaService.primeActiveAccountKey(this.codexVault);
        this.cliCodexProfileId = null;
        this.vault.setActiveCodexProfileId(meta.id);
        this.onProfileBecameActiveInIde('codex', meta.id);
        this.codexQuotaService.invalidateCache();
        this.onCredentialsMutated?.();
        const targetCodexOnAuthGate = isCodexAuthGateStatus(meta.authStatus);
        if (targetCodexOnAuthGate) {
          this.codexPanelOnAuthGate = true;
        } else {
          if (this.awaitingLoginProvider === 'codex') {
            this.stopAwaitingLoginWatch();
          }
          if (
            this.pendingReauthTarget?.provider === 'codex' &&
            this.pendingReauthTarget.profileId !== meta.id
          ) {
            this.pendingReauthTarget = null;
          }
        }

        const triggerPostSwitchCodexRefresh = () => {
          const refreshTasks: Array<Promise<any>> = [
            this.codexQuotaService.refreshProfileQuota(meta.id, this.codexVault, true)
          ];
          if (prevMatched && prevMatched.id !== profileId) {
            refreshTasks.push(
              this.codexQuotaService.refreshProfileQuota(prevMatched.id, this.codexVault, false)
            );
          }
          Promise.allSettled(refreshTasks)
            .then(() => {
              this.onCredentialsMutated?.();
              this.scheduleUpdate(60, true);
            })
            .catch(() => {});
        };

        const config = vscode.workspace.getConfiguration('charlier');
        const useCodexSurgical = config.get<boolean>(
          'codexSurgicalReload',
          true
        );
        const codexMidTurnMode = config.get<CodexMidTurnBehavior>(
          'codexMidTurnBehavior',
          'smart'
        );
        const codexSwitchMode = config.get<CodexSwitchMode>(
          'codexSwitchMode',
          'smart'
        );
        const outgoingCodexPlan =
          prevMatched?.planOverride ||
          cachedActiveMetric?.plan ||
          prevMatched?.cachedQuota?.plan ||
          prevLiveInfo?.planTier ||
          null;
        const decodedTargetAuth = this.codexVault.readDecodedActiveAuth?.();
        const targetCodexPlan =
          meta.planOverride ||
          meta.cachedQuota?.plan ||
          decodedTargetAuth?.planTier ||
          this.codexVault.getLiveSessionInfo?.()?.planTier ||
          (meta.authMode === 'apikey' || decodedTargetAuth?.authMode === 'apikey'
            ? 'API_KEY'
            : null);
        const targetCodexAuthMode: 'chatgpt' | 'apikey' =
          meta.authMode ||
          decodedTargetAuth?.authMode ||
          (String(targetCodexPlan || '').toUpperCase() === 'API_KEY' ? 'apikey' : 'chatgpt');
        const isUsageLimitRecovery = Boolean(switchOptions?.isUsageLimitRecovery);
        const effectiveCodexTrigger: 'immediate' | 'boundary' | 'cut_now' | 'usage_limit' =
          isUsageLimitRecovery
            ? 'usage_limit'
            : switchOptions?.codexTriggerKind || 'immediate';
        const isCodexAuthGateTransition =
          forceCodexAuthGateRemount ||
          targetCodexOnAuthGate ||
          isCodexAuthGateStatus(outgoingCodexAuthStatus);
        const buildSwapOptsFn = (this.codexQuotaService as any).buildCodexHotSwapOptions;
        const codexSwapOptions: CodexHotSwapOptions =
          typeof buildSwapOptsFn === 'function'
            ? buildSwapOptsFn.call(this.codexQuotaService, {
                triggerKind: effectiveCodexTrigger,
                targetMode: targetCodexAuthMode,
                prevPlan: outgoingCodexPlan,
                targetPlan: targetCodexPlan,
                prevAuthMode: outgoingCodexAuthMode,
                prevAuthStatus: outgoingCodexAuthStatus,
                targetAuthStatus: meta.authStatus,
                wasSignedOut: forceCodexAuthGateRemount,
                isAutoFailover,
                drainedThreadIds: switchOptions?.boundaryDrainedThreadIds,
                usageLimitChatIds: switchOptions?.usageLimitChatThreadIds,
                usageLimitGoalIds: switchOptions?.usageLimitGoalThreadIds
              })
            : {
                continueActiveChats:
                  effectiveCodexTrigger !== 'boundary' &&
                  resolveCodexForcedCutAutoContinue(
                    codexMidTurnMode,
                    outgoingCodexPlan,
                    targetCodexPlan,
                    isUsageLimitRecovery,
                    false
                  ),
                skipStreamingProseChats:
                  String(codexMidTurnMode || 'smart').trim().toLowerCase() === 'smart' &&
                  !(isAutoFailover && !isUsageLimitRecovery),
                skipRegularChatInterrupt: effectiveCodexTrigger === 'boundary',
                remountUi: resolveCodexRemountNeeded(
                  codexSwitchMode,
                  outgoingCodexPlan,
                  targetCodexPlan,
                  meta.authStatus,
                  outgoingCodexAuthStatus,
                  outgoingCodexAuthMode,
                  targetCodexAuthMode,
                  forceCodexAuthGateRemount
                ),
                resumeGoalThreadIds: Array.from(
                  new Set([
                    ...(switchOptions?.boundaryDrainedThreadIds || []),
                    ...(switchOptions?.usageLimitChatThreadIds || []),
                    ...(switchOptions?.usageLimitGoalThreadIds || []),
                    ...(this.codexQuotaService.getObservedGoalThreadIds?.() || [])
                  ])
                ),
                retryUsageLimitChatThreadIds: switchOptions?.usageLimitChatThreadIds,
                isUsageLimitRecovery
              };
        const continueActiveChats = Boolean(codexSwapOptions.continueActiveChats);
        const remountCodexUi = Boolean(codexSwapOptions.remountUi);

        if (useCodexSurgical) {
          // Kick off surgical stdio hot-swap concurrently with Cockpit/Status Bar repaint
          // so the Codex sidebar starts transitioning in the exact same tick as Charlier.
          const swapPromise = this.codexQuotaService.hotSwapCodexAppServer(
            targetCodexAuthMode,
            codexSwapOptions
          );
          const [, swapStatus] = await Promise.all([this.update(true), swapPromise]);
          triggerPostSwitchCodexRefresh();
          if (swapStatus === 'swapped' || swapStatus === 'not-running') {
            if (!targetCodexOnAuthGate) {
              this.codexPanelOnAuthGate = false;
            }
            if (swapStatus === 'swapped' || isAutoFailover) {
              const hadBoundaryDrain = Boolean(
                !isUsageLimitRecovery &&
                  (effectiveCodexTrigger === 'boundary' ||
                    (switchOptions?.boundaryDrainedThreadIds &&
                      switchOptions.boundaryDrainedThreadIds.length > 0))
              );
              const codexCueDetail =
                swapStatus === 'swapped'
                  ? !remountCodexUi
                    ? isUsageLimitRecovery
                      ? continueActiveChats
                        ? 'ghost swap · recovered from 0% limit'
                        : 'ghost swap · 0% limit swapped cleanly'
                      : hadBoundaryDrain
                        ? 'ghost swap · turn finished cleanly'
                        : continueActiveChats
                          ? 'ghost swap · chats & Goals live'
                          : 'ghost swap · Goals live, open chat ready'
                    : isCodexAuthGateTransition
                      ? 'session reconnected'
                      : isUsageLimitRecovery
                        ? continueActiveChats
                          ? 'tier synced · recovered from 0% limit'
                          : 'tier synced · Goals live, chats paused'
                        : hadBoundaryDrain
                          ? 'tier synced · turn finished cleanly'
                          : continueActiveChats
                            ? 'tier synced · chats & Goals live'
                            : 'tier synced · Goals live, chats paused'
                  : 'CLI & next sidebar launch ready';
              const fullDetail =
                isAutoFailover && autoFailoverReason
                  ? `${autoFailoverReason} · ${codexCueDetail}`
                  : codexCueDetail;
              this.flashLiveCutCue(
                'codex',
                meta.name,
                fullDetail,
                isAutoFailover ? 'AUTO-CUT' : 'LIVE CUT',
                isAutoFailover ? 2600 : 2200
              );
            }
            vscode.window.setStatusBarMessage(
              `$(check) ${isAutoFailover ? 'Auto-cut' : 'Switched'} Codex to "${meta.name}" (${meta.email}) · ${
                swapStatus === 'swapped'
                  ? !remountCodexUi
                    ? 'Ghost-swapped live (zero reload)'
                    : isCodexAuthGateTransition
                      ? 'Session reconnected cleanly'
                      : 'Sidebar & CLI hot-swapped live'
                  : 'CLI & next sidebar launch ready'
              }`,
              4500
            );
            return;
          }
        } else {
          await this.update(true);
          triggerPostSwitchCodexRefresh();
        }

        vscode.window.setStatusBarMessage(
          `$(check) Switched Codex to "${meta.name}" (${meta.email})`,
          4000
        );

        await confirmAndReloadForProviderSwitch('codex', meta.name, {
          isFallbackFromSurgical: useCodexSurgical
        });
      } catch (err: any) {
        vscode.window.showErrorMessage(
          `Failed to switch Codex profile: ${err.message}`
        );
      } finally {
        this.shortenExternalWatcherMute?.(350);
      }
      return;
    }

    // Antigravity switch flow
    let mismatchRespawnPending = false;
    try {
      this.muteExternalWatcher?.(8000);
      const autoSaved = await this.autoSaveActiveBeforeSwitch('antigravity');
      const profiles = this.vault.listProfiles();
      const prevIdeAntigravityId =
        autoSaved?.id || this.vault.getState().activeProfileId;
      const cachedSummary = this.quotaService.getCachedSummary();
      const liveBefore = this.vault.getLiveSessionInfo?.();
      const outgoingByState = prevIdeAntigravityId
        ? profiles.find((p) => p.id === prevIdeAntigravityId)
        : undefined;
      const outgoingByLive = liveBefore?.email
        ? profiles.find((p) => p.email.toLowerCase() === liveBefore.email!.toLowerCase())
        : undefined;
      const outgoingBySummary = cachedSummary?.email
        ? profiles.find(
            (p) => p.email.toLowerCase() === cachedSummary.email!.toLowerCase()
          )
        : undefined;
      // Prefer live disk/keyring ground-truth email when state.activeProfileId is stale.
      const outgoing =
        (outgoingByLive &&
          (!outgoingByState ||
            outgoingByState.email.toLowerCase() !== outgoingByLive.email.toLowerCase()))
          ? outgoingByLive
          : outgoingByState || outgoingByLive || outgoingBySummary;
      const activeHealthBefore = (this.quotaService as any).getActiveAuthHealth?.(
        outgoing?.email || liveBefore?.email
      );
      const matchedSummaryAuthStatus =
        cachedSummary &&
        (!outgoing || quotaMatchesIdentity(cachedSummary.email, outgoing.email))
          ? cachedSummary.authStatus
          : undefined;
      // Prefer live verified health ('ok' or live auth status) over stale disk authStatus so
      // an already-healed session doesn't force an unnecessary auth-gate reconnect.
      const outgoingAuthStatus =
        activeHealthBefore?.authStatus ||
        matchedSummaryAuthStatus ||
        liveBefore?.authStatus ||
        outgoing?.authStatus ||
        null;
      const hasLiveBefore = Boolean(liveBefore && typeof liveBefore === 'object');
      const outgoingSignedOut = Boolean(
        hasLiveBefore &&
          liveBefore!.hasOAuthCreds === false &&
          !(cachedSummary && cachedSummary.groups?.length > 0 && cachedSummary.email)
      );
      const forceAuthGateReconnect =
        this.antigravityPanelOnAuthGate ||
        outgoingSignedOut ||
        (this.awaitingLoginProvider === 'antigravity' && this.isAwaitingNewLogin());

      if (
        outgoing &&
        outgoing.id !== profileId &&
        isAntigravityAuthGateStatus(outgoingAuthStatus) &&
        outgoing.authStatus !== outgoingAuthStatus
      ) {
        this.vault.updateProfileAuthHealth(outgoing.id, {
          authStatus: outgoingAuthStatus as 'revoked' | 'expired' | 'unverified',
          authErrorCode:
            activeHealthBefore?.authErrorCode ||
            cachedSummary?.authErrorCode ||
            liveBefore?.authErrorCode ||
            outgoing.authErrorCode,
          authErrorMessage:
            activeHealthBefore?.authErrorMessage ||
            cachedSummary?.authErrorMessage ||
            liveBefore?.authErrorMessage ||
            outgoing.authErrorMessage,
          validationUrl:
            activeHealthBefore?.validationUrl ||
            cachedSummary?.validationUrl ||
            liveBefore?.validationUrl ||
            outgoing.validationUrl,
          authCheckedAt: Date.now()
        });
      }

      if (
        outgoing &&
        cachedSummary &&
        cachedSummary.groups.length > 0 &&
        quotaMatchesIdentity(cachedSummary.email, outgoing.email)
      ) {
        const parsed = this.quotaService.parseMetrics(
          cachedSummary,
          outgoing.planOverride
        );
        this.writeAntigravityCachedQuotaIfFresher(outgoing, parsed);
      }

      if (
        targetMeta &&
        targetMeta.authStatus === 'unverified' &&
        !this.vault.getProfileRefreshToken(profileId)
      ) {
        const daemonSnap =
          (await (this.quotaService as any).peekDaemonIdentityAsync?.()) || null;
        const activeEmail =
          daemonSnap?.email ||
          cachedSummary?.email ||
          this.lastFrame?.agy.live.email;
        if (
          activeEmail &&
          activeEmail.toLowerCase() === targetMeta.email.toLowerCase()
        ) {
          this.cliAntigravityProfileId = null;
          this.vault.saveState({
            activeProfileId: targetMeta.id,
            lastUpdated: Date.now()
          });
          await this.update(true);
          await this.handleVerifyAccount(targetMeta.id);
          return;
        }

        const prevLive = await this.vault.getLiveSessionInfoAsync();
        const prevMetric =
          cachedSummary &&
          cachedSummary.groups.length > 0 &&
          quotaMatchesIdentity(cachedSummary.email, activeEmail || prevLive.email)
            ? this.quotaService.parseMetrics(cachedSummary)
            : null;
        (this.quotaService as any).markLoggingOut?.(activeEmail, 10000);
        await this.vault.prepareNewLoginAsync({
          liveMetric: prevMetric,
          sessionHint: {
            email: activeEmail || prevLive.email,
            authStatus: prevLive.authStatus || cachedSummary?.authStatus,
            validationUrl: prevLive.validationUrl || cachedSummary?.validationUrl
          }
        });
        this.cliAntigravityProfileId = null;
        this.vault.saveState({
          activeProfileId: targetMeta.id,
          lastUpdated: Date.now()
        });
        this.quotaService.invalidate();
        await this.update(true);
        this.antigravityPanelOnAuthGate = true;
        await Promise.race([
          Promise.allSettled([
            vscode.commands
              .executeCommand('antigravity.internal.logout')
              .then(undefined, () =>
                vscode.commands.executeCommand('antigravity.signOut')
              ),
            vscode.commands
              .executeCommand('antigravity.reconnect')
              .then(undefined, () => {}),
            vscode.commands
              .executeCommand('antigravity.prioritized.chat.open')
              .then(undefined, () =>
                vscode.commands.executeCommand('antigravity.panel.focus')
              )
          ]),
          new Promise((resolve) => setTimeout(resolve, 1200))
        ]).catch(() => {});
        this.startAwaitingLoginWatch('antigravity', activeEmail);
        await this.handleVerifyAccount(targetMeta.id, { skipWatchOverride: true });
        return;
      }

      const config = vscode.workspace.getConfiguration('charlier');
      const useSurgical = config.get<boolean>('antigravitySurgicalReload', true);
      const agySwitchMode = config.get<AntigravitySwitchMode>(
        'antigravitySwitchMode',
        'smart'
      );
      const agyMidTurnMode = config.get<AntigravityMidTurnBehavior>(
        'antigravityMidTurnBehavior',
        'smart'
      );
      const resumeAntigravityCascades = switchOptions?.resumeAntigravityCascades || [];
      const targetMetaIsAuthGate = isAntigravityAuthGateStatus(targetMeta?.authStatus);
      // Capture pre-switch agy version, MCP server count, and active workspace cascadeId
      // BEFORE mutating credentials/calling HasAuthToken so we adapt reconnect cleanly to
      // `agy <= 1.5.25` vs `>= 1.5.26`, wait past empty `newMcpSession()`, and reopen the
      // exact chat the user switched from instead of landing on blank New Chat.
      const hasAgyVersionDetector =
        typeof this.quotaService.detectAgyVersionAsync === 'function';
      const [agyVersionInfo, preSwitchMcpCount, capturedWorkspaceCascadeId] = useSurgical
        ? await Promise.all([
            hasAgyVersionDetector
              ? this.quotaService
                  .detectAgyVersionAsync()
                  .catch(() => ({ version: null, forcesSessionEpochReload: true }))
              : Promise.resolve({ version: null, forcesSessionEpochReload: false }),
            resumeAntigravityCascades.length > 0 &&
            typeof this.quotaService.getMcpServerCountSnapshot === 'function'
              ? this.quotaService
                  .getMcpServerCountSnapshot(resumeAntigravityCascades.map((c) => c.daemon))
                  .catch(() => 0)
              : Promise.resolve(0),
            !targetMetaIsAuthGate &&
            typeof this.quotaService.getMostRecentWorkspaceCascadeId === 'function'
              ? this.quotaService.getMostRecentWorkspaceCascadeId().catch(() => null)
              : Promise.resolve(null)
          ])
        : [{ version: null, forcesSessionEpochReload: false }, 0, null];

      const agyForcesEpochReloadPre = hasAgyVersionDetector
        ? agyVersionInfo.version === null || agyVersionInfo.forcesSessionEpochReload
        : agyVersionInfo.forcesSessionEpochReload;
      const coordinatedCutTrigger = switchOptions?.coordinatedAntigravityCut ?? null;
      const shouldEmitCoordinatedCut = Boolean(
        useSurgical &&
          coordinatedCutTrigger &&
          agyForcesEpochReloadPre &&
          !targetMetaIsAuthGate
      );
      const cutSignalId = shouldEmitCoordinatedCut
        ? `${this.failoverWindowId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
        : null;
      const cutFromEmail =
        outgoing?.email?.trim().toLowerCase() ||
        liveBefore?.email?.trim().toLowerCase() ||
        null;

      if (shouldEmitCoordinatedCut && cutSignalId && targetMeta?.email) {
        writeAntigravityCutSignal({
          id: cutSignalId,
          originWindowId: this.failoverWindowId,
          originPid: process.pid,
          fromEmail: cutFromEmail,
          targetEmail: targetMeta.email.trim().toLowerCase(),
          targetProfileName: targetMeta.name || targetMeta.email,
          triggerKind: coordinatedCutTrigger!,
          isAutoFailover,
          committed: false,
          createdAt: Date.now()
        });
      } else {
        clearAntigravityCutSignal();
      }

      let meta: ProfileMetadata;
      try {
        meta = await this.vault.switchProfile(profileId);
      } catch (switchErr) {
        if (cutSignalId) {
          clearAntigravityCutSignal(cutSignalId);
        }
        throw switchErr;
      }
      if (
        shouldEmitCoordinatedCut &&
        cutSignalId &&
        meta?.email &&
        !isAntigravityAuthGateStatus(meta.authStatus)
      ) {
        writeAntigravityCutSignal({
          id: cutSignalId,
          originWindowId: this.failoverWindowId,
          originPid: process.pid,
          fromEmail: cutFromEmail,
          targetEmail: meta.email.trim().toLowerCase(),
          targetProfileName: meta.name || meta.email,
          triggerKind: coordinatedCutTrigger!,
          isAutoFailover,
          committed: true,
          createdAt: Date.now()
        });
        const cleanupTimer = setTimeout(() => {
          this.cutSignalCleanupTimers.delete(cleanupTimer);
          clearAntigravityCutSignal(cutSignalId);
        }, ANTIGRAVITY_CUT_SIGNAL_MAX_MS + 1000);
        (cleanupTimer as any)?.unref?.();
        this.cutSignalCleanupTimers.add(cleanupTimer);
      } else if (cutSignalId) {
        clearAntigravityCutSignal(cutSignalId);
      }
      if (meta?.email) {
        this.lastHydratedAntigravityEmail = meta.email.trim().toLowerCase();
      }
      if (
        !this.linuxSecretToolWarned &&
        typeof (this.vault as any).isLinuxSecretToolMissing === 'function' &&
        (this.vault as any).isLinuxSecretToolMissing()
      ) {
        this.linuxSecretToolWarned = true;
        vscode.window.showWarningMessage(
          'Charlier: Linux D-Bus keyring is active, but "secret-tool" is not installed. Install "libsecret-tools" so agy picks up account switches cleanly.'
        );
      }
      this.cliAntigravityProfileId = null;
      this.onProfileBecameActiveInIde('antigravity', meta.id);
      this.quotaService.invalidate();
      this.onCredentialsMutated?.();
      const targetOnAuthGate = isAntigravityAuthGateStatus(meta.authStatus);
      if (targetOnAuthGate) {
        this.antigravityPanelOnAuthGate = true;
      } else {
        if (this.awaitingLoginProvider === 'antigravity') {
          this.stopAwaitingLoginWatch();
        }
        if (
          this.pendingReauthTarget?.provider === 'antigravity' &&
          this.pendingReauthTarget.profileId !== meta.id
        ) {
          this.pendingReauthTarget = null;
        }
      }

      // Refresh outgoing profile quota over Cloud Code HTTPS in the background so
      // any Gemini/Claude burn right before the switch is captured without blocking the switch!
      if (outgoing && outgoing.id !== meta.id) {
        const freshOutgoing =
          (typeof (this.vault as any).getProfile === 'function'
            ? this.vault.getProfile(outgoing.id)
            : this.vault.listProfiles?.().find((p) => p.id === outgoing.id)) || outgoing;
        this.quotaService
          .refreshInactiveProfile(freshOutgoing, this.vault, true)
          .then(() => this.scheduleUpdate(60, true))
          .catch(() => {});
      }

      const matchedSummaryPlan =
        cachedSummary &&
        cachedSummary.groups.length > 0 &&
        (!outgoing || quotaMatchesIdentity(cachedSummary.email, outgoing.email))
          ? cachedSummary.planTier
          : null;
      const outgoingPlan =
        outgoing?.planOverride ||
        matchedSummaryPlan ||
        outgoing?.cachedQuota?.plan ||
        null;
      const targetPlan = meta.planOverride || meta.cachedQuota?.plan || null;
      const isAuthGateTransition =
        forceAuthGateReconnect ||
        targetOnAuthGate ||
        isAntigravityAuthGateStatus(outgoingAuthStatus);
      const agyForcesEpochReload = hasAgyVersionDetector
        ? agyVersionInfo.version === null || agyVersionInfo.forcesSessionEpochReload
        : agyVersionInfo.forcesSessionEpochReload;
      const shouldReconnectUi = resolveAntigravityReconnectNeeded(
        agySwitchMode,
        outgoingPlan,
        targetPlan,
        meta.authStatus,
        outgoingAuthStatus,
        forceAuthGateReconnect,
        agyForcesEpochReload
      );
      const localHubPids =
        typeof (this.quotaService as any).getLocalHubPids === 'function'
          ? (this.quotaService as any).getLocalHubPids()
          : null;
      const localResumedCascade =
        localHubPids && localHubPids.size > 0
          ? resumeAntigravityCascades.find(
              (c) => typeof c.daemon?.pid === 'number' && localHubPids.has(c.daemon.pid)
            )
          : undefined;
      // On immediate `HasAuthToken` + `antigravity.reconnect`, trust `antigravity.reconnect`'s own
      // in-memory `workspaceState["lastConversationId"]` so blank New Chat (`/`), non-project chats
      // (`workspaces: []`), and any open chat stay intact; only force `openConversation(cid)` when
      // explicitly auto-resuming a local running/0% cascade, or as a fallback after a daemon respawn.
      const restoreCascadeId = !targetOnAuthGate
        ? localHubPids && localHubPids.size > 0
          ? localResumedCascade?.cascadeId || null
          : resumeAntigravityCascades[0]?.cascadeId || null
        : null;
      const respawnRestoreCascadeId = !targetOnAuthGate
        ? restoreCascadeId || capturedWorkspaceCascadeId || null
        : null;
      const shouldAutoResumeAgy = Boolean(
        resumeAntigravityCascades.length > 0 &&
          !targetOnAuthGate &&
          resolveAntigravityMidTurnAutoContinue(agyMidTurnMode, outgoingPlan, targetPlan)
      );
      const idleDaemonTaskCount = switchOptions?.idleDaemonTaskCount || 0;
      const daemonTaskCue =
        idleDaemonTaskCount > 0 ? ' · bg tasks reset by agy' : '';

      const mySwitchSeq = ++this.antigravitySwitchSeq;
      if (useSurgical) {
        const resumeReason: 'usage_limit' | 'cut_now' | 'autopilot' =
          switchOptions?.isUsageLimitRecovery
            ? 'usage_limit'
            : isAutoFailover
              ? 'autopilot'
              : 'cut_now';
        const onDaemonSynced = () => {
          if (this.disposed) return;
          if (this.vault.getState().activeProfileId !== meta.id) return;
          this.onCredentialsMutated?.();
          this.quotaService
            .getQuotaSummary(true)
            .then(() => {
              if (this.disposed) return;
              this.scheduleUpdate(60, true);
            })
            .catch(() => {});
        };
        // Shared per-window local hydration, reconnect, mismatch-respawn, and optimistic 80ms
        // MCP-ready auto-resume core (zero sibling fan-out; runs concurrently with Cockpit paint).
        const respawnStatus = await this.executeLocalAntigravityHydrationAndResume({
          targetEmail: meta.email,
          shouldReconnectUi,
          restoreCascadeId,
          respawnRestoreCascadeId,
          shouldAutoResume: shouldAutoResumeAgy,
          resumeCascades: resumeAntigravityCascades,
          resumeReason,
          preSwitchMcpCount,
          isSeqCurrent: () => mySwitchSeq === this.antigravitySwitchSeq,
          isStillValid: () =>
            mySwitchSeq === this.antigravitySwitchSeq &&
            this.vault.getState().activeProfileId === meta.id,
          onDaemonSynced,
          onBeforeMismatchRespawn: () => {
            mismatchRespawnPending = true;
            this.muteExternalWatcher?.(8000);
          },
          onMismatchRespawnDone: (fallbackStatus) => {
            mismatchRespawnPending = false;
            this.shortenExternalWatcherMute?.(350);
            if (fallbackStatus === 'budget-exhausted') {
              confirmAndReloadForProviderSwitch('antigravity', meta.name, {
                isFallbackFromSurgical: true,
                isBudgetGuard: true
              }).catch(() => {});
            } else if (fallbackStatus === 'failed') {
              confirmAndReloadForProviderSwitch('antigravity', meta.name, {
                isFallbackFromSurgical: true
              }).catch(() => {});
            } else if (fallbackStatus === 'respawned' && meta.authStatus !== 'unverified') {
              this.flashLiveCutCue('antigravity', meta.name, 'chats kept alive', 'RECONNECTED');
              vscode.window.setStatusBarMessage(
                `$(check) Switched Antigravity to "${meta.name}" (${meta.email}) · Daemon respawned cleanly`,
                4500
              );
            }
          },
          concurrentTask: this.update(true)
        });
        if (respawnStatus === 'budget-exhausted') {
          if (!targetOnAuthGate) {
            this.antigravityPanelOnAuthGate = false;
          }
          await confirmAndReloadForProviderSwitch('antigravity', meta.name, {
            isFallbackFromSurgical: true,
            isBudgetGuard: true
          });
          return;
        }
        if (
          respawnStatus === 'hydrated' ||
          respawnStatus === 'respawned' ||
          respawnStatus === 'not-running'
        ) {
          if (respawnStatus === 'not-running') {
            this.quotaService
              .refreshInactiveProfile(meta, this.vault, false)
              .then(() => this.scheduleUpdate(60, true))
              .catch(() => {});
          }
          if (meta.authStatus === 'unverified') {
            this.antigravityPanelOnAuthGate = true;
            this.startAwaitingLoginWatch('antigravity', undefined, 300000, { verifyOnly: true });
            vscode.window.setStatusBarMessage(
              `$(shield) Switched to "${meta.name}" (${meta.email}) · Complete Google verification to unlock quota`,
              5000
            );
            await vscode.commands
              .executeCommand('antigravity.prioritized.chat.open')
              .then(undefined, () =>
                vscode.commands.executeCommand('antigravity.panel.focus')
              )
              .then(undefined, () => {});
            return;
          }
          if (!targetOnAuthGate) {
            this.antigravityPanelOnAuthGate = false;
          }
          if (respawnStatus === 'hydrated') {
            const agyTierJump =
              resolveAntigravityReconnectNeeded(
                'smart',
                outgoingPlan,
                targetPlan,
                'ok',
                'ok',
                false,
                false
              );
            const agyDetailBase = shouldAutoResumeAgy
              ? 'resuming run after MCP ready'
              : shouldReconnectUi
                ? isAuthGateTransition
                  ? 'session reconnected'
                  : agyTierJump
                    ? 'tier & models synced'
                    : restoreCascadeId
                      ? 'live swap · chat restored'
                      : 'zero-kill reconnect'
                : 'zero-kill live swap';
            const agyDetail = `${agyDetailBase}${daemonTaskCue}`;
            this.flashLiveCutCue(
              'antigravity',
              meta.name,
              isAutoFailover && autoFailoverReason
                ? `${autoFailoverReason} · ${agyDetail}`
                : agyDetail,
              isAutoFailover ? 'AUTO-CUT' : 'LIVE CUT',
              isAutoFailover ? 2600 : 2200
            );
          } else if (respawnStatus === 'respawned') {
            const agyDetail = `chats kept alive${daemonTaskCue}`;
            this.flashLiveCutCue(
              'antigravity',
              meta.name,
              isAutoFailover && autoFailoverReason
                ? `${autoFailoverReason} · ${agyDetail}`
                : agyDetail,
              isAutoFailover ? 'AUTO-CUT' : 'RECONNECTED',
              isAutoFailover ? 2600 : 2200
            );
          } else if (isAutoFailover) {
            const agyDetail = 'CLI & next IDE launch ready';
            this.flashLiveCutCue(
              'antigravity',
              meta.name,
              autoFailoverReason ? `${autoFailoverReason} · ${agyDetail}` : agyDetail,
              'AUTO-CUT',
              2600
            );
          }
          const localStoppedBgCount = switchOptions?.localStoppedFiniteBgTasks || 0;
          if (
            localStoppedBgCount > 0 &&
            (respawnStatus === 'hydrated' || respawnStatus === 'respawned')
          ) {
            this.notifyStoppedFiniteBackgroundTasks(meta.name, localStoppedBgCount, {
              acrossWindows: false,
              alsoResumingChat: shouldAutoResumeAgy
            });
          }
          vscode.window.setStatusBarMessage(
            `$(check) ${isAutoFailover ? 'Auto-cut' : 'Switched'} Antigravity to "${meta.name}" (${meta.email}) · ${
              respawnStatus === 'hydrated'
                ? shouldAutoResumeAgy
                  ? 'Resuming stopped run after MCPs ready'
                  : shouldReconnectUi
                    ? isAuthGateTransition
                      ? 'Session reconnected cleanly'
                      : 'Session hot-swapped live'
                    : 'Hot-swapped live (zero daemon kill)'
                : respawnStatus === 'respawned'
                  ? 'Daemon respawned cleanly'
                  : 'CLI & next IDE launch ready'
            }${daemonTaskCue}`,
            4500
          );
          return;
        }
      } else {
        if (!targetOnAuthGate) {
          this.antigravityPanelOnAuthGate = false;
        }
        await this.update(true);
      }

      await confirmAndReloadForProviderSwitch('antigravity', meta.name, {
        isFallbackFromSurgical: useSurgical
      });
    } catch (err: any) {
      vscode.window.showErrorMessage(`Failed to switch profile: ${err.message}`);
    } finally {
      if (!mismatchRespawnPending) {
        this.shortenExternalWatcherMute?.(350);
      }
    }
  }

  public async handleSaveCurrent(
    providerOverride?: ActiveProviderId
  ): Promise<void> {
    const provider = providerOverride || this.selectedProvider;

    if (provider === 'codex') {
      const live = this.codexVault.getLiveSessionInfo();
      if (!live.email && !live.accountId && !live.hasOAuthCreds) {
        vscode.window.showWarningMessage(
          'No active Codex session found. Sign in to Codex first.'
        );
        return;
      }
      const existingCodex = this.codexVault.findMatchingProfile(live);
      const defaultName =
        existingCodex?.name ||
        (live.email
          ? live.email.includes('@')
            ? live.email.split('@')[0]
            : live.email
          : 'Codex Profile');

      const name = await vscode.window.showInputBox({
        title: 'Save OpenAI Codex Profile',
        prompt: live.email
          ? `Save active Codex account (${live.email}) to your Charlier vault`
          : 'Enter a Codex profile name',
        value: defaultName,
        validateInput: (value) =>
          !value || !value.trim() ? 'Name cannot be empty.' : null
      });

      if (!name) return;

      try {
        const cachedMetric =
          typeof (this.codexQuotaService as any).getCachedMetricForIdentity === 'function'
            ? (this.codexQuotaService as any).getCachedMetricForIdentity(live)
            : this.codexQuotaService.getCachedMetric();
        const activeHealth = (this.codexQuotaService as any).getActiveAuthHealth?.(live);
        const meta = this.codexVault.saveCurrentAsProfile(
          name.trim(),
          cachedMetric,
          activeHealth || undefined
        );
        this.clearCodexUnsavedDismissal(meta.accountId, meta.email);
        this.vault.setActiveCodexProfileId(meta.id);
        this.codexQuotaService.invalidateCache();
        await this.update(true);
        this.codexQuotaService
          .refreshProfileQuota(meta.id, this.codexVault)
          .then(() => {
            if (!this.disposed) {
              this.scheduleUpdate(40, true);
            }
          })
          .catch(() => {});
        vscode.window.setStatusBarMessage(
          `$(check) Saved Codex profile "${meta.name}" (${meta.email})`,
          4000
        );
      } catch (err: any) {
        vscode.window.showErrorMessage(
          `Failed to save Codex profile: ${err.message}`
        );
      }
      return;
    }

    const live = await this.vault.getLiveSessionInfoAsync();
    const cachedSummary = this.quotaService.getCachedSummary();
    const activeHealth = (this.quotaService as any).getActiveAuthHealth?.(
      live.email || cachedSummary?.email
    );
    const liveEmail =
      (live.email && live.email !== 'Unknown' ? live.email : undefined) ||
      (cachedSummary?.email && cachedSummary.email !== 'Unknown'
        ? cachedSummary.email
        : undefined) ||
      (live.hasOAuthCreds &&
      this.lastFrame?.agy.live.email &&
      this.lastFrame.agy.live.email !== 'Unknown'
        ? this.lastFrame.agy.live.email
        : undefined);
    if (!liveEmail && !live.hasOAuthCreds) {
      vscode.window.showWarningMessage(
        'No active Antigravity session found. Sign in to Antigravity first.'
      );
      return;
    }
    const existingProfile = liveEmail
      ? this.vault
          .listProfiles()
          .find((p) => p.email.toLowerCase() === liveEmail.toLowerCase())
      : undefined;
    const defaultName =
      existingProfile?.name ||
      (liveEmail
        ? liveEmail.includes('@')
          ? liveEmail.split('@')[0]
          : liveEmail
        : 'Profile');

    const name = await vscode.window.showInputBox({
      title: 'Save Antigravity Profile',
      prompt: liveEmail
        ? `Save active account (${liveEmail}) to your Charlier vault`
        : 'Enter a profile name',
      value: defaultName,
      validateInput: (value) =>
        !value || !value.trim() ? 'Name cannot be empty.' : null
    });

    if (!name) return;

    try {
      const resolvedAuthStatus =
        live.authStatus ||
        cachedSummary?.authStatus ||
        activeHealth?.authStatus ||
        this.lastFrame?.agy.live.authStatus;
      const liveMetric =
        !isAntigravityAuthGateStatus(resolvedAuthStatus) &&
        cachedSummary &&
        cachedSummary.groups.length > 0 &&
        quotaMatchesIdentity(cachedSummary.email, liveEmail)
          ? this.quotaService.parseMetrics(cachedSummary)
          : null;
      const sessionHint: Partial<LiveSessionInfo> = {
        email: liveEmail,
        authStatus: resolvedAuthStatus,
        authErrorCode:
          live.authErrorCode ||
          cachedSummary?.authErrorCode ||
          activeHealth?.authErrorCode ||
          this.lastFrame?.agy.live.authErrorCode,
        authErrorMessage:
          live.authErrorMessage ||
          cachedSummary?.authErrorMessage ||
          activeHealth?.authErrorMessage ||
          this.lastFrame?.agy.live.authErrorMessage,
        validationUrl:
          live.validationUrl ||
          cachedSummary?.validationUrl ||
          activeHealth?.validationUrl ||
          this.lastFrame?.agy.live.validationUrl
      };
      const meta = await this.vault.saveCurrentAsProfileAsync(
        name.trim(),
        liveMetric,
        sessionHint
      );
      if (meta.email && meta.email !== 'Unknown') {
        const lower = meta.email.toLowerCase();
        if (this.promptedEmails.delete(lower)) {
          this.persistPromptedUnsavedState();
        }
        this.sessionDismissedPromptKeys.delete(`antigravity:${lower}`);
      }
      this.quotaService.invalidate();
      await this.update(true);
      this.quotaService
        .getQuotaSummary(true)
        .then(() => {
          if (!this.disposed) {
            this.scheduleUpdate(40, true);
          }
        })
        .catch(() => {});
      vscode.window.setStatusBarMessage(
        `$(check) Saved profile "${meta.name}" (${meta.email})`,
        4000
      );
    } catch (err: any) {
      vscode.window.showErrorMessage(`Failed to save profile: ${err.message}`);
    }
  }

  public async handleAddAccount(
    providerOverride?: ActiveProviderId
  ): Promise<void> {
    if (this.isAddingAccount) return;
    this.isAddingAccount = true;
    this.suppressUnsavedPromptUntil = Date.now() + 2500;
    const provider = providerOverride || this.selectedProvider;

    if (provider === 'codex') {
      try {
        this.clearPendingCodexDrain(false);
        this.muteExternalWatcher?.(4000);
        vscode.window.setStatusBarMessage(
          '$(sync~spin) Backing up current Codex session and preparing new login...',
          2500
        );
        const liveBefore = this.codexVault.getLiveSessionInfo();
        const activeBefore = this.codexVault.findMatchingProfile(liveBefore);
        const activeHealthBefore = (this.codexQuotaService as any).getActiveAuthHealth?.(liveBefore);
        if (
          activeBefore &&
          (activeBefore.authStatus === 'revoked' ||
            activeBefore.authStatus === 'expired' ||
            activeHealthBefore?.authStatus === 'revoked' ||
            activeHealthBefore?.authStatus === 'expired')
        ) {
          this.pendingReauthTarget = {
            provider: 'codex',
            profileId: activeBefore.id,
            email: activeBefore.email,
            accountId: activeBefore.accountId,
            startedAt: Date.now()
          };
          this.notifiedReauthRecoveryKeys.delete(`codex:${activeBefore.id}`);
        } else {
          this.pendingReauthTarget = null;
        }

        const cachedMetric =
          typeof (this.codexQuotaService as any).getCachedMetricForIdentity === 'function'
            ? (this.codexQuotaService as any).getCachedMetricForIdentity(liveBefore)
            : this.codexQuotaService.getCachedMetric();
        this.cliCodexProfileId = null;
        this.vault.setActiveCodexProfileId(null);
        this.codexQuotaService.markLoggingOut();
        const { backedUpProfile, wasExisting } =
          await this.codexVault.prepareNewLoginAsync({
            deferFileUnlink: false,
            liveMetric: cachedMetric,
            authHealthHint: activeHealthBefore || undefined
          });

        // Revoke-free process replacement mounts /login without calling OpenAI /oauth/revoke
        await this.codexQuotaService.hotSwapCodexAppServer(null);
        this.codexPanelOnAuthGate = true;
        this.codexVault.unlinkActiveAuthFileIfPresent?.();

        this.codexQuotaService.invalidateCache();
        this.activeUnsavedCodexKey = null;
        this.suppressUnsavedPromptUntil = 0;
        this.onCredentialsMutated?.();
        this.shortenExternalWatcherMute?.(250);
        delete this.lastObservedFailoverPools.codex;
        await this.update(true);
        this.startAwaitingLoginWatch('codex', liveBefore.email);
        await vscode.commands
          .executeCommand('chatgpt.openSidebar')
          .then(undefined, () => {});
        this.codexQuotaService.ensureStdoutObserver?.();

        let headsUpCopy: string;
        const hadPriorCodexSessionOrProfiles = Boolean(
          liveBefore.email ||
            liveBefore.accountId ||
            liveBefore.hasOAuthCreds ||
            this.codexVault.listProfiles().length > 0
        );
        if (backedUpProfile && wasExisting) {
          headsUpCopy = `Refreshed "${backedUpProfile.name}" (${backedUpProfile.email}) in your Codex vault. Sign in with your next account in the Codex sidebar or via "codex login".`;
        } else if (backedUpProfile && !wasExisting) {
          headsUpCopy = `Auto-saved "${backedUpProfile.name}" (${backedUpProfile.email}) to your Codex vault. Sign in with your next account in the Codex sidebar or via "codex login".`;
        } else if (!hadPriorCodexSessionOrProfiles) {
          headsUpCopy =
            'Ready to sign in. Sign in with your account in the OpenAI Codex sidebar or via "codex login".';
        } else {
          headsUpCopy =
            'Session cleared. Sign in with your next account in the OpenAI Codex sidebar or via "codex login".';
        }

        vscode.window.setStatusBarMessage(
          '$(account) Ready for new OpenAI Codex login.',
          5000
        );
        Promise.resolve(
          vscode.window.showInformationMessage(
            headsUpCopy,
            'Open Terminal (codex login)',
            'Got It'
          )
        )
          .then((action) => {
            if (
              action === 'Open Terminal (codex login)' &&
              typeof vscode.window.createTerminal === 'function'
            ) {
              const resolvedCodex = this.resolveCliBinaryForProvider('codex');
              if (!resolvedCodex) {
                this.promptMissingCliBinary('codex');
                return;
              }
              const term = vscode.window.createTerminal({
                name: 'Charlier · Codex Login',
                env: resolvedCodex.pathOverride
              });
              this.onCliTerminalLaunched?.(term, 'codex');
              term.show();
              const invokeCodex = this.resolveCliInvocationToken('codex', resolvedCodex);
              term.sendText(`${invokeCodex} login`);
            }
          })
          .catch(() => {});
      } catch (err: any) {
        vscode.window.showErrorMessage(
          `Failed to prepare Codex login: ${err.message}`
        );
      } finally {
        this.isAddingAccount = false;
      }
      return;
    }

    try {
      this.muteExternalWatcher?.(4000);
      vscode.window.setStatusBarMessage(
        '$(sync~spin) Backing up current session and preparing new login...',
        2500
      );

      const cachedSummary = this.quotaService.getCachedSummary();
      const agyLiveBefore = await this.vault.getLiveSessionInfoAsync();
      const prevEmail =
        (agyLiveBefore.email && agyLiveBefore.email !== 'Unknown'
          ? agyLiveBefore.email
          : undefined) ||
        (cachedSummary?.email && cachedSummary.email !== 'Unknown'
          ? cachedSummary.email
          : undefined) ||
        (this.lastFrame?.agy.live.email &&
        this.lastFrame.agy.live.email !== 'Unknown'
          ? this.lastFrame.agy.live.email
          : undefined);
      const agyMatchedBefore = prevEmail
        ? this.vault
            .listProfiles()
            .find((p) => p.email.toLowerCase() === prevEmail.toLowerCase()) || null
        : null;
      const agyHealthBefore = (this.quotaService as any).getActiveAuthHealth?.(prevEmail);
      if (
        agyMatchedBefore &&
        (agyMatchedBefore.authStatus === 'revoked' ||
          agyMatchedBefore.authStatus === 'expired' ||
          agyHealthBefore?.authStatus === 'revoked' ||
          agyHealthBefore?.authStatus === 'expired')
      ) {
        this.pendingReauthTarget = {
          provider: 'antigravity',
          profileId: agyMatchedBefore.id,
          email: agyMatchedBefore.email,
          startedAt: Date.now()
        };
        this.notifiedReauthRecoveryKeys.delete(`antigravity:${agyMatchedBefore.id}`);
      } else {
        this.pendingReauthTarget = null;
      }

      const liveMetric =
        cachedSummary &&
        cachedSummary.groups.length > 0 &&
        quotaMatchesIdentity(cachedSummary.email, prevEmail)
          ? this.quotaService.parseMetrics(cachedSummary)
          : null;
      const sessionHint: Partial<LiveSessionInfo> = {
        email: prevEmail,
        authStatus:
          agyLiveBefore.authStatus ||
          cachedSummary?.authStatus ||
          agyHealthBefore?.authStatus ||
          this.lastFrame?.agy.live.authStatus,
        authErrorCode:
          agyLiveBefore.authErrorCode ||
          cachedSummary?.authErrorCode ||
          agyHealthBefore?.authErrorCode ||
          this.lastFrame?.agy.live.authErrorCode,
        authErrorMessage:
          agyLiveBefore.authErrorMessage ||
          cachedSummary?.authErrorMessage ||
          agyHealthBefore?.authErrorMessage ||
          this.lastFrame?.agy.live.authErrorMessage,
        validationUrl:
          agyLiveBefore.validationUrl ||
          cachedSummary?.validationUrl ||
          agyHealthBefore?.validationUrl ||
          this.lastFrame?.agy.live.validationUrl
      };

      this.cliAntigravityProfileId = null;
      delete this.lastObservedFailoverPools.antigravity;
      this.lastBurnedAntigravityPool = null;
      (this.quotaService as any).markLoggingOut?.(prevEmail, 4000);
      const { backedUpProfile, wasExisting } =
        await this.vault.prepareNewLoginAsync({ liveMetric, sessionHint });
      this.quotaService.invalidate();
      this.activeUnsavedAgyEmail = null;
      this.suppressUnsavedPromptUntil = 0;
      this.onCredentialsMutated?.();
      this.shortenExternalWatcherMute?.(250);
      await this.update(true);
      this.antigravityPanelOnAuthGate = true;
      this.startAwaitingLoginWatch('antigravity', prevEmail);

      await Promise.race([
        Promise.allSettled([
          vscode.commands
            .executeCommand('antigravity.internal.logout')
            .then(undefined, () =>
              vscode.commands.executeCommand('antigravity.signOut')
            ),
          vscode.commands
            .executeCommand('antigravity.prioritized.chat.open')
            .then(undefined, () =>
              vscode.commands.executeCommand('antigravity.panel.focus')
            )
        ]),
        new Promise((resolve) => setTimeout(resolve, 400))
      ]).catch(() => {});

      this.quotaService.invalidate();

      const agyRuntimePresent =
        (vscode.env?.appName || '').toLowerCase().includes('antigravity') ||
        Boolean(PROVIDER_RUNTIME_REGISTRY.antigravity?.isRunningOrActive?.());
      let headsUpCopy: string;
      const hadPriorAgySessionOrProfiles = Boolean(
        prevEmail ||
          agyLiveBefore.hasOAuthCreds ||
          this.vault.listProfiles().length > 0
      );
      if (backedUpProfile && wasExisting) {
        headsUpCopy = `Refreshed "${backedUpProfile.name}" (${backedUpProfile.email}) in your vault. Sign in with your next account in the Antigravity sidebar.`;
      } else if (backedUpProfile && !wasExisting) {
        headsUpCopy = `Auto-saved "${backedUpProfile.name}" (${backedUpProfile.email}) to your vault so nothing is lost. Sign in with your next account in the Antigravity sidebar.`;
      } else if (!hadPriorAgySessionOrProfiles) {
        headsUpCopy = agyRuntimePresent
          ? 'Ready to sign in. Sign in with your Google account in the Antigravity sidebar.'
          : 'Ready to sign in. Install or open Google Antigravity (or sign in via "agy") to connect your Google account.';
      } else {
        headsUpCopy = agyRuntimePresent
          ? 'Session cleared. Sign in with your Google account in the Antigravity sidebar.'
          : 'Session cleared. Open Google Antigravity (or run "agy") to sign in with your Google account.';
      }

      vscode.window.setStatusBarMessage(
        '$(account) Ready for new Antigravity login.',
        5000
      );
      vscode.window.showInformationMessage(headsUpCopy);
    } catch (err: any) {
      vscode.window.showErrorMessage(`Failed to prepare login: ${err.message}`);
    } finally {
      this.isAddingAccount = false;
    }
  }

  public async handleVerifyAccount(
    profileId?: string,
    options?: { skipWatchOverride?: boolean }
  ): Promise<void> {
    const profiles = this.vault.listProfiles();
    const target = profileId
      ? profiles.find((p) => p.id === profileId)
      : undefined;
    const matchesTarget = (email?: string | null) =>
      !target || quotaMatchesIdentity(target.email, email);
    const cachedSummary = this.quotaService.getCachedSummary();
    const activeHealth = (this.quotaService as any).getActiveAuthHealth?.(
      target?.email || cachedSummary?.email || this.lastFrame?.agy.live.email
    );
    const validationUrl =
      target?.validationUrl ||
      (matchesTarget(cachedSummary?.email)
        ? cachedSummary?.validationUrl
        : undefined) ||
      (matchesTarget(activeHealth?.email ?? this.lastFrame?.agy.live.email)
        ? activeHealth?.validationUrl
        : undefined) ||
      (matchesTarget(this.lastFrame?.agy.live.email)
        ? this.lastFrame?.agy.live.validationUrl
        : undefined);

    if (!options?.skipWatchOverride) {
      this.startAwaitingLoginWatch('antigravity', undefined, 300000, { verifyOnly: true });
    }

    await Promise.race([
      vscode.commands
        .executeCommand('antigravity.prioritized.chat.open')
        .then(undefined, () =>
          vscode.commands.executeCommand('antigravity.panel.focus')
        )
        .then(undefined, () => {}),
      new Promise((resolve) => setTimeout(resolve, 400))
    ]).catch(() => {});

    if (
      validationUrl &&
      /^https:\/\//i.test(validationUrl) &&
      typeof vscode.env?.openExternal === 'function'
    ) {
      await vscode.env
        .openExternal(vscode.Uri.parse(validationUrl))
        .then(undefined, () => {});
      vscode.window.setStatusBarMessage(
        '$(shield) Opened Google account verification in your browser...',
        5000
      );
      return;
    }

    const label = target
      ? `"${target.name}" (${target.email})`
      : this.lastFrame?.agy.live.email || 'your Google account';
    vscode.window.showInformationMessage(
      `Complete Google verification for ${label} in the Antigravity panel (click Verify and scan the QR code or confirm on your phone). Charlier will unlock quota automatically once verified.`
    );
  }

  private formatProfileDetailLine(
    cq: CachedQuotaMetric | undefined,
    planName: string,
    isActive: boolean
  ): string {
    const modeLabel = isActive ? 'Active' : 'Switch';
    const gWin = resolveAntigravityPoolWindows(cq, 'gemini');
    if (!cq || gWin.effectivePct === null) {
      return `${modeLabel}  ·  ${planName} Plan`;
    }

    const parts: string[] = [modeLabel];

    const gReset = gWin.effectiveReset
      ? this.quotaService.formatResetCompact(gWin.effectiveReset)
      : '';
    const gTag =
      gWin.has5h && gWin.has7d
        ? gWin.capWindow === '7d'
          ? '7d cap'
          : gWin.capWindow === '5h'
            ? '5h cap'
            : ''
        : gWin.has7d && !gWin.has5h
          ? '7d'
          : gWin.has5h && !gWin.has7d
            ? '5h'
            : '';
    const gMeta = [gTag, gReset && gWin.effectivePct < 100 ? gReset : '']
      .filter(Boolean)
      .join(' · ');
    parts.push(`Gemini ${gWin.effectiveText}${gMeta ? ` (${gMeta})` : ''}`);

    if (planName !== 'FREE') {
      const cWin = resolveAntigravityPoolWindows(cq, 'claude');
      if (cWin.effectivePct !== null) {
        const cReset = cWin.effectiveReset
          ? this.quotaService.formatResetCompact(cWin.effectiveReset)
          : '';
        const cTag =
          cWin.has5h && cWin.has7d
            ? cWin.capWindow === '7d'
              ? '7d cap'
              : cWin.capWindow === '5h'
                ? '5h cap'
                : ''
            : cWin.has7d && !cWin.has5h
              ? '7d'
              : cWin.has5h && !cWin.has7d
                ? '5h'
                : '';
        const cMeta = [cTag, cReset && cWin.effectivePct < 100 ? cReset : '']
          .filter(Boolean)
          .join(' · ');
        parts.push(`Claude ${cWin.effectiveText}${cMeta ? ` (${cMeta})` : ''}`);
      }
    }

    if (planName !== 'FREE' && cq.carbon && cq.carbon !== '--' && cq.carbon !== 'incl.') {
      const cbPct = parseInt(cq.carbon, 10);
      const cbReset = cq.carbonReset
        ? this.quotaService.formatResetCompact(cq.carbonReset)
        : '';
      if (cbPct === 0) {
        parts.push(`Carbon 0% (${cbReset ? cbReset : 'Depleted'})`);
      } else {
        const cbSuffix =
          cbReset && Number.isFinite(cbPct) && cbPct < 100 ? ` (${cbReset})` : '';
        parts.push(`Carbon ${cq.carbon}${cbSuffix}`);
      }
    }

    if (!isActive && cq.updatedAt) {
      parts.push(this.quotaService.formatTimeAgo(cq.updatedAt));
    }

    return parts.join('  ·  ');
  }

  private formatCodexProfileDetailLine(
    cq: CachedQuotaMetric | undefined,
    planName: string,
    isActive: boolean
  ): string {
    const modeLabel = isActive ? 'Active' : 'Switch';
    const layout = resolveCodexWindowLayout(cq, planName);
    if (!cq || (!layout.has5h && !layout.has7d)) {
      return `${modeLabel}  ·  ${planName} Plan`;
    }

    const parts: string[] = [modeLabel];

    if (layout.has5h) {
      const s5 =
        layout.reset5h && layout.pct5h !== null && layout.pct5h < 100
          ? ` (${layout.reset5h})`
          : '';
      const label5h = layout.singleWindowKind === 'primary' ? 'Primary' : '5h Pool';
      parts.push(`${label5h} ${layout.text5h}${s5}`);
    }

    if (layout.has7d) {
      const s7 =
        layout.reset7d && layout.pct7d !== null && layout.pct7d < 100
          ? ` (${layout.reset7d})`
          : '';
      const label7d = layout.singleWindowKind === 'daily' ? '24h Pool' : '7d Weekly';
      parts.push(`${label7d} ${layout.text7d}${s7}`);
    }

    if (typeof cq.codexResetCredits === 'number') {
      parts.push(`Reset Credits ${cq.codexResetCredits}`);
    }

    if (cq.updatedAt) {
      parts.push(formatTimeAgo(cq.updatedAt));
    }

    return parts.join('  ·  ');
  }

  private buildPoolRow(
    icon: string,
    poolLabel: string,
    pctStr: string | undefined,
    resetDisplayOrIso: string | undefined,
    modelScope: string,
    fallbackNote?: string,
    isPreformattedCountdown = false
  ): vscode.QuickPickItem {
    const pct = percentFromText(pctStr);
    if (pct !== null) {
      const frac = Math.max(0, Math.min(1, pct / 100));
      const meter = this.quotaService.renderLinenMeter(frac, 8);
      const resetStr = resetDisplayOrIso
        ? isPreformattedCountdown
          ? resetDisplayOrIso
          : this.quotaService.formatResetCompact(resetDisplayOrIso)
        : '';
      const paddedPct = `${pct}%`.padStart(4, ' ');

      let statusText: string;
      if (pct === 0) {
        statusText = resetStr
          ? `Depleted · Resets in ${resetStr}`
          : 'Depleted for window';
      } else if (pct === 100) {
        statusText = 'Full capacity';
      } else {
        statusText = resetStr ? `Resets in ${resetStr}` : 'Active';
      }

      return {
        label: `  $(${icon}) ${poolLabel.padEnd(18, ' ')} ${meter}  ${paddedPct}`,
        description: `${statusText}  ·  ${modelScope}`
      };
    }

    const badge = pctStr === 'incl.' ? 'INCL' : '--';
    return {
      label: `  $(${icon}) ${poolLabel.padEnd(18, ' ')} ▒▒▒▒▒▒▒▒  ${badge.padStart(4, ' ')}`,
      description:
        fallbackNote ||
        (pctStr === 'incl.'
          ? modelScope
          : `Usage unavailable · ${modelScope}`)
    };
  }

  public async showQuotaDetails(
    profileId?: string,
    providerOverride?: ActiveProviderId
  ): Promise<void> {
    const provider = providerOverride || this.selectedProvider;

    if (provider === 'codex') {
      await this.showCodexQuotaDetails(profileId);
      return;
    }

    // Read disk/memory state synchronously so the QuickPick opens at 0ms
    const profiles = this.vault.listProfiles();
    let live =
      this.vault.getLiveSessionInfo?.() ||
      this.lastFrame?.agy.live || {
        email: null,
        hasOAuthCreds: false,
        tokenExpiryDate: null,
        isExpired: false
      };
    const state = this.vault.getState();
    const target = profileId
      ? profiles.find((p) => p.id === profileId) || null
      : null;

    const isTargetActive = target
      ? this.cliAntigravityProfileId
        ? state.activeProfileId === target.id
        : Boolean(
            (live.email &&
              target.email.toLowerCase() === live.email.toLowerCase()) ||
              (!live.email && state.activeProfileId === target.id)
          )
      : true;

    const buildCachedAntigravityRows = (
      cached: CachedQuotaMetric | null | undefined,
      planLabel: string,
      emptyNote: string
    ): Array<vscode.QuickPickItem & { action?: string }> => {
      const rows: Array<vscode.QuickPickItem & { action?: string }> = [];
      if (cached && (cached.gemini !== '--' || cached.claudeGpt !== '--')) {
        const gWin = resolveAntigravityPoolWindows(cached, 'gemini');
        const geminiModelScope =
          planLabel === 'FREE' ? 'Hydrogen, Flash & Pro' : 'Hydrogen, Neon & Carbon';

        rows.push({
          label: 'GEMINI',
          kind: vscode.QuickPickItemKind.Separator
        });
        if (gWin.has5h && gWin.has7d) {
          rows.push(
            this.buildPoolRow(
              'pulse',
              '5-Hour Fast Pool',
              gWin.text5h,
              gWin.is5hCappedBy7d ? undefined : gWin.reset5h,
              gWin.is5hCappedBy7d ? `${geminiModelScope}  ·  Capped by 7d weekly limit` : geminiModelScope
            )
          );
          rows.push(
            this.buildPoolRow('calendar', '7-Day Weekly Pool', gWin.text7d, gWin.reset7d, geminiModelScope)
          );
        } else if (gWin.has7d) {
          rows.push(
            this.buildPoolRow('calendar', '7-Day Weekly Pool', gWin.text7d, gWin.reset7d, geminiModelScope)
          );
        } else if (gWin.has5h) {
          rows.push(
            this.buildPoolRow('pulse', '5-Hour Fast Pool', gWin.text5h, gWin.reset5h, geminiModelScope)
          );
        } else {
          rows.push(
            this.buildPoolRow('pulse', 'Quota Pool', gWin.effectiveText, gWin.effectiveReset, geminiModelScope)
          );
        }

        if (planLabel !== 'FREE') {
          const cWin = resolveAntigravityPoolWindows(cached, 'claude');

          rows.push({
            label: 'CLAUDE & GPT',
            kind: vscode.QuickPickItemKind.Separator
          });
          if (cWin.has5h && cWin.has7d) {
            rows.push(
              this.buildPoolRow(
                'pulse',
                '5-Hour Fast Pool',
                cWin.text5h,
                cWin.is5hCappedBy7d ? undefined : cWin.reset5h,
                cWin.is5hCappedBy7d ? 'Opus & Sonnet  ·  Capped by 7d weekly limit' : 'Opus & Sonnet'
              )
            );
            rows.push(
              this.buildPoolRow('calendar', '7-Day Weekly Pool', cWin.text7d, cWin.reset7d, 'Opus & Sonnet')
            );
          } else if (cWin.has7d) {
            rows.push(
              this.buildPoolRow('calendar', '7-Day Weekly Pool', cWin.text7d, cWin.reset7d, 'Opus & Sonnet')
            );
          } else if (cWin.has5h) {
            rows.push(
              this.buildPoolRow('pulse', '5-Hour Fast Pool', cWin.text5h, cWin.reset5h, 'Opus & Sonnet')
            );
          } else {
            rows.push(
              this.buildPoolRow('calendar', 'Quota Pool', cWin.effectiveText, cWin.effectiveReset, 'Opus & Sonnet')
            );
          }

          if (cached.carbon && cached.carbon !== '--' && cached.carbon !== 'incl.') {
            rows.push({
              label: 'GEMINI 4 CARBON',
              kind: vscode.QuickPickItemKind.Separator
            });
            rows.push(
              this.buildPoolRow(
                'flame',
                '7-Day Weekly Pool',
                cached.carbon,
                cached.carbonReset,
                `${planLabel === 'ULTRA' ? 'Ultra' : 'Pro'} allowance`
              )
            );
          }
        }
      } else {
        rows.push({
          label: `  $(info) ${emptyNote}`,
          description: 'Select Refresh below to pull live usage from Google'
        });
      }
      return rows;
    };

    if (!isTargetActive && target) {
      const targetNeedsReauth =
        target.authStatus === 'revoked' || target.authStatus === 'expired';
      let cached = targetNeedsReauth
        ? target.cachedQuota
        : healExpiredAntigravityMetric(
            target.cachedQuota,
            target.planOverride || target.cachedQuota?.plan || null
          );
      const qp = vscode.window.createQuickPick<vscode.QuickPickItem & { action?: string }>();
      let closed = false;

      const applyInactive = (syncing = false) => {
        if (closed || this.disposed) return;
        const planLabel = target.planOverride || cached?.plan || 'FREE';
        const timeAgo = cached?.updatedAt
          ? this.quotaService.formatTimeAgo(cached.updatedAt)
          : syncing
            ? 'syncing...'
            : 'not yet synced';
        const items: Array<vscode.QuickPickItem & { action?: string }> = [
          ...buildCachedAntigravityRows(
            cached,
            planLabel,
            syncing
              ? `Fetching latest usage for "${target.name}"...`
              : `No usage snapshot recorded for "${target.name}"`
          ),
          {
            label: 'ACTIONS',
            kind: vscode.QuickPickItemKind.Separator
          },
          {
            label: `  $(sync) Refresh "${target.name}" usage now`,
            description: 'Pull live quota limits in background without switching',
            action: 'refreshInactive'
          },
          {
            label: `  $(arrow-swap) Switch to "${target.name}"`,
            description: `Activate ${target.email}`,
            action: 'switch'
          }
        ];
        qp.title = `Charlier · ${target.name} (${planLabel} Plan)`;
        qp.placeholder = `${target.email}  ·  ${
          syncing ? 'Refreshing live snapshot...' : `Updated ${timeAgo}`
        }  ·  Select an action or press Esc`;
        qp.items = items;
      };

      const runInactiveRefresh = (force: boolean) => {
        qp.busy = true;
        applyInactive(true);
        void this.quotaService
          .refreshInactiveProfile(target, this.vault, force)
          .then((refreshed) => {
            const refreshedMetric = targetNeedsReauth
              ? refreshed
              : healExpiredAntigravityMetric(
                  refreshed,
                  target.planOverride || refreshed?.plan || null
                );
            if (refreshedMetric) {
              cached = refreshedMetric;
              this.scheduleUpdate(60, true);
              if (force) {
                vscode.window.setStatusBarMessage(
                  `$(check) Updated usage snapshot for "${target.name}".`,
                  3000
                );
              }
            } else if (force) {
              vscode.window.showWarningMessage(
                `Could not refresh "${target.name}" right now. Showing last saved snapshot.`
              );
            }
          })
          .catch(() => {})
          .finally(() => {
            if (!closed && !this.disposed) {
              qp.busy = false;
              applyInactive(false);
            }
          });
      };

      qp.onDidAccept(async () => {
        const choice = qp.selectedItems[0];
        if (!choice?.action) return;
        if (choice.action === 'refreshInactive') {
          runInactiveRefresh(true);
          return;
        }
        qp.hide();
        if (choice.action === 'switch') {
          await this.handleSwitch(target.id, 'antigravity');
        }
      });
      qp.onDidHide(() => {
        closed = true;
        qp.dispose();
      });

      const needsBgRefresh =
        !cached || !cached.updatedAt || Date.now() - cached.updatedAt > 45_000;
      applyInactive(needsBgRefresh);
      qp.show();
      if (needsBgRefresh) {
        runInactiveRefresh(false);
      }
      return;
    }

    // Active Antigravity profile: open synchronously at 0ms from cached daemon/vault snapshot,
    // then refresh live daemon telemetry in the background without blocking QuickPick open.
    const resolveActiveProf = (): ProfileMetadata | null =>
      target ||
      (live.email
        ? profiles.find((p) => p.email.toLowerCase() === live.email!.toLowerCase()) || null
        : null);

    let currentQuota: QuotaSummary | null =
      this.quotaService.getCachedSummary() || this.lastFrame?.agy.quota || null;
    const qp = vscode.window.createQuickPick<vscode.QuickPickItem & { action?: string }>();
    let closed = false;

    const applyActive = (syncing = false) => {
      if (closed || this.disposed) return;
      const activeProf = resolveActiveProf();
      const targetEmail = activeProf?.email || live.email || currentQuota?.email || '';
      const validQuota =
        currentQuota &&
        currentQuota.groups.length > 0 &&
        (!currentQuota.email ||
          !targetEmail ||
          quotaMatchesIdentity(currentQuota.email, targetEmail))
          ? currentQuota
          : null;

      const unverifiedTarget =
        (activeProf?.authStatus === 'unverified' ? activeProf : null) ||
        (live.email
          ? profiles.find(
              (p) =>
                p.email.toLowerCase() === live.email!.toLowerCase() &&
                p.authStatus === 'unverified'
            ) || null
          : null);
      const isUnverified = Boolean(
        live.authStatus === 'unverified' ||
          currentQuota?.authStatus === 'unverified' ||
          unverifiedTarget
      );

      const planTier = (
        activeProf?.planOverride ||
        validQuota?.planTier ||
        activeProf?.cachedQuota?.plan ||
        'FREE'
      ).toUpperCase();
      const activeTitleName =
        activeProf?.name ||
        (live.email ? live.email.split('@')[0] : 'Active Session');

      const items: Array<vscode.QuickPickItem & { action?: string }> = [];

      if (validQuota) {
        const liveAccountHasDualWindow = validQuota.groups.some((g) =>
          (g.buckets || []).some((b) => b.window === '5h')
        );
        for (const group of validQuota.groups) {
          const lowerGroup = group.displayName.toLowerCase();
          const isArgon = lowerGroup.includes('argon');
          const isCarbon = lowerGroup.includes('carbon');
          const isClaudeGpt =
            lowerGroup.includes('claude') || lowerGroup.includes('gpt');
          const isGemini = lowerGroup.includes('gemini') && !isCarbon && !isArgon;
          const isExtraPool = isCarbon || (!isArgon && !isClaudeGpt && !isGemini);

          if (isArgon || (planTier === 'FREE' && (isExtraPool || isClaudeGpt))) {
            continue;
          }

          const groupHeader = isCarbon
            ? 'GEMINI 4 CARBON'
            : isClaudeGpt
              ? 'CLAUDE & GPT'
              : isGemini
                ? 'GEMINI'
                : (group.displayName || 'EXTRA POOL').toUpperCase();

          items.push({
            label: groupHeader,
            kind: vscode.QuickPickItemKind.Separator
          });

          const orderedBuckets = [...group.buckets].sort((a, b) =>
            a.window === '5h' && b.window !== '5h'
              ? -1
              : b.window === '5h' && a.window !== '5h'
                ? 1
                : 0
          );

          const hasEnabledBucket = orderedBuckets.some((b) => !b.disabled);
          const groupHasActive5h = orderedBuckets.some(
            (b) => b.window === '5h' && !b.disabled && percentFromFraction(b.remainingFraction) !== null
          );
          const groupWeeklyBucket =
            orderedBuckets.find((b) => b.window === 'weekly') ||
            orderedBuckets.find((b) => b.window !== '5h');
          const groupWeeklyDepleted =
            Boolean(groupWeeklyBucket && !groupWeeklyBucket.disabled) &&
            percentFromFraction(groupWeeklyBucket?.remainingFraction) === 0;
          const groupModelScope = isExtraPool
            ? `${planTier === 'ULTRA' ? 'Ultra' : 'Pro'} allowance`
            : isClaudeGpt
              ? 'Opus & Sonnet'
              : planTier === 'FREE'
                ? 'Hydrogen, Flash & Pro'
                : 'Hydrogen, Neon & Carbon';
          if (
            !isExtraPool &&
            !groupHasActive5h &&
            groupWeeklyDepleted &&
            (orderedBuckets.some((b) => b.window === '5h') ||
              (planTier !== 'FREE' && liveAccountHasDualWindow))
          ) {
            items.push(
              this.buildPoolRow(
                'pulse',
                '5-Hour Fast Pool',
                '0%',
                undefined,
                `${groupModelScope}  ·  Capped by 7d weekly limit`
              )
            );
          }
          for (const bucket of orderedBuckets) {
            if (bucket.disabled && hasEnabledBucket) {
              continue;
            }
            const is5h = bucket.window === '5h';
            if (is5h && groupWeeklyDepleted && percentFromFraction(bucket.remainingFraction) === null) {
              continue;
            }
            const windowTitle = is5h ? '5-Hour Fast Pool' : '7-Day Weekly Pool';
            const icon = isExtraPool ? 'flame' : is5h ? 'pulse' : 'calendar';
            const modelScope = groupModelScope;

            if (bucket.disabled) {
              items.push(
                this.buildPoolRow(icon, windowTitle, '--', undefined, modelScope)
              );
            } else {
              const percent = percentFromFraction(bucket.remainingFraction);
              const pctStr = percent === null ? '--' : `${percent}%`;
              items.push(
                this.buildPoolRow(
                  icon,
                  windowTitle,
                  pctStr,
                  bucket.resetTime,
                  modelScope
                )
              );
            }
          }
        }
      } else if (isUnverified) {
        items.push({
          label: '  $(shield) Google verification required',
          description: 'Complete verification in Antigravity to unlock live quota',
          action: 'verifyAccount'
        });
      } else if (
        activeProf?.cachedQuota &&
        (activeProf.cachedQuota.gemini !== '--' ||
          activeProf.cachedQuota.claudeGpt !== '--')
      ) {
        const activeNeedsReauth =
          activeProf.authStatus === 'revoked' || activeProf.authStatus === 'expired';
        items.push(
          ...buildCachedAntigravityRows(
            activeNeedsReauth
              ? activeProf.cachedQuota
              : healExpiredAntigravityMetric(activeProf.cachedQuota, planTier),
            planTier,
            'No usage snapshot recorded'
          )
        );
      } else {
        items.push({
          label: syncing
            ? '  $(sync~spin) Querying local Antigravity daemon...'
            : '  $(info) No active quota reported by daemon',
          description: syncing
            ? 'Pulling live quota windows'
            : 'Click Refresh below once Antigravity finishes syncing'
        });
      }

      items.push({
        label: 'ACTIONS',
        kind: vscode.QuickPickItemKind.Separator
      });
      if (isUnverified) {
        items.push({
          label: '  $(shield) Verify Account now',
          description: 'Open Google verification flow',
          action: 'verifyAccount'
        });
      }
      items.push({
        label: '  $(sync) Refresh live telemetry',
        description: 'Query local Antigravity daemon in place',
        action: 'refreshActive'
      });

      qp.title = `Charlier · ${activeTitleName} (${planTier} Plan · Active)`;
      qp.placeholder = `${targetEmail ? `${targetEmail}  ·  ` : ''}${
        syncing ? 'Refreshing live daemon telemetry...' : 'Live daemon telemetry'
      }  ·  Press Esc to close`;
      qp.items = items;
    };

    const runActiveRefresh = (force: boolean) => {
      qp.busy = true;
      applyActive(true);
      void Promise.all([
        this.vault.getLiveSessionInfoAsync().catch(() => live),
        this.quotaService.getQuotaSummary(force).catch(() => null)
      ])
        .then(([freshLive, freshQuota]) => {
          if (freshLive) live = freshLive;
          if (freshQuota) currentQuota = freshQuota;
          const activeProf = resolveActiveProf();
          if (
            activeProf &&
            currentQuota &&
            currentQuota.groups.length > 0 &&
            currentQuota.email &&
            quotaMatchesIdentity(currentQuota.email, activeProf.email)
          ) {
            const parsed = this.quotaService.parseMetrics(
              currentQuota,
              activeProf.planOverride
            );
            if (this.writeAntigravityCachedQuotaIfFresher(activeProf, parsed)) {
              activeProf.cachedQuota = parsed;
            }
            this.scheduleUpdate(60, true);
          }
        })
        .catch(() => {})
        .finally(() => {
          if (!closed && !this.disposed) {
            qp.busy = false;
            applyActive(false);
          }
        });
    };

    qp.onDidAccept(async () => {
      const picked = qp.selectedItems[0];
      if (!picked?.action) return;
      if (picked.action === 'refreshActive') {
        runActiveRefresh(true);
        return;
      }
      qp.hide();
      if (picked.action === 'verifyAccount') {
        const activeProf = resolveActiveProf();
        await this.handleVerifyAccount(activeProf?.id || target?.id);
      }
    });
    qp.onDidHide(() => {
      closed = true;
      qp.dispose();
    });

    const summaryAgeMs = currentQuota?.fetchedAt
      ? Date.now() - currentQuota.fetchedAt
      : Infinity;
    const needsBgRefresh =
      !currentQuota ||
      currentQuota.groups.length === 0 ||
      summaryAgeMs > 15_000;
    applyActive(needsBgRefresh);
    qp.show();
    if (needsBgRefresh) {
      runActiveRefresh(false);
    }
  }

  private buildCodexWindowQuickPickRows(
    cached: CachedQuotaMetric | null | undefined,
    planLabel: string
  ): Array<vscode.QuickPickItem & { action?: string }> {
    const layout = resolveCodexWindowLayout(cached, planLabel);
    const rows: Array<vscode.QuickPickItem & { action?: string }> = [
      {
        label: 'OPENAI CODEX RATE WINDOWS',
        kind: vscode.QuickPickItemKind.Separator
      }
    ];

    if (!layout.has5h && layout.has7d) {
      const isDaily = layout.singleWindowKind === 'daily';
      rows.push(
        this.buildPoolRow(
          'calendar',
          isDaily ? '24-Hour Pool' : '7-Day Weekly Pool',
          layout.text7d,
          layout.reset7d,
          isDaily ? 'Daily Codex allowance' : 'Weekly Codex allowance',
          undefined,
          true
        )
      );
    } else if (layout.has5h && !layout.has7d) {
      const isPrimary = layout.singleWindowKind === 'primary';
      rows.push(
        this.buildPoolRow(
          'pulse',
          isPrimary ? 'Primary Allowance Pool' : '5-Hour Primary Pool',
          layout.text5h,
          layout.reset5h,
          'GPT-5.4 / Codex Agent',
          undefined,
          true
        )
      );
    } else {
      rows.push(
        this.buildPoolRow(
          'pulse',
          '5-Hour Primary Pool',
          layout.text5h,
          layout.reset5h,
          'GPT-5.4 / Codex Agent',
          undefined,
          true
        ),
        this.buildPoolRow(
          'calendar',
          '7-Day Weekly Pool',
          layout.text7d,
          layout.reset7d,
          'Weekly Codex allowance',
          undefined,
          true
        )
      );
    }

    const hasCodexPools = layout.has5h || layout.has7d;
    if (cached?.codexCodeReview && cached.codexCodeReview !== '--') {
      rows.push(
        this.buildPoolRow(
          'git-pull-request',
          'Code Review Pool',
          cached.codexCodeReview,
          cached.codexCodeReviewReset,
          'Automated PR reviews',
          undefined,
          true
        )
      );
    } else if (
      planLabel !== 'FREE' &&
      planLabel !== 'GO' &&
      planLabel !== 'API_KEY' &&
      hasCodexPools
    ) {
      rows.push({
        label: '  $(git-pull-request) Code Review Pool           [ Included ]',
        description: 'PR review allowance · On demand'
      });
    }

    if (typeof cached?.codexResetCredits === 'number') {
      rows.push({
        label: 'CREDITS & ALLOWANCE',
        kind: vscode.QuickPickItemKind.Separator
      });
      rows.push({
        label: `  $(zap) Reset Credits Available       ${cached.codexResetCredits}`,
        description: 'Rate-limit reset credits on this Codex account'
      });
    }

    return rows;
  }

  private async showCodexQuotaDetails(profileId?: string): Promise<void> {
    const profiles = this.codexVault.listProfiles();
    const live = this.codexVault.getLiveSessionInfo();
    const activeProf = this.codexVault.findMatchingProfile(live);
    const target = profileId
      ? profiles.find((p) => p.id === profileId) || activeProf
      : activeProf || profiles[0] || null;

    if (!target) {
      if (live.email || live.accountId) {
        const liveHealth = (this.codexQuotaService as any).getActiveAuthHealth?.(live);
        const liveIsStale =
          live.authStatus === 'revoked' ||
          live.authStatus === 'expired' ||
          liveHealth?.authStatus === 'revoked' ||
          liveHealth?.authStatus === 'expired';
        const initialRaw =
          this.codexQuotaService.getCachedMetric() ||
          this.lastFrame?.codex.metrics ||
          undefined;
        let cached = codexMetricForDisplay(
          liveIsStale ? initialRaw : healExpiredCodexMetric(initialRaw),
          live.authMode
        );
        const qp = vscode.window.createQuickPick<vscode.QuickPickItem & { action?: string }>();
        let closed = false;

        const applyUnsaved = (syncing = false) => {
          if (closed || this.disposed) return;
          const planLabel = (cached?.plan || live.planTier || 'FREE').toUpperCase();
          const items: Array<vscode.QuickPickItem & { action?: string }> = [
            ...this.buildCodexWindowQuickPickRows(cached, planLabel),
            {
              label: 'ACTIONS',
              kind: vscode.QuickPickItemKind.Separator
            },
            {
              label: '  $(add) Save active Codex session to Vault',
              description: live.email || live.accountId || '',
              action: 'saveCodex'
            },
            {
              label: '  $(sync) Refresh live usage now',
              description: 'Query live chatgpt.com/backend-api/wham/usage',
              action: 'refreshUnsaved'
            }
          ];
          qp.title = `Charlier · Codex · ${live.email || 'Active'} (${planLabel} Plan · Unsaved)`;
          qp.placeholder = `${live.email || ''}  ·  ${
            syncing ? 'Refreshing live wham/usage...' : 'Unsaved active session'
          }  ·  Select an action or press Esc`;
          qp.items = items;
        };

        const runUnsavedRefresh = (force: boolean) => {
          qp.busy = true;
          applyUnsaved(true);
          void this.codexQuotaService
            .getActiveQuotaSummary(this.codexVault, force)
            .then((activeRes) => {
              if (activeRes?.metric) {
                cached = codexMetricForDisplay(
                  liveIsStale
                    ? activeRes.metric
                    : healExpiredCodexMetric(activeRes.metric),
                  live.authMode
                );
                this.scheduleUpdate(60, true);
              }
            })
            .catch(() => {})
            .finally(() => {
              if (!closed && !this.disposed) {
                qp.busy = false;
                applyUnsaved(false);
              }
            });
        };

        qp.onDidAccept(async () => {
          const choice = qp.selectedItems[0];
          if (!choice?.action) return;
          if (choice.action === 'refreshUnsaved') {
            runUnsavedRefresh(true);
            return;
          }
          qp.hide();
          if (choice.action === 'saveCodex') {
            await this.handleSaveCurrent('codex');
          }
        });
        qp.onDidHide(() => {
          closed = true;
          qp.dispose();
        });

        const needsBgRefresh =
          live.authMode !== 'apikey' &&
          (!cached || !cached.updatedAt || Date.now() - cached.updatedAt > 15_000);
        applyUnsaved(needsBgRefresh);
        qp.show();
        if (needsBgRefresh) {
          runUnsavedRefresh(false);
        }
        return;
      }
      vscode.window.showInformationMessage(
        'No saved Codex profiles found. Save your active Codex session first.'
      );
      return;
    }

    const isTargetActive = Boolean(activeProf && activeProf.id === target.id);
    const targetNeedsReauth =
      target.authStatus === 'revoked' || target.authStatus === 'expired';
    const liveActiveMetric = isTargetActive
      ? this.codexQuotaService.getCachedMetric() ||
        this.lastFrame?.codex.metrics ||
        null
      : null;
    const bestRawMetric =
      liveActiveMetric &&
      (!target.cachedQuota?.updatedAt ||
        (liveActiveMetric.updatedAt || 0) >= target.cachedQuota.updatedAt)
        ? liveActiveMetric
        : target.cachedQuota;
    let cached = codexMetricForDisplay(
      targetNeedsReauth ? bestRawMetric : healExpiredCodexMetric(bestRawMetric),
      target.authMode
    );

    const qp = vscode.window.createQuickPick<vscode.QuickPickItem & { action?: string }>();
    let closed = false;

    const applySaved = (syncing = false) => {
      if (closed || this.disposed) return;
      const planLabel = (
        target.planOverride ||
        cached?.plan ||
        (target.authMode === 'apikey' ? 'API_KEY' : 'PLUS')
      ).toUpperCase();
      const timeAgo = cached?.updatedAt
        ? formatTimeAgo(cached.updatedAt)
        : syncing
          ? 'syncing...'
          : 'not yet synced';

      const items: Array<vscode.QuickPickItem & { action?: string }> = [
        ...this.buildCodexWindowQuickPickRows(cached, planLabel),
        {
          label: 'ACTIONS',
          kind: vscode.QuickPickItemKind.Separator
        },
        {
          label: `  $(sync) Refresh "${target.name}" usage now`,
          description: 'Query live chatgpt.com/backend-api/wham/usage',
          action: 'refreshCodex'
        }
      ];

      if (!isTargetActive) {
        items.push({
          label: `  $(arrow-swap) Switch to "${target.name}" (IDE + CLI)`,
          description: `Activate ${target.email}`,
          action: 'switch'
        });
        items.push({
          label: `  $(terminal) Switch CLI Only to "${target.name}"`,
          description: 'Launch isolated CODEX_HOME terminal with zero IDE reload',
          action: 'switchCliOnly'
        });
      }

      qp.title = `Charlier · Codex · ${target.name} (${planLabel} Plan${isTargetActive ? ' · Active' : ''})`;
      qp.placeholder = `${target.email}  ·  ${
        syncing ? 'Refreshing live wham/usage...' : `Updated ${timeAgo}`
      }  ·  Select an action or press Esc`;
      qp.items = items;
    };

    const runSavedRefresh = (force: boolean) => {
      qp.busy = true;
      applySaved(true);
      const task = isTargetActive
        ? this.codexQuotaService
            .getActiveQuotaSummary(this.codexVault, force)
            .then((r) => r?.metric || null)
        : this.codexQuotaService.refreshProfileQuota(target.id, this.codexVault, force);
      void task
        .then((refreshed) => {
          if (refreshed) {
            cached = codexMetricForDisplay(refreshed, target.authMode);
            this.scheduleUpdate(60, true);
          }
        })
        .catch(() => {})
        .finally(() => {
          if (!closed && !this.disposed) {
            qp.busy = false;
            applySaved(false);
          }
        });
    };

    qp.onDidAccept(async () => {
      const choice = qp.selectedItems[0];
      if (!choice?.action) return;
      if (choice.action === 'refreshCodex') {
        runSavedRefresh(true);
        return;
      }
      qp.hide();
      if (choice.action === 'switch') {
        await this.handleSwitch(target.id, 'codex', false);
      } else if (choice.action === 'switchCliOnly') {
        await this.handleSwitch(target.id, 'codex', true);
      }
    });
    qp.onDidHide(() => {
      closed = true;
      qp.dispose();
    });

    const staleThresholdMs = isTargetActive ? 15_000 : 45_000;
    const needsBgRefresh =
      target.authMode !== 'apikey' &&
      cached?.plan !== 'API_KEY' &&
      (!cached || !cached.updatedAt || Date.now() - cached.updatedAt > staleThresholdMs);
    applySaved(needsBgRefresh);
    qp.show();
    if (needsBgRefresh) {
      runSavedRefresh(false);
    }
  }

  public async refreshQuota(
    providerOverride?: ActiveProviderId
  ): Promise<void> {
    const refreshAgy = !providerOverride || providerOverride === 'antigravity';
    const refreshCodex = !providerOverride || providerOverride === 'codex';
    const scopeLabel =
      refreshAgy && refreshCodex
        ? 'Antigravity and Codex vaults'
        : refreshAgy
          ? 'Antigravity vault'
          : 'Codex vault';

    const agyProfilesInit = refreshAgy ? this.vault.listProfiles() : [];
    const codexProfilesInit = refreshCodex ? this.codexVault.listProfiles() : [];
    const agyLiveInit = refreshAgy ? await this.vault.getLiveSessionInfoAsync() : null;
    const codexLiveInit = refreshCodex ? this.codexVault.getLiveSessionInfo(true) : null;
    const hasAnyTarget =
      agyProfilesInit.length > 0 ||
      codexProfilesInit.length > 0 ||
      Boolean(agyLiveInit?.email || agyLiveInit?.hasOAuthCreds) ||
      Boolean(codexLiveInit?.email || codexLiveInit?.accountId || codexLiveInit?.hasOAuthCreds);
    if (!hasAnyTarget) {
      await this.update(true);
      vscode.window.setStatusBarMessage(
        '$(info) No saved or active accounts to refresh.',
        3500
      );
      return;
    }

    vscode.window.setStatusBarMessage(
      `$(sync~spin) Refreshing limits across ${scopeLabel}...`,
      2500
    );

    const tasks: Array<Promise<unknown>> = [];
    if (refreshAgy) {
      this.quotaService.invalidate();
      const agyProfiles = agyProfilesInit;
      const agyLive = agyLiveInit!;
      const agyState = this.vault.getState();
      const agyActiveRefresh = async () => {
        const summary = await this.quotaService.getQuotaSummary(true);
        const summaryHasNoGroups =
          !summary ||
          (typeof summary === 'object' &&
            Array.isArray(summary.groups) &&
            summary.groups.length === 0 &&
            !isAntigravityAuthGateStatus(summary.authStatus));
        if (
          summaryHasNoGroups &&
          typeof (this.quotaService as any).probeActiveAccountHealth === 'function'
        ) {
          await (this.quotaService as any)
            .probeActiveAccountHealth(
              this.vault,
              agyLive.email,
              agyState.activeProfileId
            )
            .catch(() => null);
        }
      };
      tasks.push(
        agyActiveRefresh(),
        this.quotaService.refreshAllInactiveProfiles(
          agyProfiles,
          agyLive.email,
          agyState.activeProfileId,
          this.vault,
          true
        )
      );
    }
    if (refreshCodex) {
      this.codexQuotaService.invalidateCache();
      tasks.push(this.codexQuotaService.refreshAllProfiles(this.codexVault));
    }

    await Promise.allSettled(tasks);

    await this.update();
    vscode.window.setStatusBarMessage(
      `$(check) Limits refreshed across ${scopeLabel}.`,
      3500
    );
  }

  private async resolveActiveIdeProfileId(
    provider: ActiveProviderId,
    profiles: ProfileMetadata[]
  ): Promise<string | null> {
    const state = this.vault.getState?.() || {};
    if (provider === 'codex') {
      if (this.cliCodexProfileId && state.activeCodexProfileId) {
        return state.activeCodexProfileId;
      }
      const live =
        this.codexVault.getLiveSessionInfo?.(true) ??
        this.codexVault.getLiveSessionInfo?.();
      const matched = live ? this.codexVault.findMatchingProfile?.(live) : null;
      if (matched) {
        return matched.id;
      }
      if (live?.email) {
        const byIdentity = profiles.find(
          (p) =>
            p.email?.toLowerCase() === live.email!.toLowerCase() &&
            (!p.accountId || !live.accountId || p.accountId === live.accountId)
        );
        if (byIdentity) {
          return byIdentity.id;
        }
      }
      if (!live?.email && !live?.accountId && live?.hasOAuthCreds && state.activeCodexProfileId) {
        return state.activeCodexProfileId;
      }
      return null;
    }

    if (this.cliAntigravityProfileId && state.activeProfileId) {
      return state.activeProfileId;
    }
    const live = await this.vault.getLiveSessionInfoAsync?.().catch(() => null);
    const cachedSummary = this.quotaService.getCachedSummary?.() || null;
    const liveEmail =
      (live?.email && live.email !== 'Unknown' ? live.email : undefined) ||
      (cachedSummary?.email && cachedSummary.email !== 'Unknown'
        ? cachedSummary.email
        : undefined);
    if (liveEmail) {
      const matched = profiles.find(
        (p) => p.email?.toLowerCase() === liveEmail.toLowerCase()
      );
      if (matched) {
        return matched.id;
      }
    }
    if (live?.hasOAuthCreds && state.activeProfileId) {
      return state.activeProfileId;
    }
    return null;
  }

  public async handleDelete(
    profileId?: string,
    providerOverride?: ActiveProviderId
  ): Promise<void> {
    const provider = providerOverride || this.selectedProvider;
    const providerTitle = provider === 'codex' ? 'Codex' : 'Antigravity';
    const profiles =
      provider === 'codex'
        ? this.codexVault.listProfiles()
        : this.vault.listProfiles();

    if (profiles.length === 0) {
      vscode.window.showInformationMessage('No profiles to delete.');
      return;
    }

    const [activeIdeId, claimedIds] = await Promise.all([
      this.resolveActiveIdeProfileId(provider, profiles),
      Promise.resolve(this.getClaimedProfileIds(provider))
    ]);

    let target: ProfileMetadata | undefined;
    if (profileId) {
      target = profiles.find((p) => p.id === profileId);
    } else {
      const deletable = profiles.filter(
        (p) => p.id !== activeIdeId && !claimedIds.has(p.id)
      );
      if (deletable.length === 0) {
        const claimedProf = profiles.find((p) => claimedIds.has(p.id));
        if (claimedProf && claimedIds.size > 0 && profiles.every((p) => p.id === activeIdeId || claimedIds.has(p.id))) {
          const claim = this.claimedTerminals.get(
            this.claimedTerminalKey(provider, claimedProf.id)
          );
          const choice = await vscode.window.showWarningMessage(
            `No inactive standby ${providerTitle} profile is available to delete right now. Switch accounts or close the claimed CLI terminal first.`,
            { modal: true },
            'Focus Claimed Terminal'
          );
          if (choice === 'Focus Claimed Terminal') {
            claim?.terminal.show?.(false);
          }
          return;
        }
        const activeProf =
          profiles.find((p) => p.id === activeIdeId) || profiles[0];
        const choice = await vscode.window.showWarningMessage(
          `"${activeProf.name}" (${activeProf.email}) is currently active in the IDE. Switch to another account or start + Add Account (Sign Out) to make it inactive before deleting it.`,
          { modal: true },
          '+ Add Account (Sign Out)'
        );
        if (choice === '+ Add Account (Sign Out)') {
          await this.handleAddAccount(provider);
        }
        return;
      }

      const picked = await vscode.window.showQuickPick(
        deletable.map((p) => ({
          label: p.name,
          description: p.email,
          profileId: p.id
        })),
        {
          placeHolder: `Select an inactive ${providerTitle} profile to permanently remove`
        }
      );
      if (!picked) return;
      target = deletable.find((p) => p.id === picked.profileId);
    }

    if (!target) return;

    if (activeIdeId && target.id === activeIdeId) {
      const hasOtherStandby = profiles.some((p) => p.id !== activeIdeId);
      if (hasOtherStandby) {
        await vscode.window.showWarningMessage(
          `Cannot delete "${target.name}" (${target.email}) while it is active in the IDE. Switch to another account first to make it inactive, then delete it.`,
          { modal: true }
        );
      } else {
        const choice = await vscode.window.showWarningMessage(
          `Cannot delete "${target.name}" (${target.email}) while it is active in the IDE. Start + Add Account (Sign Out) first to make it inactive before deleting.`,
          { modal: true },
          '+ Add Account (Sign Out)'
        );
        if (choice === '+ Add Account (Sign Out)') {
          await this.handleAddAccount(provider);
        }
      }
      return;
    }

    if (claimedIds.has(target.id)) {
      const claim = this.claimedTerminals.get(
        this.claimedTerminalKey(provider, target.id)
      );
      const choice = await vscode.window.showWarningMessage(
        `Cannot delete "${target.name}" (${target.email}) while an isolated ${providerTitle} CLI terminal is running on it. Exit/close that CLI terminal first, then delete it.`,
        { modal: true },
        'Focus Claimed Terminal'
      );
      if (choice === 'Focus Claimed Terminal') {
        claim?.terminal.show?.(false);
      }
      return;
    }

    const confirm = await vscode.window.showWarningMessage(
      `Permanently delete ${providerTitle} profile "${target.name}" (${target.email})?\n\nThis will remove its stored credentials from ~/.gemini/charlier/.`,
      { modal: true },
      'Delete Profile'
    );

    if (confirm !== 'Delete Profile') return;

    if (provider === 'codex') {
      if (this.pendingCodexDrain?.targetProfileId === target.id) {
        this.clearPendingCodexDrain(false);
      }
      this.codexVault.deleteProfile(target.id);
      this.pruneProfileFromFailoverRailSafe('codex', target.id);
      cleanupProfileCliHome('codex', target.id);
      if (this.vault.getState().activeCodexProfileId === target.id) {
        this.vault.setActiveCodexProfileId(null);
      }
      if (this.cliCodexProfileId === target.id) {
        this.cliCodexProfileId = null;
      }
      const exactKey = `${(target.accountId || '').toLowerCase()}::${(target.email || '').toLowerCase()}`;
      this.promptedCodexIdentities.delete(exactKey);
      if (target.email) {
        const lowerEmail = target.email.toLowerCase();
        for (const k of Array.from(this.promptedCodexIdentities)) {
          if (k.endsWith(`::${lowerEmail}`)) {
            this.promptedCodexIdentities.delete(k);
          }
        }
      }
      this.sessionDismissedPromptKeys.delete(`codex:${exactKey}`);
      this.notifiedReauthKeys.delete(`codex:${target.id}`);
      this.notifiedReauthRecoveryKeys.delete(`codex:${target.id}`);
      this.claimedTerminals.delete(this.claimedTerminalKey('codex', target.id));
      for (const [term, info] of Array.from(this.launchedCliTerminals.entries())) {
        if (info.provider === 'codex' && info.profileId === target.id) {
          this.launchedCliTerminals.delete(term);
        }
      }
      this.persistPromptedUnsavedState();
      this.codexQuotaService.invalidateCache();
    } else {
      if (this.pendingAntigravityDrain?.targetProfileId === target.id) {
        this.clearPendingAntigravityDrain(false);
      }
      this.vault.deleteProfile(target.id);
      this.pruneProfileFromFailoverRailSafe('antigravity', target.id);
      cleanupProfileCliHome('antigravity', target.id);
      if (this.cliAntigravityProfileId === target.id) {
        this.cliAntigravityProfileId = null;
      }
      if (target.email) {
        const lowerEmail = target.email.toLowerCase();
        this.promptedEmails.delete(lowerEmail);
        this.sessionDismissedPromptKeys.delete(`antigravity:${lowerEmail}`);
      }
      this.notifiedReauthKeys.delete(`antigravity:${target.id}`);
      this.notifiedReauthRecoveryKeys.delete(`antigravity:${target.id}`);
      this.claimedTerminals.delete(this.claimedTerminalKey('antigravity', target.id));
      for (const [term, info] of Array.from(this.launchedCliTerminals.entries())) {
        if (info.provider === 'antigravity' && info.profileId === target.id) {
          this.launchedCliTerminals.delete(term);
        }
      }
      this.persistPromptedUnsavedState();
      this.quotaService.invalidate();
    }

    await this.update(true);
    vscode.window.showInformationMessage(`Deleted profile "${target.name}".`);
  }

  private truncate(str: string, maxLen: number): string {
    if (str.length <= maxLen) return str;
    return str.substring(0, maxLen - 1) + '…';
  }

  private clearLiveCutCue(): void {
    if (this.liveCutTimer) {
      clearTimeout(this.liveCutTimer);
      this.liveCutTimer = null;
    }
    if (this.liveCutResolve) {
      const resolve = this.liveCutResolve;
      this.liveCutResolve = null;
      resolve();
    }
  }

  private getFailoverThresholdPct(): number {
    const raw = vscode.workspace
      ?.getConfiguration?.('charlier')
      ?.get<number>('autoFailoverThreshold', FAILOVER_DEFAULT_THRESHOLD_PCT);
    return clampFailoverThreshold(raw);
  }

  private getFailoverRailSafe(provider: ActiveProviderId): FailoverRailConfig {
    if (typeof (this.vault as any).getFailoverRail === 'function') {
      return (this.vault as any).getFailoverRail(provider);
    }
    const entry = this.vault.getState?.()?.failoverRail?.[provider];
    return {
      enabled: Boolean(entry?.enabled),
      queue: Array.isArray(entry?.queue) ? [...entry.queue] : []
    };
  }

  private setFailoverRailSafe(
    provider: ActiveProviderId,
    rail: FailoverRailConfig
  ): FailoverRailConfig {
    if (typeof (this.vault as any).setFailoverRail === 'function') {
      return (this.vault as any).setFailoverRail(provider, rail);
    }
    const normalized: FailoverRailConfig = {
      enabled: Boolean(rail.enabled),
      queue: Array.from(new Set(rail.queue.filter(Boolean)))
    };
    this.vault.saveState?.({
      failoverRail: { [provider]: normalized },
      lastUpdated: Date.now()
    });
    return normalized;
  }

  private pruneProfileFromFailoverRailSafe(
    provider: ActiveProviderId,
    profileId: string
  ): boolean {
    if (typeof (this.vault as any).pruneProfileFromFailoverRail === 'function') {
      return (this.vault as any).pruneProfileFromFailoverRail(provider, profileId);
    }
    const current = this.getFailoverRailSafe(provider);
    if (!current.queue.includes(profileId)) return false;
    const nextQueue = current.queue.filter((id) => id !== profileId);
    this.setFailoverRailSafe(provider, {
      enabled: nextQueue.length > 0 ? current.enabled : false,
      queue: nextQueue
    });
    return true;
  }

  private isFailoverRailArmed(provider: ActiveProviderId): boolean {
    const rail = this.getFailoverRailSafe(provider);
    return rail.enabled && rail.queue.length > 0;
  }

  private onProfileBecameActiveInIde(
    provider: ActiveProviderId,
    profileId: string
  ): void {
    // Slide remaining queued successors up (#2 -> #1) without ever re-queuing the outgoing profile,
    // and clear pool deltas so outgoing readings cannot bleed into the incoming profile baseline.
    this.pruneProfileFromFailoverRailSafe(provider, profileId);
    delete this.lastObservedFailoverPools[provider];
    if (provider === 'antigravity') {
      this.lastBurnedAntigravityPool = null;
      (this.quotaService as any).ensureStateStreamConnected?.();
    }
  }

  private resolveFailoverContext(provider: ActiveProviderId): {
    profiles: ProfileMetadata[];
    activeProfile: ProfileMetadata | null;
    activeEmail: string | null;
    activePlan: string | null;
    activeAuthMode: 'chatgpt' | 'apikey' | null;
    activeAuthStatus: import('./types').AuthHealthStatus | undefined;
    identityKey: string;
  } {
    if (provider === 'codex') {
      const profiles = this.codexVault.listProfiles();
      const live = this.codexVault.getLiveSessionInfo?.() || null;
      const matched = live ? this.codexVault.findMatchingProfile?.(live) || null : null;
      const state = this.vault.getState?.();
      const activeProfile =
        matched ||
        (state?.activeCodexProfileId
          ? profiles.find((p) => p.id === state.activeCodexProfileId) || null
          : null);
      const cachedMetric = this.codexQuotaService.getCachedMetric?.() || null;
      const authHealth = (this.codexQuotaService as any).getActiveAuthHealth?.(live);
      const activeAuthStatus = resolveEffectiveAuthStatus(
        activeProfile?.authStatus,
        live?.authStatus,
        authHealth?.authStatus
      );
      const activeAuthMode = activeProfile?.authMode || live?.authMode || null;
      const activePlan =
        pickKnownPlan(
          activeProfile?.planOverride,
          cachedMetric?.plan,
          activeProfile?.cachedQuota?.plan,
          live?.planTier
        ) || (activeAuthMode === 'apikey' ? 'API_KEY' : null);
      const activeEmail = activeProfile?.email || live?.email || null;
      const identityKey =
        activeProfile?.id ||
        (live?.accountId || live?.email || '').trim().toLowerCase();
      return {
        profiles,
        activeProfile,
        activeEmail,
        activePlan,
        activeAuthMode,
        activeAuthStatus,
        identityKey
      };
    }

    const profiles = this.vault.listProfiles();
    const state = this.vault.getState?.();
    const live = this.vault.getLiveSessionInfo?.() || this.lastFrame?.agy.live || null;
    const cachedSummary = this.quotaService.getCachedSummary?.() || null;
    const liveEmail =
      (live?.email && live.email !== 'Unknown' ? live.email : null) ||
      (cachedSummary?.email && cachedSummary.email !== 'Unknown' ? cachedSummary.email : null);
    let activeProfile = liveEmail
      ? profiles.find((p) => p.email?.toLowerCase() === liveEmail.toLowerCase()) || null
      : null;
    if (!activeProfile && state?.activeProfileId) {
      activeProfile = profiles.find((p) => p.id === state.activeProfileId) || null;
    }
    const activeEmail = activeProfile?.email || liveEmail;
    const authHealth = (this.quotaService as any).getActiveAuthHealth?.(activeEmail);
    const summaryMatches =
      cachedSummary &&
      (!cachedSummary.email || !activeEmail || quotaMatchesIdentity(cachedSummary.email, activeEmail));
    const activeAuthStatus = resolveEffectiveAuthStatus(
      activeProfile?.authStatus,
      live?.authStatus,
      summaryMatches ? cachedSummary?.authStatus : undefined,
      authHealth?.authStatus
    );
    const activePlan = pickKnownPlan(
      activeProfile?.planOverride,
      summaryMatches ? cachedSummary?.planTier : null,
      activeProfile?.cachedQuota?.plan
    );
    const identityKey =
      activeProfile?.id || (activeEmail || '').trim().toLowerCase();
    return {
      profiles,
      activeProfile,
      activeEmail,
      activePlan,
      activeAuthMode: null,
      activeAuthStatus,
      identityKey
    };
  }

  public async handleToggleFailoverEnabled(
    providerOverride?: ActiveProviderId
  ): Promise<void> {
    const provider = providerOverride || this.selectedProvider;
    const ctx = this.resolveFailoverContext(provider);
    const current = this.getFailoverRailSafe(provider);
    const sanitizedQueue = sanitizeFailoverRailQueue({
      rawQueue: current.queue,
      profiles: ctx.profiles,
      activeProfileId: ctx.activeProfile?.id || null
    });
    const nextEnabled = !current.enabled;
    this.setFailoverRailSafe(provider, {
      enabled: nextEnabled,
      queue: sanitizedQueue
    });
    if (
      provider === 'codex' &&
      !nextEnabled &&
      this.pendingCodexDrain?.isAutoFailover &&
      !this.pendingCodexDrain.isTestCut
    ) {
      this.clearPendingCodexDrain(false);
    } else if (
      provider === 'antigravity' &&
      !nextEnabled &&
      this.pendingAntigravityDrain?.isAutoFailover &&
      !this.pendingAntigravityDrain.isTestCut
    ) {
      this.clearPendingAntigravityDrain(false);
    }
    await this.update(true);
    const providerTitle = provider === 'codex' ? 'Codex' : 'Antigravity';
    const floor = this.getFailoverThresholdPct();
    vscode.window.setStatusBarMessage(
      nextEnabled
        ? `$(pass) Autopilot Relay armed for ${providerTitle} (<=${floor}%)`
        : `$(circle-slash) Autopilot Relay paused for ${providerTitle}`,
      3500
    );
  }

  public async handleToggleFailoverProfile(
    provider: ActiveProviderId,
    profileId: string
  ): Promise<void> {
    const ctx = this.resolveFailoverContext(provider);
    const current = this.getFailoverRailSafe(provider);
    const sanitizedQueue = sanitizeFailoverRailQueue({
      rawQueue: current.queue,
      profiles: ctx.profiles,
      activeProfileId: ctx.activeProfile?.id || null
    });

    if (sanitizedQueue.includes(profileId)) {
      const nextQueue = sanitizedQueue.filter((id) => id !== profileId);
      const nextEnabled = nextQueue.length > 0 ? current.enabled : false;
      this.setFailoverRailSafe(provider, {
        enabled: nextEnabled,
        queue: nextQueue
      });
      if (
        provider === 'codex' &&
        this.pendingCodexDrain?.isAutoFailover &&
        !this.pendingCodexDrain.isTestCut &&
        (!nextEnabled || this.pendingCodexDrain.targetProfileId === profileId)
      ) {
        this.clearPendingCodexDrain(false);
      } else if (
        provider === 'antigravity' &&
        this.pendingAntigravityDrain?.isAutoFailover &&
        !this.pendingAntigravityDrain.isTestCut &&
        (!nextEnabled || this.pendingAntigravityDrain.targetProfileId === profileId)
      ) {
        this.clearPendingAntigravityDrain(false);
      }
      await this.update(true);
      return;
    }

    const candidate = ctx.profiles.find((p) => p.id === profileId);
    if (!candidate) return;

    const claimedIds = this.getClaimedProfileIds(provider);
    const eligibility = isProfileEligibleForFailoverRail({
      provider,
      activeProfile: ctx.activeProfile,
      activePlan: ctx.activePlan,
      activeAuthMode: ctx.activeAuthMode,
      candidate,
      claimedProfileIds: claimedIds
    });
    if (!eligibility.eligible) {
      vscode.window.showInformationMessage(
        eligibility.reason ||
          `"${candidate.name}" cannot be added to the Relay Rail for this session.`
      );
      return;
    }

    const prevCachedPool =
      provider === 'antigravity'
        ? this.quotaService.getCachedSummary?.()?.activeModelPool ?? null
        : null;
    if (
      provider === 'antigravity' &&
      typeof (this.quotaService as any).refreshActiveModelPoolFast === 'function'
    ) {
      await (this.quotaService as any).refreshActiveModelPoolFast(200).catch(() => null);
    }
    const postCachedPool =
      provider === 'antigravity'
        ? this.quotaService.getCachedSummary?.()?.activeModelPool ?? null
        : null;
    const activeModelPool =
      provider === 'antigravity'
        ? this.resolveActiveAntigravityModelPool(
            null,
            ctx.activeEmail,
            ctx.identityKey,
            ctx.activePlan
          )
        : null;
    const readiness = assessStandbyFailoverReadiness({
      provider,
      candidate,
      thresholdPct: this.getFailoverThresholdPct(),
      activeModelPool,
      normalizeCodexMetric:
        provider === 'codex'
          ? (cm, am) => codexMetricForDisplay(healExpiredCodexMetric(cm), am)
          : undefined
    });
    if (!readiness.hasHeadroomNow) {
      if (provider === 'antigravity' && postCachedPool !== prevCachedPool) {
        await this.update(true);
      }
      vscode.window.showInformationMessage(readiness.detail);
      return;
    }

    const nextQueue = [...sanitizedQueue, profileId];
    // Auto-arm on first successor added so setup stays 1-click.
    const nextEnabled = sanitizedQueue.length === 0 ? true : current.enabled;
    this.setFailoverRailSafe(provider, {
      enabled: nextEnabled,
      queue: nextQueue
    });
    await this.update(true);
  }

  public async handleMoveFailoverProfile(
    provider: ActiveProviderId,
    profileId: string,
    direction: 'up' | 'down'
  ): Promise<void> {
    const ctx = this.resolveFailoverContext(provider);
    const current = this.getFailoverRailSafe(provider);
    const queue = sanitizeFailoverRailQueue({
      rawQueue: current.queue,
      profiles: ctx.profiles,
      activeProfileId: ctx.activeProfile?.id || null
    });
    const idx = queue.indexOf(profileId);
    if (idx < 0) return;
    const targetIdx = direction === 'up' ? idx - 1 : idx + 1;
    if (targetIdx < 0 || targetIdx >= queue.length) return;
    const swapped = [...queue];
    [swapped[idx], swapped[targetIdx]] = [swapped[targetIdx], swapped[idx]];
    this.setFailoverRailSafe(provider, {
      enabled: current.enabled,
      queue: swapped
    });
    await this.update(true);
  }

  public async handleClearFailoverRail(
    providerOverride?: ActiveProviderId
  ): Promise<void> {
    const provider = providerOverride || this.selectedProvider;
    this.setFailoverRailSafe(provider, { enabled: false, queue: [] });
    if (
      provider === 'codex' &&
      this.pendingCodexDrain?.isAutoFailover &&
      !this.pendingCodexDrain.isTestCut
    ) {
      this.clearPendingCodexDrain(false);
    } else if (
      provider === 'antigravity' &&
      this.pendingAntigravityDrain?.isAutoFailover &&
      !this.pendingAntigravityDrain.isTestCut
    ) {
      this.clearPendingAntigravityDrain(false);
    }
    await this.update(true);
    const providerTitle = provider === 'codex' ? 'Codex' : 'Antigravity';
    vscode.window.setStatusBarMessage(
      `$(clear-all) Cleared ${providerTitle} Autopilot Relay Rail`,
      3000
    );
  }

  public async evaluateAutoFailover(
    provider: ActiveProviderId,
    options?: {
      forceTest?: boolean;
      forceTestMode?: 'cutoff' | 'drain';
      forceTestPoolKey?: AntigravityModelPool | null;
      forceDepletedTrigger?: FailoverDepletionTrigger;
      usageLimitThreadId?: string;
      isGoalUsageLimited?: boolean;
      liveMetrics?: CachedQuotaMetric | null;
      liveSummary?: QuotaSummary | null;
      now?: number;
    }
  ): Promise<{
    triggered: boolean;
    switchedToId?: string;
    queuedForBoundary?: boolean;
    reason?: string;
    skippedReason?: string;
  }> {
    if (this.disposed) {
      return { triggered: false, skippedReason: 'disposed' };
    }
    if (this.switchesInFlight.has(provider) || this.failoverInFlight.has(provider)) {
      return { triggered: false, skippedReason: 'in-flight' };
    }
    if (
      (provider === 'codex' && this.codexQuotaService.getPendingExternalAuthSync?.()) ||
      (provider === 'antigravity' && this.pendingAntigravityExternalSync)
    ) {
      // Never evaluate Autopilot failover (even in Relay test) against newly-on-disk Account B
      // while this window is still draining outgoing Account A's active turn before syncing onto B.
      return { triggered: false, skippedReason: 'external-sync-pending' };
    }
    if (
      provider === 'codex' &&
      this.pendingCodexDrain &&
      !options?.forceTest &&
      !options?.forceDepletedTrigger
    ) {
      return { triggered: false, skippedReason: 'drain-queued' };
    }
    if (provider === 'codex' && this.pendingCodexDrain && options?.forceTest) {
      if (!this.pendingCodexDrain.isTestCut) {
        return { triggered: false, skippedReason: 'drain-queued' };
      }
      if (options.forceTestMode !== 'cutoff') {
        const queuedId = this.pendingCodexDrain.targetProfileId;
        await this.handleCutNowCodex();
        return { triggered: true, switchedToId: queuedId, reason: 'relay test cut' };
      }
      this.clearPendingCodexDrain(false);
    }
    if (provider === 'antigravity' && this.pendingAntigravityDrain && options?.forceTest) {
      if (!this.pendingAntigravityDrain.isTestCut) {
        return { triggered: false, skippedReason: 'drain-queued' };
      }
      if (options.forceTestMode !== 'cutoff') {
        const queuedId = this.pendingAntigravityDrain.targetProfileId;
        await this.handleCutNowAntigravity();
        return { triggered: true, switchedToId: queuedId, reason: 'relay test cut' };
      }
      this.clearPendingAntigravityDrain(false);
    }
    if (!options?.forceTest && this.isAwaitingNewLogin()) {
      return { triggered: false, skippedReason: 'awaiting-login' };
    }

    const ctx = this.resolveFailoverContext(provider);
    const thresholdPct = this.getFailoverThresholdPct();
    const liveSummary =
      provider === 'antigravity'
        ? options?.liveSummary ?? this.quotaService.getCachedSummary?.() ?? null
        : null;
    let liveMetrics: CachedQuotaMetric | null = options?.liveMetrics ?? null;
    if (!liveMetrics && provider === 'codex') {
      liveMetrics = this.codexQuotaService.getCachedMetric?.() ?? null;
    } else if (
      !liveMetrics &&
      provider === 'antigravity' &&
      liveSummary &&
      liveSummary.groups?.length > 0 &&
      (!liveSummary.email ||
        !ctx.activeEmail ||
        quotaMatchesIdentity(liveSummary.email, ctx.activeEmail))
    ) {
      liveMetrics = healExpiredAntigravityMetric(
        this.quotaService.parseMetrics(liveSummary, ctx.activeProfile?.planOverride)
      ) || null;
    }

    const snapshot = resolveFailoverPoolSnapshot({
      provider,
      activeProfile: ctx.activeProfile,
      activeEmail: ctx.activeEmail,
      activeAuthStatus: ctx.activeAuthStatus ?? null,
      activeAuthMode: ctx.activeAuthMode,
      liveMetrics,
      liveSummary,
      normalizeCodexMetric: (m, authMode) =>
        codexMetricForDisplay(healExpiredCodexMetric(m), authMode)
    });

    let trigger: FailoverDepletionTrigger | null = options?.forceDepletedTrigger ?? null;
    if (!options?.forceTest && !trigger) {
      if (ctx.identityKey && Object.keys(snapshot.pools).length > 0) {
        const prevEntry = this.lastObservedFailoverPools[provider];
        if (prevEntry && prevEntry.identityKey === ctx.identityKey) {
          if (provider === 'antigravity') {
            const dropG =
              typeof prevEntry.pools.gemini === 'number' &&
              typeof snapshot.pools.gemini === 'number'
                ? prevEntry.pools.gemini - snapshot.pools.gemini
                : 0;
            const dropC =
              typeof prevEntry.pools.claude === 'number' &&
              typeof snapshot.pools.claude === 'number'
                ? prevEntry.pools.claude - snapshot.pools.claude
                : 0;
            if (dropG > 0 || dropC > 0) {
              const burnedPool: AntigravityModelPool =
                dropC > dropG
                  ? 'claude'
                  : dropG > dropC
                    ? 'gemini'
                    : (snapshot.pools.claude ?? 100) < (snapshot.pools.gemini ?? 100)
                      ? 'claude'
                      : 'gemini';
              const prevBurn = this.lastBurnedAntigravityPool;
              const burnChanged =
                !prevBurn ||
                prevBurn.identityKey !== ctx.identityKey ||
                prevBurn.pool !== burnedPool;
              this.lastBurnedAntigravityPool = {
                identityKey: ctx.identityKey,
                pool: burnedPool,
                at: options?.now ?? Date.now()
              };
              if (burnChanged && liveSummary?.activeModelPool === undefined && !this.disposed) {
                this.scheduleUpdate(60, true);
              }
            }
          }
          trigger = detectFailoverDepletionTrigger({
            thresholdPct,
            previousPools: prevEntry.pools,
            currentSnapshot: snapshot
          });
        }
        this.lastObservedFailoverPools[provider] = {
          identityKey: ctx.identityKey,
          pools: {
            ...(prevEntry?.identityKey === ctx.identityKey ? prevEntry.pools : {}),
            ...snapshot.pools
          }
        };
      }
      if (!trigger) {
        return { triggered: false, skippedReason: 'no-trigger' };
      }
    }

    // If an Antigravity drain is already queued, stay queued on `> 0%` ticks, but allow a
    // hard `0%` tick (`trigger.currPct === 0` or `forceDepletedTrigger`) to escalate right
    // away so a long-running chat / `/goal` that hits 0% cuts and auto-resumes immediately.
    if (
      provider === 'antigravity' &&
      this.pendingAntigravityDrain &&
      !options?.forceTest &&
      !options?.forceDepletedTrigger &&
      trigger?.currPct !== 0
    ) {
      return { triggered: false, skippedReason: 'drain-queued' };
    }

    const rail = this.getFailoverRailSafe(provider);
    const sanitizedQueue = sanitizeFailoverRailQueue({
      rawQueue: rail.queue,
      profiles: ctx.profiles,
      activeProfileId: ctx.activeProfile?.id || null
    });
    if (!options?.forceTest && !rail.enabled) {
      if (provider === 'codex') {
        this.pendingCodexUsageLimitChats.clear();
        this.pendingCodexUsageLimitGoals.clear();
        this.pendingCodexUsageLimitAt = 0;
      }
      return { triggered: false, skippedReason: 'disabled' };
    }
    if (sanitizedQueue.length === 0) {
      if (provider === 'codex' && !options?.forceTest) {
        this.pendingCodexUsageLimitChats.clear();
        this.pendingCodexUsageLimitGoals.clear();
        this.pendingCodexUsageLimitAt = 0;
      }
      return { triggered: false, skippedReason: 'empty-queue' };
    }

    const now = options?.now ?? Date.now();
    const isHardZeroEmergency = Boolean(
      !options?.forceTest &&
        (options?.forceDepletedTrigger || trigger?.currPct === 0)
    );
    if (!options?.forceTest) {
      const sameLocalOrigin =
        !isHardZeroEmergency ||
        !ctx.activeProfile?.id ||
        this.lastAutoFailoverFromProfileId[provider] === ctx.activeProfile.id;
      if (sameLocalOrigin && now - this.lastAutoFailoverAt[provider] < FAILOVER_COOLDOWN_MS) {
        return { triggered: false, skippedReason: 'cooldown' };
      }
      const recentStamp = readRecentFailoverStamp(provider);
      const sameStampOrigin =
        !isHardZeroEmergency ||
        !ctx.activeProfile?.id ||
        !recentStamp?.fromProfileId ||
        recentStamp.fromProfileId === ctx.activeProfile.id;
      if (recentStamp && sameStampOrigin && now - recentStamp.completedAt < FAILOVER_COOLDOWN_MS) {
        return { triggered: false, skippedReason: 'cross-window-cooldown' };
      }
      if (!options?.forceDepletedTrigger && trigger?.currPct !== 0) {
        const foreignLease = readForeignDrainLease(
          provider,
          this.failoverWindowId,
          ctx.activeProfile?.id || null,
          now
        );
        if (foreignLease) {
          return { triggered: false, skippedReason: 'sibling-window-draining' };
        }
      }
    }

    this.failoverInFlight.add(provider);
    let lock: FailoverLockPayload | null = null;
    try {
      lock = acquireFailoverLock(
        provider,
        {
          windowId: this.failoverWindowId,
          fromProfileId: ctx.activeProfile?.id || null
        },
        now
      );
      if (!lock) {
        return { triggered: false, skippedReason: 'locked-by-sibling-window' };
      }

      if (!options?.forceTest) {
        const postLockStamp = readRecentFailoverStamp(provider);
        const samePostLockOrigin =
          !isHardZeroEmergency ||
          !ctx.activeProfile?.id ||
          !postLockStamp?.fromProfileId ||
          postLockStamp.fromProfileId === ctx.activeProfile.id;
        if (
          postLockStamp &&
          samePostLockOrigin &&
          Date.now() - postLockStamp.completedAt < FAILOVER_COOLDOWN_MS
        ) {
          return { triggered: false, skippedReason: 'cross-window-cooldown' };
        }
      }

      const claimedIds = this.getClaimedProfileIds(provider);
      const effectivePoolKey =
        trigger?.poolKey ?? (options?.forceTest ? (options.forceTestPoolKey ?? null) : null);
      let selectedTarget: ProfileMetadata | null = null;

      for (const candId of sanitizedQueue) {
        const freshList =
          provider === 'codex'
            ? this.codexVault.listProfiles()
            : this.vault.listProfiles();
        const candidate = freshList.find((p) => p.id === candId);
        if (!candidate) continue;

        const elig = isProfileEligibleForFailoverRail({
          provider,
          activeProfile: ctx.activeProfile,
          activePlan: ctx.activePlan,
          activeAuthMode: ctx.activeAuthMode,
          candidate,
          claimedProfileIds: claimedIds
        });
        if (!elig.eligible) continue;

        const checkHealth = (prof: ProfileMetadata) =>
          isStandbyHealthyForFailover({
            provider,
            candidate: prof,
            thresholdPct,
            triggeredPoolKey: effectivePoolKey,
            metricOverride:
              provider === 'antigravity'
                ? healExpiredAntigravityMetric(
                    prof.cachedQuota,
                    prof.planOverride || prof.cachedQuota?.plan || null
                  )
                : undefined,
            normalizeCodexMetric: (m, authMode) =>
              codexMetricForDisplay(healExpiredCodexMetric(m), authMode)
          });

        const cachedHealth = checkHealth(candidate);
        const updatedAt = candidate.cachedQuota?.updatedAt || 0;
        const isStaleSnapshot = updatedAt <= 0 || now - updatedAt > 90_000;
        const unconfirmedReset = hasUnconfirmedExpiredReset(provider, candidate.cachedQuota, now, {
          thresholdPct,
          triggeredPoolKey: effectivePoolKey,
          plan: candidate.planOverride || candidate.cachedQuota?.plan || null
        });

        if (
          cachedHealth === 'depleted' &&
          !isStaleSnapshot &&
          !unconfirmedReset &&
          !elig.sharedCliWarning
        ) {
          continue;
        }

        const needsPreFlightProbe =
          cachedHealth === 'unknown' ||
          isStaleSnapshot ||
          unconfirmedReset ||
          Boolean(elig.sharedCliWarning);

        if (!needsPreFlightProbe && cachedHealth === 'healthy') {
          selectedTarget = candidate;
          break;
        }

        const probeKey = `${provider}:${candidate.id}`;
        if (
          !options?.forceTest &&
          now - (this.lastFailedFailoverProbeAt.get(probeKey) || 0) < 30_000
        ) {
          continue;
        }

        let probeTimer: NodeJS.Timeout | null = null;
        const probeTimeout = new Promise<null>((resolve) => {
          probeTimer = setTimeout(() => resolve(null), 3500);
          (probeTimer as any)?.unref?.();
        });
        const probeTask =
          provider === 'codex'
            ? typeof this.codexQuotaService.refreshProfileQuota === 'function'
              ? this.codexQuotaService
                  .refreshProfileQuota(candidate.id, this.codexVault, false, true)
                  .catch(() => null)
              : Promise.resolve(null)
            : typeof this.quotaService.refreshInactiveProfile === 'function'
              ? this.quotaService
                  .refreshInactiveProfile(candidate, this.vault, true)
                  .catch(() => null)
              : Promise.resolve(null);

        try {
          await Promise.race([probeTask, probeTimeout]);
        } finally {
          if (probeTimer) {
            clearTimeout(probeTimer);
            probeTimer = null;
          }
        }
        if (this.disposed) {
          return { triggered: false, skippedReason: 'disposed' };
        }

        const refreshed =
          (provider === 'codex'
            ? this.codexVault.listProfiles()
            : this.vault.listProfiles()
          ).find((p) => p.id === candidate.id) || candidate;
        const postElig = isProfileEligibleForFailoverRail({
          provider,
          activeProfile: ctx.activeProfile,
          activePlan: ctx.activePlan,
          activeAuthMode: ctx.activeAuthMode,
          candidate: refreshed,
          claimedProfileIds: this.getClaimedProfileIds(provider)
        });
        if (!postElig.eligible) {
          if (!options?.forceTest) this.lastFailedFailoverProbeAt.set(probeKey, now);
          continue;
        }

        const postUnconfirmedReset = hasUnconfirmedExpiredReset(
          provider,
          refreshed.cachedQuota,
          Date.now(),
          {
            thresholdPct,
            triggeredPoolKey: effectivePoolKey,
            plan: refreshed.planOverride || refreshed.cachedQuota?.plan || null
          }
        );
        const postHealth = checkHealth(refreshed);
        if (postHealth === 'healthy' && !postUnconfirmedReset) {
          this.lastFailedFailoverProbeAt.delete(probeKey);
          selectedTarget = refreshed;
          break;
        }
        if (postHealth === 'unknown' && cachedHealth === 'healthy' && !unconfirmedReset) {
          this.lastFailedFailoverProbeAt.delete(probeKey);
          // Offline / timeout fallback: trust previously confirmed healthy cache rather than stranding the turn.
          selectedTarget = refreshed;
          break;
        }
        if (!options?.forceTest) {
          this.lastFailedFailoverProbeAt.set(probeKey, now);
        }
      }

      if (!selectedTarget) {
        if (
          !options?.forceTest &&
          trigger &&
          now - this.lastNoSuccessorWarnAt[provider] >= FAILOVER_COOLDOWN_MS
        ) {
          this.lastNoSuccessorWarnAt[provider] = now;
          const providerTitle = provider === 'codex' ? 'Codex' : 'Antigravity';
          vscode.window.showWarningMessage(
            `Charlier · Autopilot could not switch ${providerTitle} (${trigger.poolLabel} at ${trigger.currPct}%): no eligible healthy successor left on the Relay Rail.`
          );
        }
        return { triggered: true, skippedReason: 'no-healthy-successor' };
      }

      // Re-verify post-probe invariants: a manual switch, rail disable, or sibling-window
      // takeover could have completed while pre-flight candidate probes were awaiting HTTPS.
      if (this.disposed) {
        return { triggered: false, skippedReason: 'disposed' };
      }
      if (this.switchesInFlight.has(provider)) {
        return { triggered: false, skippedReason: 'in-flight' };
      }
      if (!isFailoverLockOwned(provider, lock.token)) {
        return { triggered: false, skippedReason: 'locked-by-sibling-window' };
      }
      const postProbeCtx = this.resolveFailoverContext(provider);
      if (
        postProbeCtx.activeProfile?.id === selectedTarget.id ||
        (ctx.activeProfile?.id &&
          postProbeCtx.activeProfile?.id &&
          postProbeCtx.activeProfile.id !== ctx.activeProfile.id)
      ) {
        return { triggered: false, skippedReason: 'active-changed' };
      }
      if (!options?.forceTest) {
        const postProbeRail = this.getFailoverRailSafe(provider);
        if (!postProbeRail.enabled) {
          return { triggered: false, skippedReason: 'disabled' };
        }
        const postProbeStamp = readRecentFailoverStamp(provider);
        const samePostProbeOrigin =
          !isHardZeroEmergency ||
          !ctx.activeProfile?.id ||
          !postProbeStamp?.fromProfileId ||
          postProbeStamp.fromProfileId === ctx.activeProfile.id;
        if (
          postProbeStamp &&
          samePostProbeOrigin &&
          Date.now() - postProbeStamp.completedAt < FAILOVER_COOLDOWN_MS
        ) {
          return { triggered: false, skippedReason: 'cross-window-cooldown' };
        }
      }

      const isTestCutoff = Boolean(options?.forceTest && options?.forceTestMode === 'cutoff');
      const autoReason = options?.forceTest
        ? isTestCutoff
          ? 'relay 0% cutoff test'
          : 'relay test cut'
        : `${trigger!.poolLabel} hit ${trigger!.currPct}%`;

      // Merge any Codex `usage_limit` / `goal_usage_limited` events that arrived while
      // pre-flight standby probes were running (`10% -> 0%` cliff race protection).
      const usageLimitsFresh =
        this.pendingCodexUsageLimitAt === 0 ||
        Date.now() - this.pendingCodexUsageLimitAt <= 30_000;
      if (provider === 'codex' && !usageLimitsFresh) {
        this.pendingCodexUsageLimitChats.clear();
        this.pendingCodexUsageLimitGoals.clear();
        this.pendingCodexUsageLimitAt = 0;
      }
      const accumulatedUsageChats =
        provider === 'codex' && (!options?.forceTest || isTestCutoff)
          ? Array.from(this.pendingCodexUsageLimitChats)
          : [];
      const accumulatedUsageGoals =
        provider === 'codex' && (!options?.forceTest || isTestCutoff)
          ? Array.from(this.pendingCodexUsageLimitGoals)
          : [];
      if (provider === 'codex' && (!options?.forceTest || isTestCutoff)) {
        this.pendingCodexUsageLimitChats.clear();
        this.pendingCodexUsageLimitGoals.clear();
        this.pendingCodexUsageLimitAt = 0;
      }
      const codexHasAccumulatedLimit =
        provider === 'codex' &&
        (accumulatedUsageChats.length > 0 || accumulatedUsageGoals.length > 0);

      // Deferred Turn-Boundary Drain for Codex Autopilot: when a turn, subagent, or background
      // script is still running and Account A has NOT yet hit hard 0% (`usageLimitExceeded`) nor
      // explicit test cutoff, release the lock without mutating `auth.json` or writing the cooldown
      // stamp yet, and arm the queued drain so Account A finishes cleanly before cutting to `#1`.
      const useCodexSurgical =
        provider === 'codex'
          ? vscode.workspace
              .getConfiguration('charlier')
              .get<boolean>('codexSurgicalReload', true)
          : false;
      if (
        provider === 'codex' &&
        useCodexSurgical &&
        !options?.forceDepletedTrigger &&
        !codexHasAccumulatedLimit &&
        !isTestCutoff
      ) {
        const reconcileFn = (this.codexQuotaService as any).reconcileActiveCodexWorkAsync;
        if (typeof reconcileFn === 'function') {
          await reconcileFn.call(this.codexQuotaService, 350).catch(() => null);
        }
        if (this.disposed) {
          return { triggered: false, skippedReason: 'disposed' };
        }
        if (this.switchesInFlight.has(provider)) {
          return { triggered: false, skippedReason: 'in-flight' };
        }
      }
      const codexWork =
        provider === 'codex'
          ? this.getCodexActiveWorkSummary()
          : {
              totalBlockingCount: 0,
              activeRootThreadIds: [] as string[],
              activeSubagentThreadIds: [] as string[],
              activeBackgroundProcessCount: 0,
              waitingThreadIds: [] as string[],
              hasBackgroundOnly: false
            };
      if (
        provider === 'codex' &&
        useCodexSurgical &&
        !options?.forceDepletedTrigger &&
        !codexHasAccumulatedLimit &&
        !isTestCutoff &&
        codexWork.totalBlockingCount > 0
      ) {
        if (lock) {
          releaseFailoverLock(provider, lock.token);
          lock = null;
        }
        this.queueCodexDrain({
          targetProfileId: selectedTarget.id,
          targetProfileName: selectedTarget.name,
          isAutoFailover: true,
          autoFailoverReason: autoReason,
          isTestCut: Boolean(options?.forceTest),
          origin: 'autopilot'
        });
        return {
          triggered: true,
          switchedToId: selectedTarget.id,
          queuedForBoundary: true,
          reason: autoReason
        };
      }

      // Deferred Turn-Boundary Drain for Antigravity Autopilot (`agy >= 1.5.26`):
      // When any chat, `/grill-me`, `/plan`, `/goal`, or subagent is active across live IDE
      // windows and Account A still has quota headroom (`currPct > 0` or soft-drain test), defer
      // the cut cleanly until the turn finishes or Account A hits 0% quota (auto-resuming
      // quota-stopped runs on Account B after MCP servers report ready).
      const useAgySurgical =
        provider === 'antigravity'
          ? vscode.workspace
              .getConfiguration('charlier')
              .get<boolean>('antigravitySurgicalReload', true)
          : false;
      const agyHitZero = Boolean(
        provider === 'antigravity' &&
          (isTestCutoff || (!options?.forceTest && trigger && trigger.currPct === 0))
      );
      const existingAgyDrain =
        provider === 'antigravity' && agyHitZero ? this.pendingAntigravityDrain : null;
      if (existingAgyDrain) {
        this.clearPendingAntigravityDrain(false);
      }
      let agyResumeCascades: Array<{
        cascadeId: string;
        daemon: { httpPort: number; pid?: number; csrfToken: string };
        reason?: 'usage_limit' | 'cut_now' | 'autopilot' | 'subagent_cut';
      }> = [];
      let agyIdleDaemonTaskCount = 0;
      let agyLocalStoppedFiniteBgTasks = 0;
      let agySkipSiblingDaemonPids: Set<number> | undefined;
      if (
        provider === 'antigravity' &&
        useAgySurgical &&
        (typeof (this.quotaService as any).inspectLocalAntigravityCascades === 'function' ||
          typeof this.quotaService.inspectAllActiveAntigravityCascades === 'function')
      ) {
        const agyVer =
          typeof this.quotaService.detectAgyVersionAsync === 'function'
            ? await this.quotaService
                .detectAgyVersionAsync()
                .catch(() => ({ version: null, forcesSessionEpochReload: false }))
            : { version: null, forcesSessionEpochReload: false };
        const confirmedSafeLegacyAgy = Boolean(
          agyVer.version && !agyVer.forcesSessionEpochReload
        );
        const agyInspection = confirmedSafeLegacyAgy
          ? null
          : await this.inspectAntigravityCascadesForSharedKeyringWrite();
        if (agyInspection) {
          agyIdleDaemonTaskCount = agyInspection.idleDaemonTaskCount;
          if (agyInspection.blockingCascades.length > 0 && !agyHitZero) {
            if (lock) {
              releaseFailoverLock(provider, lock.token);
              lock = null;
            }
            this.queueAntigravityDrain(
              {
                targetProfileId: selectedTarget.id,
                targetProfileName: selectedTarget.name,
                isAutoFailover: true,
                autoFailoverReason: autoReason,
                triggeredPoolKey: effectivePoolKey,
                isTestCut: Boolean(options?.forceTest),
                origin: 'autopilot'
              },
              agyInspection
            );
            return {
              triggered: true,
              switchedToId: selectedTarget.id,
              queuedForBoundary: true,
              reason: autoReason
            };
          }
          if (agyHitZero) {
            if (agyInspection.busyDaemonPids?.size) {
              agySkipSiblingDaemonPids = new Set<number>(agyInspection.busyDaemonPids);
            }
            agyLocalStoppedFiniteBgTasks = this.countFiniteBackgroundTasks(agyInspection, true);
            const refreshWindowMs = Math.max(
              this.getAutoRefreshIntervalMs() + 30_000,
              120_000
            );
            const recentCutoff = Date.now() - refreshWindowMs;
            const resumeById = new Map<
              string,
              { daemon: { httpPort: number; pid?: number; csrfToken: string }; reason?: 'usage_limit' | 'subagent_cut' }
            >();
            // Scope auto-resume strictly to THIS window's local daemon; sibling windows
            // independently manage their own external sync and recovery.
            for (const c of agyInspection.resumeCandidates) {
              if (c.isSiblingDaemon) continue;
              resumeById.set(c.cascadeId, { daemon: c.daemon, reason: 'usage_limit' });
            }
            if (Array.isArray(agyInspection.subagentParentCandidates)) {
              for (const p of agyInspection.subagentParentCandidates) {
                if (p.isSiblingDaemon || resumeById.has(p.cascadeId)) continue;
                resumeById.set(p.cascadeId, { daemon: p.daemon, reason: 'subagent_cut' });
              }
            }
            for (const c of agyInspection.errorTerminatedRoots) {
              if (c.isSiblingDaemon) continue;
              const trackedInDrain =
                existingAgyDrain?.trackedRunningCascades.has(c.cascadeId) ||
                existingAgyDrain?.trackedSubagentParents.has(c.cascadeId);
              if (trackedInDrain || !c.lastModifiedMs || c.lastModifiedMs >= recentCutoff) {
                resumeById.set(c.cascadeId, { daemon: c.daemon, reason: 'usage_limit' });
              }
            }
            agyResumeCascades = Array.from(resumeById.entries()).map(
              ([cascadeId, info]) => ({ cascadeId, daemon: info.daemon, reason: info.reason })
            );
          }
        }
      }

      const isUsageLimitRecovery = Boolean(
        (provider === 'codex' &&
          (options?.forceDepletedTrigger || codexHasAccumulatedLimit || isTestCutoff)) ||
          agyHitZero
      );
      const usageLimitChatThreadIds = Array.from(
        new Set([
          ...(isUsageLimitRecovery && options?.usageLimitThreadId && !options?.isGoalUsageLimited
            ? [options.usageLimitThreadId]
            : []),
          ...(provider === 'codex' && isTestCutoff ? codexWork.activeRootThreadIds : []),
          ...accumulatedUsageChats
        ])
      );
      const usageLimitGoalThreadIds = Array.from(
        new Set([
          ...(isUsageLimitRecovery && options?.usageLimitThreadId && options?.isGoalUsageLimited
            ? [options.usageLimitThreadId]
            : []),
          ...accumulatedUsageGoals
        ])
      );

      this.switchesInFlight.add(provider);
      try {
        await this.performSwitch(selectedTarget.id, provider, false, {
          isAutoFailover: true,
          isTestCut: Boolean(options?.forceTest),
          autoFailoverReason: autoReason,
          forceImmediate: true,
          codexTriggerKind: isUsageLimitRecovery ? 'usage_limit' : 'immediate',
          usageLimitChatThreadIds,
          usageLimitGoalThreadIds,
          isUsageLimitRecovery,
          ...(provider === 'antigravity'
            ? {
                resumeAntigravityCascades: agyResumeCascades,
                idleDaemonTaskCount: agyIdleDaemonTaskCount,
                skipSiblingDaemonPids: agySkipSiblingDaemonPids,
                coordinatedAntigravityCut: agyHitZero ? ('usage_limit' as const) : undefined,
                localStoppedFiniteBgTasks: agyLocalStoppedFiniteBgTasks
              }
            : {})
        });
      } finally {
        this.switchesInFlight.delete(provider);
      }

      const completedAt = Date.now();
      if (!options?.forceTest) {
        this.lastAutoFailoverAt[provider] = completedAt;
        this.lastAutoFailoverFromProfileId[provider] = ctx.activeProfile?.id || null;
        try {
          recordFailoverStamp(provider, {
            windowId: this.failoverWindowId,
            pid: process.pid,
            fromProfileId: ctx.activeProfile?.id || null,
            toProfileId: selectedTarget.id,
            reason: autoReason,
            completedAt
          });
        } catch {}
      }

      return {
        triggered: true,
        switchedToId: selectedTarget.id,
        reason: autoReason
      };
    } finally {
      if (lock) {
        releaseFailoverLock(provider, lock.token);
      }
      this.failoverInFlight.delete(provider);
    }
  }

  public async handleTestAutoFailover(
    providerOverride?: ActiveProviderId
  ): Promise<void> {
    const provider = providerOverride || this.selectedProvider;
    const providerTitle = provider === 'codex' ? 'Codex' : 'Antigravity';
    const ctx = this.resolveFailoverContext(provider);
    const rail = this.getFailoverRailSafe(provider);
    const queue = sanitizeFailoverRailQueue({
      rawQueue: rail.queue,
      profiles: ctx.profiles,
      activeProfileId: ctx.activeProfile?.id || null
    });

    if (queue.length === 0) {
      const choice = await vscode.window.showInformationMessage(
        `Charlier: Queue at least one standby account on the ${providerTitle} Relay Rail in the Cockpit first, then run Test Autopilot Relay Cut.`,
        'Open Cockpit'
      );
      if (choice === 'Open Cockpit') {
        await vscode.commands
          .executeCommand('charlier.openCockpit')
          .then(undefined, () => {});
      }
      return;
    }

    if (
      (provider === 'codex' && this.codexQuotaService.getPendingExternalAuthSync?.()) ||
      (provider === 'antigravity' && this.pendingAntigravityExternalSync)
    ) {
      vscode.window.showWarningMessage(
        `Charlier: Autopilot Relay test skipped for ${providerTitle} (this window is still syncing an external switch from another window).`
      );
      return;
    }

    // Re-running Test Autopilot Relay Cut while a test drain is already queued executes Cut Now
    // cleanly instead of overwriting the drain and popping a duplicate notification.
    if (provider === 'codex' && this.pendingCodexDrain?.isTestCut) {
      await this.handleCutNowCodex();
      return;
    }
    if (provider === 'antigravity' && this.pendingAntigravityDrain?.isTestCut) {
      await this.handleCutNowAntigravity();
      return;
    }
    if (
      (provider === 'codex' && this.pendingCodexDrain && !this.pendingCodexDrain.isTestCut) ||
      (provider === 'antigravity' &&
        this.pendingAntigravityDrain &&
        !this.pendingAntigravityDrain.isTestCut)
    ) {
      vscode.window.showWarningMessage(
        `Charlier: Autopilot Relay test skipped for ${providerTitle} (a live switch drain is already queued).`
      );
      return;
    }

    // Fail fast before popping the mid-turn Cutoff vs Drain picker if every queued standby is
    // currently ineligible (`SKIP` / `PAUSED · CLI`) or freshly confirmed depleted (`<= floor`).
    if (provider === 'antigravity') {
      if (
        !this.quotaService.getCachedSummary?.() &&
        typeof this.quotaService.getQuotaSummary === 'function'
      ) {
        let coldTimer: NodeJS.Timeout | null = null;
        try {
          await Promise.race([
            this.quotaService.getQuotaSummary(false).catch(() => null),
            new Promise<null>((resolve) => {
              coldTimer = setTimeout(() => resolve(null), 600);
              (coldTimer as any)?.unref?.();
            })
          ]);
        } finally {
          if (coldTimer) {
            clearTimeout(coldTimer);
            coldTimer = null;
          }
        }
      }
      if (typeof (this.quotaService as any).refreshActiveModelPoolFast === 'function') {
        await (this.quotaService as any).refreshActiveModelPoolFast(200).catch(() => null);
      }
    }
    const testNow = Date.now();
    const testThresholdPct = this.getFailoverThresholdPct();
    const testClaimedIds = this.getClaimedProfileIds(provider);
    const testActiveModelPool =
      provider === 'antigravity'
        ? this.resolveActiveAntigravityModelPool(
            null,
            ctx.activeEmail,
            ctx.identityKey,
            ctx.activePlan
          )
        : null;
    const hasViableTestCandidate = queue.some((candId) => {
      const candidate = ctx.profiles.find((p) => p.id === candId);
      if (!candidate) return false;
      const elig = isProfileEligibleForFailoverRail({
        provider,
        activeProfile: ctx.activeProfile,
        activePlan: ctx.activePlan,
        activeAuthMode: ctx.activeAuthMode,
        candidate,
        claimedProfileIds: testClaimedIds
      });
      if (!elig.eligible) return false;
      const readiness = assessStandbyFailoverReadiness({
        provider,
        candidate,
        thresholdPct: testThresholdPct,
        activeModelPool: testActiveModelPool,
        now: testNow,
        normalizeCodexMetric:
          provider === 'codex'
            ? (cm, am) => codexMetricForDisplay(healExpiredCodexMetric(cm), am)
            : undefined
      });
      if (readiness.hasHeadroomNow || readiness.state === 'unknown' || elig.sharedCliWarning) {
        return true;
      }
      const updatedAt = candidate.cachedQuota?.updatedAt || 0;
      const isStale = updatedAt <= 0 || testNow - updatedAt > 90_000;
      const unconfirmedReset = hasUnconfirmedExpiredReset(provider, candidate.cachedQuota, testNow, {
        thresholdPct: testThresholdPct,
        triggeredPoolKey: testActiveModelPool,
        plan: candidate.planOverride || candidate.cachedQuota?.plan || null
      });
      return isStale || unconfirmedReset;
    });
    if (!hasViableTestCandidate) {
      vscode.window.showWarningMessage(
        `Charlier: Autopilot Relay test skipped for ${providerTitle} (no eligible healthy standby found on the Relay Rail).`
      );
      return;
    }

    let forceTestMode: 'cutoff' | 'drain' | undefined;
    let hasActiveMidTurn = false;
    if (provider === 'codex') {
      const reconcileFn = (this.codexQuotaService as any).reconcileActiveCodexWorkAsync;
      if (typeof reconcileFn === 'function') {
        await reconcileFn.call(this.codexQuotaService, 350).catch(() => null);
      }
      hasActiveMidTurn = this.getCodexActiveWorkSummary().totalBlockingCount > 0;
    } else if (
      typeof (this.quotaService as any).inspectLocalAntigravityCascades === 'function' ||
      typeof this.quotaService.inspectAllActiveAntigravityCascades === 'function'
    ) {
      const agyVer =
        typeof this.quotaService.detectAgyVersionAsync === 'function'
          ? await this.quotaService
              .detectAgyVersionAsync()
              .catch(() => ({ version: null, forcesSessionEpochReload: false }))
          : { version: null, forcesSessionEpochReload: false };
      const confirmedSafeLegacyAgy = Boolean(agyVer.version && !agyVer.forcesSessionEpochReload);
      if (!confirmedSafeLegacyAgy) {
        const insp = await this.inspectAntigravityCascadesForSharedKeyringWrite();
        hasActiveMidTurn = Boolean(insp && insp.blockingCascades.length > 0);
      }
    }

    if (hasActiveMidTurn && typeof vscode.window.showQuickPick === 'function') {
      const thresholdPct = this.getFailoverThresholdPct();
      const picked = await vscode.window.showQuickPick(
        [
          {
            label: '$(zap) Simulate 0% Hard Cutoff (Cut Now + Auto-Resume)',
            description: 'Immediate mid-turn cut + full 0% auto-resume pipeline',
            mode: 'cutoff' as const
          },
          {
            label: `$(sync) Simulate ${thresholdPct}% Soft Drain (Finish Turn, Then Cut)`,
            description: 'Queues turn-boundary drain until current turn finishes',
            mode: 'drain' as const
          }
        ],
        {
          title: `Test Autopilot Relay Cut (${providerTitle})`,
          placeHolder: 'Active turn detected - choose which Autopilot Relay path to simulate'
        }
      );
      if (!picked) {
        return;
      }
      forceTestMode = picked.mode;
    }

    const res = await this.evaluateAutoFailover(provider, {
      forceTest: true,
      forceTestMode,
      forceTestPoolKey: testActiveModelPool
    });
    if (!res.switchedToId) {
      const detail =
        res.skippedReason === 'no-healthy-successor'
          ? 'no eligible healthy standby found on the Relay Rail'
          : res.skippedReason === 'locked-by-sibling-window'
            ? 'another IDE window is already executing a failover cut'
            : res.skippedReason || 'busy';
      vscode.window.showWarningMessage(
        `Charlier: Autopilot Relay test skipped for ${providerTitle} (${detail}).`
      );
    }
  }

  private flashLiveCutCue(
    provider: ActiveProviderId,
    profileName: string,
    detail: string,
    pillLabel = 'LIVE CUT',
    durationMs = 2200
  ): void {
    if (this.disposed) return;
    const providerLabel = provider === 'codex' ? 'Codex' : 'Antigravity';
    this.sidebar?.notifyLiveCut?.(provider, pillLabel, detail, durationMs);
    this.clearLiveCutCue();
    if (typeof vscode.window.withProgress === 'function') {
      const actionVerb =
        pillLabel === 'AUTO-CUT'
          ? 'Auto-cut'
          : pillLabel === 'RECONNECTED'
            ? 'Reconnected'
            : 'Live cut';
      const title = `Charlier · ${actionVerb} ${providerLabel} to "${profileName}" (${detail})`;
      const location = vscode.ProgressLocation?.Notification ?? 15;
      const done = new Promise<void>((resolve) => {
        this.liveCutResolve = resolve;
        const timer = setTimeout(() => {
          if (this.liveCutTimer === timer) {
            this.liveCutTimer = null;
          }
          if (this.liveCutResolve === resolve) {
            this.liveCutResolve = null;
          }
          resolve();
        }, durationMs);
        timer.unref?.();
        this.liveCutTimer = timer;
      });
      Promise.resolve(
        vscode.window.withProgress(
          {
            location,
            title,
            cancellable: false
          },
          () => done
        )
      ).catch(() => {});
    }
  }

  public dispose(): void {
    this.disposed = true;
    this.antigravityPanelOnAuthGate = false;
    this.codexPanelOnAuthGate = false;
    this.clearPendingCodexDrain(false);
    this.clearPendingAntigravityDrain(false);
    this.clearPendingAntigravityExternalSync(false);
    this.pendingCodexUsageLimitChats.clear();
    this.pendingCodexUsageLimitGoals.clear();
    try {
      this.unsubCodexTurnLifecycle?.();
    } catch {}
    this.unsubCodexTurnLifecycle = null;
    try {
      this.unsubCodexExternalSync?.();
    } catch {}
    this.unsubCodexExternalSync = null;
    this.clearLiveCutCue();
    this.stopAwaitingLoginWatch();
    this.stopAutoRefreshLoop();
    try {
      (this.quotaService as any).dispose?.();
    } catch {}
    for (const key of Object.keys(this.activityRefreshTimers) as ActiveProviderId[]) {
      const t = this.activityRefreshTimers[key];
      if (t) clearTimeout(t);
    }
    this.activityRefreshTimers = {};
    if (this.scheduledUpdateTimer) {
      clearTimeout(this.scheduledUpdateTimer);
      this.scheduledUpdateTimer = null;
    }
    if (this.loginFollowUpTimer) {
      clearTimeout(this.loginFollowUpTimer);
      this.loginFollowUpTimer = null;
    }
    if (this.focusAuthGateFollowUpTimer) {
      clearTimeout(this.focusAuthGateFollowUpTimer);
      this.focusAuthGateFollowUpTimer = null;
    }
    if (this.autoSwitchDebounceTimer) {
      clearTimeout(this.autoSwitchDebounceTimer);
      this.autoSwitchDebounceTimer = null;
    }
    for (const timer of this.cutSignalCleanupTimers) {
      clearTimeout(timer);
    }
    this.cutSignalCleanupTimers.clear();
    for (const timer of this.hijackOpenTimers) {
      clearTimeout(timer);
    }
    this.hijackOpenTimers.clear();
    this.claimedTerminals.clear();
    this.launchedCliTerminals.clear();
    this.statusBarItem.dispose();
  }
}
