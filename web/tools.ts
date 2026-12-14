import type { KernelHandle } from "unkernel/web";

export type ToolId = "azldev" | "azcli" | "pwsh" | "mock" | "git" | "python" | "go" | "node";

export interface ToolSpec {
  id: ToolId;
  name: string;
  shortDesc: string;
  sizeLabel: string;
  timeLabel: string;
  kind: "binary" | "rpm";
  /** Guest RPM packages to install via dnf5 (for kind === "rpm"). */
  packages?: string[];
  /** Shell snippet run as root right after dnf5 install succeeds. */
  postInstall?: string;
  /** Short log description for postInstall (avoids dumping multiline scripts into View log). */
  postInstallLabel?: string;
  /** Helpful tip shown in a toast after installing this tool. */
  postNote?: string;
  /** Recommended minimum RAM in MiB for smooth use. */
  recommendedMemMiB: number;
  /** Whether installation requires guest Wisp networking (binary tools fetch via browser CDN). */
  needsGuestNet: boolean;
  /** Copyable fallback shell command if install is cancelled or fails (RPM tools). */
  manualCommand?: string;
}

export interface BinaryToolManifestEntry {
  version: string;
  file: string;
  hashedFile?: string;
  size: number;
  compressedSize: number;
  sha256: string;
  gzSha256: string;
  installPath: string;
}

export interface PreparedBinaryTool {
  entry: BinaryToolManifestEntry;
  bytes: Uint8Array;
}

export class ToolInstallCancelledError extends Error {
  constructor() {
    super("Installation cancelled");
    this.name = "ToolInstallCancelledError";
  }
}

const AZCLI_POST_INSTALL_SH = `set -e
mkdir -p /home/user/.azure
if [ ! -f /home/user/.azure/config ]; then
  cat > /home/user/.azure/config <<'EOF'
# User-level Azure CLI tuning for unkernel (disables background telemetry subprocesses
# and upgrade prompts; delete or edit anytime with 'az config').
[core]
collect_telemetry = no

[auto-upgrade]
enable = no
prompt = no
EOF
  chmod 0600 /home/user/.azure/config
  chown 1000:1000 /home/user/.azure /home/user/.azure/config
fi`;

const MOCK_POST_INSTALL_SH = `set -e
usermod -aG mock user
if [ ! -e /etc/localtime ] && [ ! -L /etc/localtime ] && [ -f /usr/share/zoneinfo/UTC ]; then
  ln -sf /usr/share/zoneinfo/UTC /etc/localtime
fi
mkdir -p /home/user/.config
if [ ! -f /home/user/.config/mock.cfg ]; then
  cat > /home/user/.config/mock.cfg <<'EOF'
# User-level mock tuning for Azure Linux 4.0 on unkernel (leaves stock /etc/mock/* untouched).
# Host already runs stock Azure Linux 4.0 dnf5 + rpm 6, so skipping the duplicate bootstrap
# chroot and root_cache compression saves significant emulated CPU and download time.
config_opts['use_bootstrap'] = False
config_opts['plugin_conf']['root_cache_opts']['compress_program'] = ""
EOF
  chown 1000:1000 /home/user/.config /home/user/.config/mock.cfg
fi`;

export const TOOL_CATALOG: readonly ToolSpec[] = [
  {
    id: "azldev",
    name: "azldev",
    shortDesc: "Azure Linux Dev Tools (v1.3.0)",
    sizeLabel: "~8 MiB",
    timeLabel: "~2 s",
    kind: "binary",
    recommendedMemMiB: 512,
    needsGuestNet: false,
  },
  {
    id: "azcli",
    name: "Azure CLI",
    shortDesc: "az command-line tool",
    sizeLabel: "~54 MiB",
    timeLabel: "~45 s",
    kind: "rpm",
    packages: ["azure-cli"],
    postInstall: AZCLI_POST_INSTALL_SH,
    postInstallLabel: "configuring ~/.azure/config (disabling telemetry & auto-upgrade prompts)",
    recommendedMemMiB: 1024,
    needsGuestNet: true,
    manualCommand: "sudo dnf install -y azure-cli",
  },
  {
    id: "pwsh",
    name: "PowerShell",
    shortDesc: "pwsh 7 (.NET 10)",
    sizeLabel: "~76 MiB",
    timeLabel: "~50 s",
    kind: "rpm",
    packages: ["powershell"],
    recommendedMemMiB: 1024,
    needsGuestNet: true,
    manualCommand: "sudo dnf install -y powershell",
  },
  {
    id: "mock",
    name: "RPM Build (mock)",
    shortDesc: "git, mock & rpm-build",
    sizeLabel: "~63 MiB",
    timeLabel: "~60 s",
    kind: "rpm",
    packages: ["git", "mock", "mock-rpmautospec", "dnf-utils", "dnf5-plugins", "rpm-build"],
    postInstall: MOCK_POST_INSTALL_SH,
    postInstallLabel: "adding user to mock group & configuring ~/.config/mock.cfg",
    postNote: "Configured ~/.config/mock.cfg for faster builds. Open a new tab (or run 'newgrp mock') to use mock without sudo.",
    recommendedMemMiB: 2048,
    needsGuestNet: true,
    manualCommand: "sudo dnf install -y git mock mock-rpmautospec dnf-utils dnf5-plugins rpm-build && sudo usermod -aG mock user",
  },
  {
    id: "git",
    name: "Git",
    shortDesc: "git version control",
    sizeLabel: "~19 MiB",
    timeLabel: "~15 s",
    kind: "rpm",
    packages: ["git"],
    recommendedMemMiB: 512,
    needsGuestNet: true,
    manualCommand: "sudo dnf install -y git",
  },
  {
    id: "python",
    name: "Python 3",
    shortDesc: "python3 & pip",
    sizeLabel: "~14 MiB",
    timeLabel: "~15 s",
    kind: "rpm",
    packages: ["python3", "python3-pip"],
    recommendedMemMiB: 512,
    needsGuestNet: true,
    manualCommand: "sudo dnf install -y python3 python3-pip",
  },
  {
    id: "go",
    name: "Go",
    shortDesc: "Go toolchain (golang)",
    sizeLabel: "~105 MiB",
    timeLabel: "~60 s",
    kind: "rpm",
    packages: ["golang"],
    recommendedMemMiB: 2048,
    needsGuestNet: true,
    manualCommand: "sudo dnf install -y golang",
  },
  {
    id: "node",
    name: "Node.js",
    shortDesc: "node & npm",
    sizeLabel: "~25 MiB",
    timeLabel: "~20 s",
    kind: "rpm",
    packages: ["nodejs", "npm"],
    recommendedMemMiB: 1024,
    needsGuestNet: true,
    manualCommand: "sudo dnf install -y nodejs npm",
  },
] as const;

const TOOL_BY_ID = new Map<ToolId, ToolSpec>(TOOL_CATALOG.map((t) => [t.id, t]));

const TOOL_ALIASES: Record<string, ToolId> = {
  azldev: "azldev",
  azcli: "azcli",
  az: "azcli",
  "azure-cli": "azcli",
  pwsh: "pwsh",
  powershell: "pwsh",
  mock: "mock",
  rpmbuild: "mock",
  "rpm-build": "mock",
  git: "git",
  python: "python",
  python3: "python",
  go: "go",
  golang: "go",
  node: "node",
  nodejs: "node",
};

export function getToolSpec(id: ToolId): ToolSpec {
  return TOOL_BY_ID.get(id)!;
}

export function parseToolsParam(search = location.search): ToolId[] {
  const raw = new URLSearchParams(search).get("tools");
  if (!raw) return [];
  const out: ToolId[] = [];
  const seen = new Set<ToolId>();
  for (const part of raw.split(",")) {
    const mapped = TOOL_ALIASES[part.trim().toLowerCase()];
    if (mapped && !seen.has(mapped)) {
      seen.add(mapped);
      out.push(mapped);
    }
  }
  return out;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Download, verify, and decompress a pre-built CDN binary tool in the browser
 * (bypasses Wisp completely and runs in parallel with VM boot).
 */
export async function prefetchBinaryTool(
  distroBaseUrl: string,
  id: ToolId,
  signal?: AbortSignal,
): Promise<PreparedBinaryTool> {
  const manifestUrl = `${distroBaseUrl}/tools/tools.json`;
  const mRes = await fetch(manifestUrl, { cache: "no-cache", signal });
  if (!mRes.ok) {
    throw new Error(`Could not load tool manifest (${mRes.status}). Run 'pnpm build:tools' for local dev.`);
  }
  const manifest = (await mRes.json()) as { tools?: Record<string, BinaryToolManifestEntry> };
  const entry = manifest.tools?.[id];
  if (!entry || !entry.file || !entry.sha256 || !entry.gzSha256 || !entry.installPath) {
    throw new Error(`Tool '${id}' is missing from tools.json`);
  }

  const archiveUrl = `${distroBaseUrl}/tools/${entry.hashedFile ?? entry.file}`;
  const aRes = await fetch(archiveUrl, { signal });
  if (!aRes.ok) {
    throw new Error(`Failed downloading ${entry.file} (HTTP ${aRes.status})`);
  }
  const gzBytes = new Uint8Array(await aRes.arrayBuffer());
  const gotGzSha = await sha256Hex(gzBytes);
  if (gotGzSha !== entry.gzSha256) {
    throw new Error(`Checksum mismatch for ${entry.file}`);
  }

  const decompressed = await new Response(
    new Blob([gzBytes]).stream().pipeThrough(new DecompressionStream("gzip")),
  ).arrayBuffer();
  const bytes = new Uint8Array(decompressed);
  const gotSha = await sha256Hex(bytes);
  if (gotSha !== entry.sha256 || bytes.byteLength !== entry.size) {
    throw new Error(`Decompressed binary verification failed for ${id}`);
  }

  return { entry, bytes };
}

const TOOL_RPM_PROBES: ReadonlyArray<readonly [ToolId, readonly string[]]> = [
  ["azcli", ["azure-cli"]],
  ["pwsh", ["powershell"]],
  ["mock", ["git", "mock", "mock-rpmautospec", "dnf5-plugins", "rpm-build"]],
  ["git", ["git"]],
  ["python", ["python3", "python3-pip"]],
  ["go", ["golang"]],
  ["node", ["nodejs", "npm"]],
];

const UNIQUE_PROBE_RPMS = Array.from(new Set(TOOL_RPM_PROBES.flatMap(([, pkgs]) => pkgs)));

// Single rpm -q query instead of 7 sequential SQLite opens (~6x faster in unkernel).
const CHECK_INSTALLED_SH = `
{ [ -x /usr/local/bin/azldev ] || command -v azldev >/dev/null 2>&1; } && echo BIN:azldev
rpm -q --qf 'PKG:%{NAME}\\n' ${UNIQUE_PROBE_RPMS.join(" ")} 2>/dev/null || true
`;

export async function checkInstalledTools(vm: KernelHandle): Promise<Set<ToolId>> {
  const installed = new Set<ToolId>();
  try {
    const r = await vm.exec("/bin/sh", ["-c", CHECK_INSTALLED_SH], { timeout: 10_000 });
    const presentPkgs = new Set<string>();
    for (const raw of r.stdout.split("\n")) {
      const line = raw.trim();
      if (line === "BIN:azldev") {
        installed.add("azldev");
      } else if (line.startsWith("PKG:")) {
        presentPkgs.add(line.slice(4));
      }
    }
    for (const [id, reqPkgs] of TOOL_RPM_PROBES) {
      if (reqPkgs.every((p) => presentPkgs.has(p))) {
        installed.add(id);
      }
    }
  } catch {
    // Ignore transient probe errors.
  }
  return installed;
}

// Atomically installs a binary read from stdin into $1 and verifies byte count $2.
const INSTALL_BINARY_SH = `set -e
dest="$1"
want="$2"
dir=$(dirname "$dest")
mkdir -p "$dir"
tmp=$(mktemp "$dest.XXXXXX")
trap 'rm -f "$tmp"' EXIT
cat > "$tmp"
got=$(stat -c %s "$tmp")
if [ "$got" != "$want" ]; then
  echo "Expected $want bytes, wrote $got" >&2
  exit 1
fi
chmod 0755 "$tmp"
mv -f "$tmp" "$dest"
trap - EXIT
`;

async function drainStream(
  stream: ReadableStream<Uint8Array>,
  onText: (chunk: string) => void,
): Promise<void> {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const text = dec.decode(value, { stream: true });
      if (text) onText(text);
    }
    const rest = dec.decode();
    if (rest) onText(rest);
  } catch {
    // Ignore stream cancellation on abort.
  } finally {
    reader.releaseLock();
  }
}

export async function installBinaryTool(
  vm: KernelHandle,
  tool: ToolSpec,
  distroBaseUrl: string,
  opts: {
    prefetched?: Promise<PreparedBinaryTool>;
    onLog: (text: string) => void;
    signal?: AbortSignal;
  },
): Promise<{ version?: string }> {
  if (opts.signal?.aborted) throw new ToolInstallCancelledError();
  opts.onLog(`==> Downloading & verifying ${tool.name} from CDN…\n`);
  let prepared: PreparedBinaryTool;
  try {
    const fetchPromise = opts.prefetched ?? prefetchBinaryTool(distroBaseUrl, tool.id, opts.signal);
    if (opts.signal && opts.prefetched) {
      prepared = await new Promise<PreparedBinaryTool>((resolve, reject) => {
        const onAbort = () => reject(new ToolInstallCancelledError());
        if (opts.signal!.aborted) return onAbort();
        opts.signal!.addEventListener("abort", onAbort, { once: true });
        fetchPromise.then(
          (val) => {
            opts.signal!.removeEventListener("abort", onAbort);
            resolve(val);
          },
          (err) => {
            opts.signal!.removeEventListener("abort", onAbort);
            reject(err);
          },
        );
      });
    } else {
      prepared = await fetchPromise;
    }
  } catch (err) {
    if (err instanceof ToolInstallCancelledError || opts.signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
      throw new ToolInstallCancelledError();
    }
    throw err;
  }

  if (opts.signal?.aborted) throw new ToolInstallCancelledError();
  opts.onLog(
    `    Verified SHA-256 (${prepared.entry.sha256.slice(0, 12)}…), installing ${(prepared.bytes.byteLength / 1048576).toFixed(1)} MiB → ${prepared.entry.installPath}…\n`,
  );

  const proc = await vm.spawn(
    "/bin/sh",
    ["-c", INSTALL_BINARY_SH, "sh", prepared.entry.installPath, String(prepared.bytes.byteLength)],
    { pty: false, user: "root" },
  );

  let forceCloseTimer: ReturnType<typeof setTimeout> | null = null;
  const onAbort = () => {
    try { proc.kill("INT"); } catch {}
    forceCloseTimer = setTimeout(() => {
      try { proc.kill("KILL"); } catch {}
      void proc.close().catch(() => {});
    }, 1500);
  };
  opts.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const writePromise = (async () => {
      const writer = proc.stdin.getWriter();
      const CHUNK = 256 * 1024;
      try {
        for (let off = 0; off < prepared.bytes.byteLength; off += CHUNK) {
          if (opts.signal?.aborted) break;
          await writer.write(prepared.bytes.subarray(off, Math.min(prepared.bytes.byteLength, off + CHUNK)));
        }
        await writer.close();
      } catch (err) {
        if (!opts.signal?.aborted) throw err;
      }
    })();

    await Promise.all([
      writePromise,
      drainStream(proc.stdout, opts.onLog),
      drainStream(proc.stderr, opts.onLog),
    ]);

    const end = await proc.ended;
    if (end.type === "exit" && end.code === 0) {
      opts.onLog(`✓ Installed ${tool.name} ${prepared.entry.version} at ${prepared.entry.installPath}\n`);
      return { version: prepared.entry.version };
    }
    if (opts.signal?.aborted) throw new ToolInstallCancelledError();
    const reason = end.type === "exit" ? `exit ${end.code}` : end.type === "signal" ? `signal ${end.signal}` : end.type;
    throw new Error(`${tool.name} installation failed (${reason})`);
  } finally {
    if (forceCloseTimer) clearTimeout(forceCloseTimer);
    opts.signal?.removeEventListener("abort", onAbort);
  }
}

export async function installRpmTool(
  vm: KernelHandle,
  tool: ToolSpec,
  opts: {
    onLog: (text: string) => void;
    signal?: AbortSignal;
  },
): Promise<void> {
  if (!tool.packages?.length) return;
  if (opts.signal?.aborted) throw new ToolInstallCancelledError();

  opts.onLog(`==> sudo dnf5 install -y ${tool.packages.join(" ")}\n`);
  const proc = await vm.spawn(
    "/usr/bin/dnf5",
    ["install", "-y", "--setopt=install_weak_deps=False", ...tool.packages],
    { pty: false, user: "root" },
  );

  let forceCloseTimer: ReturnType<typeof setTimeout> | null = null;
  const onAbort = () => {
    try { proc.kill("INT"); } catch {}
    forceCloseTimer = setTimeout(() => {
      try { proc.kill("KILL"); } catch {}
      void proc.close().catch(() => {});
    }, 1500);
  };
  opts.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    await Promise.all([
      drainStream(proc.stdout, opts.onLog),
      drainStream(proc.stderr, opts.onLog),
    ]);
    const end = await proc.ended;
    if (end.type !== "exit" || end.code !== 0) {
      if (opts.signal?.aborted) throw new ToolInstallCancelledError();
      const reason = end.type === "exit" ? `exit ${end.code}` : end.type === "signal" ? `signal ${end.signal}` : end.type;
      throw new Error(`dnf5 install failed (${reason})`);
    }
  } finally {
    if (forceCloseTimer) clearTimeout(forceCloseTimer);
    opts.signal?.removeEventListener("abort", onAbort);
  }

  if (tool.postInstall) {
    opts.onLog(`==> Running post-install: ${tool.postInstallLabel ?? tool.postInstall}\n`);
    const post = await vm.exec("/bin/sh", ["-c", tool.postInstall], { timeout: 15_000, user: "root" });
    if (post.stdout) opts.onLog(post.stdout);
    if (post.stderr) opts.onLog(post.stderr);
    if (post.exitCode !== 0) {
      throw new Error(`Post-install step failed (exit ${post.exitCode})`);
    }
  }

  opts.onLog(`✓ ${tool.name} installed successfully\n`);
}
