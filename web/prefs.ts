import { isMobile } from "unkernel/web";

export type ThemeMode = "dark" | "light";
export type InitMode = "fast" | "systemd";

export interface UserPrefs {
  memoryMiB: number;
  cpus: number;
  init: InitMode;
  zram: boolean;
  netEnabled: boolean;
  wispUrl: string;
  theme: ThemeMode;
  fontSize: number;
}

export interface EffectiveBootConfig {
  memoryMiB: number;
  cpus: number;
  init: InitMode;
  zram: boolean;
  netEnabled: boolean;
  wispUrl: string;
  useWorker: boolean;
  /** Whether URL query parameters overrode any hardware/network preference. */
  hasUrlOverrides: boolean;
}

const STORAGE_KEY = "azl4.prefs.v1";
export const MEMORY_OPTIONS = [512, 1024, 1536, 2048] as const;
export const FONT_MIN = 11;
export const FONT_MAX = 20;

export function maxSupportedCpus(): number {
  const hw = typeof navigator !== "undefined" ? navigator.hardwareConcurrency || 2 : 2;
  return Math.min(4, Math.max(1, hw));
}

export function defaultCpus(): number {
  const hw = typeof navigator !== "undefined" ? navigator.hardwareConcurrency || 2 : 2;
  return Math.min(2, Math.max(1, Math.floor(hw / 2)));
}

export function defaultWispUrl(): string {
  const configured = import.meta.env.VITE_WISP_URL?.trim();
  if (configured && isValidWispUrl(configured)) {
    return configured;
  }
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${location.host}/wisp/`;
}

export function isValidWispUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === "ws:" || u.protocol === "wss:";
  } catch {
    return false;
  }
}

export function defaultPrefs(): UserPrefs {
  const mobile = typeof window !== "undefined" && isMobile();
  const narrow = typeof window !== "undefined" && window.innerWidth <= 600;
  return {
    memoryMiB: mobile ? 512 : 1024,
    cpus: defaultCpus(),
    init: "fast",
    zram: mobile,
    netEnabled: true,
    wispUrl: "",
    theme: "dark",
    fontSize: narrow ? 11.5 : 13.5,
  };
}

export function loadPrefs(): UserPrefs {
  const base = defaultPrefs();
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return base;
    const parsed = JSON.parse(raw) as Partial<UserPrefs>;
    if (typeof parsed.memoryMiB === "number" && parsed.memoryMiB >= 256 && parsed.memoryMiB <= 4096) {
      base.memoryMiB = parsed.memoryMiB;
    }
    if (typeof parsed.cpus === "number" && parsed.cpus >= 1 && parsed.cpus <= 8) {
      base.cpus = Math.min(maxSupportedCpus(), Math.round(parsed.cpus));
    }
    if (parsed.init === "fast" || parsed.init === "systemd") {
      base.init = parsed.init;
    }
    if (typeof parsed.zram === "boolean") {
      base.zram = parsed.zram;
    }
    if (typeof parsed.netEnabled === "boolean") {
      base.netEnabled = parsed.netEnabled;
    }
    if (typeof parsed.wispUrl === "string") {
      const trimmed = parsed.wispUrl.trim();
      base.wispUrl = trimmed && isValidWispUrl(trimmed) ? trimmed : "";
    }
    if (parsed.theme === "dark" || parsed.theme === "light") {
      base.theme = parsed.theme;
    }
    if (typeof parsed.fontSize === "number" && parsed.fontSize >= FONT_MIN && parsed.fontSize <= FONT_MAX) {
      base.fontSize = parsed.fontSize;
    }
  } catch {
    // Ignore corrupt localStorage entries.
  }
  return base;
}

export function savePrefs(prefs: UserPrefs): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota or private-mode failures.
  }
}

export function resolveBootConfig(prefs: UserPrefs, search = location.search): EffectiveBootConfig {
  const params = new URLSearchParams(search);
  const useWorker = params.get("worker") !== "0" && self.crossOriginIsolated;

  const memParam = params.get("mem");
  const memoryMiB = memParam !== null && Number.isFinite(Number(memParam)) ? Number(memParam) : prefs.memoryMiB;

  const cpusParam = params.get("cpus");
  const rawCpus =
    cpusParam !== null && Number.isFinite(Number(cpusParam)) ? Number(cpusParam) : prefs.cpus;
  const cpus = useWorker ? Math.max(1, Math.min(maxSupportedCpus(), Math.round(rawCpus))) : 1;

  const initParam = params.get("init");
  const init: InitMode = initParam === "systemd" ? "systemd" : initParam === "fast" ? "fast" : prefs.init;

  const netParam = params.get("net");
  const netEnabled = netParam !== null ? netParam !== "0" : prefs.netEnabled;

  const wispParam = params.get("wisp");
  const candidateWisp = (wispParam ?? prefs.wispUrl).trim();
  const wispUrl = candidateWisp && isValidWispUrl(candidateWisp) ? candidateWisp : defaultWispUrl();

  const zramParam = params.get("zram");
  const zram = zramParam !== null ? zramParam !== "0" && zramParam !== "off" && zramParam !== "" : prefs.zram || memoryMiB <= 512;

  const hasUrlOverrides =
    memParam !== null ||
    cpusParam !== null ||
    initParam !== null ||
    netParam !== null ||
    wispParam !== null ||
    zramParam !== null;

  return {
    memoryMiB,
    cpus,
    init,
    zram,
    netEnabled,
    wispUrl,
    useWorker,
    hasUrlOverrides,
  };
}

export function bootConfigDiffers(active: EffectiveBootConfig, nextPrefs: UserPrefs): boolean {
  const rawWisp = nextPrefs.wispUrl.trim();
  const nextWisp = rawWisp && isValidWispUrl(rawWisp) ? rawWisp : defaultWispUrl();
  const nextCpus = active.useWorker ? Math.max(1, Math.min(maxSupportedCpus(), nextPrefs.cpus)) : 1;
  const nextZram = nextPrefs.zram || nextPrefs.memoryMiB <= 512;
  return (
    active.memoryMiB !== nextPrefs.memoryMiB ||
    active.cpus !== nextCpus ||
    active.init !== nextPrefs.init ||
    active.zram !== nextZram ||
    active.netEnabled !== nextPrefs.netEnabled ||
    (nextPrefs.netEnabled && active.wispUrl !== nextWisp)
  );
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

export function formatUptime(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}
