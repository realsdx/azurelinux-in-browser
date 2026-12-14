import type { KernelHandle } from "unkernel/web";

export interface GuestFileEntry {
  name: string;
  path: string;
  kind: "dir" | "file" | "link" | "other";
  size: number;
  mtime: number;
}

export interface GuestResources {
  memTotalBytes: number;
  memAvailBytes: number;
  memCacheBytes: number;
  swapTotalBytes: number;
  swapUsedBytes: number;
  diskTotalBytes: number;
  diskUsedBytes: number;
  diskAvailBytes: number;
}

const NAME_MAX = 200;

/**
 * Safely sanitize a browser File name into a single Linux path component.
 */
export function sanitizeGuestName(name: string): string {
  let s = name.replace(/[/\u0000-\u001f\u007f]/g, "_").trim();
  if (s === "" || s === "." || s === "..") s = "file";
  const enc = new TextEncoder();
  if (enc.encode(s).length <= NAME_MAX) return s;
  const dot = s.lastIndexOf(".");
  const ext = dot > 0 && s.length - dot <= 16 ? s.slice(dot) : "";
  let stem = ext ? s.slice(0, dot) : s;
  while (enc.encode(stem + ext).length > NAME_MAX) {
    stem = [...stem].slice(0, -1).join("");
  }
  return stem + ext;
}

// Writes stdin ($2 bytes) as $1 into $3 (default ~/Downloads), atomically and without overwriting.
const UPLOAD_SH = `set -e
cd ~
if [ -z "$3" ]; then mkdir -p Downloads; fi
cd "\${3:-Downloads}"
t=$(mktemp ./.upload.XXXXXX)
trap 'rm -f "$t"' EXIT
trap 'exit 1' HUP INT TERM
cat > "$t"
size=$(stat -c %s "$t")
if [ "$size" != "$2" ]; then echo "got $size of $2 bytes" >&2; exit 1; fi
chmod 644 "$t"
case "$1" in
  ?*.*) s=\${1%.*} e=.\${1##*.} ;;
  *) s=$1 e= ;;
esac
f=$1 n=1
until ln "$t" "./$f" 2>/dev/null; do
  if [ ! -e "./$f" ] && [ ! -L "./$f" ]; then mv "$t" "./$f"; break; fi
  if [ "$n" -ge 999 ]; then echo "$f (2) to ($n) exist" >&2; exit 1; fi
  n=$((n + 1))
  f="$s ($n)$e"
done
pwd=$(pwd)
printf '%s' "\${pwd%/}/$f"`;

// Prints the active shell's cwd if it is idle at a prompt and writable.
const PROMPT_DIR_SH = `p=$1
if [ -z "$p" ]; then
  for d in /proc/[0-9]*; do
    read -r s 2>/dev/null <"$d/stat" || continue
    set -- \${s##*\\) }
    [ "$5" = 58624 ] && [ "$6" = "\${d#/proc/}" ] && p=$6 && break
  done
else
  read -r s 2>/dev/null <"/proc/$p/stat" || exit 0
  set -- \${s##*\\) }
  p=$6
fi
[ -n "$p" ] && [ "$p" -gt 0 ] 2>/dev/null || exit 0
read -r c 2>/dev/null <"/proc/$p/comm"
case "$c" in sh|ash|bash|dash|zsh|fish|busybox) ;; *) exit 0 ;; esac
d=$(readlink "/proc/$p/cwd" 2>/dev/null) || exit 0
[ -d "$d" ] && [ -w "$d" ] && printf '%s' "$d"
exit 0`;

// Lists directory $1 using NUL-delimited records: <type>\t<targetType>\t<size>\t<mtime>\t<name>\0
// First record is the canonical resolved directory path followed by \0.
// Uses a single GNU find invocation instead of per-entry stat forks (~80x faster in unkernel).
const LIST_DIR_SH = `set -e
dir="$1"
hidden="$2"
[ -n "$dir" ] || dir="$HOME"
cd -- "$dir"
pwd_real=$(pwd)
printf '%s\\0' "$pwd_real"
if [ "$hidden" = "1" ]; then
  find . -mindepth 1 -maxdepth 1 -printf '%y\\t%Y\\t%s\\t%T@\\t%f\\0'
else
  find . -mindepth 1 -maxdepth 1 ! -name '.*' -printf '%y\\t%Y\\t%s\\t%T@\\t%f\\0'
fi`;

const RESOURCES_SH = `awk '
  /^MemTotal:/ { mt = $2 * 1024 }
  /^MemFree:/ { mf = $2 * 1024 }
  /^MemAvailable:/ { ma = $2 * 1024 }
  /^SwapTotal:/ { st = $2 * 1024 }
  /^SwapFree:/ { sf = $2 * 1024 }
  END {
    cache = (ma > mf ? ma - mf : 0)
    printf "%d %d %d %d %d\\n", mt, ma, cache, st, (st > sf ? st - sf : 0)
  }
' /proc/meminfo
df -B1 /data 2>/dev/null | awk 'NR==2 { printf "%s %s %s\\n", $2, $3, $4 }'`;

export async function detectActiveDir(vm: KernelHandle, shellPid?: number): Promise<string | null> {
  try {
    const r = await vm.exec("/bin/sh", ["-c", PROMPT_DIR_SH, "sh", shellPid ? String(shellPid) : ""], {
      timeout: 4000,
    });
    const dir = r.stdout.trim();
    return dir || null;
  } catch {
    return null;
  }
}

export async function listDirectory(
  vm: KernelHandle,
  dir: string,
  showHidden = false,
): Promise<{ path: string; entries: GuestFileEntry[] }> {
  const r = await vm.exec("/bin/sh", ["-c", LIST_DIR_SH, "sh", dir, showHidden ? "1" : "0"], {
    timeout: 8000,
  });
  if (r.exitCode !== 0) {
    throw new Error(r.stderr.trim() || `Cannot open ${dir}`);
  }
  const parts = r.stdout.split("\0");
  const resolved = parts[0] || dir;
  const entries: GuestFileEntry[] = [];
  for (let i = 1; i < parts.length; i++) {
    const rec = parts[i];
    if (!rec) continue;
    const fields = rec.split("\t");
    if (fields.length < 5) continue;
    const entryType = fields[0];
    const targetType = fields[1];
    let kind: GuestFileEntry["kind"];
    if (entryType === "l") {
      kind = targetType === "d" ? "dir" : "link";
    } else if (entryType === "d") {
      kind = "dir";
    } else if (entryType === "f") {
      kind = "file";
    } else {
      kind = "other";
    }
    const size = Number(fields[2]) || 0;
    const mtime = Math.floor(Number(fields[3])) || 0;
    const name = fields.slice(4).join("\t");
    if (!name || name === "." || name === "..") continue;
    const fullPath = resolved === "/" ? `/${name}` : `${resolved}/${name}`;
    entries.push({ name, path: fullPath, kind, size, mtime });
  }
  entries.sort((a, b) => {
    if (a.kind === "dir" && b.kind !== "dir") return -1;
    if (a.kind !== "dir" && b.kind === "dir") return 1;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
  });
  return { path: resolved, entries };
}

export async function uploadFileToGuest(
  vm: KernelHandle,
  file: File,
  targetDir?: string,
  onBytes?: (sent: number, total: number) => void,
): Promise<string> {
  const name = sanitizeGuestName(file.name);
  const proc = await vm.spawn("/bin/sh", ["-c", UPLOAD_SH, "sh", name, String(file.size), targetDir ?? ""], {
    pty: false,
  });
  let sent = 0;
  const counter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      sent += chunk.length;
      controller.enqueue(chunk);
      onBytes?.(sent, file.size);
    },
  });
  const feedErr = file
    .stream()
    .pipeThrough(counter)
    .pipeTo(proc.stdin)
    .then(
      () => null,
      (err: unknown) => {
        proc.close().catch(() => {});
        return err instanceof Error ? err : new Error(String(err));
      },
    );
  const [stdout, stderr, fed] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    feedErr,
  ]);
  const end = await proc.ended.catch(() => null);
  if (end?.type === "exit" && end.code === 0 && stdout) {
    return stdout;
  }
  const detail =
    stderr.trim() ||
    (fed?.name === "NotFoundError" || fed?.name === "NotReadableError"
      ? "cannot read item (folders cannot be dropped directly)"
      : fed?.message) ||
    "upload failed";
  throw new Error(`${file.name}: ${detail}`);
}

const MAX_DOWNLOAD_BYTES = 256 * 1024 * 1024; // 256 MiB browser Blob safety cap

export async function downloadFileFromGuest(vm: KernelHandle, filePath: string): Promise<number> {
  const st = await vm.exec("/usr/bin/stat", ["-Lc", "%s", "--", filePath], { timeout: 5000 });
  if (st.exitCode !== 0) {
    throw new Error(st.stderr.trim() || `Cannot stat ${filePath}`);
  }
  const expectedBytes = Number(st.stdout.trim());
  if (Number.isFinite(expectedBytes) && expectedBytes > MAX_DOWNLOAD_BYTES) {
    throw new Error(`File is too large for browser download (${Math.round(expectedBytes / 1048576)} MiB > 256 MiB limit)`);
  }
  const proc = await vm.spawn("/bin/cat", ["--", filePath], { pty: false });
  const [blob, stderr] = await Promise.all([
    new Response(proc.stdout).blob(),
    new Response(proc.stderr).text(),
  ]);
  const end = await proc.ended.catch(() => null);
  if (!end || end.type !== "exit" || end.code !== 0) {
    throw new Error(stderr.trim() || `Failed to read ${filePath}`);
  }
  const filename = filePath.split("/").pop() || "download";
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  return blob.size;
}

export async function queryGuestResources(vm: KernelHandle): Promise<GuestResources | null> {
  try {
    const r = await vm.exec("/bin/sh", ["-c", RESOURCES_SH], { timeout: 5000 });
    if (r.exitCode !== 0) return null;
    const lines = r.stdout.trim().split("\n");
    const [mt, ma, mc, st, su] = (lines[0] ?? "").trim().split(/\s+/).map(Number);
    const [dt, du, da] = (lines[1] ?? "").trim().split(/\s+/).map(Number);
    return {
      memTotalBytes: Number.isFinite(mt) ? mt : 0,
      memAvailBytes: Number.isFinite(ma) ? ma : 0,
      memCacheBytes: Number.isFinite(mc) ? mc : 0,
      swapTotalBytes: Number.isFinite(st) ? st : 0,
      swapUsedBytes: Number.isFinite(su) ? su : 0,
      diskTotalBytes: Number.isFinite(dt) ? dt : 0,
      diskUsedBytes: Number.isFinite(du) ? du : 0,
      diskAvailBytes: Number.isFinite(da) ? da : 0,
    };
  } catch {
    return null;
  }
}
