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
const bootProgressEl = $<HTMLDivElement>("boot-progress");
const bootProgressBarEl = $<HTMLDivElement>("boot-progress-bar");
const bootPillEl = $<HTMLDivElement>("boot-pill");
const bootPillText = $<HTMLSpanElement>("boot-pill-text");
const welcomeOverlayEl = $<HTMLDivElement>("welcome-overlay");
const welcomeNetNoteEl = $<HTMLParagraphElement>("welcome-net-note");
const welcomeInitRowEl = $<HTMLDivElement>("welcome-init-row");
const welcomeInitHintEl = $<HTMLSpanElement>("welcome-init-hint");
const welcomeSegInit = $<HTMLDivElement>("welcome-seg-init");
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
      "Internet access (<code>dnf install</code>, <code>curl</code>, <code>git</code>) runs through your local dev Wisp proxy (<code>/wisp/</code>). Public Cloudflare deployments use a shared Worker proxy with free-tier limits — you can change the Wisp URL anytime in <strong>Settings</strong>.";
  } else {
    welcomeNetNoteEl.innerHTML =
      "Internet access (<code>dnf install</code>, <code>curl</code>, <code>git</code>) runs through a shared public Wisp proxy on Cloudflare Workers. It's free to try, though Cloudflare-hosted sites (like <code>npm</code>) aren't reachable and heavy downloads may hit free-tier limits — you can switch to your own Wisp server anytime in <strong>Settings</strong>.";
  }
}

function syncWelcomeInitUi(): void {
  const mode = prefs.init;
  for (const btn of welcomeSegInit.querySelectorAll<HTMLButtonElement>("button[data-init]")) {
    btn.classList.toggle("active", btn.dataset.init === mode);
  }
  welcomeInitHintEl.textContent =
    mode === "systemd"
      ? "Full systemd PID 1 (~2 s, ~16 MiB first download) — enables systemctl, journalctl & services."
      : "Fast shell via minimal init (~150 ms, ~6 MiB) — best for quick CLI & dnf5.";
  welcomeInitRowEl.hidden = vmStarted;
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
      const pct = p.total > 0 ? Math.min(1, p.loaded / p.total) : 0.4;
      bootProgressBarEl.style.width = `${Math.round(18 + pct * 38)}%`;
      bootPillText.textContent =
        p.total > 0
          ? `Loading kernel (${formatBytes(p.loaded)} / ${formatBytes(p.total)})…`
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
  if (!vm) return;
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
    telDiskText.textContent = "unavailable";
    storageUsageText.textContent = "unavailable";
    return;
  }

  if (res.memTotalBytes > 0) {
    const used = Math.max(0, res.memTotalBytes - res.memAvailBytes);
    const pct = Math.min(100, Math.round((used / res.memTotalBytes) * 100));
    telRamText.textContent = `${formatBytes(used)} / ${formatBytes(res.memTotalBytes)} (${pct}%)`;
    telRamBar.style.width = `${pct}%`;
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
    setVmStatus(
      "idle",
      `Ready · ${bootCfg.memoryMiB} MiB · ${bootCfg.cpus} vCPU${bootCfg.init === "systemd" ? " · systemd" : ""}`,
    );
  }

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

  const supportPromise = checkSupport();
  const termInitPromise = terminals.initConsole();
  const opfsPromise = bootCfg.useWorker ? opfsAvailable() : Promise.resolve(false);
  const distroPromise = resolveDistroUrl(bootCfg.init);

  const [support, canOpfs, distro] = await Promise.all([supportPromise, opfsPromise, distroPromise]);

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

  try {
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

        return createKernel({
          worker: true,
          cpus: bootCfg.cpus,
          memoryMiB: bootCfg.memoryMiB,
          zram: bootCfg.zram,
          ...(bootCfg.init === "systemd" ? { cmdline: "console=hvc0 rdinit=/init azl.init=systemd" } : {}),
          distro: distroSpec,
          disks: [
            {
              kind: "data",
              name: DATA_DISK_NAME,
              template: "bundled",
              backend: canOpfs ? "opfs" : "idb",
            },
          ],
          net: bootCfg.netEnabled
            ? {
                kind: "net",
                backend: { kind: "wisp", servers: [bootCfg.wispUrl] },
              }
            : undefined,
          consoleSize: terminals.getConsoleSize(),
          onOutput: (bytes) => terminals.writeConsoleOutput(bytes),
          onProgress: handleBootProgress,
        });
      }

      const mod = await loadKernelModule(bundledKernelUrl, {
        onProgress: handleBootProgress,
      });
      const bootInfo = bundledBoot(mod);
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
        kernel: mod,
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
    }

    const exited = await vm.exited;
    vmReady = false;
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
