import "@wterm/dom/src/terminal.css";
import { WTerm } from "@wterm/dom";
import {
  bundledBoot,
  bundledKernelUrl,
  checkSupport,
  createKernel,
  loadKernelModule,
  NetStack,
  openDataDisk,
  opfsAvailable,
  resetDataDisk,
  wispBackend,
  type KernelHandle,
} from "unkernel/web";
import "./style.css";

const DATA_DISK_NAME = "azl4-kwdata";
const DISTRO_INDEX_URL = "/distros/distros.json";
const DEFAULT_DISTRO_URL = "/distros/azurelinux.erofs";

const statusDot = document.getElementById("status-dot")!;
const statusText = document.getElementById("status-text")!;
const statsText = document.getElementById("stats-text")!;
const netStatus = document.getElementById("net-status")!;
const diskStatus = document.getElementById("disk-status")!;
const termEl = document.getElementById("terminal")!;
const btnInfo = document.getElementById("btn-info") as HTMLButtonElement;
const btnReboot = document.getElementById("btn-reboot") as HTMLButtonElement;
const btnReset = document.getElementById("btn-reset") as HTMLButtonElement;

const params = new URLSearchParams(location.search);
const memMiB = Number(params.get("mem") ?? 1024);
const useWorker = params.get("worker") !== "0" && self.crossOriginIsolated;
const usePersist = params.get("data") !== "0";
const useNet = params.get("net") !== "0";
const zramParam = params.get("zram") ?? (memMiB <= 512 ? "50%" : "");
const requestedCpus = Number(
  params.get("cpus") ?? (useWorker ? Math.min(2, Math.max(1, Math.floor((navigator.hardwareConcurrency || 2) / 2))) : 1),
);

function localWispUrl(): string {
  const custom = params.get("wisp");
  if (custom) return custom;
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${location.host}/wisp/`;
}

function setStatus(state: "booting" | "ready" | "error", text: string) {
  statusDot.className = `dot ${state === "booting" ? "" : state}`;
  statusText.textContent = text;
}

let vm: KernelHandle | null = null;
let statsTimer: number | null = null;
let termReady = false;
const earlyOutput: Uint8Array[] = [];

const term = new WTerm(termEl, {
  autoResize: true,
  scrollbackLines: 4000,
  onData: (data) => {
    vm?.write(data);
  },
  onResize: (cols, rows) => {
    vm?.resize(cols, rows);
  },
});

function writeConsole(bytes: Uint8Array) {
  if (termReady) {
    term.write(bytes);
  } else {
    earlyOutput.push(bytes.slice());
  }
}

async function resolveDistroUrl(): Promise<{ url: string; sha256?: string }> {
  try {
    const r = await fetch(DISTRO_INDEX_URL, { cache: "no-cache" });
    if (r.ok) {
      const idx = (await r.json()) as {
        distros?: Array<{ name: string; file: string; hashedFile?: string; sha256?: string }>;
      };
      const entry = idx.distros?.find((d) => d.name === "azurelinux");
      if (entry) {
        return {
          url: `/distros/${entry.hashedFile ?? entry.file}`,
          sha256: entry.sha256,
        };
      }
    }
  } catch {
    // fall back to unhashed path
  }
  return { url: DEFAULT_DISTRO_URL };
}

async function boot() {
  const t0 = performance.now();
  setStatus("booting", "Starting Azure Linux 4.0…");

  const wispUrl = localWispUrl();
  netStatus.textContent = useNet ? wispUrl : "disabled (?net=0)";

  // Kick off browser checks, terminal Wasm init, OPFS check, and distro URL resolution in parallel.
  const supportPromise = checkSupport();
  const termInitPromise = term.init().then(() => {
    termReady = true;
    term.focus();
    for (const chunk of earlyOutput) term.write(chunk);
    earlyOutput.length = 0;
  });
  const opfsPromise = usePersist && useWorker ? opfsAvailable() : Promise.resolve(false);
  const distroPromise = resolveDistroUrl();

  const [support, canOpfs, distro] = await Promise.all([supportPromise, opfsPromise, distroPromise]);

  if (!support.ok) {
    await termInitPromise;
    setStatus("error", "Browser missing WebAssembly JSPI");
    term.write(
      `\r\n\x1b[1;31mThis browser lacks required WebAssembly features:\x1b[0m ${support.problems.join(", ")}\r\n` +
        `Use Chrome/Edge 137+, Firefox 153+, or Safari 27+.\r\n`,
    );
    return;
  }

  try {
    const cpus = useWorker ? requestedCpus : 1;
    const extraCmdline = zramParam ? `kw.zram=${zramParam}` : "";
    const distroSpec = distro.sha256
      ? { kind: "http" as const, url: distro.url, sha256: distro.sha256 }
      : distro.url;

    setStatus("booting", "Loading kernel & Azure Linux 4.0…");

    const vmPromise = (async () => {
      if (useWorker) {
        diskStatus.textContent = usePersist
          ? canOpfs
            ? "OPFS persistent (/data)"
            : "IndexedDB persistent (/data)"
          : "ephemeral RAM (?data=0)";

        return createKernel({
          worker: true,
          cpus,
          memoryMiB: memMiB,
          distro: distroSpec,
          ...(extraCmdline ? { cmdline: `console=hvc0 rdinit=/init ${extraCmdline}` } : {}),
          disks: usePersist
            ? [
                {
                  kind: "data",
                  name: DATA_DISK_NAME,
                  template: "bundled",
                  backend: canOpfs ? "opfs" : "idb",
                },
              ]
            : [],
          net: useNet
            ? {
                kind: "net",
                backend: { kind: "wisp", servers: [wispUrl] },
              }
            : undefined,
          consoleSize: { cols: term.cols || 100, rows: term.rows || 30 },
          onOutput: writeConsole,
        });
      }

      const mod = await loadKernelModule(bundledKernelUrl);
      const bootInfo = bundledBoot(mod);
      const disks = [];
      if (usePersist && bootInfo.datadisk) {
        diskStatus.textContent = "IndexedDB persistent (/data)";
        disks.push(await openDataDisk({ name: DATA_DISK_NAME, template: bootInfo.datadisk }));
      } else {
        diskStatus.textContent = "ephemeral RAM";
      }

      return createKernel({
        kernel: mod,
        memoryMiB: memMiB,
        distro: distroSpec,
        ...(extraCmdline ? { cmdline: `${bootInfo.cmdline} ${extraCmdline}` } : {}),
        disks,
        net: useNet ? new NetStack({ backend: wispBackend(wispUrl) }) : undefined,
        consoleSize: { cols: term.cols || 100, rows: term.rows || 30 },
        onOutput: writeConsole,
      });
    })();

    const [startedVm] = await Promise.all([vmPromise, termInitPromise]);
    vm = startedVm;
    vm.resize(term.cols, term.rows);

    const bootMs = Math.round(performance.now() - t0);
    setStatus("ready", `Running (${memMiB} MiB · ${cpus} CPU${cpus > 1 ? "s" : ""} · ${useWorker ? "worker" : "main"})`);
    statsText.textContent = `ready in ${bootMs} ms`;

    if (statsTimer) clearInterval(statsTimer);
    statsTimer = window.setInterval(async () => {
      if (!vm) return;
      try {
        const s = await vm.stats();
        const up = Math.floor(s.uptimeMs / 1000);
        const readMiB = (s.block.bytesRead / 1048576).toFixed(1);
        statsText.textContent = `up ${up}s · disk ${readMiB} MiB · JIT ${s.jit.compiled}`;
      } catch {
        // ignore if stopped
      }
    }, 2500);

    const exited = await vm.exited;
    if (statsTimer) clearInterval(statsTimer);
    setStatus("error", `Stopped (${exited.kind}, code ${exited.code})`);
    term.write(`\r\n\x1b[33m[VM exited: ${exited.kind}, code=${exited.code}]\x1b[0m\r\n`);
  } catch (err) {
    await termInitPromise;
    setStatus("error", "Boot failed");
    const msg = err instanceof Error ? err.message : String(err);
    term.write(`\r\n\x1b[1;31mBoot error:\x1b[0m ${msg}\r\n`);
    console.error(err);
  }
}

async function stopVm() {
  if (statsTimer) {
    clearInterval(statsTimer);
    statsTimer = null;
  }
  if (vm) {
    await vm.stop();
    vm = null;
  }
}

btnInfo.addEventListener("click", () => {
  vm?.write("cat /etc/os-release && echo '---' && uname -a && echo '---' && openssl list -providers\n");
  term.focus();
});

btnReboot.addEventListener("click", async () => {
  await stopVm();
  location.reload();
});

btnReset.addEventListener("click", async () => {
  if (!confirm("Erase the persisted Azure Linux 4.0 data disk and reboot fresh?")) return;
  await stopVm();
  await resetDataDisk({ name: DATA_DISK_NAME, backend: "opfs" }).catch(() => {});
  await resetDataDisk({ name: DATA_DISK_NAME, backend: "idb" }).catch(() => {});
  location.reload();
});

boot();
