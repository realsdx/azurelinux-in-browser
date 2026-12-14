import "@wterm/dom/src/terminal.css";
import {
  bundledBoot,
  bundledKernelUrl,
  checkSupport,
  createKernel,
  DiskInUseError,
  loadKernelModule,
  NetStack,
  openDataDisk,
  opfsAvailable,
  resetDataDisk,
  wispBackend,
  type BootProgress,
  type KernelHandle,
} from "unkernel/web";
import {
  detectActiveDir,
  downloadFileFromGuest,
  listDirectory,
  queryGuestResources,
  uploadFileToGuest,
  type GuestFileEntry,
} from "./guest-files.ts";
import {
  bootConfigDiffers,
  defaultWispUrl,
  FONT_MAX,
  FONT_MIN,
  formatBytes,
  formatUptime,
  isValidWispUrl,
  loadPrefs,
  maxSupportedCpus,
  resolveBootConfig,
  savePrefs,
  type EffectiveBootConfig,
  type InitMode,
  type ThemeMode,
  type UserPrefs,
} from "./prefs.ts";
import { MAX_TABS, TerminalManager, type TabInfo } from "./terminals.ts";
import {
  checkInstalledTools,
  getToolSpec,
  installBinaryTool,
  installRpmTool,
  parseToolsParam,
  prefetchBinaryTool,
  TOOL_CATALOG,
  ToolInstallCancelledError,
  type PreparedBinaryTool,
  type ToolId,
} from "./tools.ts";
import "./style.css";

const DATA_DISK_NAME = "azl4-kwdata";
const REBOOT_FLAG = "azl4.rebooting";
const DISTRO_BASE_URL = (import.meta.env.VITE_DISTRO_BASE_URL?.trim() || "/distros").replace(/\/$/, "");
const DISTRO_INDEX_URL = `${DISTRO_BASE_URL}/distros.json`;
const DEFAULT_DISTRO_URL = `${DISTRO_BASE_URL}/azurelinux.erofs`;

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

// Topbar & tabs
const statusDot = $<HTMLSpanElement>("status-dot");
const topbarDividerEl = $<HTMLSpanElement>("topbar-divider");
const tabstripEl = $<HTMLDivElement>("tabstrip");
const tabListEl = $<HTMLDivElement>("tab-list");
const btnNewTab = $<HTMLButtonElement>("btn-new-tab");
const btnFind = $<HTMLButtonElement>("btn-find");
const btnFiles = $<HTMLButtonElement>("btn-files");
const btnSettings = $<HTMLButtonElement>("btn-settings");
const btnReboot = $<HTMLButtonElement>("btn-reboot");
const btnFullscreen = $<HTMLButtonElement>("btn-fullscreen");
const iconFsEnter = document.getElementById("icon-fs-enter")!;
const iconFsExit = document.getElementById("icon-fs-exit")!;

// Terminal stage & overlays
const termStackEl = $<HTMLDivElement>("term-stack");
const setupBannerEl = $<HTMLDivElement>("setup-banner");
const setupSpinnerEl = $<HTMLSpanElement>("setup-spinner");
const setupStatusIconEl = $<HTMLSpanElement>("setup-status-icon");
const setupBannerTextEl = $<HTMLSpanElement>("setup-banner-text");
const btnSetupLog = $<HTMLButtonElement>("btn-setup-log");
const btnSetupRetry = $<HTMLButtonElement>("btn-setup-retry");
const btnSetupCopy = $<HTMLButtonElement>("btn-setup-copy");
const btnSetupCancel = $<HTMLButtonElement>("btn-setup-cancel");
const btnSetupDismiss = $<HTMLButtonElement>("btn-setup-dismiss");
const setupLogPanelEl = $<HTMLDivElement>("setup-log-panel");
const setupLogPreEl = $<HTMLPreElement>("setup-log-pre");
const bootProgressEl = $<HTMLDivElement>("boot-progress");
const bootProgressBarEl = $<HTMLDivElement>("boot-progress-bar");
const bootPillEl = $<HTMLDivElement>("boot-pill");
const bootPillText = $<HTMLSpanElement>("boot-pill-text");
const welcomeOverlayEl = $<HTMLDivElement>("welcome-overlay");
const welcomeNetNoteEl = $<HTMLParagraphElement>("welcome-net-note");
const welcomeOptionsCardEl = $<HTMLDivElement>("welcome-options-card");
const welcomeInitHintEl = $<HTMLSpanElement>("welcome-init-hint");
const welcomeSegInit = $<HTMLDivElement>("welcome-seg-init");
const welcomeToolsRowEl = $<HTMLDivElement>("welcome-tools-row");
const welcomeToolsSubEl = $<HTMLSpanElement>("welcome-tools-sub");
const btnWelcomeToolsToggle = $<HTMLButtonElement>("btn-welcome-tools-toggle");
const welcomeToolsToggleLabel = $<HTMLSpanElement>("welcome-tools-toggle-label");
const welcomeToolsGridEl = $<HTMLDivElement>("welcome-tools-grid");
const welcomeToolsSummaryEl = $<HTMLSpanElement>("welcome-tools-summary");
const btnWelcomeSettings = $<HTMLButtonElement>("btn-welcome-settings");
const btnWelcomeStart = $<HTMLButtonElement>("btn-welcome-start");
const findBarEl = $<HTMLDivElement>("find-bar");
const findInput = $<HTMLInputElement>("find-input");
const findCountEl = $<HTMLSpanElement>("find-count");
const findCaseBtn = $<HTMLButtonElement>("find-case");
const findPrevBtn = $<HTMLButtonElement>("find-prev");
const findNextBtn = $<HTMLButtonElement>("find-next");
const findCloseBtn = $<HTMLButtonElement>("find-close");
const dropOverlayEl = $<HTMLDivElement>("drop-overlay");
const dropTitleEl = $<HTMLElement>("drop-title");
const dropSubEl = $<HTMLSpanElement>("drop-sub");
const stateOverlayEl = $<HTMLDivElement>("state-overlay");
const stateTitleEl = $<HTMLHeadingElement>("state-title");
const stateMessageEl = $<HTMLParagraphElement>("state-message");
const statePrimaryBtn = $<HTMLButtonElement>("state-primary");
const stateSecondaryBtn = $<HTMLButtonElement>("state-secondary");

// Files drawer
const filesDrawerEl = $<HTMLElement>("files-drawer");
const filesCountEl = $<HTMLSpanElement>("files-count");
const filesPathEl = $<HTMLDivElement>("files-path");
const filesListEl = $<HTMLDivElement>("files-list");
const btnFilesUpload = $<HTMLButtonElement>("btn-files-upload");
const btnFilesRefresh = $<HTMLButtonElement>("btn-files-refresh");
const btnFilesClose = $<HTMLButtonElement>("btn-files-close");
const btnFilesUp = $<HTMLButtonElement>("btn-files-up");
const chkFilesHidden = $<HTMLInputElement>("chk-files-hidden");
const fileUploadInput = $<HTMLInputElement>("file-upload-input");

// Statusbar & telemetry popover
const btnTelemetry = $<HTMLButtonElement>("btn-telemetry");
const statusSummaryEl = $<HTMLSpanElement>("status-summary");
const btnDiskChip = $<HTMLButtonElement>("btn-disk-chip");
const diskStatusEl = $<HTMLSpanElement>("disk-status");
const btnNetChip = $<HTMLButtonElement>("btn-net-chip");
const netDotEl = $<HTMLSpanElement>("net-dot");
const netStatusEl = $<HTMLSpanElement>("net-status");
const btnTheme = $<HTMLButtonElement>("btn-theme");
const btnAbout = $<HTMLButtonElement>("btn-about");
const iconThemeSun = document.getElementById("icon-theme-sun")!;
const iconThemeMoon = document.getElementById("icon-theme-moon")!;

const telemetryPopover = $<HTMLDivElement>("telemetry-popover");
const telModeEl = $<HTMLSpanElement>("tel-mode");
const telUptimeEl = $<HTMLElement>("tel-uptime");
const telComputeEl = $<HTMLElement>("tel-compute");
const telReadEl = $<HTMLElement>("tel-read");
const telWriteEl = $<HTMLElement>("tel-write");
const telNetEl = $<HTMLElement>("tel-net");
const telJitEl = $<HTMLElement>("tel-jit");
const telRamText = $<HTMLSpanElement>("tel-ram-text");
const telRamBar = $<HTMLDivElement>("tel-ram-bar");
const telRamCacheBar = $<HTMLDivElement>("tel-ram-cache-bar");
const telRamDetail = $<HTMLDivElement>("tel-ram-detail");
const telDiskText = $<HTMLSpanElement>("tel-disk-text");
const telDiskBar = $<HTMLDivElement>("tel-disk-bar");

// Settings & reset modals
const settingsModal = $<HTMLDivElement>("settings-modal");
const btnSettingsClose = $<HTMLButtonElement>("btn-settings-close");
const btnSettingsDone = $<HTMLButtonElement>("btn-settings-done");
const btnSettingsApply = $<HTMLButtonElement>("btn-settings-apply");
const restartHintEl = $<HTMLSpanElement>("restart-hint");
const urlOverrideNoteEl = $<HTMLParagraphElement>("url-override-note");
const segMemory = $<HTMLDivElement>("seg-memory");
const segCpus = $<HTMLDivElement>("seg-cpus");
const segInit = $<HTMLDivElement>("seg-init");
const cpuHintEl = $<HTMLSpanElement>("cpu-hint");
const chkZram = $<HTMLInputElement>("chk-zram");
const chkNet = $<HTMLInputElement>("chk-net");
const wispFieldEl = $<HTMLDivElement>("wisp-field");
const inputWisp = $<HTMLInputElement>("input-wisp");
const settingsToolsListEl = $<HTMLDivElement>("settings-tools-list");
const segTheme = $<HTMLDivElement>("seg-theme");
const btnFontDec = $<HTMLButtonElement>("btn-font-dec");
const btnFontInc = $<HTMLButtonElement>("btn-font-inc");
const fontSizeValEl = $<HTMLSpanElement>("font-size-val");
const btnDownloadLog = $<HTMLButtonElement>("btn-download-log");
const btnClearTerm = $<HTMLButtonElement>("btn-clear-term");
const storageBackendLabel = $<HTMLSpanElement>("storage-backend-label");
const storageUsageText = $<HTMLSpanElement>("storage-usage-text");
const storageUsageBar = $<HTMLDivElement>("storage-usage-bar");
const btnSyncDisk = $<HTMLButtonElement>("btn-sync-disk");
const btnOpenReset = $<HTMLButtonElement>("btn-open-reset");

const resetModal = $<HTMLDivElement>("reset-modal");
const btnResetCancel = $<HTMLButtonElement>("btn-reset-cancel");
const btnResetConfirm = $<HTMLButtonElement>("btn-reset-confirm");

// Touch bar & toasts
const touchBarEl = $<HTMLDivElement>("touch-bar");
const touchCtrlBtn = $<HTMLButtonElement>("touch-ctrl");
const toastStackEl = $<HTMLDivElement>("toast-stack");

// ── State ─────────────────────────────────────────────────────────────

const prefs: UserPrefs = loadPrefs();
let bootCfg: EffectiveBootConfig = resolveBootConfig(prefs);

let vm: KernelHandle | null = null;
let vmStarted = false;
let vmReady = false;
let statsTimer: number | null = null;
let currentStorageBackend: "opfs" | "idb" | "unavailable" = "opfs";
let findCaseSensitive = false;
let currentFilesDir = "/home/user";
let filesLoading = false;
let touchCtrlLatched = false;
let dragDepth = 0;

// Optional on-demand tool pre-install state
const selectedTools = new Set<ToolId>(parseToolsParam());
let installedTools = new Set<ToolId>();
let toolQueueRunning = false;
let activeInstallTool: ToolId | null = null;
const queuedTools: ToolId[] = [];
let toolInstallAbort: AbortController | null = null;
let failedToolIds: ToolId[] = [];
let failedToolCommand = "";
let setupAutoHideTimer: number | null = null;
let setupLogText = "";
let toolPrefetchPromises = new Map<ToolId, Promise<PreparedBinaryTool>>();

// ── Toast notifications ───────────────────────────────────────────────

function showToast(message: string, tone: "info" | "ok" | "err" = "info", durationMs = 3000): void {
  const el = document.createElement("div");
  el.className = `toast ${tone}`;
  el.textContent = message;
  toastStackEl.appendChild(el);
  window.setTimeout(() => {
    el.remove();
  }, durationMs);
}

// ── Theme & Appearance ────────────────────────────────────────────────

function setHidden(el: Element, hidden: boolean): void {
  el.toggleAttribute("hidden", hidden);
}

function applyTheme(theme: ThemeMode): void {
  prefs.theme = theme;
  document.documentElement.setAttribute("data-theme", theme);
  setHidden(iconThemeSun, theme !== "dark");
  setHidden(iconThemeMoon, theme === "dark");
  terminals.setTheme(theme);
  savePrefs(prefs);
  syncSettingsUi();
}

function applyFontSize(next: number): void {
  const clamped = Math.max(FONT_MIN, Math.min(FONT_MAX, Math.round(next * 2) / 2));
  prefs.fontSize = clamped;
  terminals.setFontSize(clamped);
  savePrefs(prefs);
  syncSettingsUi();
}

// ── Terminal Manager ──────────────────────────────────────────────────

const terminals = new TerminalManager({
  stackEl: termStackEl,
  initialTheme: prefs.theme,
  initialFontSize: prefs.fontSize,
  getVm: () => vm,
  onTabsChange: renderTabs,
  onSearchChange: (state) => {
    if (!state.query) {
      findCountEl.textContent = "";
    } else if (state.count === 0) {
      findCountEl.textContent = state.searching ? "…" : "No matches";
    } else {
      const cap = state.limited ? "+" : "";
      findCountEl.textContent = `${state.activeIndex + 1} / ${state.count}${cap}`;
    }
  },
  onFirstConsoleOutput: () => {
    bootProgressBarEl.style.width = "100%";
    bootProgressEl.classList.add("done");
    bootPillEl.classList.add("hidden");
  },
  onClipboardCopied: () => {
    showToast("Copied to clipboard", "ok", 1800);
  },
  onError: (msg) => {
    showToast(msg, "err", 4000);
  },
});

function renderTabs(tabs: TabInfo[], activeId: number): void {
  tabListEl.textContent = "";
  for (const tab of tabs) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.role = "tab";
    btn.className = `term-tab${tab.id === activeId ? " active" : ""}`;
    btn.setAttribute("aria-selected", tab.id === activeId ? "true" : "false");
    btn.title = tab.isConsole ? "Primary Linux console (/dev/hvc0)" : tab.label;

    const labelSpan = document.createElement("span");
    labelSpan.className = "term-tab-label";
    labelSpan.textContent = tab.status === "opening" ? `${tab.label}…` : tab.label;
    btn.appendChild(labelSpan);

    btn.addEventListener("click", () => {
      terminals.activate(tab.id);
    });

    if (!tab.isConsole) {
      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "term-tab-close";
      closeBtn.setAttribute("aria-label", `Close ${tab.label}`);
      closeBtn.textContent = "×";
      closeBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        void terminals.closeTab(tab.id);
      });
      btn.appendChild(closeBtn);
    }

    tabListEl.appendChild(btn);
  }
  btnNewTab.disabled = !vmReady || tabs.length >= MAX_TABS;
}

// ── Boot Status & State Overlay ───────────────────────────────────────

function setVmStatus(state: "idle" | "booting" | "ready" | "error", summary: string): void {
  statusDot.className = `dot ${state}`;
  statusSummaryEl.textContent = summary;
}

function updateNetChip(): void {
  netDotEl.classList.toggle("off", !bootCfg.netEnabled);
  if (!bootCfg.netEnabled) {
    netStatusEl.textContent = "Offline";
  } else if (bootCfg.wispUrl !== defaultWispUrl()) {
    let label = "custom";
    try {
      label = new URL(bootCfg.wispUrl).host;
    } catch {}
    netStatusEl.textContent = `Wisp (${label})`;
  } else {
    netStatusEl.textContent = "Wisp";
  }
  btnNetChip.title = bootCfg.netEnabled ? `Wisp proxy: ${bootCfg.wispUrl}` : "Network disabled (click to configure)";
}

function updateWelcomeNote(): void {
  const isLocalHost = location.hostname === "localhost" || location.hostname === "127.0.0.1";
  if (isLocalHost) {
    welcomeNetNoteEl.innerHTML =
      "Local dev <code>/wisp/</code> proxy for <code>dnf</code>, <code>curl</code> &amp; <code>git</code> — customizable anytime in <strong>Settings</strong>.";
  } else {
    welcomeNetNoteEl.innerHTML =
      "Shared Cloudflare Worker proxy for <code>dnf</code>, <code>curl</code> &amp; <code>git</code> (free tier; Cloudflare sites like <code>npm</code> blocked) — switch in <strong>Settings</strong>.";
  }
}

function syncWelcomeInitUi(): void {
  const mode = prefs.init;
  for (const btn of welcomeSegInit.querySelectorAll<HTMLButtonElement>("button[data-init]")) {
    btn.classList.toggle("active", btn.dataset.init === mode);
  }
  welcomeInitHintEl.textContent =
    mode === "systemd"
      ? "Full systemd PID 1 (~2 s, 16 MiB) — systemctl, journalctl & services."
      : "Fast init (~150 ms, 6 MiB) — best for quick CLI & dnf5.";
  welcomeOptionsCardEl.hidden = vmStarted;
  renderWelcomeTools();
}

function getEffectiveToolsToInstall(): ToolId[] {
  const netOn = bootCfg.netEnabled;
  return TOOL_CATALOG.filter((t) => selectedTools.has(t.id) && (!t.needsGuestNet || netOn)).map((t) => t.id);
}

function renderWelcomeTools(): void {
  const netOn = bootCfg.netEnabled;
  welcomeToolsGridEl.textContent = "";
  for (const tool of TOOL_CATALOG) {
    const disabled = tool.needsGuestNet && !netOn;
    const checked = selectedTools.has(tool.id) && !disabled;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "tool-pill";
    btn.disabled = disabled;
    btn.setAttribute("aria-pressed", checked ? "true" : "false");
    btn.title = disabled
      ? `${tool.name} requires networking (enable Wisp in Settings)`
      : `${tool.shortDesc} · ${tool.sizeLabel}, ${tool.timeLabel}`;

    const main = document.createElement("span");
    main.className = "tool-pill-main";

    const check = document.createElement("span");
    check.className = "tool-pill-check";
    check.textContent = checked ? "✓" : "";

    const name = document.createElement("span");
    name.className = "tool-pill-name";
    name.textContent = tool.name;

    main.append(check, name);

    const meta = document.createElement("span");
    meta.className = "tool-pill-meta";
    meta.textContent = tool.sizeLabel;

    btn.append(main, meta);
    btn.addEventListener("click", () => {
      if (selectedTools.has(tool.id)) selectedTools.delete(tool.id);
      else selectedTools.add(tool.id);
      renderWelcomeTools();
      renderSettingsTools();
    });
    welcomeToolsGridEl.appendChild(btn);
  }

  const active = getEffectiveToolsToInstall();
  welcomeToolsToggleLabel.textContent = active.length > 0 ? `${active.length} selected` : "Choose";
  btnWelcomeToolsToggle.classList.toggle("has-selection", active.length > 0);

  if (active.length === 0) {
    welcomeToolsSubEl.textContent = !netOn
      ? "Network off — RPM tools disabled (azldev still available)"
      : "azldev, Azure CLI, PowerShell & more · 4 vCPU, 2 GiB RAM recommended";
    welcomeToolsSummaryEl.hidden = true;
  } else {
    const specs = active.map(getToolSpec);
    welcomeToolsSubEl.textContent = `${specs.map((s) => s.name).join(", ")} · saved in /data once`;
    const label =
      specs.length === 1
        ? `${specs[0].name} (${specs[0].sizeLabel}, ${specs[0].timeLabel})`
        : specs.map((s) => s.name).join(" + ");
    const rec2G = specs.some((s) => s.recommendedMemMiB >= 2048) && (bootCfg.memoryMiB < 2048 || bootCfg.cpus < 4);
    welcomeToolsSummaryEl.textContent = `Installs after launch: ${label}${rec2G ? " · 4 vCPU, 2 GiB RAM recommended" : ""}.`;
    welcomeToolsSummaryEl.hidden = false;
  }
}

function renderSettingsTools(): void {
  settingsToolsListEl.textContent = "";
  const netOn = bootCfg.netEnabled;
  for (const tool of TOOL_CATALOG) {
    const row = document.createElement("div");
    row.className = "settings-tool-row";

    const info = document.createElement("div");
    info.className = "settings-tool-info";
    const title = document.createElement("strong");
    title.textContent = tool.name;
    const sub = document.createElement("span");
    const ramHint = tool.recommendedMemMiB >= 2048 ? " · 4 vCPU, 2 GiB RAM recommended" : "";
    sub.textContent = `${tool.shortDesc} · ${tool.sizeLabel} (${tool.timeLabel})${ramHint}`;
    info.append(title, sub);
    row.appendChild(info);

    if (vmStarted) {
      const isInstalling = activeInstallTool === tool.id || queuedTools.includes(tool.id);
      if (installedTools.has(tool.id)) {
        const badge = document.createElement("span");
        badge.className = "tool-status-badge installed";
        badge.textContent = "Installed";
        row.appendChild(badge);
      } else if (isInstalling) {
        const badge = document.createElement("span");
        badge.className = "tool-status-badge installing";
        badge.textContent = activeInstallTool === tool.id ? "Installing…" : "Queued";
        row.appendChild(badge);
      } else {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "settings-tool-btn";
        btn.textContent = "Install";
        const blockedByNet = tool.needsGuestNet && !netOn;
        btn.disabled = !vmReady || blockedByNet;
        if (blockedByNet) btn.title = "Enable networking to install RPM tools";
        btn.addEventListener("click", () => {
          closeSettingsModal();
          void enqueueToolInstalls([tool.id]);
        });
        row.appendChild(btn);
      }
    } else {
      const btn = document.createElement("button");
      btn.type = "button";
      const blockedByNet = tool.needsGuestNet && !netOn;
      const isSelected = selectedTools.has(tool.id) && !blockedByNet;
      btn.className = `settings-tool-btn${isSelected ? " selected" : ""}`;
      btn.textContent = isSelected ? "✓ Pre-install" : "Pre-install";
      btn.disabled = blockedByNet;
      if (blockedByNet) btn.title = "Enable networking to install RPM tools";
      btn.addEventListener("click", () => {
        if (selectedTools.has(tool.id)) selectedTools.delete(tool.id);
        else selectedTools.add(tool.id);
        renderWelcomeTools();
        renderSettingsTools();
      });
      row.appendChild(btn);
    }

    settingsToolsListEl.appendChild(row);
  }
}

function appendSetupLog(text: string): void {
  const MAX_LOG = 64 * 1024;
  setupLogText += text.replace(/\r(?!\n)/g, "\n");
  if (setupLogText.length > MAX_LOG) {
    setupLogText = setupLogText.slice(-MAX_LOG);
  }
  setupLogPreEl.textContent = setupLogText;
  if (!setupLogPanelEl.hidden) {
    setupLogPanelEl.scrollTop = setupLogPanelEl.scrollHeight;
  }
}

function setSetupBanner(opts: {
  visible: boolean;
  tone?: "running" | "ok" | "warn";
  text?: string;
  showRetry?: boolean;
  showCopy?: boolean;
  showCancel?: boolean;
  showDismiss?: boolean;
}): void {
  if (setupAutoHideTimer) {
    clearTimeout(setupAutoHideTimer);
    setupAutoHideTimer = null;
  }
  if (!opts.visible) {
    setupBannerEl.hidden = true;
    setupLogPanelEl.hidden = true;
    btnSetupLog.setAttribute("aria-expanded", "false");
    btnSetupLog.textContent = "View log";
    requestAnimationFrame(() => terminals.fitActive());
    return;
  }
  const tone = opts.tone ?? "running";
  setupBannerEl.className = `setup-banner${tone === "running" ? "" : ` ${tone}`}`;
  setupSpinnerEl.hidden = tone !== "running";
  setupStatusIconEl.hidden = tone === "running";
  setupStatusIconEl.textContent = tone === "ok" ? "✓" : "!";
  if (opts.text !== undefined) setupBannerTextEl.textContent = opts.text;
  btnSetupRetry.hidden = !opts.showRetry;
  btnSetupCopy.hidden = !opts.showCopy;
  btnSetupCancel.hidden = !opts.showCancel;
  btnSetupDismiss.hidden = !opts.showDismiss;
  setupBannerEl.hidden = false;
  requestAnimationFrame(() => terminals.fitActive());
}

async function enqueueToolInstalls(ids: ToolId[]): Promise<void> {
  if (!vm || !vmReady || ids.length === 0) return;

  for (const id of ids) {
    if (installedTools.has(id) || activeInstallTool === id || queuedTools.includes(id)) continue;
    const spec = getToolSpec(id);
    if (spec.needsGuestNet && !bootCfg.netEnabled) continue;
    queuedTools.push(id);
  }
  renderSettingsTools();
  if (toolQueueRunning || queuedTools.length === 0) return;

  toolQueueRunning = true;
  try {
    // Probe persistent /data once so already-installed tools skip cleanly without flashing UI.
    const already = await checkInstalledTools(vm);
    for (const id of already) installedTools.add(id);

    const skipped: ToolId[] = [];
    for (let i = queuedTools.length - 1; i >= 0; i--) {
      if (installedTools.has(queuedTools[i])) {
        skipped.push(queuedTools[i]);
        queuedTools.splice(i, 1);
      }
    }
    renderSettingsTools();

    if (queuedTools.length === 0) {
      if (!setupBannerEl.hidden && setupBannerEl.classList.contains("warn")) {
        setSetupBanner({ visible: false });
      }
      if (skipped.length > 0) {
        const names = skipped.reverse().map((id) => getToolSpec(id).name).join(", ");
        showToast(`${names} already installed in /data`, "ok", 2600);
      }
      return;
    }

    failedToolIds = [];
    failedToolCommand = "";
    setupLogText = "";
    setupLogPreEl.textContent = "";

    let completed = 0;
    let lastSucceededName = "";
    let lastSucceededVersion = "";

    while (queuedTools.length > 0 && vm && vmReady) {
      const id = queuedTools.shift()!;
      if (installedTools.has(id)) continue;
      const spec = getToolSpec(id);
      activeInstallTool = id;
      renderSettingsTools();

      const stepNum = completed + 1;
      const totalNow = completed + 1 + queuedTools.length;
      setSetupBanner({
        visible: true,
        tone: "running",
        text:
          totalNow > 1
            ? `Installing ${spec.name} (${stepNum} of ${totalNow})…`
            : `Installing ${spec.name}…`,
        showCancel: true,
      });

      const controller = new AbortController();
      toolInstallAbort = controller;

      try {
        if (spec.kind === "binary") {
          const prefetched = toolPrefetchPromises.get(id);
          toolPrefetchPromises.delete(id);
          const res = await installBinaryTool(vm, spec, DISTRO_BASE_URL, {
            prefetched,
            onLog: appendSetupLog,
            signal: controller.signal,
          });
          lastSucceededVersion = res.version ?? "";
        } else {
          await installRpmTool(vm, spec, {
            onLog: appendSetupLog,
            signal: controller.signal,
          });
          lastSucceededVersion = "";
        }

        installedTools.add(id);
        completed++;
        lastSucceededName = spec.name;
        if (spec.postNote) {
          showToast(spec.postNote, "info", 5500);
        }
        // Re-check installed tools if more RPM items remain (e.g. 'mock' already installs 'git').
        if (queuedTools.length > 0 && vm && vmReady) {
          const refreshed = await checkInstalledTools(vm);
          for (const foundId of refreshed) installedTools.add(foundId);
        }
        renderSettingsTools();
      } catch (err) {
        activeInstallTool = null;
        toolInstallAbort = null;
        const remaining = [id, ...queuedTools.splice(0)];
        failedToolIds = remaining;
        failedToolCommand = spec.manualCommand ?? "";
        renderSettingsTools();

        if (err instanceof ToolInstallCancelledError) {
          appendSetupLog(`\n! Cancelled ${spec.name} installation.\n`);
          setSetupBanner({
            visible: true,
            tone: "warn",
            text: `Cancelled installing ${spec.name}`,
            showRetry: true,
            showCopy: Boolean(failedToolCommand),
            showDismiss: true,
          });
        } else {
          const msg = err instanceof Error ? err.message : String(err);
          appendSetupLog(`\nERROR: ${msg}\n`);
          setSetupBanner({
            visible: true,
            tone: "warn",
            text: `Could not install ${spec.name} — check log or retry`,
            showRetry: true,
            showCopy: Boolean(failedToolCommand),
            showDismiss: true,
          });
        }
        return;
      } finally {
        activeInstallTool = null;
        toolInstallAbort = null;
        renderSettingsTools();
      }
    }

    if (vm && vmReady && completed > 0) {
      void vm.sync({ timeout: 5000 }).catch(() => {});
      const doneText =
        completed === 1
          ? `${lastSucceededName}${lastSucceededVersion ? ` ${lastSucceededVersion}` : ""} ready`
          : `${completed} tools installed & saved in /data`;
      setSetupBanner({
        visible: true,
        tone: "ok",
        text: doneText,
        showDismiss: true,
      });
      setupAutoHideTimer = window.setTimeout(() => {
        if (setupLogPanelEl.hidden) {
          setSetupBanner({ visible: false });
        }
      }, 4500);
    }
  } finally {
    toolQueueRunning = false;
  }
}

function openWelcomeOverlay(): void {
  closeTelemetryPopover();
  updateWelcomeNote();
  syncWelcomeInitUi();
  btnWelcomeStart.textContent = vmStarted ? "Back to Terminal" : "Launch Azure Linux";
  welcomeOverlayEl.hidden = false;
  btnWelcomeStart.focus();
}

function closeWelcomeOverlay(): void {
  welcomeOverlayEl.hidden = true;
  if (vmStarted) terminals.focusActive();
}

function setVmControlsEnabled(enabled: boolean): void {
  btnFind.disabled = !enabled;
  btnFiles.disabled = !enabled;
  btnTelemetry.disabled = !enabled;
  btnNewTab.disabled = !enabled;
  touchBarEl.hidden = !enabled;
}

function startBoot(): void {
  if (vmStarted) return;
  vmStarted = true;
  bootCfg = resolveBootConfig(prefs);
  document.body.classList.add("vm-started");
  welcomeOverlayEl.hidden = true;
  topbarDividerEl.hidden = false;
  tabstripEl.hidden = false;
  btnReboot.disabled = false;
  bootProgressBarEl.style.width = "10%";
  bootProgressEl.classList.remove("done");
  bootPillText.textContent = "Starting Azure Linux 4.0…";
  bootPillEl.classList.remove("hidden");
  void boot();
}

function handleBootProgress(p: BootProgress): void {
  switch (p.stage) {
    case "worker":
      bootProgressBarEl.style.width = "18%";
      bootPillText.textContent = "Starting worker runtime…";
      break;
    case "download": {
      const pct =
        p.total > 0 ? Math.min(1, p.loaded / p.total) : Math.min(0.95, p.loaded / (13.4 * 1048576));
      bootProgressBarEl.style.width = `${Math.round(18 + pct * 38)}%`;
      bootPillText.textContent =
        p.total > 0
          ? `Loading kernel (${formatBytes(p.loaded)} / ${formatBytes(p.total)})…`
          : p.loaded > 0
            ? `Loading kernel (${formatBytes(p.loaded)})…`
            : "Loading kernel…";
      break;
    }
    case "compile":
      bootProgressBarEl.style.width = "64%";
      bootPillText.textContent = "Compiling WebAssembly kernel…";
      break;
    case "compiled":
      bootProgressBarEl.style.width = "74%";
      break;
    case "memory":
      bootProgressBarEl.style.width = "82%";
      bootPillText.textContent = `Allocating ${bootCfg.memoryMiB} MiB RAM…`;
      break;
    case "instantiate":
      bootProgressBarEl.style.width = "90%";
      bootPillText.textContent = "Mounting Azure Linux 4.0…";
      break;
    case "start":
      bootProgressBarEl.style.width = "96%";
      bootPillText.textContent = "Starting Azure Linux 4.0…";
      break;
  }
}

function showStateOverlay(opts: {
  title: string;
  message: string;
  primaryLabel: string;
  onPrimary: () => void;
  secondaryLabel?: string;
  onSecondary?: () => void;
}): void {
  stateTitleEl.textContent = opts.title;
  stateMessageEl.textContent = opts.message;
  statePrimaryBtn.textContent = opts.primaryLabel;
  statePrimaryBtn.onclick = opts.onPrimary;
  if (opts.secondaryLabel && opts.onSecondary) {
    stateSecondaryBtn.textContent = opts.secondaryLabel;
    stateSecondaryBtn.hidden = false;
    stateSecondaryBtn.onclick = opts.onSecondary;
  } else {
    stateSecondaryBtn.hidden = true;
    stateSecondaryBtn.onclick = null;
  }
  stateOverlayEl.hidden = false;
}

function hideStateOverlay(): void {
  stateOverlayEl.hidden = true;
}

// ── Telemetry Popover ─────────────────────────────────────────────────

function closeTelemetryPopover(): void {
  telemetryPopover.hidden = true;
  btnTelemetry.classList.remove("active");
  btnTelemetry.setAttribute("aria-expanded", "false");
}

function updateHostTelemetry(): void {
  if (!vm || document.hidden) return;
  try {
    const s = vm.stats();
    const uptime = formatUptime(s.uptimeMs);
    const read = formatBytes(s.block.bytesRead);
    const cpus = s.cpus || bootCfg.cpus;
    statusSummaryEl.textContent = `${vm.memoryMiB} MiB · ${cpus} vCPU · up ${uptime} · ${read} read`;

    if (!telemetryPopover.hidden) {
      telModeEl.textContent = `${bootCfg.useWorker ? "worker" : "main"} · ${vm.transport}`;
      telUptimeEl.textContent = uptime;
      telComputeEl.textContent = `${vm.memoryMiB} MiB · ${cpus} vCPU${bootCfg.init === "systemd" ? " · systemd" : ""}${bootCfg.zram ? " · zram" : ""}`;
      telReadEl.textContent = read;
      telWriteEl.textContent = formatBytes(s.block.bytesWritten);
      telNetEl.textContent = s.net ? `${s.net.tcpOpened} TCP · ${s.net.dns} DNS` : "disabled";
      telJitEl.textContent = `${s.jit.compiled.toLocaleString()} (${s.jit.live} live)`;
    }
  } catch {
    // Ignore if VM stopped mid-read.
  }
}

async function refreshGuestMeters(): Promise<void> {
  if (!vm || !vmReady) {
    telRamText.textContent = "not running";
    telRamDetail.textContent = "";
    telRamBar.style.width = "0%";
    telRamCacheBar.style.width = "0%";
    telDiskText.textContent = "not running";
    storageUsageText.textContent = "launch VM to check";
    return;
  }
  telRamText.textContent = "checking…";
  telDiskText.textContent = "checking…";
  storageUsageText.textContent = "checking…";

  const res = await queryGuestResources(vm);
  if (!res) {
    telRamText.textContent = "unavailable";
    telRamDetail.textContent = "";
    telDiskText.textContent = "unavailable";
    storageUsageText.textContent = "unavailable";
    return;
  }

  if (res.memTotalBytes > 0) {
    const active = Math.max(0, res.memTotalBytes - res.memAvailBytes);
    const cache = Math.min(Math.max(0, res.memTotalBytes - active), res.memCacheBytes);
    const activePct = Math.min(100, Math.round((active / res.memTotalBytes) * 100));
    const totalPct = Math.min(100, Math.round(((active + cache) / res.memTotalBytes) * 100));
    telRamText.textContent = `${formatBytes(active)} / ${formatBytes(res.memTotalBytes)} (${activePct}%)`;
    telRamBar.style.width = `${activePct}%`;
    telRamCacheBar.style.width = `${totalPct}%`;
    telRamDetail.textContent = `Page cache ${formatBytes(cache)} · browser tab keeps peak Wasm RAM until reload`;
  }
  if (res.diskTotalBytes > 0) {
    const pct = Math.min(100, Math.round((res.diskUsedBytes / res.diskTotalBytes) * 100));
    const label = `${formatBytes(res.diskUsedBytes)} / ${formatBytes(res.diskTotalBytes)} (${pct}%)`;
    telDiskText.textContent = label;
    telDiskBar.style.width = `${pct}%`;
    storageUsageText.textContent = label;
    storageUsageBar.style.width = `${pct}%`;
  }
}

function toggleTelemetryPopover(): void {
  const willOpen = telemetryPopover.hidden;
  closeTelemetryPopover();
  if (!willOpen) return;
  telemetryPopover.hidden = false;
  btnTelemetry.classList.add("active");
  btnTelemetry.setAttribute("aria-expanded", "true");
  updateHostTelemetry();
  void refreshGuestMeters();
}

// ── Find Bar ──────────────────────────────────────────────────────────

function openFindBar(): void {
  findBarEl.hidden = false;
  btnFind.classList.add("active");
  findInput.focus();
  findInput.select();
  if (findInput.value) {
    terminals.search(findInput.value, findCaseSensitive);
  }
}

function closeFindBar(): void {
  if (findBarEl.hidden) return;
  findBarEl.hidden = true;
  btnFind.classList.remove("active");
  findCountEl.textContent = "";
  terminals.clearSearch();
  terminals.focusActive();
}

// ── Files Drawer & Drag-and-Drop ──────────────────────────────────────

function setFilesDrawerOpen(open: boolean): void {
  filesDrawerEl.hidden = !open;
  btnFiles.classList.toggle("active", open);
  btnFiles.setAttribute("aria-expanded", open ? "true" : "false");
  requestAnimationFrame(() => terminals.fitActive());
  if (open && vmReady) {
    void loadFilesDir(currentFilesDir);
  } else if (!open) {
    terminals.focusActive();
  }
}

function parentPath(p: string): string {
  if (p === "/" || !p) return "/";
  const trimmed = p.replace(/\/+$/, "");
  const idx = trimmed.lastIndexOf("/");
  return idx <= 0 ? "/" : trimmed.slice(0, idx);
}

function renderFileEntries(entries: GuestFileEntry[]): void {
  filesListEl.textContent = "";
  filesCountEl.textContent = `${entries.length} item${entries.length === 1 ? "" : "s"}`;

  if (entries.length === 0) {
    const empty = document.createElement("div");
    empty.className = "files-empty";
    empty.textContent = "Empty directory";
    filesListEl.appendChild(empty);
    return;
  }

  for (const entry of entries) {
    const row = document.createElement("div");
    row.className = `file-row${entry.kind === "dir" ? " is-dir" : ""}`;
    row.role = "listitem";

    const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    icon.setAttribute("viewBox", "0 0 16 16");
    icon.setAttribute("fill", "none");
    icon.setAttribute("stroke", "currentColor");
    icon.setAttribute("stroke-width", "1.5");
    icon.setAttribute("stroke-linecap", "round");
    icon.setAttribute("stroke-linejoin", "round");
    icon.classList.add("file-icon");
    const pathEl = document.createElementNS("http://www.w3.org/2000/svg", "path");
    if (entry.kind === "dir") {
      pathEl.setAttribute(
        "d",
        "M2 4.25A1.25 1.25 0 0 1 3.25 3h2.9l1.35 1.5h5.25A1.25 1.25 0 0 1 14 5.75v6A1.25 1.25 0 0 1 12.75 13h-9.5A1.25 1.25 0 0 1 2 11.75z",
      );
    } else {
      pathEl.setAttribute(
        "d",
        "M4 2.5h5.25L12.5 5.75V13a.75.75 0 0 1-.75.75h-7.5A.75.75 0 0 1 3.5 13V3.25A.75.75 0 0 1 4.25 2.5zM9 2.5V6h3.5",
      );
    }
    icon.appendChild(pathEl);

    const nameEl = document.createElement("span");
    nameEl.className = "file-name";
    nameEl.textContent = entry.name;
    nameEl.title = entry.path;

    row.append(icon, nameEl);

    if (entry.kind === "dir") {
      row.addEventListener("click", () => {
        void loadFilesDir(entry.path);
      });
    } else {
      const sizeEl = document.createElement("span");
      sizeEl.className = "file-size";
      sizeEl.textContent = formatBytes(entry.size);
      row.appendChild(sizeEl);
    }

    const actions = document.createElement("div");
    actions.className = "file-actions";

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "file-act-btn";
    copyBtn.title = "Copy guest path";
    copyBtn.innerHTML = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.2"/><path d="M10.5 5.5V3.75A1.25 1.25 0 0 0 9.25 2.5h-5.5A1.25 1.25 0 0 0 2.5 3.75v5.5a1.25 1.25 0 0 0 1.25 1.25H5.5"/></svg>`;
    copyBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      void navigator.clipboard?.writeText(entry.path).then(
        () => showToast(`Copied ${entry.path}`, "ok", 1800),
        () => showToast("Clipboard unavailable", "err"),
      );
    });
    actions.appendChild(copyBtn);

    if (entry.kind === "file" || entry.kind === "link") {
      const dlBtn = document.createElement("button");
      dlBtn.type = "button";
      dlBtn.className = "file-act-btn";
      dlBtn.title = `Download ${entry.name}`;
      dlBtn.innerHTML = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2.75v7.5m0 0L5.25 7.5M8 10.25 10.75 7.5M2.75 11.75v1c0 .41.34.75.75.75h9c.41 0 .75-.34.75-.75v-1"/></svg>`;
      dlBtn.addEventListener("click", async (e) => {
        e.stopPropagation();
        if (!vm) return;
        try {
          const bytes = await downloadFileFromGuest(vm, entry.path);
          showToast(`Downloaded ${entry.name} (${formatBytes(bytes)})`, "ok");
        } catch (err) {
          showToast(err instanceof Error ? err.message : "Download failed", "err", 4000);
        }
      });
      actions.appendChild(dlBtn);
    }

    row.appendChild(actions);
    filesListEl.appendChild(row);
  }
}

async function loadFilesDir(dir: string): Promise<void> {
  if (!vm || !vmReady || filesLoading) return;
  filesLoading = true;
  filesCountEl.textContent = "loading…";
  try {
    const res = await listDirectory(vm, dir, chkFilesHidden.checked);
    currentFilesDir = res.path;
    filesPathEl.textContent = res.path;
    filesPathEl.title = res.path;
    btnFilesUp.disabled = res.path === "/";
    renderFileEntries(res.entries);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    filesListEl.textContent = "";
    const empty = document.createElement("div");
    empty.className = "files-empty";
    empty.textContent = msg;
    filesListEl.appendChild(empty);
    filesCountEl.textContent = "";
  } finally {
    filesLoading = false;
  }
}

async function handleUploadFiles(files: FileList | File[], explicitDir?: string): Promise<void> {
  if (!vm || !vmReady) {
    showToast("Wait for Azure Linux to finish booting before uploading", "err");
    return;
  }
  const list = Array.from(files);
  if (list.length === 0) return;

  let targetDir = explicitDir;
  if (!targetDir) {
    if (!filesDrawerEl.hidden) {
      targetDir = currentFilesDir;
    } else {
      const active = terminals.getActiveTab();
      targetDir = (await detectActiveDir(vm, active?.isConsole ? undefined : active?.pid)) ?? undefined;
    }
  }

  let uploaded = 0;
  let lastPath = "";
  for (const file of list) {
    try {
      lastPath = await uploadFileToGuest(vm, file, targetDir);
      uploaded++;
    } catch (err) {
      showToast(err instanceof Error ? err.message : `Upload failed: ${file.name}`, "err", 4500);
    }
  }

  if (uploaded === 1) {
    showToast(`Uploaded → ${lastPath}`, "ok", 3500);
  } else if (uploaded > 1) {
    const dir = parentPath(lastPath);
    showToast(`Uploaded ${uploaded} files → ${dir}`, "ok", 3500);
  }

  if (!filesDrawerEl.hidden) {
    void loadFilesDir(currentFilesDir);
  }
}

// ── Settings & Reset Modals ───────────────────────────────────────────

function syncSettingsUi(): void {
  const maxCpus = maxSupportedCpus();
  const canSmp = bootCfg.useWorker && maxCpus > 1;
  cpuHintEl.textContent = canSmp
    ? `Up to ${maxCpus} vCPUs on this device`
    : "Single CPU (requires cross-origin isolated worker)";

  for (const btn of segMemory.querySelectorAll<HTMLButtonElement>("button[data-mem]")) {
    const val = Number(btn.dataset.mem);
    btn.classList.toggle("active", prefs.memoryMiB === val);
  }

  for (const btn of segCpus.querySelectorAll<HTMLButtonElement>("button[data-cpus]")) {
    const val = Number(btn.dataset.cpus);
    btn.disabled = val > 1 && (!bootCfg.useWorker || val > maxCpus);
    btn.classList.toggle("active", prefs.cpus === val || (!bootCfg.useWorker && val === 1));
  }

  for (const btn of segInit.querySelectorAll<HTMLButtonElement>("button[data-init]")) {
    btn.classList.toggle("active", btn.dataset.init === prefs.init);
  }
  syncWelcomeInitUi();

  chkZram.checked = prefs.zram || prefs.memoryMiB <= 512;
  chkZram.disabled = prefs.memoryMiB <= 512;

  chkNet.checked = prefs.netEnabled;
  inputWisp.placeholder = defaultWispUrl();
  if (document.activeElement !== inputWisp) {
    inputWisp.value = prefs.wispUrl;
  }
  wispFieldEl.style.opacity = prefs.netEnabled ? "1" : "0.45";
  inputWisp.disabled = !prefs.netEnabled;

  for (const btn of segTheme.querySelectorAll<HTMLButtonElement>("button[data-theme]")) {
    btn.classList.toggle("active", btn.dataset.theme === prefs.theme);
  }

  fontSizeValEl.textContent = `${prefs.fontSize}px`;
  btnFontDec.disabled = prefs.fontSize <= FONT_MIN;
  btnFontInc.disabled = prefs.fontSize >= FONT_MAX;

  urlOverrideNoteEl.hidden = !bootCfg.hasUrlOverrides;

  if (!vmStarted) {
    bootCfg = resolveBootConfig(prefs);
    updateNetChip();
    renderWelcomeTools();
    setVmStatus(
      "idle",
      `Ready · ${bootCfg.memoryMiB} MiB · ${bootCfg.cpus} vCPU${bootCfg.init === "systemd" ? " · systemd" : ""}`,
    );
  }
  renderSettingsTools();

  const needsReboot = vmStarted && bootConfigDiffers(bootCfg, prefs);
  restartHintEl.hidden = !needsReboot;
  btnSettingsApply.hidden = !needsReboot;
}

function openSettingsModal(): void {
  closeTelemetryPopover();
  syncSettingsUi();
  storageBackendLabel.textContent =
    currentStorageBackend === "opfs"
      ? "OPFS Persistent Disk"
      : currentStorageBackend === "idb"
        ? "IndexedDB Persistent Disk"
        : "Persistent Disk";
  settingsModal.hidden = false;
  void refreshGuestMeters();
  if (vm && vmReady) {
    void checkInstalledTools(vm).then((found) => {
      installedTools = found;
      renderSettingsTools();
    });
  }
}

function closeSettingsModal(): void {
  settingsModal.hidden = true;
  if (!vmStarted) {
    openWelcomeOverlay();
  } else {
    terminals.focusActive();
  }
}

// ── VM Lifecycle ──────────────────────────────────────────────────────

async function stopVm(syncFirst = false): Promise<void> {
  vmReady = false;
  if (toolInstallAbort) {
    toolInstallAbort.abort();
    toolInstallAbort = null;
  }
  queuedTools.length = 0;
  activeInstallTool = null;
  setSetupBanner({ visible: false });
  setVmControlsEnabled(false);
  if (statsTimer) {
    clearInterval(statsTimer);
    statsTimer = null;
  }
  await terminals.closeAllExtraTabs();
  if (vm) {
    if (syncFirst) {
      await vm.sync({ timeout: 5000 }).catch(() => {});
    }
    await vm.stop();
    vm = null;
  }
}

async function safeReboot(clearUrlParams = false): Promise<void> {
  btnReboot.disabled = true;
  try {
    sessionStorage.setItem(REBOOT_FLAG, "1");
  } catch {}
  showToast("Syncing disk & rebooting…", "info", 2000);
  await stopVm(true);
  if (clearUrlParams && location.search) {
    location.href = location.pathname;
  } else {
    location.reload();
  }
}

interface DistroEntry {
  name: string;
  file: string;
  hashedFile?: string;
  sha256?: string;
  systemdPrefetch?: number;
}

async function resolveDistroUrl(init: InitMode): Promise<{ url: string; sha256?: string; prefetch?: number }> {
  try {
    const r = await fetch(DISTRO_INDEX_URL, { cache: "no-cache" });
    if (r.ok) {
      const idx = (await r.json()) as { distros?: DistroEntry[] };
      const entry = idx.distros?.find((d) => d.name === "azurelinux");
      if (entry) {
        const prefetch =
          init === "systemd" && typeof entry.systemdPrefetch === "number" && entry.systemdPrefetch > 0
            ? entry.systemdPrefetch
            : undefined;
        return {
          url: `${DISTRO_BASE_URL}/${entry.hashedFile ?? entry.file}`,
          sha256: entry.sha256,
          prefetch,
        };
      }
    }
  } catch {
    // Fall back to unhashed path.
  }
  return { url: DEFAULT_DISTRO_URL };
}

async function boot(): Promise<void> {
  const t0 = performance.now();
  hideStateOverlay();
  setVmStatus("booting", "Starting Azure Linux 4.0…");
  updateNetChip();

  const termInitPromise = terminals.initConsole();
  const support = await checkSupport();

  if (!support.ok) {
    await termInitPromise;
    bootProgressEl.classList.add("done");
    bootPillEl.classList.add("hidden");
    setVmStatus("error", "Unsupported browser");
    showStateOverlay({
      title: "Browser Missing WebAssembly JSPI",
      message: `Required features missing: ${support.problems.join(", ")}. Please use Chrome/Edge 137+, Firefox 153+, or Safari 27+.`,
      primaryLabel: "Reload",
      onPrimary: () => location.reload(),
    });
    return;
  }

  // Prefetch selected CDN binary tools (e.g. azldev) in parallel with VM boot so install is nearly instant.
  const toolsOnBoot = getEffectiveToolsToInstall();
  toolPrefetchPromises = new Map();
  for (const id of toolsOnBoot) {
    const spec = getToolSpec(id);
    if (spec.kind === "binary") {
      const p = prefetchBinaryTool(DISTRO_BASE_URL, id);
      p.catch(() => {});
      toolPrefetchPromises.set(id, p);
    }
  }

  try {
    // Download/compile unkernel.wasm in parallel with distros.json + OPFS probe (eliminates sequential waterfall).
    const opfsPromise = bootCfg.useWorker ? opfsAvailable() : Promise.resolve(false);
    const distroPromise = resolveDistroUrl(bootCfg.init);
    const kernelPromise = loadKernelModule(bundledKernelUrl, {
      what: "kernel",
      smp: bootCfg.useWorker && bootCfg.cpus > 1,
      fetch: { cache: "default" },
      onProgress: handleBootProgress,
    }).then((mod) => {
      handleBootProgress({ stage: "compiled", ms: 0, memory64: true });
      return mod;
    });

    const [canOpfs, distro, kernelMod] = await Promise.all([opfsPromise, distroPromise, kernelPromise]);

    const distroSpec =
      distro.sha256 || distro.prefetch
        ? {
            kind: "http" as const,
            url: distro.url,
            ...(distro.sha256 ? { sha256: distro.sha256 } : {}),
            ...(distro.prefetch ? { prefetch: distro.prefetch } : {}),
          }
        : distro.url;

    const vmPromise = (async () => {
      if (bootCfg.useWorker) {
        currentStorageBackend = canOpfs ? "opfs" : "idb";
        diskStatusEl.textContent = canOpfs ? "OPFS /data" : "IDB /data";

        const workerOpts = {
          worker: true as const,
          cpus: bootCfg.cpus,
          memoryMiB: bootCfg.memoryMiB,
          zram: bootCfg.zram,
          ...(bootCfg.init === "systemd" ? { cmdline: "console=hvc0 rdinit=/init azl.init=systemd" } : {}),
          distro: distroSpec,
          disks: [
            {
              kind: "data" as const,
              name: DATA_DISK_NAME,
              template: "bundled" as const,
              backend: (canOpfs ? "opfs" : "idb") as "opfs" | "idb",
            },
          ],
          net: bootCfg.netEnabled
            ? {
                kind: "net" as const,
                backend: { kind: "wisp" as const, servers: [bootCfg.wispUrl] },
              }
            : undefined,
          consoleSize: terminals.getConsoleSize(),
          onOutput: (bytes: Uint8Array) => terminals.writeConsoleOutput(bytes),
          onProgress: handleBootProgress,
        };

        try {
          return await createKernel({ ...workerOpts, kernel: kernelMod });
        } catch (err) {
          // Fallback for engines that cannot structured-clone a WebAssembly.Module into a worker.
          if (err instanceof Error && err.message.includes("cannot send the kernel to the worker")) {
            return createKernel({ ...workerOpts, compileInWorker: true });
          }
          throw err;
        }
      }

      const bootInfo = bundledBoot(kernelMod);
      const disks = [];
      if (bootInfo.datadisk) {
        currentStorageBackend = "idb";
        diskStatusEl.textContent = "IDB /data";
        disks.push(await openDataDisk({ name: DATA_DISK_NAME, template: bootInfo.datadisk }));
      } else {
        currentStorageBackend = "unavailable";
        diskStatusEl.textContent = "No disk";
      }

      return createKernel({
        kernel: kernelMod,
        memoryMiB: bootCfg.memoryMiB,
        zram: bootCfg.zram,
        ...(bootCfg.init === "systemd" ? { cmdline: `${bootInfo.cmdline} azl.init=systemd` } : {}),
        distro: distroSpec,
        disks,
        net: bootCfg.netEnabled ? new NetStack({ backend: wispBackend(bootCfg.wispUrl) }) : undefined,
        consoleSize: terminals.getConsoleSize(),
        onOutput: (bytes) => terminals.writeConsoleOutput(bytes),
        onProgress: handleBootProgress,
      });
    })();

    const [startedVm] = await Promise.all([vmPromise, termInitPromise]);
    vm = startedVm;
    terminals.syncConsoleSize();

    if (bootCfg.init === "systemd") {
      // Wait for kw-runtime.service (kwbox tty serve) before enabling + tabs / Files / exec.
      setVmStatus("booting", "Starting systemd…");
      const readyOrExit = await Promise.race([
        vm.exec("true", [], { timeout: 90_000 }).then(() => "ready" as const).catch(() => "ready" as const),
        vm.exited.then(() => "exited" as const),
      ]);
      if (readyOrExit === "ready" && vm === startedVm) {
        vmReady = true;
        setVmControlsEnabled(true);
        const bootMs = Math.round(performance.now() - t0);
        setVmStatus("ready", `${vm.memoryMiB} MiB · ${bootCfg.cpus} vCPU · systemd · ready in ${bootMs} ms`);
      }
    } else {
      vmReady = true;
      setVmControlsEnabled(true);
      const bootMs = Math.round(performance.now() - t0);
      setVmStatus("ready", `${vm.memoryMiB} MiB · ${bootCfg.cpus} vCPU · ready in ${bootMs} ms`);
    }

    if (vmReady) {
      if (statsTimer) clearInterval(statsTimer);
      statsTimer = window.setInterval(updateHostTelemetry, 2500);
      if (toolsOnBoot.length > 0) {
        void enqueueToolInstalls(toolsOnBoot);
      }
    }

    const exited = await vm.exited;
    vmReady = false;
    if (toolInstallAbort) {
      toolInstallAbort.abort();
      toolInstallAbort = null;
    }
    queuedTools.length = 0;
    activeInstallTool = null;
    setSetupBanner({ visible: false });
    setVmControlsEnabled(false);
    if (statsTimer) {
      clearInterval(statsTimer);
      statsTimer = null;
    }

    if (exited.kind === "halt" && exited.code === 2) {
      // Guest ran `reboot`
      try {
        sessionStorage.setItem(REBOOT_FLAG, "1");
      } catch {}
      location.reload();
      return;
    }

    setVmStatus("error", `Stopped (${exited.kind})`);
    showStateOverlay({
      title: exited.kind === "halt" ? "Azure Linux Powered Off" : "VM Stopped Unexpectedly",
      message:
        exited.kind === "halt"
          ? "The guest system halted cleanly and your /data disk was synced."
          : `The kernel exited (${exited.kind}, code ${exited.code}). You can boot again safely.`,
      primaryLabel: "Boot Again",
      onPrimary: () => location.reload(),
      secondaryLabel: "Inspect Console",
      onSecondary: hideStateOverlay,
    });
  } catch (err) {
    await termInitPromise;
    bootProgressEl.classList.add("done");
    bootPillEl.classList.add("hidden");
    setVmStatus("error", "Boot failed");
    const isDiskInUse =
      err instanceof DiskInUseError || (err instanceof Error && err.name === "DiskInUseError");
    const msg = err instanceof Error ? err.message : String(err);

    showStateOverlay({
      title: isDiskInUse ? "Persistent Disk Already Open" : "Could Not Boot Azure Linux 4.0",
      message: isDiskInUse
        ? "Another browser tab is currently holding the Azure Linux persistent /data disk. Close the other tab and click Retry."
        : msg,
      primaryLabel: "Retry",
      onPrimary: () => location.reload(),
    });
    console.error(err);
  }
}

// ── Event Wiring ──────────────────────────────────────────────────────

// Topbar buttons
btnNewTab.addEventListener("click", () => {
  void terminals.openNewShell();
});

btnFind.addEventListener("click", () => {
  if (findBarEl.hidden) openFindBar();
  else closeFindBar();
});

btnFiles.addEventListener("click", () => {
  setFilesDrawerOpen(filesDrawerEl.hidden);
});

btnSettings.addEventListener("click", openSettingsModal);

btnReboot.addEventListener("click", () => {
  if (!vmStarted) {
    startBoot();
    return;
  }
  void safeReboot(false);
});

btnFullscreen.addEventListener("click", () => {
  if (document.fullscreenElement) {
    void document.exitFullscreen().catch(() => {});
  } else {
    void document.documentElement.requestFullscreen?.().catch(() => {});
  }
});

document.addEventListener("fullscreenchange", () => {
  const isFs = Boolean(document.fullscreenElement);
  setHidden(iconFsEnter, isFs);
  setHidden(iconFsExit, !isFs);
  btnFullscreen.classList.toggle("active", isFs);
  requestAnimationFrame(() => terminals.fitActive());
});

// Find bar events
findInput.addEventListener("input", () => {
  terminals.search(findInput.value, findCaseSensitive);
});

findInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    if (e.shiftKey) terminals.findPrevious();
    else terminals.findNext();
  } else if (e.key === "Escape") {
    e.preventDefault();
    closeFindBar();
  }
});

findCaseBtn.addEventListener("click", () => {
  findCaseSensitive = !findCaseSensitive;
  findCaseBtn.setAttribute("aria-pressed", String(findCaseSensitive));
  terminals.search(findInput.value, findCaseSensitive);
  findInput.focus();
});

findPrevBtn.addEventListener("click", () => terminals.findPrevious());
findNextBtn.addEventListener("click", () => terminals.findNext());
findCloseBtn.addEventListener("click", closeFindBar);

// Files drawer events
btnFilesClose.addEventListener("click", () => setFilesDrawerOpen(false));
btnFilesRefresh.addEventListener("click", () => void loadFilesDir(currentFilesDir));
btnFilesUp.addEventListener("click", () => void loadFilesDir(parentPath(currentFilesDir)));
btnFilesUpload.addEventListener("click", () => fileUploadInput.click());
chkFilesHidden.addEventListener("change", () => void loadFilesDir(currentFilesDir));

fileUploadInput.addEventListener("change", () => {
  if (fileUploadInput.files && fileUploadInput.files.length > 0) {
    void handleUploadFiles(fileUploadInput.files, currentFilesDir);
    fileUploadInput.value = "";
  }
});

for (const chip of filesDrawerEl.querySelectorAll<HTMLButtonElement>(".chip-btn[data-path]")) {
  chip.addEventListener("click", () => {
    const p = chip.dataset.path;
    if (p) void loadFilesDir(p);
  });
}

// Global drag-and-drop upload
window.addEventListener("dragenter", (e) => {
  if (!e.dataTransfer?.types.includes("Files")) return;
  e.preventDefault();
  dragDepth++;
  if (dragDepth === 1) {
    dropTitleEl.textContent = "Drop files to upload";
    dropSubEl.textContent = !filesDrawerEl.hidden
      ? `Target directory: ${currentFilesDir}`
      : "Files will be saved into your active shell directory";
    dropOverlayEl.hidden = false;
  }
});

window.addEventListener("dragover", (e) => {
  if (!e.dataTransfer?.types.includes("Files")) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = "copy";
});

window.addEventListener("dragleave", (e) => {
  if (!e.dataTransfer?.types.includes("Files")) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) {
    dropOverlayEl.hidden = true;
  }
});

window.addEventListener("drop", (e) => {
  if (!e.dataTransfer?.files || e.dataTransfer.files.length === 0) return;
  e.preventDefault();
  dragDepth = 0;
  dropOverlayEl.hidden = true;
  void handleUploadFiles(e.dataTransfer.files);
});

// Statusbar & telemetry popover
btnTelemetry.addEventListener("click", (e) => {
  e.stopPropagation();
  toggleTelemetryPopover();
});

btnDiskChip.addEventListener("click", openSettingsModal);
btnNetChip.addEventListener("click", openSettingsModal);

btnTheme.addEventListener("click", () => {
  applyTheme(prefs.theme === "dark" ? "light" : "dark");
  terminals.focusActive();
});

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) updateHostTelemetry();
});

document.addEventListener("click", (e) => {
  const target = e.target as Node;
  if (
    !telemetryPopover.hidden &&
    !telemetryPopover.contains(target) &&
    !btnTelemetry.contains(target)
  ) {
    closeTelemetryPopover();
  }
});

// Settings modal events
btnSettingsClose.addEventListener("click", closeSettingsModal);
btnSettingsDone.addEventListener("click", closeSettingsModal);
settingsModal.addEventListener("click", (e) => {
  if (e.target === settingsModal) closeSettingsModal();
});

for (const btn of segMemory.querySelectorAll<HTMLButtonElement>("button[data-mem]")) {
  btn.addEventListener("click", () => {
    prefs.memoryMiB = Number(btn.dataset.mem);
    savePrefs(prefs);
    syncSettingsUi();
  });
}

for (const btn of segCpus.querySelectorAll<HTMLButtonElement>("button[data-cpus]")) {
  btn.addEventListener("click", () => {
    prefs.cpus = Number(btn.dataset.cpus);
    savePrefs(prefs);
    syncSettingsUi();
  });
}

for (const btn of segInit.querySelectorAll<HTMLButtonElement>("button[data-init]")) {
  btn.addEventListener("click", () => {
    prefs.init = btn.dataset.init as InitMode;
    savePrefs(prefs);
    syncSettingsUi();
  });
}

chkZram.addEventListener("change", () => {
  prefs.zram = chkZram.checked;
  savePrefs(prefs);
  syncSettingsUi();
});

chkNet.addEventListener("change", () => {
  prefs.netEnabled = chkNet.checked;
  savePrefs(prefs);
  syncSettingsUi();
});

inputWisp.addEventListener("input", () => {
  const val = inputWisp.value.trim();
  if (val && !isValidWispUrl(val)) {
    inputWisp.setCustomValidity("Must start with ws:// or wss://");
    inputWisp.reportValidity();
    return;
  }
  inputWisp.setCustomValidity("");
  prefs.wispUrl = val;
  savePrefs(prefs);
  syncSettingsUi();
});

for (const btn of segTheme.querySelectorAll<HTMLButtonElement>("button[data-theme]")) {
  btn.addEventListener("click", () => {
    const mode = btn.dataset.theme as ThemeMode;
    applyTheme(mode);
  });
}

btnFontDec.addEventListener("click", () => applyFontSize(prefs.fontSize - 1));
btnFontInc.addEventListener("click", () => applyFontSize(prefs.fontSize + 1));

btnDownloadLog.addEventListener("click", async () => {
  const text = await terminals.readActiveTranscript();
  const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `azurelinux-${new Date().toISOString().replace(/[:.]/g, "-")}.txt`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  showToast("Transcript downloaded", "ok", 2000);
});

btnClearTerm.addEventListener("click", () => {
  closeSettingsModal();
  terminals.clearActive();
});

btnSyncDisk.addEventListener("click", async () => {
  if (!vm || !vmReady) return;
  btnSyncDisk.disabled = true;
  try {
    const ok = await vm.sync({ timeout: 8000 });
    showToast(ok ? "Persistent /data disk synced" : "Disk sync timed out", ok ? "ok" : "err");
  } catch {
    showToast("Could not sync disk", "err");
  } finally {
    btnSyncDisk.disabled = false;
  }
});

btnSettingsApply.addEventListener("click", () => {
  void safeReboot(true);
});

// Reset disk confirmation modal
btnOpenReset.addEventListener("click", () => {
  settingsModal.hidden = true;
  resetModal.hidden = false;
});

btnResetCancel.addEventListener("click", () => {
  resetModal.hidden = true;
  settingsModal.hidden = false;
});

resetModal.addEventListener("click", (e) => {
  if (e.target === resetModal) {
    resetModal.hidden = true;
    settingsModal.hidden = false;
  }
});

btnResetConfirm.addEventListener("click", async () => {
  btnResetConfirm.disabled = true;
  btnResetConfirm.textContent = "Erasing…";
  try {
    sessionStorage.setItem(REBOOT_FLAG, "1");
  } catch {}
  await stopVm(false);
  await resetDataDisk({ name: DATA_DISK_NAME, backend: "opfs" }).catch(() => {});
  await resetDataDisk({ name: DATA_DISK_NAME, backend: "idb" }).catch(() => {});
  location.reload();
});

// Welcome / onboarding overlay events
btnWelcomeStart.addEventListener("click", () => {
  if (!vmStarted) {
    startBoot();
  } else {
    closeWelcomeOverlay();
  }
});

for (const btn of welcomeSegInit.querySelectorAll<HTMLButtonElement>("button[data-init]")) {
  btn.addEventListener("click", () => {
    prefs.init = btn.dataset.init as InitMode;
    savePrefs(prefs);
    syncSettingsUi();
  });
}

btnWelcomeSettings.addEventListener("click", () => {
  welcomeOverlayEl.hidden = true;
  openSettingsModal();
});

const toggleWelcomeTools = (): void => {
  const expanded = welcomeToolsRowEl.classList.toggle("expanded");
  btnWelcomeToolsToggle.setAttribute("aria-expanded", expanded ? "true" : "false");
  if (expanded) {
    welcomeToolsRowEl.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }
};

btnWelcomeToolsToggle.addEventListener("click", (e) => {
  e.stopPropagation();
  toggleWelcomeTools();
});

welcomeToolsRowEl.querySelector(".welcome-tools-head")?.addEventListener("click", toggleWelcomeTools);

btnSetupLog.addEventListener("click", () => {
  const willOpen = setupLogPanelEl.hidden;
  setupLogPanelEl.hidden = !willOpen;
  btnSetupLog.setAttribute("aria-expanded", willOpen ? "true" : "false");
  btnSetupLog.textContent = willOpen ? "Hide log" : "View log";
  if (willOpen) {
    setupLogPanelEl.scrollTop = setupLogPanelEl.scrollHeight;
  }
  requestAnimationFrame(() => terminals.fitActive());
});

btnSetupCancel.addEventListener("click", () => {
  toolInstallAbort?.abort();
});

btnSetupRetry.addEventListener("click", () => {
  if (failedToolIds.length > 0) {
    const retryIds = [...failedToolIds];
    failedToolIds = [];
    void enqueueToolInstalls(retryIds);
  }
});

btnSetupCopy.addEventListener("click", () => {
  if (!failedToolCommand) return;
  void navigator.clipboard?.writeText(failedToolCommand).then(
    () => showToast("Copied install command to clipboard", "ok", 2000),
    () => showToast("Clipboard unavailable", "err"),
  );
});

btnSetupDismiss.addEventListener("click", () => {
  setSetupBanner({ visible: false });
});

if (selectedTools.size > 0) {
  welcomeToolsRowEl.classList.add("expanded");
  btnWelcomeToolsToggle.setAttribute("aria-expanded", "true");
}

welcomeOverlayEl.addEventListener("click", (e) => {
  if (e.target === welcomeOverlayEl && vmStarted) {
    closeWelcomeOverlay();
  }
});

btnAbout.addEventListener("click", () => {
  if (welcomeOverlayEl.hidden) openWelcomeOverlay();
  else if (vmStarted) closeWelcomeOverlay();
});

// Touch key bar (mobile / coarse pointer)
const TOUCH_SEQUENCES: Record<string, string> = {
  esc: "\x1b",
  tab: "\t",
  ctrlc: "\x03",
  left: "\x1b[D",
  down: "\x1b[B",
  up: "\x1b[A",
  right: "\x1b[C",
  pipe: "|",
  slash: "/",
  tilde: "~",
};

touchBarEl.addEventListener("click", (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-key]");
  if (!btn) return;
  const key = btn.dataset.key!;
  if (key === "ctrl") {
    touchCtrlLatched = !touchCtrlLatched;
    touchCtrlBtn.setAttribute("aria-pressed", String(touchCtrlLatched));
    terminals.focusActive();
    return;
  }
  const seq = TOUCH_SEQUENCES[key];
  if (seq) {
    terminals.writeToActive(seq);
    terminals.focusActive();
  }
});

// Global keyboard shortcuts (never hijack native bash Ctrl+K/F/R/W/C/D!)
window.addEventListener(
  "keydown",
  (e) => {
    // Handle latched mobile Ctrl button for next ASCII letter.
    if (touchCtrlLatched && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const code = e.key.toUpperCase().charCodeAt(0);
      if (code >= 64 && code <= 95) {
        e.preventDefault();
        e.stopPropagation();
        touchCtrlLatched = false;
        touchCtrlBtn.setAttribute("aria-pressed", "false");
        terminals.writeToActive(String.fromCharCode(code - 64));
        return;
      }
    }

    const isMac = navigator.platform.toUpperCase().includes("MAC");
    const modFind = (isMac && e.metaKey && !e.shiftKey && e.key.toLowerCase() === "f") ||
      (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "f");
    const modNewTab = e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "t";

    if (modFind && vmReady) {
      e.preventDefault();
      openFindBar();
      return;
    }
    if (modNewTab && vmReady) {
      e.preventDefault();
      void terminals.openNewShell();
      return;
    }
    if (e.key === "Escape") {
      if (!resetModal.hidden) {
        resetModal.hidden = true;
        settingsModal.hidden = false;
      } else if (!settingsModal.hidden) {
        closeSettingsModal();
        if (!vmStarted) openWelcomeOverlay();
      } else if (!welcomeOverlayEl.hidden && vmStarted) {
        closeWelcomeOverlay();
      } else if (!telemetryPopover.hidden) {
        closeTelemetryPopover();
        terminals.focusActive();
      } else if (!findBarEl.hidden) {
        closeFindBar();
      }
    }
  },
  true,
);

// Initialize UI & either show welcome onboarding or auto-boot
setHidden(iconThemeSun, prefs.theme !== "dark");
setHidden(iconThemeMoon, prefs.theme === "dark");
diskStatusEl.textContent = bootCfg.useWorker ? "OPFS /data" : "IDB /data";
updateNetChip();
syncSettingsUi();

let wasReboot = false;
try {
  wasReboot = sessionStorage.getItem(REBOOT_FLAG) === "1";
  sessionStorage.removeItem(REBOOT_FLAG);
} catch {}

const autoStartParam = new URLSearchParams(location.search).get("autostart");
const shouldSkipWelcome = wasReboot || autoStartParam === "1";

if (shouldSkipWelcome) {
  startBoot();
} else {
  setVmStatus(
    "idle",
    `Ready · ${bootCfg.memoryMiB} MiB · ${bootCfg.cpus} vCPU${bootCfg.init === "systemd" ? " · systemd" : ""}`,
  );
  openWelcomeOverlay();
}
