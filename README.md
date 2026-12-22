<div align="center">

<br/>

<img src="media/icon.png" alt="Charlier Logo" width="128" height="128" />

# Charlier

**Run multiple Google Antigravity and OpenAI Codex accounts in one editor. Switch mid-chat, auto-failover on empty, and run parallel CLI sessions without a single reload.**

*Zero-kill hot-swaps on Google Antigravity (`~15ms`) and OpenAI Codex (`0ms` idle), **Autopilot Relay** auto-failover at `<=5%`, live `5h` and `7d` usage across active and standby accounts, and isolated `CLI Only` terminals across Windows, macOS, and Linux. Zero runtime npm dependencies.*

<p>
  <a href="#cross-os-architecture"><img src="https://img.shields.io/badge/Windows-DPAPI%20%2B%20WinCred%20N--API-0F2028?style=flat-square&logo=data:image/svg%2bxml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCIgZmlsbD0iIzg2RjY1QyI%2bPHBhdGggZD0iTTAgMGgxMS4zNzd2MTEuMzcySDB6bTEyLjYyMyAwSDI0djExLjM3MkgxMi42MjN6TTAgMTIuNjIzaDExLjM3N1YyNEgwem0xMi42MjMgMEgyNFYyNEgxMi42MjN6Ii8%2bPC9zdmc%2b" alt="Windows" height="26" /></a>
  <a href="#cross-os-architecture"><img src="https://img.shields.io/badge/macOS-Keychain%20CLI-0F2028?style=flat-square&logo=apple&logoColor=86F65C" alt="macOS" height="26" /></a>
  <a href="#cross-os-architecture"><img src="https://img.shields.io/badge/Linux-Secret%20Service%20%2F%20D--Bus-0F2028?style=flat-square&logo=linux&logoColor=86F65C" alt="Linux" height="26" /></a>
</p>
<p><sub>&middot;&nbsp;&nbsp;&nbsp;&middot;&nbsp;&nbsp;&nbsp;&middot;</sub></p>
<p>
  <img src="https://img.shields.io/badge/Charlier-v0.4.1-0B1119?style=flat-square&labelColor=131C26&color=86F65C" alt="Version 0.4.1" height="22" />
  <img src="https://img.shields.io/badge/Runtime%20Deps-0%20npm%20packages-0B1119?style=flat-square&labelColor=131C26&color=19B995" alt="Zero Dependencies" height="22" />
  <a href="https://marketplace.visualstudio.com/items?itemName=Sernine.charlier"><img src="https://img.shields.io/badge/VS%20Code-Marketplace-0B1119?style=flat-square&labelColor=131C26&color=8DBCF6&logo=data:image/svg%2bxml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCIgZmlsbD0iIzhEQkNGNiI%2bPHBhdGggZD0iTTIzLjE1IDIuNTg3TDE4LjIxLjIxYTEuNDk0IDEuNDk0IDAgMCAwLTEuNzA1LjI5bC05LjQ2IDguNjMtNC4xMi0zLjEyOGEuOTk5Ljk5OSAwIDAgMC0xLjI3Ni4wNTdMLjMyNyA3LjI2MUExIDEgMCAwIDAgLjMyNiA4Ljc0TDMuODk5IDEyIC4zMjYgMTUuMjZhMSAxIDAgMCAwIC4wMDEgMS40NzlMMS42NSAxNy45NGEuOTk5Ljk5OSAwIDAgMCAxLjI3Ni4wNTdsNC4xMi0zLjEyOCA5LjQ2IDguNjNhMS40OTIgMS40OTIgMCAwIDAgMS43MDQuMjlsNC45NDItMi4zNzdBMS41IDEuNSAwIDAgMCAyNCAxOS44OFY0LjEyYTEuNSAxLjUgMCAwIDAtLjg1LTEuNTMzem0tNS4xNDYgMTQuODYxTDEwLjgyNiAxMmw3LjE3OC01LjQ0OHYxMC44OTZ6Ii8%2bPC9zdmc%2b" alt="VS Code Marketplace" height="22" /></a>
  <a href="https://open-vsx.org/extension/Sernine/charlier"><img src="https://img.shields.io/badge/Open%20VSX-Registry-0B1119?style=flat-square&labelColor=131C26&color=92D6BE&logo=data:image/svg%2bxml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCIgZmlsbD0iIzkyRDZCRSI%2bPHBhdGggZD0iTTEyIDFMMiA2LjV2MTFMMTIgMjNsMTAtNS41di0xMUwxMiAxem0wIDIuMzFsNy41IDQuMTJMMTIgMTEuNTUgNC41IDcuNDMgMTIgMy4zMXpNNCA5LjQ0bDcgMy44NXY3LjRsLTctMy44NXYtNy40em05IDExLjI1di03LjRsNy0zLjg1djcuNGwtNyAzLjg1eiIvPjwvc3ZnPg==" alt="Open VSX" height="22" /></a>
</p>

</div>

<br/>

<p align="center"><sub><strong>Walkthrough</strong> &nbsp;&middot;&nbsp; <code>1:27</code></sub></p>

https://github.com/user-attachments/assets/2fa4e401-dfff-4e62-8f46-70da48982a05

<br/>

<p align="center">
  <img src="art/screenshots/cockpit-antigravity.png" alt="Charlier Google Antigravity Cockpit, active-model Autopilot Relay (G ONLY / #1 · G), aligned G 5h / G 7d / C 5h / C 7d Hover Matrix, and Unified Status Bar" width="100%" />
</p>
<p align="center"><sub><strong>Google Antigravity</strong> - Night Cut Cockpit, active-model Autopilot Relay (<code>G ONLY</code> / <code>#1 · G</code>), aligned <code>G 5h | G 7d | C 5h | C 7d</code> Hover Matrix, <code>CLI CLAIMED</code> terminal tracking, <code>VERIFY NEEDED</code> handling, and Unified Status Bar.</sub></p>

<br/>

<p align="center">
  <img src="art/screenshots/cockpit-codex.png" alt="Charlier OpenAI Codex Cockpit, Reset Credits, Relay Rail, 5h / 7d / Review Hover Matrix, and Unified Status Bar" width="100%" />
</p>
<p align="center"><sub><strong>OpenAI Codex</strong> - Night Cut Cockpit, Reset Credits, RTR-safe Relay Rail, <code>5h | 7d | Review</code> Hover Matrix, <code>RE-AUTH</code> triage, and Unified Status Bar.</sub></p>

---

## Switch Accounts Without Wrecking Your Session

Both Google Antigravity and OpenAI Codex assume one login per machine across your editor and your terminal. Every other switcher runs into the same four walls:

- **Switching kills the room**: restarting the Extension Host or reloading your window drops language servers, debuggers, MCP servers, and every other running agent at once.
- **One global login locks both IDE and CLI**: you cannot keep Account A pinned in your editor while running Accounts B and C in terminal sessions without colliding on disk or in the OS keyring.
- **Mid-chat switches drop your thread**: hit `0%` mid-refactor and your active chat, Goal, subagents, or tool calls die on the floor with no automatic recovery.
- **Multiple windows step on each other**: switching in Window 2 abruptly breaks active work in Window 1 or leaves gauges stale everywhere else.

Charlier removes all four bottlenecks across **VS Code**, **VSCodium-based editors** (VSCodium, Cursor, Windsurf, and forks), and **Antigravity IDE**:

### 1. Mid-Chat Account Switching With Automatic Resume
Charlier talks directly to each provider backend instead of nuking your Extension Host. Idle switches land immediately (`0ms` on Codex, `~15ms` on Antigravity); active switches protect the work on screen.

- **Deferred Turn-Boundary Drain**: Click Switch mid-turn and Charlier holds credential writes behind a clean drain banner (`Switching -> <Account>`) until the current turn, subagents, or background commands finish. Zero broken thought chains, zero dead MCP calls, zero duplicate prose.
- **Hard `0%` Recovery & Phase-Smart `Cut Now`**: Hit a hard `0%` quota stop and Charlier cuts immediately to the next account and picks the exact same conversation back up. Manual **`Cut Now`** / **`Cut All Now`** is Phase-Smart: active Goals, tool loops, web search, reasoning, subagent handoffs, and `commentary` progress updates continue cleanly across compatible tiers, while mid-sentence prose settles cleanly without rewriting half a reply. Pure clarification prompts in Codex (`/grill-me`, `/plan`, option pickers) re-ask cleanly on Account B without guessing your answer; destructive approvals, Antigravity waiting prompts, and finite terminal scripts stay safely paused.
- **Google Antigravity (Version-Adaptive Zero-Kill Hydration)**: Hydrates live `agy` daemons in `~15ms` via `HasAuthToken` with zero process kills (so you never hit Antigravity's 3-restarts-in-10-minutes crash wall). On `agy <= 1.5.25`, healthy same-tier swaps run with zero panel blink. On `agy >= 1.5.26`, Click 1 waits safely for active work across open Antigravity windows, explicit **`Cut All Now`** / hard `0%` coordinates parallel reconnects across them, your exact open view (project chat, scratch chat, or blank New Chat) stays intact, and stopped chats/subagents resume the instant MCP servers report `READY`.
- **OpenAI Codex (Zero-Remount Smart Ghost Cut)**: Swaps `codex app-server` in place with zero sidebar remount on healthy same-capability swaps, keeping you planted inside your open chat or Goal with no `"Conversation not found"` and no dead Resume button. Full remount runs automatically only on `Paid <-> Free` tier jumps, `ChatGPT <-> API Key` flips, or login/re-auth gates.

### 2. Autopilot Relay: Step Away Without Hitting a Wall
Kick off a long refactor, test loop, or overnight agent run and let Charlier handle the handoff. Click **`+ Relay`** on ready standby cards in Cockpit to arm an ordered queue (`#1 -> #2 -> #3`), with `↑`/`↓`/`×`/`Clear` reordering, `ON`/`OFF` pause without losing your order, and matching Hover Matrix pills while the Status Bar stays quiet: `#1` when a queued backup is ready, shifting to `#1 · G` / `#1 · C` (Antigravity, one pool left), `#1 wait`, or `#1 check` as its headroom changes.

- **Active-Model & Pool Precision**: Triggers at your floor (`charlier.autoFailoverThreshold`, default **`5%`**, range `1%`-`15%`) only when the pool you are actively burning drops downward (`curr <= floor && curr < prev`), catching sudden `0%` cliff drops even in background tabs or unfocused windows across both dual-window (`5h + 7d`) and single-window (`7d`-only, `24h`-only, `5h`-only) plans. On Antigravity Paid, Charlier streams your active model family (`Gemini` vs `Claude`) in real time so Cockpit and the Hover Matrix react instantly when you switch models while idle, locks to the launch model of any running chat until that turn finishes, never swaps `Claude <-> Gemini` mid-chat, never misfires on startup, and never interrupts an `85%` Gemini chat because `Claude & GPT` was already at `0%`.
- **Tier, Readiness, Health & RTR Safety**: Enforces compatible capability bands (`Paid <-> Paid` and `Free -> Free/Paid` on Antigravity; `Paid <-> Paid` or `Free <-> Free` on Codex; tier mismatches and `API Key` stay hidden). Matching-tier standbys that currently cannot back up your active run (`0%` on the active model's pool, unfetched `--` quota, `RE-AUTH`, `VERIFY NEEDED`, or Codex `CLI CLAIMED`) render a greyed-out `+ Relay` button explaining why instead of arming a dead backup. If an already-queued standby later drains or mismatches after a model switch, its chip dims honestly (`WAIT · <reset>`, `WAIT · G <reset>`, `WAIT · C <reset>`, `CHECK`, `PAUSED · CLI`) and holds the rail at amber **`WAITING`** until headroom recovers, while single-pool-ready standbys show **`G ONLY`** or **`C ONLY`**.
- **Multi-Window Locking, Pre-Flight Checks & Live Soak Test**: Coordinates parallel windows via an atomic `failover-<provider>.lock`, a `60s` anti-cascade cooldown (bypassed automatically if Account B hits a hard `0%` emergency so Account C rescues it), PID-checked drain leases, and live pre-flight verification on expired-reset caches so Charlier never cuts blindly onto an unconfirmed `0%` account. Run **`Charlier: Test Autopilot Relay Cut`** anytime (with a mid-turn picker for `0%` hard cutoff vs `5%` soft drain) to soak-test the real failover pipeline before stepping away.

### 3. Run One Account in Your Editor and Others in Parallel Terminals
Running two `codex` or `agy` accounts at once is normally blocked by one shared auth file and OS keyring.

With [`CLI Only` Mode](#multi-window--cli-concurrency-cli-only-mode), click one button on any standby card to keep **Account A pinned in your editor** while launching **Accounts B, C, and D in parallel terminal sessions**. Each terminal runs inside its own isolated home under `~/.gemini/charlier/cli-homes/`, bypasses shared OS keyrings, badges the card **`CLI CLAIMED`** (`>_ Focus CLI` jumps straight back to the open tab), and syncs rotated tokens back to your vault on exit.

### 4. Live `5h` & `7d` Telemetry Across Every Window
Open Cockpit or just hover the Status Bar pill: both surfaces show live **`5h` and `7d`** headroom across every saved account without switching logins.

- **Clean At-a-Glance Overlays**: Antigravity's hover table lines up **`G 5h | G 7d | C 5h | C 7d`** cleanly column-by-column (collapsing to `Gemini | Claude` when every visible account is single-window), matching Codex's **`5h Pool | 7d Pool | Review | Snap`** layout. Healthy accounts always sort to the top by plan tier, while `VERIFY NEEDED` and `RE-AUTH` accounts tuck cleanly at the bottom sorted by their own tiers.
- **Synced Across Windows, Instant After Browser Auth**: Codex stdout pushes (`0ms`), post-turn Antigravity daemon syncs, lightweight cross-window `metadata.json` watching, `60s` focused ticks, and `5m` direct HTTPS standby pulls keep idle and sibling windows synced with zero extra cloud spam. Returning from Google verification, re-auth, or `+ Add Account` in your browser wakes Charlier at `0ms` on window focus so gauges unlock ahead of the IDE's own reload.

Named after the **Charlier pass**: the classic one-handed card cut that brings the bottom half of the deck cleanly to the top. Built under **Sernine**.

---

<a id="quick-start"></a>
## Quick Start

### Install
- **VS Code**: Install from **[Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=Sernine.charlier)** (`ext install Sernine.charlier`).
- **Antigravity IDE & VSCodium-Based IDEs**: Search **`Sernine.charlier`** in Extensions, or install from **[Open VSX](https://open-vsx.org/extension/Sernine/charlier)** (works in Antigravity IDE, VSCodium, Cursor, Windsurf, and other Open VSX editors).
- **Manual `.vsix`**: Grab the latest release from **[GitHub Releases](https://github.com/prince-sernine/charlier/releases)** and run `Extensions: Install from VSIX...`.

### Use
1. **Open Cockpit or Hover the Status Bar**: Click the Charlier card-cut icon in the Activity Bar, or hover the unified Status Bar pill in the bottom right for the full `5h` + `7d` multi-account overlay.
2. **Switch Provider Decks**: Click **`‹ Antigravity | Codex ›`** in Cockpit or **`◀ Antigravity · Codex ▶`** in the hover footer (view-only, zero reloads).
3. **Save, Switch, Relay, or Launch a CLI**: Click **`Save to Vault`** on an unsaved login, **`+ Add Account`** for a revocation-safe login slot, **`⇄ Switch`** to hot-swap your editor, **`+ Relay`** on standby cards to arm automatic failover, or **`CLI Only`** on any standby card to launch a parallel terminal session.

---

## How Charlier Compares

| Capability | Charlier | Typical Account Switchers | Manual Sign-Out / Sign-In |
| :--- | :--- | :--- | :--- |
| **Autopilot Relay Failover** | **Yes** - ordered `#1 -> #2 -> #3` Relay Rail auto-cuts at `<=5%` on live active-pool burn with cross-OS locking and tier/RTR guards | **No** - manual switching only after your run stops at `0%` | Manual interruption |
| **Live Chat & Goal Continuity** | **Yes** - defers mid-turn switches to turn boundaries, recovers hard `0%` runs automatically, runs Phase-Smart `Cut Now`, preserves exact open chats / `web_search` / `:workspace` sandboxes / Plan mode / Codex question cards, rolls Goals across all tiers, and handles parallel windows cleanly | **No** - drops active sessions, breaks open threads, or forces a full reload | Loses session state |
| **Parallel CLI + IDE Accounts** | **Yes** - run isolated `codex --no-daemon` and `agy` sessions on standby accounts while your IDE account stays pinned | **No** - single global login clobbers IDE credentials or collides in OS keyring | Manual env juggling |
| **Single-Provider Hot-Swap** | **Yes** - switches only the provider you clicked; sibling AI extensions, LSPs, and debuggers keep running | **No** - restarts the entire Extension Host and drops every running agent | Full browser OAuth roundtrip |
| **Switch Handoff Latency** | **`~15ms` zero-kill Antigravity hydration (`~600ms` chat-preserving reconnect on `agy >= 1.5.26`); `0ms` idle Codex Ghost Cut (`~50ms` remount only on tier/auth jumps)** | `3s-8s` full Extension Host or window reload | `30s-60s` browser login + callback |
| **Antigravity 10-Min Crash Wall** | **Bypassed** - zero-kill `HasAuthToken` hydration swaps back-to-back without burning Google's 3-restart crash budget | **Hits wall** - repeated process kills trip `recovery_budget_exhausted` | Manual full reload |
| **Google Auth Curveballs** | **Handled** - catches `VERIFY NEEDED` gates, blocks fake `PRO` placeholder stamps, locks `CLI Only`, wires 1-click verify, and recovers at `0ms` on window focus | **Blind** - fails silently or shows bogus cached quota | Manual troubleshooting |
| **Live `5h` + `7d` Telemetry** | **Yes** - `0ms` Codex stdout pushes, post-turn Antigravity sync, cross-window `metadata.json` mirroring, `60s` active ticks, `5m` direct HTTPS standby pulls, aligned hover matrices | **No** - stale until manual reload, blind to standby accounts | **No** |
| **Revocation-Safe Swaps & RTR** | **Yes** - never fires server-side `account/logout`; auto-saves unsaved logins; serialized Codex RTR lock | **No** - invalidates sibling sessions or races single-use refresh tokens | **No** |
| **Multi-Provider in One Vault** | **Google Antigravity + OpenAI Codex** *(Claude & Kimi co-run aware, full vaults next)* | Single provider only | Separate logins everywhere |
| **Footprint & Win32 Security** | **0 npm deps**, zero PowerShell spawns, zero unsigned `.exe` helpers, 15 KB `#![no_std]` Rust N-API | Heavy SQLite WASM bundles, inline PowerShell scripts, or unsigned droppers | N/A |

---

## What It Ships

### 1. Night Cut Cockpit, Aligned Hover Matrix & Unified Status Bar
- **Unified Status Bar Pill & `0ms` Menus**: One Status Bar pill (`priority: 501`) with `0ms` QuickPick, `0ms` in-place Quota Details, and 1-click `workbench.hover.delay` tuning. Shows theme-adaptive <picture><source media="(prefers-color-scheme: light)" srcset="media/providers/antigravity-inline-forest-64.png" /><img src="media/providers/antigravity-inline-mint-64.png" alt="Antigravity" width="15" height="15" align="absmiddle" /></picture> **Antigravity** (`#92D6BE`) and scalloped <picture><source media="(prefers-color-scheme: light)" srcset="media/codex/codex-small-cobalt-64.png" /><img src="media/codex/codex-small-ice-64.png" alt="Codex" width="15" height="15" align="absmiddle" /></picture> **Codex** (`#8DBCF6`) icons plus a trailing `>_` counter when background `CLI Only` terminals are live. Both providers tint by lowest primary pool (`15-49%` / `VERIFY NEEDED` amber, `1-14%` red): Antigravity uses solid red error background only on `RE-AUTH` or `0%` across every primary pool (keeping `G 0% · C 100%` crisp red text since Claude still works), while Codex uses solid red whenever prompts are blocked (`RE-AUTH`, `5h 0%`, or `7d 0%`).
- **Aligned `5h` & `7d` Hover Matrix Parity**: Built for Google's unified pools (`Gemini 4`: `Hydrogen`, `Neon`, `Carbon`; `Claude & GPT`: `Opus`, `Sonnet`) across `Free`, `Go`, `Plus`, `Edu`, `Team`, `Pro`, `Enterprise`, `Ultra Lite`, and `Ultra`, alongside OpenAI Codex (`Free`, `Go`, `Plus`, `Edu`, `Team`, `Enterprise`, `Pro Lite`, `Pro`, `Pro Max`, `API Key`). Antigravity's table renders aligned **`G 5h | G 7d | C 5h | C 7d`** columns (collapsing to `Gemini | Claude` when every visible account is single-window), matching Codex's **`5h Pool | 7d Pool | Review | Snap`** layout. Compact two-line `VERIFY NEEDED` / `RE-AUTH` headers keep hover popups neatly sized without stretching to the right edge of the editor, Hero dials tag whichever cap is biting (`7d cap · 13h 48m`, `5h cap · 2h 15m`, or `5h + 7d`), and Codex **Reset Credits** surface on Hero headers, Standby card faces, drawers, and inline Hover Matrix pills.
- **Healthy-First Sorting, `CLI CLAIMED` Priority & Capacity-Weighted `Best Standby`**: Every list (Cockpit standby rail, Hover Matrix's 4-row cap, and QuickPick) pins the Active Hero first, followed by healthy **`CLI CLAIMED`** terminals, then healthy standbys ranked by provider tier (`Antigravity`: `ULTRA > ULTRA LITE > ENTERPRISE > PRO > TEAM > EDU > PLUS > GO > FREE`; `Codex`: `PRO MAX > PRO > PRO LITE > ENTERPRISE > TEAM > EDU > PLUS > GO > FREE`), and finally broken **`VERIFY NEEDED` / `RE-AUTH`** accounts sorted cleanly at the bottom by their own tiers. When your Hero drops `< 15%`, hits a primary-pool bottleneck, or enters an auth gate, capacity-weighted **`Best Standby`** (`NEXT UP`) ranks usable Paid standbys (`tierWeight * effective min(5h, 7d)`, tie-breaking weekly reserve ahead of `5h`) and only recommends a labeled `Free · X%` fallback at a `<= 5%` cliff or `RE-AUTH` when no Paid standby clears `5%` (never for Claude).
- **Zero-Flicker Controls & Search**: Sequence-guarded DOM patching keeps Cockpit dials from blinking or re-spinning, active/CLI-claimed delete icons stay locked to prevent accidental re-detection loops, Command Palette **`Charlier: Rename Profile`** lets you pick any active or standby profile to rename or set/auto-detect its tier, and decks with `6+` profiles unlock instant `/` search (`Esc` clears).

### 2. Auth Guardrails, Instant Recovery & Background Quotas
- **Direct Background Quota Engine**: Queries Google Cloud Code (`v1internal:loadCodeAssist`, `v1alpha:fetchLicenses`, `fetchAvailableModels`, `retrieveUserQuotaSummary`) and OpenAI (`chatgpt.com/backend-api/wham/usage`, `~120ms`) directly over HTTPS for dormant accounts without touching your active IDE session. Automatically tracks inactive plan upgrades/downgrades (`Free <-> Pro/Ultra`) and Codex `ChatGPT <-> API Key` auth-mode drift without transient empty responses downgrading healthy snapshots.
- **Google `VERIFY NEEDED` & `RE-AUTH` Protection**: Catches Google phone/QR verification (`VALIDATION_REQUIRED` / `ineligibleTiers` even alongside `allowedTiers` or empty `{}` tiers) and terminal auth/eligibility errors (`invalid_grant`, `invalid_scope`, `ACCOUNT_RESTRICTED`, `TOS_VIOLATION`, `INELIGIBLE_ACCOUNT`, `401`/`403`). Rejects bogus legacy `TEAMS_TIER_PRO` / untimed `100%` placeholder Claude stamps on unverified Free accounts (and auto-heals previously mis-stamped caches back to `FREE / --` while preserving genuine prior Paid snapshots), keeps busted status intact across switch-away and refreshes until live quota returns, locks `CLI Only` (`CLI Locked`) on unverified accounts, and freezes expired-window rollover on broken accounts with honest `RE-AUTH` + `STALE` badges.
- **Instant Browser-Return Recovery & Revocation-Safe Codex Swaps**: Returning to the editor after completing Google verification, re-auth, or `+ Add Account` wakes Charlier at `0ms` on window focus (polling both the local daemon and Cloud Code fallback immediately so Charlier clears `VERIFY NEEDED` / loads the new account ahead of the IDE's own reload). On Codex, Charlier never fires server-side `account/logout` RPCs, supports OS keyring storage (`cli_auth_credentials_store = "keyring"` across Windows/macOS/Linux), serializes single-use Refresh Token Rotation across open windows with an atomic file lock, auto-saves unsaved logins before switching, and reads `CLI CLAIMED` homes strictly read-only.

### 3. Multi-Window Sync & Guarded Focus Routing
- **Honest Per-Backend Multi-Window Sync (2, 3, or More Windows)**: Running VS Code + VS Code, VS Code + Antigravity IDE, or multiple Antigravity IDE windows respects how each engine actually works:
  - **OpenAI Codex (In-RAM Per-Window Isolation)**: `codex-rs` keeps Account A alive in RAM even after `~/.codex/auth.json` flips on disk. Idle sibling windows sync locally in place; busy sibling windows stay pinned honestly on their in-RAM Account A Hero behind `Syncing -> <Account>`, finish active turns, subagents, or background commands undisturbed, and flip to Account B in one flicker-free pass (or cut and auto-resume on `0%` / `Cut Now`).
  - **Google Antigravity (Cross-Window Wait + Coordinated `Cut All Now`)**: On `agy <= 1.5.25`, sibling windows stay pure zero-reload Ghost Cuts. On `agy >= 1.5.26`, every `agy --hub` shares one global OS keyring and Google's extension broadcasts auth changes across open windows ~5s after any keyring flip. Click 1 holds the keyring untouched in Cross-Window Wait (locking the queued standby card to `Queued` so stray double-clicks cannot interrupt Window 1) until every open Antigravity window settles; clicking **`Cut All Now`** (or hitting hard `0%` Autopilot) hydrates, reconnects, and auto-resumes active chats and subagents across all open Antigravity windows in parallel so Google's ~5s broadcast lands as a zero-op, while waiting prompts stay paused and stopped finite terminal scripts show a clear safety notice.
  - **Live Cross-Window Usage Mirroring**: Whenever any active or owned background window writes fresh usage or auth health into `~/.gemini/charlier/`, sibling windows pick up the `metadata.json` change natively (Windows/macOS recursive watch + Linux per-profile inotify), enforce monotonic `updatedAt` so stale RAM never overwrites fresh disk data, and repaint dials, Hover Matrix, and Status Bar in one pass with zero extra cloud calls.
- **Guarded Multi-Window Focus Auto-Switch (`charlier.autoSwitchProvider`)**: Moving between Antigravity and Codex editors, webviews, diff tabs, `codex` / `agy` terminals, or genuinely active turns flips Cockpit and Status Bar automatically (`"auto"` | `"off"`) while staying strictly isolated per window across VS Code and Antigravity IDE:
  - **Zero Mid-Switch or Mid-Drain Hijacks**: Active switches, mid-turn drain banners (`Switching -> <Account>` / `Cut Now`), pending external syncs (`Syncing -> <Account>`), and active login/verify flows hard-lock Cockpit on your current provider.
  - **No Idle-Flush or Background Steals**: `IDLE` Antigravity conversation file flushes, daemon RPC timeouts, and open `.gemini/.../brain/` artifact tabs cannot flip Cockpit away from an active Codex turn or a recent Cockpit interaction (`12s` stream pin on Cockpit clicks and deck flips, while explicit editor/terminal clicks still switch promptly).
  - **Per-Window Memory**: Antigravity IDE boots on Antigravity; every VS Code workspace remembers its own deck independently in `workspaceState` across reloads. *(Warm bare sidebar icon clicks after both webviews are already mounted emit no public VS Code Extension API event.)*

---

<a id="multi-window--cli-concurrency-cli-only-mode"></a>
## Parallel CLI Sessions (`CLI Only` Mode)

Clicking **`CLI Only`** on any standby card (or the terminal icon in QuickPick, or **`Charlier: Switch Codex CLI Only`**) resolves your CLI binary across `chatgpt.cliExecutable` (`~/` aware, prepended ahead of conflicting `PATH` entries, supporting custom binary names and quoted paths with spaces), `PATH`, packaged `openai.chatgpt-*` and `google.google-antigravity-*` bundles, `~/.gemini/bin`, and OS package managers, then boots a dedicated per-profile sandbox under `~/.gemini/charlier/cli-homes/`:

1. **Editor Session Stays Untouched**: Global `~/.codex/auth.json`, `~/.gemini/*`, OS keyrings, and active IDE sessions are never modified.
2. **Per-Profile Isolated Homes**:
   - **OpenAI Codex**: Stages `CODEX_HOME` at `~/.gemini/charlier/cli-homes/codex/<profileId>` with `0600` `auth.json`, `cli_auth_credentials_store = "file"` in `config.toml`, and mirrored `skills`, `plugins`, `rules`, and `AGENTS.md`, then launches `codex --no-daemon`.
   - **Google Antigravity**: Stages `~/.gemini/charlier/cli-homes/antigravity/<profileId>` with fresh `.gemini/antigravity-cli/antigravity-oauth-token`, `google_accounts.json`, `oauth_creds.json`, and isolated Linux `.xdg/` dirs, bypassing shared OS keyrings before launching `agy`.
3. **Claim Tracking & Token Sync-Back**: The standby card badges **`CLI CLAIMED`** and flips to **`>_ Focus CLI`** (one terminal per profile, zero duplicates). Exiting releases the claim (including custom executable names), re-running `codex` / `agy` in that tab re-syncs fresh vault credentials before re-claiming so rotated single-use RTR tokens never collide, deleting a profile purges its terminal hooks, and rotated CLI tokens sync back to the vault automatically.

---

## Provider Support & Roadmap

| Provider | Support | Capabilities & Roadmap |
| :---: | :---: | :--- |
| <img src="media/providers/antigravity.png" alt="Google Antigravity" width="38" height="38" /><br/>**Google Antigravity** | **Shipped** | Full IDE + isolated `agy` CLI vault (`Free` / `Go` / `Plus` / `Edu` / `Team` / `Pro` / `Enterprise` / `Ultra Lite` / `Ultra`), gRPC-Web daemon + Cloud Code HTTPS telemetry (`Gemini 4` + `Claude & GPT`, aligned `G 5h \| G 7d \| C 5h \| C 7d` Hover Matrix & single-window aware), version-adaptive `~15ms` zero-kill hydration (`<= 1.5.25` zero-reload; `>= 1.5.26` Cross-Window Wait + coordinated `Cut All Now` / `0%` auto-resume, finite-script safety pause, exact chat preservation), `0ms` focus verification recovery, cross-window usage sync, and active-model Autopilot Relay. |
| <img src="media/providers/codex.png" alt="OpenAI Codex" width="38" height="38" /><br/>**OpenAI Codex** | **Shipped** | Full IDE + isolated `codex --no-daemon` vault (`Free` / `Go` / `Plus` / `Edu` / `Team` / `Enterprise` / `Pro Lite` / `Pro` / `Pro Max` / `API Key`), `~120ms` `wham/usage` HTTPS telemetry (`5h` + `7d`, single-window plans, `Code Review`, `Reset Credits`), OS keyring parity, RTR safety, zero-remount Smart Ghost Cut with priority multi-MB/MCP thread replay, `:workspace` sandbox & question-card continuity, native Goal + zero-bubble mid-turn chat continuation, per-window RAM isolation + live usage sync, and `0ms` push-triggered Autopilot Relay. |
| <img src="media/providers/claude.png" alt="Anthropic Claude Code" width="38" height="38" /><br/>**Anthropic Claude Code** | **Planned** | Co-running `anthropic.claude-code` detection is live today. Next: multi-account Anthropic OAuth/session vault, session + weekly usage meters, single-extension hot-swap, and isolated `claude` CLI concurrency. |
| <img src="media/providers/kimi.png" alt="Moonshot AI Kimi Code" width="38" height="38" /><br/>**Moonshot AI Kimi Code** | **Planned** | Co-running `moonshot-ai.kimi-code` / `kimi.kimi-code` detection is live today. Next: Kimi Code profile vault, live Moonshot quota telemetry in Cockpit, and isolated parallel `kimi` terminals. |
| <img src="media/providers/cli.png" alt="Standalone charlier CLI" width="38" height="38" /><br/>**Standalone `charlier` CLI** | **Planned** | Zero-binary Node.js CLI (`npx charlier switch`, `charlier status`, `charlier quota`, `charlier exec`) sharing `~/.gemini/charlier/` for `tmux`, SSH, and Neovim workflows without an IDE open. |

### Next Up

- **Per-IDE-Window Profile Isolation**: Pin completely different Codex and Antigravity profiles to separate VS Code or Antigravity IDE windows at the same time via isolated per-window homes and PID-stamped leases, so parallel IDE windows never touch each other on disk, race single-use refresh tokens, or collide in the OS keyring.
- **Standalone `charlier` CLI & Expanding Vaults**: Zero-binary Node.js CLI (`npx charlier`) sharing `~/.gemini/charlier/` for `tmux`, SSH, and Neovim alongside full Anthropic Claude Code and Moonshot AI Kimi Code vaults.

---

## Under the Hood

### Single-Provider Hot-Swap, Zero Extension Host Restarts

Neither provider was designed to switch accounts inside a live editor. Restarting the Extension Host is the blunt shortcut; Charlier speaks each backend's protocol directly instead.

#### Google Antigravity: Version-Adaptive Zero-Kill Hydration, Deferred Drain & Exact Chat Restore

Charlier commits the target profile's `StoredToken` to the OS keyring first (matching `go-keyring`'s exact schema across Windows WinCred, macOS Keychain, and Linux Secret Service) and mirrors `~/.gemini/jetski-standalone-oauth-token` whenever `fileTokenStorage` is active under headless Linux, SSH, WSL, or containers, before atomically flipping disk JSONs so sibling watchers never observe a half-written switch.

Charlier detects the active `agy` binary version automatically (cached by binary mtime with a short negative-cache TTL on timeouts) and picks the cleanest path for that engine:

| `agy` Version | What `agy` Does on Auth Swap | How Charlier Handles It (Default `"smart"` Mode) |
| :--- | :--- | :--- |
| **`<= 1.5.25`** *(power-user pin for pure zero-reload)* | Swaps tokens in memory with zero cascade cancel, zero MCP teardown, and zero webview reset | **Pure `~15ms` zero-reload Ghost Cut**: hydrates live daemons via `HasAuthToken` with no webview reload on healthy same-tier swaps, reconnecting only on `FREE <-> PAID` tier jumps or auth-gate transitions |
| **`>= 1.5.26`** *(current upstream)* | Runs `onAuthSessionReplaced` (`CancelAllActive` + async `McpManager.ResetForSession` + `accountSessionEpoch` webview reset), and `google.google-antigravity` broadcasts `SecretStorage["antigravity.authSync"]` across all open windows | **Cross-Window Wait + Coordinated Cut & Exact Chat Preservation**: holds the shared OS keyring on Click 1 while any open Antigravity window has active chats, subagents, handoff gaps, waiting prompts, or finite scripts (locking the queued standby card to `Queued`), and coordinates `Cut All Now` / hard `0%` across all open windows in parallel while preserving your open project chat, non-project scratch chat, or blank New Chat via `lastConversationId` |

- **Cross-Window Shared-Keyring Drain (`JetboxSubscribeToSummaries` + `ListBackgroundTasks`)**: Because every `agy --hub` reads one global OS keyring and `google.google-antigravity` broadcasts `antigravity.authSync` ~5s after any auth flip, Charlier inspects all live `agy --hub` daemons before mutating credentials on `agy >= 1.5.26`. It merges `JetboxSubscribeToSummaries` (`127.0.0.1` with `::1` fallback, catching multi-second parent-to-subagent handoff gaps via live `notFullyIdle` and `hasRunningSubagents`), `GetAllCascadeTrajectories`, and `ListBackgroundTasks` (holding on finite non-daemon scripts like builds and tests while ignoring indefinite `isDaemon: true` dev servers and watchers). If an active run hits `0%` while another tab only holds an unanswered `/grill-me` or `/plan` prompt, Charlier cuts immediately to rescue the `0%` run while leaving the waiting prompt untouched.
- **Real-Time Active-Model Stream & Mid-Turn Lock (`JetboxSubscribeToState`)**: Keeps a lightweight local loopback stream (`127.0.0.1` -> `::1`, zero disk reads on `antigravity_state.pbtxt`, stopping cleanly on legacy `agy <= 1.5.25`) watching `appState.lastSelectedAgentModel` mapped through `GetUserStatus` `clientModelConfigs` so idle model switches repaint Cockpit (`+ Relay`, `G ONLY`, `WAITING`) and the Hover Matrix instantaneously. While a local chat is actively running, Charlier pins the active pool to that turn's launch model via `GetCascadeTrajectoryGeneratorMetadata` (staying pool-neutral if parallel tabs run both Gemini and Claude at once) so mid-turn dropdown tweaks never flip a live backup to `WAITING`, snapping to the newly selected model once the turn settles, and falling back cleanly to recent burn tracking, `defaultOverrideModelConfig`, and pool-neutral `G ONLY` / `C ONLY` offline.
- **Coordinated Parallel Cuts, Zero-Kill `HasAuthToken` & MCP-Ready Auto-Resume**: On idle boundary cuts, Charlier hydrates this window's own `agy --hub` via `LanguageServerService/HasAuthToken` (`~15ms`, failing safe into Deferred Drain + reconnect whenever an `agy` version cannot be probed). On explicit **`Cut All Now`** or hard `0%` cuts, Charlier writes an atomic two-phase `~/.gemini/charlier/antigravity-cut-signal.json` (`committed: false -> true`, watched on a latched `45ms` fast path with deterministic sibling reconnect stagger and auto-expiring `16s` cleanup) so sibling windows hydrate, reconnect, and recover ahead of Google's ~5s `antigravity.authSync` broadcast, backed by read-only `GetUserStatus` hijack recovery. `GetMcpServerStates` polling (`80ms`) starts immediately on `HasAuthToken` `200 OK`, waits past `newMcpSession()`'s empty window until servers clear `MCP_SERVER_STATUS_PENDING` (`READY`), and wakes active root chats, `/goal` runs, and subagent-waiting parents (`SendAgentMessage` with wake verification + `SendUserCascadeMessage` fallback) while keeping `/grill-me` prompts and stopped finite scripts paused with a clear safety notice (`charlier.antigravityMidTurnBehavior`: `smart`, `continue`, or `pause`).
- **Instant Auth-Gate Repaints & Guarded Verification**: Entering or leaving `VERIFY NEEDED`, `RE-AUTH`, or signed-out login screens always fires an immediate zero-kill `antigravity.reconnect` (`charlier.antigravitySwitchMode`: `smart`, `ghost`, or `reconnect`). Canonical Google email verification (`@googlemail.com` + Gmail dot normalization) runs asynchronously via `GetUserStatus`, falling back to a single workspace-matched daemon respawn (preserving chat restore and auto-resume) only on `HasAuthToken` failure or confirmed final mismatch.

#### OpenAI Codex: Zero-Remount Smart Ghost Cut, Deferred Drain & Live Continuation

`openai.chatgpt` spawns `codex app-server` once at startup and shuts down permanently if that child exits, while `codex-rs` refuses to reload a different account from disk. Inside the shared Node.js `ExtensionHostProcess`, Charlier pins liveness on the existing `ChildProcess` handle (re-binding automatically if Codex ever restarts) and mounts a FIFO buffer onto `rootProc.stdin` with full `destroy()` exit-hook safety.

- **Smart Ghost Cut & Composer Dialer**: On healthy same-capability swaps, Charlier emits one clean non-null `account/updated` pulse: `openai.chatgpt` resets `models/list` and refetches `account/read` without invoking `useUpdateAuthNonce()`, keeping you planted inside your open chat or Goal (full 3-stage `null -> target` remount runs automatically on `Paid <-> Free` tier jumps, `ChatGPT <-> API Key` flips, `RE-AUTH`, or signed-out login screens). While Cockpit and the Status Bar flip immediately, Codex's own composer `Usage remaining` dialer caches `/wham/usage` in TanStack Query and catches up on its `5-30s` poll (`~5s` off a `0%` account) or immediately on your next message; set `charlier.codexSwitchMode` to `"remount"` if you prefer `0ms` OpenAI cache resets by returning to `Chats`.
- **Deferred Turn-Boundary Drain, `0ms` Observer & Live Reconciliation**: Charlier arms its `16MB`-framed passive stdout/stdin observer at `0ms` on activation, tracking active turns, real multi-agent subagents (`thread_spawn` / `parentThreadId`), and background shell executions (`process/spawn` / `command/exec`) while filtering disposable `ephemeral` / `compact` forks so phantom turns never wedge a drain. Because `codex-rs` discards unpersisted stream deltas on `turn/interrupt`, mid-turn switches defer `~/.codex/auth.json`, vault, `state.json`, and failover lock writes until `turn/completed` (guarded across windows by a PID-checked drain lease and self-healed via zero-side-effect `charlier-probe` `thread/loaded/list` + `thread/read` reconciliation). Hard `0%` rejections (`usageLimitExceeded` / Goal `usageLimited`) occur at request admission before partial prose streams, so Charlier catches them at `0ms` and cuts immediately.
- **Phase-Smart `Cut Now`, Web Search, Safe Question-Card Re-Ask & Per-Thread `0%` Recovery**: Manual **`Cut Now`** inspects each active thread's live phase (`charlier.codexMidTurnBehavior`: `smart`, `continue`, or `pause`): active Goals always resume natively across all tiers, and regular chats running web search (`webSearch` / `thread/search/partial`), tools, reasoning, or `phase: "commentary"` progress notes continue cleanly across compatible tiers (even if interrupting live web search aborts with `status: "failed"`), while terminal `final_answer` streaming prose settles honestly to `"You stopped"`. Interactive prompts split cleanly by risk across both live server requests and late-attach `status.activeFlags`: pure clarification question cards (`/grill-me`, `/plan`, `requestUserInput`, `requestOptionPicker`, `waitingOnUserInput`) re-ask cleanly on Account B without guessing your answer (preserving Plan mode, model, and effort), while destructive approvals (command execution, file patches, permissions, MCP elicitations, `waitingOnApproval`) stay strictly paused with `serverRequest/resolved` emitted so zero stale cards linger. Concurrent multi-thread `0%` hits recover per-thread without duplicating sibling prose, and real subagents block drains cleanly without receiving surprise `turn/start` injections on `Cut Now`.
- **Cross-OS Reap, Priority Multi-MB/MCP Replay & `:workspace` / `web_search` Preservation**: Terminates Windows `.cmd`/`.bat`/`cmd.exe`/`wsl.exe` wrappers cleanly via `taskkill /T /F` (with quoted `cmd.exe /d /s /c` + `windowsVerbatimArguments` parity on respawn) and tracks POSIX `SIGTERM`/`SIGKILL` exits so SQLite and `thread-writer-locks` release, spawns a fresh `codex app-server` against `~/.codex/auth.json`, completes `initialize`, and replays `thread/resume` (`excludeTurns: true` plus captured `config` / `web_search` / `useSearchMcp` / runtime settings with clean cross-tier fallback) over raw `0x0a` UTF-8 framing with an active-first priority pass (`12s`/`15s` ceiling for multi-MB rollouts with multiple cold MCP servers) before piping `stdout` and flushing stream-filtered queued RPCs. Captures per-thread `sandboxPolicy`, `permissions`, `approvalPolicy`, `cwd`, `collaborationMode`, `model`, `effort`, and `config` across `thread/start`, `turn/start`, `thread/resume`, and `ThreadResumeResponse` so `codex 0.177.4+` never silently drops live web search or downgrades `:workspace` to `:read-only`. Clean turn-boundary syncs never wake finished regular chats, post-reconnect `thread/read` hydration requests drain before resumed `turn/start` so freshly continued replies never vanish, paused open Goals stay idle, active or `usageLimited` Goals roll straight onto Account B via `thread/goal/set`, and regular chats recover via hidden developer context (`thread/inject_items`) plus empty-input `turn/start` (pausing cleanly on `Paid -> Free` downgrades). Post-switch quota refresh runs after the graft settles and mirrors rotated RTR tokens as compact single-line JSON back into OS keyrings when configured.

### Antigravity's 10-Minute Backend Restart Limit (And How Charlier Beats It)

Both the **Antigravity VS Code extension** (`google.google-antigravity`) and **Antigravity IDE** guard the `agy` language server with a strict crash budget inside `AntigravityServerManager`: **`AUTO_RECOVER_MAX_ATTEMPTS = 3` restarts per `10 minutes`** (`1s`, `3s`, `9s` backoff).

- **Why naive process kills fail**: Sending `SIGTERM` to `agy` counts as an unexpected crash, not a clean reload. Do it a 4th time inside 10 minutes (`recovery_budget_exhausted`) and Antigravity stops recovering completely, locking the panel on `Couldn't load this view` until you reload the window. On Antigravity IDE specifically, the workbench also binds the daemon's port once at activation, so a respawn on a different port breaks IDE RPCs.
- **How Charlier avoids the wall**: In-place `HasAuthToken` hydration never kills `agy` and never changes its port. You can swap accounts back-to-back all day across the VS Code extension or Antigravity IDE without burning a single attempt of that 10-minute budget or tearing down chats in sibling windows.
- **Safe fallback**: If an older daemon build or missing keyring ever fails verification after `HasAuthToken`, Charlier falls back to a window-scoped daemon respawn capped at `2` kills per `10 minutes` (preserving a safety margin before the crash screen) and only prompts for a clean `~200ms` Extension Host reload if that fallback cap is hit, explicitly naming any co-running Codex, Claude, or Kimi sessions first.

---

<a id="cross-os-architecture"></a>
## Cross-OS Architecture & Clean Binaries

### Zero Shell Spawns & 15 KB `#![no_std]` Win32 Keyring
Windows extensions touching Credential Manager usually spawn hidden `powershell.exe` scripts, pull `node-gyp` C++ toolchains on install, or drop unsigned `.exe` helpers - classic triggers for behavioral antivirus and EDR alerts.

Charlier ships **zero runtime `npm` dependencies**, **zero shell credential workers**, and **zero unsigned `.exe` droppers**:
- **15 KB `#![no_std]` Rust Win32 N-API Addon (`native/wincred-win32-x64.node`)**: Linked with `-nostdlib` and zero external Rust crates, loaded in-process by the Extension Host (`< 10ms` roundtrips, zero child processes).
- **Minimal Win32 Surface**: Calls only `CredReadW`, `CredWriteW`, and `CredDeleteW` (`advapi32.dll`) plus `kernel32.dll` UTF-8/heap helpers with volatile secret zeroing - zero network, registry, or file access.
- **Auditable Source**: All 559 lines of Rust live in [`src-native/wincred/src/lib.rs`](src-native/wincred/src/lib.rs) (`npm run build:wincred`; contributors and users never need Rust installed unless editing the addon).

| OS | Antigravity Credential Store | OpenAI Codex Store | Surgical Hot-Swap & CLI Isolation |
| :---: | :--- | :--- | :--- |
| <img src="media/os/windows.png" alt="Windows" width="34" height="34" /><br/>**Windows** | `Advapi32.dll` (`CredReadW`/`CredWriteW`/`CredDeleteW`) via 15 KB `#![no_std]` N-API + `cmdkey.exe` delete fallback + `~/.gemini/*.json` | `%USERPROFILE%\.codex\auth.json` (`0600`) + compact `Codex Auth` WinCred read/write & canonical `\\?\` / UNC cleanup | **Codex**: buffered stdio graft (`taskkill /T /F` shell + `wsl.exe` tree reap, live thread/Goal/chat/question-card continuity); isolated `CODEX_HOME` + `config.toml` for `CLI Only`.<br/>**Antigravity**: version-adaptive `~15ms` hydration + Deferred Drain + dual-window sync + chat restore; isolated `HOME`/`USERPROFILE` + `WSL_DISTRO_NAME` file store for `CLI Only`. |
| <img src="media/os/macos.png" alt="macOS" width="34" height="34" /><br/>**macOS** | `/usr/bin/security` Keychain (`find-generic-password` / `add-generic-password -U`) + `~/.gemini/*.json` | `~/.codex/auth.json` (`0600`) + compact Keychain read/write & optional cleanup (`Codex Auth` / `codex`) | **Codex**: buffered stdio graft (exit-tracked POSIX reap + live thread/Goal/chat/question-card continuity); isolated `CODEX_HOME` for `CLI Only`.<br/>**Antigravity**: version-adaptive `~15ms` hydration + Deferred Drain + dual-window sync + chat restore; isolated `HOME` + `WSL_DISTRO_NAME` file store for `CLI Only`. |
| <img src="media/os/linux.png" alt="Linux" width="34" height="34" /><br/>**Linux** | `secret-tool` (`go-keyring` 2-attribute clear+store over `libsecret` / D-Bus) + full read/write `jetski-standalone-oauth-token` & `oauth_creds.json` headless/SSH/WSL/container + `.vscode-server`/`.antigravity-server` support | `~/.codex/auth.json` (`0600`) + compact `secret-tool` read/write & optional cleanup | **Codex**: buffered stdio graft (exit-tracked POSIX reap + live thread/Goal/chat/question-card continuity); isolated `CODEX_HOME` for `CLI Only`.<br/>**Antigravity**: version-adaptive `~15ms` hydration + Deferred Drain + dual-window sync + chat restore; isolated `HOME` + `.xdg/` XDG dirs + D-Bus/Keyring unset for `CLI Only`. |

All vault snapshots stay local under `~/.gemini/charlier/` via atomic `0o600` temp-file writes and rename retries across Windows, macOS, and Linux.

---

## Commands & Settings

### Command Palette (`Ctrl+Shift+P` / `Cmd+Shift+P`)

| Command | Title |
| :--- | :--- |
| `charlier.switchProfile` | **Charlier: Switch Profile** |
| `charlier.switchProvider` | **Charlier: Switch Provider Deck (Antigravity / Codex)** |
| `charlier.openCockpit` | **Charlier: Open Quota & Account Cockpit** |
| `charlier.switchCodexCliOnly` | **Charlier: Switch Codex CLI Only (Zero IDE Reload)** |
| `charlier.viewQuota` | **Charlier: View Quota & Model Limits** |
| `charlier.refreshQuota` | **Charlier: Refresh Limits** |
| `charlier.saveProfile` | **Charlier: Save Current Profile** |
| `charlier.addAccount` | **Charlier: Add New Account** |
| `charlier.verifyAccount` | **Charlier: Verify Account** |
| `charlier.testAutoFailover` | **Charlier: Test Autopilot Relay Cut** |
| `charlier.renameProfile` | **Charlier: Rename Profile** |
| `charlier.deleteProfile` | **Charlier: Delete Profile** |
| `charlier.openVault` | **Charlier: Open Profiles Directory** |
| `charlier.restartExtensionHost` | **Charlier: Restart Extension Host (Soft Reload)** |
| `charlier.reloadWindow` | **Charlier: Reload Window** |

### Extension Settings

| Setting | Default | Description |
| :--- | :--- | :--- |
| `charlier.antigravitySurgicalReload` | `true` | Hot-hydrate live `agy` daemons in place (`~15ms`, with window-scoped respawn fallback) on Antigravity switch instead of restarting the Extension Host. |
| `charlier.antigravitySwitchMode` | `"smart"` | Antigravity webview mode after live hydration: `"smart"` (version-adaptive: pure `~15ms` zero-reload Ghost Cut on `agy <= 1.5.25`; immediate `t=15ms` `antigravity.reconnect` + active chat restore via `antigravity.openConversation` on `agy >= 1.5.26`, `FREE <-> PAID` jumps, or `VERIFY NEEDED` / `RE-AUTH` / login transitions), `"ghost"` (skip healthy reconnects while still escaping auth gates), or `"reconnect"` (always refresh iframe + restore active chat). |
| `charlier.antigravityMidTurnBehavior` | `"smart"` | Antigravity auto-resume policy after `0%` quota stops or manual `Cut Now` / `Cut All Now`: `"smart"` (waits for MCP servers `READY` and resumes active root chats, `/goal` runs, and subagent-waiting parents across compatible tiers, pausing on `Paid -> Free` and keeping `/grill-me` prompts and stopped finite terminal scripts strictly paused), `"continue"` (resume across all tiers), or `"pause"` (never auto-resume). |
| `charlier.codexSurgicalReload` | `true` | Run a zero-remount Smart Ghost Cut, buffered stdio graft, in-memory thread/goal replay, and clean mid-turn continuation on `codex app-server` during Codex switch without restarting the Extension Host. |
| `charlier.codexSwitchMode` | `"smart"` | Codex sidebar mode on live switch: `"smart"` (stay inside your open chat on healthy same-capability swaps; Codex's composer dialer catches up on its `5-30s` poll or next message; auto-remount on tier/auth jumps or login screens), `"ghost"` (stay in chat across tiers while escaping auth gates), or `"remount"` (always remount to `Chats` for `0ms` OpenAI cache wipes). |
| `charlier.codexMidTurnBehavior` | `"smart"` | Regular Codex chat handling on manual `Cut Now`: `"smart"` (drains cleanly to `turn/completed`; `Cut Now` continues tools, web search, reasoning, and `commentary` across compatible tiers while settling terminal streaming prose to `"You stopped"`), `"continue"` (always continue on `Cut Now`), or `"pause"` (never auto-restart regular chats). Active Goals, Autopilot Relay, and hard-`0%` cuts always continue. |
| `charlier.showStatusBarQuota` | `true` | Show remaining pool percentages inline inside the unified Status Bar pill. |
| `charlier.autoRestartExtensionHost` | `true` | Soft-restart the Extension Host on switch when surgical hot-swap is disabled or no sibling provider is running. |
| `charlier.autoSwitchProvider` | `"auto"` | Automatically switch Status Bar and Cockpit when focusing Antigravity/Codex editors, tabs, genuinely running turns, or CLI terminals (`"auto"` or `"off"`), hard-locked during active switches, drains, and external syncs. |
| `charlier.autoRefreshInterval` | `60` | Seconds between focused quota ticks for the active Hero and `CLI CLAIMED` terminals (`30`-`3600`s; standbys refresh at `5x` cadence, min `5m`; `0` keeps real-time push only). |
| `charlier.autoFailoverThreshold` | `5` | Remaining quota floor (`1`-`15`%, default `5`%) at which an armed Autopilot Relay Rail automatically cuts to the next compatible healthy successor as the active pool burns downward. |

### Themeable Status Bar Color Tokens

Customize pill colors in `settings.json` under `workbench.colorCustomizations`:

| Color Token | Dark | Light | High Contrast (Dark / Light) |
| :--- | :--- | :--- | :--- |
| `charlier.antigravityAccent` | `#92D6BE` | `#166F52` | `#9EF5D6` / `#0C593F` |
| `charlier.codexAccent` | `#8DBCF6` | `#1D5EA8` | `#AED2FF` / `#124685` |
| `charlier.quotaHealthy` | `#7FD6AE` | `#127A58` | `#8FF0C2` / `#0B5E42` |
| `charlier.quotaWarn` | `#E8BA6F` | `#9A6316` | `#FFD27D` / `#754808` |
| `charlier.quotaCritical` | `#E88585` | `#AD3D3D` | `#FF9A9A` / `#8A1F1F` |

---

## Vault Layout

All credentials stay local on your machine inside `~/.gemini/` and `~/.codex/`:

```text
~/.codex/
└── auth.json                                  # Active OpenAI Codex IDE credentials (0600)

~/.gemini/
├── google_accounts.json                       # Active Antigravity identity pointer
├── oauth_creds.json                           # Active Antigravity OAuth session
└── charlier/
    ├── state.json                             # Active profile, host-scoped deck preference (`selectedProviderByHost`), Autopilot Relay Rails (`failoverRail`), dismissed prompts
    ├── failover-<provider>.lock               # Transient cross-OS atomic (`O_CREAT | O_EXCL`) multi-window failover lock
    ├── failover-<provider>.last.json          # Cross-window anti-cascade cooldown stamp (60s)
    ├── failover-<provider>-drain.lease.json   # Transient PID-checked lease protecting active mid-turn drains across windows
    ├── antigravity-cut-signal.json            # Transient atomic two-phase signal coordinating parallel Antigravity Cut All Now / 0% cuts across windows
    ├── profiles/                              # Google Antigravity vault profiles
    │   └── <profile-id>/
    │       ├── metadata.json                  # Label, email, tier override, cached pools & auth state
    │       ├── keyring_credential.json        # StoredToken OS keyring payload backup (0600)
    │       ├── google_accounts.json           # Account identity store (0600)
    │       └── oauth_creds.json               # OAuth token store (0600)
    ├── providers/
    │   └── codex/
    │       └── profiles/                      # OpenAI Codex vault profiles
    │           └── <profile-id>/
    │               ├── metadata.json          # Label, email, account_id, cached wham/usage & auth state
    │               └── auth.json              # Full Codex OAuth / refresh_token store (0600)
    └── cli-homes/                             # Isolated per-profile CLI Only workspaces
        ├── antigravity/<profile-id>/          # File-backed token home (.gemini/antigravity-cli/)
        └── codex/<profile-id>/                # Dedicated CODEX_HOME + file-backed config.toml
```

---

## Build from Source

```bash
git clone https://github.com/prince-sernine/charlier.git
cd charlier
npm install
npm test
npm run package
```

Optionally rebuild the Win32 Credential Manager N-API addon (requires Rust only when editing `src-native/wincred/`):

```bash
npm run build:wincred
```

Install the generated `charlier-0.4.1.vsix` into VS Code or Antigravity IDE:

```bash
code --install-extension charlier-0.4.1.vsix --force
antigravity-ide --install-extension charlier-0.4.1.vsix --force
```

---

## License & Ownership

Copyright (c) 2026 **Sernine** ([@prince-sernine](https://github.com/prince-sernine)).

The source code is open so you can read every line that touches your credentials, build it locally for your own personal use, or send PRs back upstream. What you may not do is rip the code, switching architecture, keyring engine, or UI, slap a new name or icon on it, and re-upload a clone or competing derivative to the Visual Studio Marketplace, Open VSX, or another public registry or repo. See [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE) for the full source-available terms and pseudonymous ownership record.
