#!/usr/bin/env node
/**
 * Build a bootable, boot-ordered Azure Linux 4.0 (aarch64) EROFS image for unkernel.
 *
 *   node scripts/build-image.mjs [--minimal] [--compress zstd|lz4hc|none] [--trace] [--no-cache]
 *
 * Steps:
 *   1. Ensure patched erofs-utils 1.9.4 (with zstd + --sort=tar --MZ --MZ-front) is built.
 *   2. Download and SHA-256 verify the pinned mcr.microsoft.com/azurelinux/core:4 arm64 OCI layer.
 *   3. Stage the rootfs with unkernel's PID 1 (kw-init), dnf5 config, hostname, and profile hooks.
 *   4. (Unless --minimal) Boot Stage 1 inside unkernel/node to install interactive base RPMs,
 *      refresh ldconfig, pre-populate /var/cache/libdnf5 binary libsolv caches, and merge the
 *      overlay upper layer back into staging (preserving exact Linux permissions + compacting rpmdb).
 *   5. Add default user (`user`, uid/gid 1000) with passwordless sudo.
 *   6. Trace boot-files & warm-files (if missing or --trace), order them at the front of the tar,
 *      build dist/azurelinux.erofs with zstd + --MZ-front, write the KWDISTRO header (prefetch +
 *      background), verify with fsck.erofs, and emit dist/distros.json.
 */
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { createKernel, directBackend, FileDisk, NetStack } from "unkernel/node";

const ROOT = path.resolve(import.meta.dirname, "..");
const CACHE = path.join(ROOT, ".cache");
const DIST = path.join(ROOT, "dist");
const GUEST_DIR = path.join(ROOT, "guest");
const GUEST_ROOTFS = path.join(GUEST_DIR, "rootfs");
const BOOT_FILES_PATH = path.join(GUEST_DIR, "boot-files");
const WARM_FILES_PATH = path.join(GUEST_DIR, "warm-files");
const PINS = JSON.parse(readFileSync(path.join(GUEST_DIR, "pins.json"), "utf8"));

const args = new Set(process.argv.slice(2));
const minimal = args.has("--minimal");
const noBakeCache = args.has("--no-cache");
const forceTrace = args.has("--trace");
const compressIdx = process.argv.indexOf("--compress");
const compress = compressIdx >= 0 ? process.argv[compressIdx + 1] : "zstd";
if (!["zstd", "lz4hc", "none"].includes(compress)) {
  throw new Error(`Unsupported --compress mode '${compress}' (use zstd, lz4hc, or none)`);
}

const EXTRA_BOOT_FILES = [
  "etc/resolv.conf",
  "usr/share/terminfo/l/linux",
  "usr/share/terminfo/x/xterm-256color",
];

const BOOT_TRACE_SCRIPT = "ls -l / >/dev/null; cat /etc/os-release >/dev/null; id >/dev/null";
const WARM_TRACE_SCRIPT = [
  "dnf5 info bash --cacheonly >/dev/null",
  "dnf5 list --installed --cacheonly >/dev/null",
  "rpm -qa >/dev/null",
  "openssl version >/dev/null",
  "openssl list -providers >/dev/null",
  "curl --version >/dev/null",
].join("; ");

function run(cmd, cmdArgs, opts = {}) {
  const r = spawnSync(cmd, cmdArgs, { stdio: "inherit", ...opts });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${cmd} ${cmdArgs.join(" ")} failed with exit ${r.status}`);
}

function capture(cmd, cmdArgs, opts = {}) {
  return execFileSync(cmd, cmdArgs, { encoding: "utf8", ...opts }).trim();
}

function sha256File(filePath) {
  const h = createHash("sha256");
  h.update(readFileSync(filePath));
  return h.digest("hex");
}

function ensureErofsTools() {
  const binDir = capture("bash", [path.join(ROOT, "scripts", "build-erofs-utils.sh")]);
  return {
    mkfs: path.join(binDir, "mkfs.erofs"),
    fsck: path.join(binDir, "fsck.erofs"),
    dump: path.join(binDir, "dump.erofs"),
  };
}

async function fetchLayer() {
  mkdirSync(CACHE, { recursive: true });
  const expected = PINS.oci.layerDigest.replace(/^sha256:/, "");
  const dest = path.join(CACHE, `azurelinux-core-${PINS.version}-${PINS.arch}.tar.gz`);

  if (existsSync(dest)) {
    const got = sha256File(dest);
    if (got === expected) {
      console.log(`[1/6] Using cached OCI layer (${(statSync(dest).size / 1048576).toFixed(1)} MiB)`);
      return dest;
    }
    console.log(`[1/6] Cached layer checksum mismatch, re-downloading...`);
    unlinkSync(dest);
  }

  const url = `${PINS.oci.registry}/v2/${PINS.oci.repository}/blobs/${PINS.oci.layerDigest}`;
  console.log(`[1/6] Downloading ${PINS.oci.repository}:${PINS.oci.tag} (${PINS.arch}) from MCR...`);
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`Failed to fetch ${url}: HTTP ${res.status}`);

  const tmp = `${dest}.tmp`;
  await pipeline(res.body, createWriteStream(tmp));
  const got = sha256File(tmp);
  if (got !== expected) {
    unlinkSync(tmp);
    throw new Error(`SHA-256 mismatch for OCI layer: expected ${expected}, got ${got}`);
  }
  renameSync(tmp, dest);
  console.log(`[1/6] Verified OCI layer (${(statSync(dest).size / 1048576).toFixed(1)} MiB)`);
  return dest;
}

function copyTree(srcDir, destDir) {
  for (const entry of readdirSync(srcDir)) {
    const src = path.join(srcDir, entry);
    const dst = path.join(destDir, entry);
    const st = lstatSync(src);
    if (st.isDirectory()) {
      mkdirSync(dst, { recursive: true });
      copyTree(src, dst);
    } else if (st.isSymbolicLink()) {
      mkdirSync(path.dirname(dst), { recursive: true });
      rmSync(dst, { force: true });
      symlinkSync(readlinkSync(src), dst);
    } else {
      mkdirSync(path.dirname(dst), { recursive: true });
      copyFileSync(src, dst);
      chmodSync(dst, st.mode & 0o777);
    }
  }
}

function makeUuid(seed) {
  const h = createHash("sha256").update(seed).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function writeKwDistroHeader(imgPath, distroName, imageId, prefetch, background = 0) {
  const size = BigInt(statSync(imgPath).size);
  const hasBg = background > prefetch;
  const hdr = Buffer.alloc(hasBg ? 136 : 128);
  hdr.write("KWDISTRO", 0, "ascii");
  hdr.writeUInt32LE(1, 8);
  hdr.writeUInt32LE(hdr.length, 12);
  hdr.writeBigUInt64LE(size, 16);
  hdr.writeBigUInt64LE(BigInt(prefetch), 24);
  hdr.write(distroName, 32, 31, "utf8");
  hdr.write(imageId, 64, 63, "utf8");
  if (hasBg) hdr.writeBigUInt64LE(BigInt(background), 128);

  const fd = openSync(imgPath, "r+");
  try {
    const head = Buffer.alloc(1024);
    readSync(fd, head, 0, 1024, 0);
    if (head.some((b) => b !== 0)) {
      throw new Error(`${imgPath}: first 1024 bytes are not zeroed; cannot write KWDISTRO header`);
    }
    writeSync(fd, hdr, 0, hdr.length, 0);
  } finally {
    closeSync(fd);
  }
}

function stageBase(layerPath, stageDir) {
  console.log(`[2/6] Staging Azure Linux ${PINS.version} rootfs...`);
  if (existsSync(stageDir)) {
    spawnSync("chmod", ["-R", "u+rwX", stageDir], { stdio: "ignore" });
    rmSync(stageDir, { recursive: true, force: true });
  }
  mkdirSync(stageDir, { recursive: true });
  run("tar", ["-xzf", layerPath, "-C", stageDir, "--no-same-owner", "--no-same-permissions"]);
  run("chmod", ["-R", "u+rwX", stageDir]);

  copyTree(GUEST_ROOTFS, stageDir);

  const initLink = path.join(stageDir, "usr", "sbin", "init");
  rmSync(initLink, { force: true });
  symlinkSync("/usr/local/sbin/kw-init", initLink);

  mkdirSync(path.join(stageDir, "usr", "lib"), { recursive: true });
  writeFileSync(path.join(stageDir, "usr", "lib", "kw-distro"), `${PINS.distro}\n`);

  const bashrc = path.join(stageDir, "etc", "bashrc");
  const bashrcText = readFileSync(bashrc, "utf8");
  if (!bashrcText.includes("/usr/lib/kw/shrc")) {
    writeFileSync(
      bashrc,
      `${bashrcText}\n# unkernel: load kw profile hooks in interactive non-login shells\n[ -r /usr/lib/kw/shrc ] && . /usr/lib/kw/shrc\n`,
    );
  }

  // Only invoke hostnamectl from /etc/profile when systemd is actually PID 1;
  // otherwise it fails after loading ~4 MiB of systemd/crypto libraries on every login.
  const profile = path.join(stageDir, "etc", "profile");
  const profileText = readFileSync(profile, "utf8");
  const hostnamectlLine = "HOSTNAME=$(/usr/bin/hostnamectl --transient 2>/dev/null) || \\";
  if (profileText.includes(hostnamectlLine) && !profileText.includes("[ -d /run/systemd/system ] &&")) {
    writeFileSync(
      profile,
      profileText.replace(hostnamectlLine, `[ -d /run/systemd/system ] && ${hostnamectlLine}`),
    );
  }
}

function applyDeltaTar(tarPath, goneFile, stageDir) {
  const stageRoot = path.resolve(stageDir);
  const gone = readFileSync(goneFile, "utf8")
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const rawRel of gone) {
    let rel = rawRel;
    while (rel.startsWith("./")) rel = rel.slice(2);
    rel = rel.replace(/^\/+/, "");
    if (!rel || rel === ".") continue;
    const dst = path.resolve(stageRoot, rel);
    if (dst !== stageRoot && dst.startsWith(`${stageRoot}${path.sep}`)) {
      rmSync(dst, { recursive: true, force: true });
    }
  }
  run("python3", [
    "-c",
    `
import os, shutil, sys, tarfile
tar_path, stage = sys.argv[1], os.path.realpath(sys.argv[2])

def safe_rel(name):
    rel = name
    while rel.startswith("./"):
        rel = rel[2:]
    rel = rel.lstrip("/")
    if not rel or rel == ".":
        return ""
    parts = [p for p in rel.split("/") if p and p != "."]
    if any(p == ".." for p in parts):
        raise ValueError(f"unsafe tar path: {name}")
    return "/".join(parts)

def safe_dst(rel):
    dst = os.path.normpath(os.path.join(stage, rel))
    if os.path.commonpath([stage, dst]) != stage:
        raise ValueError(f"tar path escapes stage: {rel}")
    return dst

with tarfile.open(tar_path) as t:
    for m in t.getmembers():
        rel = safe_rel(m.name)
        if not rel:
            continue
        dst = safe_dst(rel)
        parent = os.path.dirname(dst)
        os.makedirs(parent, exist_ok=True)
        if os.path.commonpath([stage, os.path.realpath(parent)]) != stage:
            raise ValueError(f"parent symlink escapes stage: {rel}")
        if m.isdir():
            if os.path.islink(dst) or (os.path.exists(dst) and not os.path.isdir(dst)):
                os.unlink(dst)
            os.makedirs(dst, exist_ok=True)
        elif m.issym():
            if os.path.islink(dst) or os.path.isfile(dst):
                os.unlink(dst)
            elif os.path.isdir(dst):
                shutil.rmtree(dst)
            os.symlink(m.linkname, dst)
        elif m.islnk():
            target = safe_dst(safe_rel(m.linkname))
            if os.path.lexists(dst):
                os.unlink(dst)
            os.link(target, dst)
        elif m.isreg():
            if os.path.islink(dst) or os.path.isfile(dst):
                os.unlink(dst)
            with t.extractfile(m) as src, open(dst, "wb") as out:
                shutil.copyfileobj(src, out)
            os.chmod(dst, (m.mode & 0o777) | 0o600)
            os.utime(dst, (m.mtime, m.mtime))
`,
    tarPath,
    stageDir,
  ]);

  // Always keep /usr/sbin/init -> /usr/local/sbin/kw-init (systemd RPM overwrites it).
  const sbinInit = path.join(stageDir, "usr", "sbin", "init");
  rmSync(sbinInit, { force: true });
  symlinkSync("/usr/local/sbin/kw-init", sbinInit);

  // Wire unkernel's opt-in systemd units and mask serial-getty@hvc0 (avoids 90s udev wait).
  const sysDir = path.join(stageDir, "etc", "systemd", "system");
  const wantsDir = path.join(sysDir, "multi-user.target.wants");
  mkdirSync(wantsDir, { recursive: true });
  const maskGetty = path.join(sysDir, "serial-getty@hvc0.service");
  rmSync(maskGetty, { force: true });
  symlinkSync("/dev/null", maskGetty);
  for (const unit of ["kw-console.service", "kw-runtime.service"]) {
    const link = path.join(wantsDir, unit);
    rmSync(link, { force: true });
    symlinkSync(`/etc/systemd/system/${unit}`, link);
  }

  run("chmod", ["-R", "u+rwX", stageDir]);

  // Compact SQLite RPM database (removes free pages left by RPM upgrades, zero behavioral change).
  const rpmdb = path.join(stageDir, "usr", "lib", "sysimage", "rpm", "rpmdb.sqlite");
  if (existsSync(rpmdb)) {
    run("python3", [
      "-c",
      `import sqlite3, sys; con = sqlite3.connect(sys.argv[1]); con.execute("VACUUM"); con.close()`,
      rpmdb,
    ]);
  }
}

function erofsBaseFlags(uuid) {
  return [
    "--quiet",
    "--tar=f",
    "-b",
    "4096",
    "-L",
    "kwroot",
    "-U",
    uuid,
    "-T",
    "1767225600",
    "--mkfs-time",
    "--preserve-mtime",
  ];
}

function buildSimpleErofs(tools, tarPath, outPath, uuid, extraFlags = []) {
  rmSync(outPath, { force: true });
  run(tools.mkfs, [...erofsBaseFlags(uuid), ...extraFlags, outPath, tarPath]);
  run(tools.fsck, [outPath], { stdio: "pipe" });
}

async function bakePackagesInVm(tools, layerPath, stageDir) {
  const stage1Tar = path.join(CACHE, "stage1.tar");
  const stage1Img = path.join(CACHE, "stage1.erofs");
  const pkgsTar = path.join(CACHE, "kw-pkgs.tar");
  const goneFile = path.join(CACHE, "kw-gone");

  const id = capture("python3", [
    path.join(ROOT, "scripts", "mktree.py"),
    stageDir,
    layerPath,
    stage1Tar,
    "--id",
    `${PINS.distro}-${PINS.version}-stage1`,
    "--mode",
    "etc/sudoers.d/kw-user=0440",
  ]);
  buildSimpleErofs(tools, stage1Tar, stage1Img, makeUuid(id));

  const pkgs = PINS.bakePackages.join(" ");
  console.log(`[3/6] Booting Azure Linux 4.0 inside unkernel to install packages (${pkgs}) & bake libsolv cache...`);

  let consoleTail = "";
  const dec = new TextDecoder();
  const vm = await createKernel({
    distro: stage1Img,
    memoryMiB: 1024,
    net: new NetStack({ backend: directBackend(), hostLoopback: false, log: () => {} }),
    log: () => {},
    onOutput: (b) => {
      consoleTail = (consoleTail + dec.decode(b, { stream: true })).slice(-4000);
    },
  });

  try {
    const script = [
      "set -euo pipefail",
      "u=/run/kw-lower/kw/tmp/upper",
      '[ -d "$u" ]',
      "touch /tmp/kw-stamp",
      "echo '==> Running dnf5 install...'",
      `dnf5 install -y --setopt=install_weak_deps=False --setopt=optional_metadata_types= --setopt=keepcache=False ${pkgs}`,
      "echo '==> Refreshing /etc/ld.so.cache & syncing /usr/sbin base symlinks...'",
      "ldconfig",
      // Fill in /usr/sbin -> ../bin symlinks for pre-installed core:4 binaries using
      // Azure Linux filesystem RPM's own unmerged-sbin-symlinks list.
      `rpm -q --filetriggers filesystem | sed -n 's/^[[:space:]]*\\["\\([^"]*\\)"\\] = true,.*/\\1/p' | while read -r n; do if [ -e "/usr/bin/$n" ] && [ ! -e "/usr/sbin/$n" ] && [ ! -L "/usr/sbin/$n" ]; then ln -s "../bin/$n" "/usr/sbin/$n"; fi; done`,
      "dnf5 info bash --cacheonly >/dev/null",
      "rpm -q sudo iproute procps-ng",
      "echo '==> Capturing overlay upper layer diff...'",
      'cd "$u"',
      "find . -mindepth 1 -cnewer /tmp/kw-stamp -type c | sort > /tmp/kw-gone",
      "find . -mindepth 1 -cnewer /tmp/kw-stamp ! -type c" +
        " ! -path './var/log' ! -path './var/log/*'" +
        " ! -path './var/cache/ldconfig' ! -path './var/cache/ldconfig/*'" +
        " ! -path './var/cache/libdnf5/*/packages' ! -path './var/cache/libdnf5/*/packages/*'" +
        " ! -path './var/cache/libdnf5/temporary_files.toml'" +
        " ! -path './tmp' ! -path './tmp/*' ! -path './run' ! -path './run/*'" +
        " | sort > /tmp/kw-list",
      'echo "Captured $(wc -l < /tmp/kw-list) paths from upper layer"',
      "tar -cf /tmp/kw-pkgs.tar --no-recursion --numeric-owner -T /tmp/kw-list",
    ].join("\n");

    const r = await vm.exec("bash", ["-c", script], { timeout: 900_000, user: "root" });
    if (r.stdout) process.stdout.write(r.stdout);
    if (r.stderr) process.stderr.write(r.stderr);
    if (r.exitCode !== 0) throw new Error(`Stage 1 VM build failed (exit ${r.exitCode ?? r.signal})`);

    for (const [guestFile, hostFile] of [
      ["/tmp/kw-pkgs.tar", pkgsTar],
      ["/tmp/kw-gone", goneFile],
    ]) {
      const check = await vm.exec("sh", ["-c", `stat -c %s ${guestFile} && sha256sum < ${guestFile}`], {
        timeout: 60_000,
        user: "root",
      });
      const [wantSize, wantHash] = check.stdout.trim().split(/\s+/);
      const data = await vm.exec("cat", [guestFile], {
        timeout: 120_000,
        encoding: "buffer",
        maxBuffer: 512 * 1024 * 1024,
        user: "root",
      });
      if (data.exitCode !== 0) throw new Error(`Failed reading ${guestFile}`);
      const gotHash = createHash("sha256").update(data.stdout).digest("hex");
      if (data.stdout.length !== Number(wantSize) || gotHash !== wantHash) {
        throw new Error(`Checksum mismatch transferring ${guestFile}`);
      }
      writeFileSync(hostFile, data.stdout);
    }
  } catch (err) {
    console.error("--- Guest console tail ---\n" + consoleTail);
    throw err;
  } finally {
    await vm.stop();
  }

  applyDeltaTar(pkgsTar, goneFile, stageDir);
  rmSync(stage1Tar, { force: true });
  rmSync(stage1Img, { force: true });
  return pkgsTar;
}

function addDefaultUser(stageDir) {
  console.log(`[4/6] Configuring default user 'user' (uid/gid 1000) + sudo...`);
  const passwdPath = path.join(stageDir, "etc", "passwd");
  const groupPath = path.join(stageDir, "etc", "group");
  const shadowPath = path.join(stageDir, "etc", "shadow");
  const gshadowPath = path.join(stageDir, "etc", "gshadow");

  let passwd = readFileSync(passwdPath, "utf8");
  if (!/^user:/m.test(passwd)) {
    passwd += "user:x:1000:1000:Azure Linux User:/home/user:/bin/bash\n";
    writeFileSync(passwdPath, passwd);
  }

  let group = readFileSync(groupPath, "utf8");
  if (!/^user:/m.test(group)) group += "user:x:1000:\n";
  const addGroups = ["wheel", "audio", "video", "input", "users"];
  group = group
    .split("\n")
    .map((line) => {
      const parts = line.split(":");
      if (parts.length === 4 && addGroups.includes(parts[0])) {
        const members = parts[3] ? parts[3].split(",").filter(Boolean) : [];
        if (!members.includes("user")) members.push("user");
        parts[3] = members.join(",");
        return parts.join(":");
      }
      return line;
    })
    .join("\n");
  writeFileSync(groupPath, group);

  if (existsSync(shadowPath)) {
    let shadow = readFileSync(shadowPath, "utf8");
    if (!/^user:/m.test(shadow)) {
      const rootLine = shadow.split("\n").find((l) => l.startsWith("root:"));
      const lastchg = rootLine ? rootLine.split(":")[2] : "20000";
      shadow += `user:*:${lastchg}:0:99999:7:::\n`;
      writeFileSync(shadowPath, shadow);
    }
  }
  if (existsSync(gshadowPath)) {
    let gshadow = readFileSync(gshadowPath, "utf8");
    if (!/^user:/m.test(gshadow)) {
      gshadow += "user:!::\n";
      writeFileSync(gshadowPath, gshadow);
    }
  }

  // Standard subordinate UID/GID ranges for rootless containers (podman/buildah).
  for (const sub of ["subuid", "subgid"]) {
    const p = path.join(stageDir, "etc", sub);
    const existing = existsSync(p) ? readFileSync(p, "utf8") : "";
    if (!/^user:/m.test(existing)) {
      writeFileSync(p, `${existing}user:100000:65536\n`);
    }
  }

  const home = path.join(stageDir, "home", "user");
  mkdirSync(home, { recursive: true });
  const skel = path.join(stageDir, "etc", "skel");
  if (existsSync(skel)) copyTree(skel, home);
  writeFileSync(
    path.join(home, "README"),
    [
      "Azure Linux 4.0 (aarch64) on unkernel",
      "=====================================",
      "",
      "You are running real Azure Linux 4.0 ARM64 packages (glibc 2.42, dnf5,",
      "rpm 6, OpenSSL 3.5 + SymCrypt) on unkernel's Linux-in-WebAssembly kernel.",
      "",
      "Useful commands:",
      "  cat /etc/os-release          Show Azure Linux 4.0 release info",
      "  openssl list -providers      Verify SymCrypt OpenSSL provider",
      "  dnf search <pkg>             Search Azure Linux 4.0 repositories",
      "  dnf install -y <pkg>         Install RPM packages (auto-uses sudo)",
      "  rpm -qa | sort               List installed RPMs",
      "  poweroff                     Cleanly shut down the VM",
      "",
    ].join("\n"),
  );
  chmodSync(home, 0o700);
}

/** Boot an EROFS image under unkernel and return every (offset, length) disk read. */
async function traceBootReads(imgPath, script, { withNet = true } = {}) {
  const file = new FileDisk(imgPath, { readOnly: true });
  const reads = [];
  const tracedDisk = {
    size: file.size,
    readOnly: true,
    read(off, views) {
      const len = views.reduce((n, v) => n + v.length, 0);
      reads.push([off, len]);
      return file.read(off, views);
    },
    write() {
      throw new Error("read-only");
    },
    close() {
      file.close();
    },
  };

  let tail = "";
  let onPrompt = () => {};
  const promptReady = new Promise((r) => {
    onPrompt = r;
  });
  const dec = new TextDecoder();

  const vm = await createKernel({
    distro: tracedDisk,
    memoryMiB: 1024,
    consoleSize: { cols: 120, rows: 30 },
    net: withNet ? new NetStack({ backend: directBackend(), hostLoopback: false, log: () => {} }) : undefined,
    log: () => {},
    onOutput: (b) => {
      tail = (tail + dec.decode(b, { stream: true })).slice(-2048);
      const clean = tail.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?!]*[A-Za-z]/g, "");
      if (/[#$⇒] $/.test(clean)) onPrompt();
    },
  });

  try {
    await Promise.race([
      promptReady,
      new Promise((_, rej) => setTimeout(() => rej(new Error("traceBootReads: timed out waiting for prompt")), 60_000)),
    ]);
    if (script) {
      const r = await vm.exec("bash", ["-c", script], { timeout: 120_000, user: "root" });
      if (r.exitCode !== 0) {
        throw new Error(`trace script failed (exit ${r.exitCode}): ${r.stderr}`);
      }
    }
  } finally {
    await vm.stop();
    file.close();
  }
  return reads;
}

async function recordBootAndWarmLists(tools, tarPath, uuid) {
  console.log(`[5/6] Tracing boot-files & warm-files for optimal HTTP Range layout...`);
  const uncompImg = path.join(CACHE, "trace-uncomp.erofs");
  const traceFile = path.join(CACHE, "trace.log");
  buildSimpleErofs(tools, tarPath, uncompImg, uuid, ["-Enoinline_data"]);

  // 1. Boot set: everything read up to shell prompt + basic commands
  const bootReads = await traceBootReads(uncompImg, BOOT_TRACE_SCRIPT);
  writeFileSync(traceFile, bootReads.map(([o, l]) => `${o} ${l}`).join("\n") + "\n");
  const bootRaw = capture("python3", [path.join(ROOT, "scripts", "erofs-trace.py"), uncompImg, traceFile])
    .split("\n")
    .filter(Boolean);
  const bootSet = new Set(bootRaw);
  for (const extra of EXTRA_BOOT_FILES) bootSet.add(extra);
  const bootList = [...bootSet];
  writeFileSync(
    BOOT_FILES_PATH,
    `# Files read during Azure Linux 4.0 boot to shell prompt (auto-generated by build-image.mjs --trace)\n` +
      bootList.join("\n") +
      "\n",
  );

  // 2. Warm set: everything read by dnf5 / rpm / openssl+SymCrypt / curl beyond boot set
  const warmReads = await traceBootReads(uncompImg, `${BOOT_TRACE_SCRIPT}; ${WARM_TRACE_SCRIPT}`);
  writeFileSync(traceFile, warmReads.map(([o, l]) => `${o} ${l}`).join("\n") + "\n");
  const warmRaw = capture("python3", [path.join(ROOT, "scripts", "erofs-trace.py"), uncompImg, traceFile])
    .split("\n")
    .filter(Boolean);

  // Keep small files first, then larger (>1 MiB); exclude primary.xml.gz (31 MiB) from background prefetch.
  const sizesJson = capture("python3", [
    "-c",
    `import json, sys, tarfile; print(json.dumps({(m.name[2:] if m.name.startswith("./") else m.name.lstrip("/")): m.size for m in tarfile.open(sys.argv[1]) if m.isreg()}))`,
    tarPath,
  ]);
  const sizes = JSON.parse(sizesJson);
  const warmList = warmRaw
    .filter((p) => !bootSet.has(p) && !p.endsWith("-primary.xml.gz"))
    .sort((a, b) => Number((sizes[a] ?? 0) > 1 << 20) - Number((sizes[b] ?? 0) > 1 << 20));
  writeFileSync(
    WARM_FILES_PATH,
    `# Files read by first dnf5/rpm/openssl/curl commands (auto-generated by build-image.mjs --trace)\n` +
      warmList.join("\n") +
      "\n",
  );

  rmSync(uncompImg, { force: true });
  rmSync(traceFile, { force: true });
  console.log(`      Recorded ${bootList.length} boot-files and ${warmList.length} warm-files`);
  return { bootList, warmList };
}

function readListFile(filePath) {
  if (!existsSync(filePath)) return [];
  return readFileSync(filePath, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
}

/** Find the highest data byte offset of the last file in `paths` that has data past the metadata zone. */
function findSetEnd(tools, imgPath, paths, mzBlocks) {
  const mzEnd = (mzBlocks + 1) * 4096;
  let maxEnd = 0;
  for (let i = paths.length - 1; i >= 0; i--) {
    const r = spawnSync(tools.dump, [`--path=/${paths[i]}`, "-e", imgPath], { encoding: "utf8" });
    if (r.status !== 0) continue;
    for (const line of r.stdout.split("\n")) {
      // Example extent line: "   0:      0..  4096 |   4096 :   524288..  528384 |   4096 (compressed)"
      const m = /^\s*\d+:.*:\s*\d+\.\.\s*(\d+)/.exec(line);
      if (!m) continue;
      const end = Number(m[1]);
      if (end > mzEnd && end > maxEnd) maxEnd = end;
    }
    if (maxEnd > 0) break;
  }
  return maxEnd;
}

function buildOrderedErofs(tools, tarPath, outPath, uuid, bootList, warmList) {
  const combinedFile = path.join(CACHE, "ordered-first.list");
  const orderedTar = path.join(CACHE, "ordered.tar");
  writeFileSync(combinedFile, [...bootList, ...warmList].join("\n") + "\n");

  const movedCount = Number(
    capture("python3", [path.join(ROOT, "scripts", "mktree.py"), "--first", combinedFile, tarPath, orderedTar]),
  );

  const compFlags =
    compress === "zstd"
      ? ["-zzstd,level=15", "-C131072", "-Efragments"]
      : compress === "lz4hc"
        ? ["-zlz4hc,level=9", "-C65536", "-Efragments"]
        : [];

  const baseFlags = [
    ...erofsBaseFlags(uuid),
    ...compFlags,
    "--sort=tar",
    `--nofrag-first=${movedCount}`,
    "--MZ",
  ];

  // Probe exact metadata zone block count using --MZ-front=1
  rmSync(outPath, { force: true });
  const probe = spawnSync(tools.mkfs, [...baseFlags, "--MZ-front=1", outPath, orderedTar], { encoding: "utf8" });
  let mzBlocks = 1;
  if (probe.status !== 0) {
    const m = /the metazone needs (\d+) blocks/.exec(probe.stderr + probe.stdout);
    if (!m) throw new Error(`mkfs.erofs --MZ-front probe failed:\n${probe.stderr}\n${probe.stdout}`);
    mzBlocks = Number(m[1]);
    rmSync(outPath, { force: true });
    run(tools.mkfs, [...baseFlags, `--MZ-front=${mzBlocks}`, outPath, orderedTar]);
  }
  run(tools.fsck, [outPath], { stdio: "pipe" });

  rmSync(combinedFile, { force: true });
  rmSync(orderedTar, { force: true });
  return mzBlocks;
}

async function main() {
  const t0 = Date.now();
  mkdirSync(DIST, { recursive: true });
  const tools = ensureErofsTools();

  const layerPath = await fetchLayer();
  const stageDir = path.join(CACHE, "stage");
  stageBase(layerPath, stageDir);

  let pkgsTar = null;
  if (!minimal) {
    const cachedPkgs = path.join(CACHE, "kw-pkgs.tar");
    const cachedGone = path.join(CACHE, "kw-gone");
    if (!noBakeCache && existsSync(cachedPkgs) && existsSync(cachedGone)) {
      console.log(`[3/6] Reusing cached Stage 1 package delta (${(statSync(cachedPkgs).size / 1048576).toFixed(1)} MiB; pass --no-cache to rebuild)`);
      applyDeltaTar(cachedPkgs, cachedGone, stageDir);
      pkgsTar = cachedPkgs;
    } else {
      pkgsTar = await bakePackagesInVm(tools, layerPath, stageDir);
    }
  } else {
    console.log(`[3/6] Skipping Stage 1 package bake (--minimal)`);
  }

  addDefaultUser(stageDir);

  const finalTar = path.join(CACHE, `${PINS.distro}.tar`);
  const finalImg = path.join(DIST, `${PINS.distro}.erofs`);

  const mktreeArgs = [
    path.join(ROOT, "scripts", "mktree.py"),
    stageDir,
    layerPath,
    finalTar,
    "--id",
    `${PINS.distro}-${PINS.version}`,
    "--owner",
    "home/user=1000:1000",
    "--mode",
    "etc/sudoers.d/kw-user=0440",
    "--mode",
    "home/user=0700",
    "--mode",
    "usr/lib/systemd/system-shutdown/kw-shutdown=0755",
    "--keep-mtime",
    "var/cache/libdnf5",
  ];
  if (pkgsTar) mktreeArgs.push("--meta", pkgsTar);

  const imageId = capture("python3", mktreeArgs);
  const uuid = makeUuid(imageId);

  let bootList = readListFile(BOOT_FILES_PATH);
  let warmList = readListFile(WARM_FILES_PATH);
  if (forceTrace || !bootList.length) {
    ({ bootList, warmList } = await recordBootAndWarmLists(tools, finalTar, uuid));
  } else {
    console.log(`[5/6] Using recorded layout (${bootList.length} boot-files, ${warmList.length} warm-files; pass --trace to refresh)`);
  }

  console.log(`[6/6] Building boot-ordered EROFS image (compress=${compress})...`);
  const mzBlocks = buildOrderedErofs(tools, finalTar, finalImg, uuid, bootList, warmList);

  const imgSize = statSync(finalImg).size;
  const bootEnd = findSetEnd(tools, finalImg, bootList, mzBlocks);
  const warmEnd = warmList.length ? findSetEnd(tools, finalImg, warmList, mzBlocks) : 0;

  // Verify boot reads against the final compressed image and compute exact prefetch & background hints
  const verifyReads = await traceBootReads(finalImg, BOOT_TRACE_SCRIPT, { withNet: false });
  let bootHighWater = bootEnd;
  for (const [off, len] of verifyReads) {
    if (off < bootEnd + 512 * 1024 && off + len > bootHighWater) {
      bootHighWater = off + len;
    }
  }
  const roundUpMiB = (n) => Math.ceil(n / 1048576) * 1048576;
  const prefetch = Math.min(imgSize, roundUpMiB(bootHighWater + 262144));
  let background = warmEnd > prefetch ? Math.min(imgSize, roundUpMiB(warmEnd)) : 0;
  if (background <= prefetch) background = 0;

  let insideReads = 0,
    outsideReads = 0,
    outsideBytes = 0;
  for (const [off, len] of verifyReads) {
    if (off + len <= prefetch) {
      insideReads++;
    } else {
      outsideReads++;
      outsideBytes += len;
    }
  }

  writeKwDistroHeader(finalImg, PINS.distro, imageId, prefetch, background);
  run(tools.fsck, [finalImg], { stdio: "pipe" });

  const sha256 = sha256File(finalImg);
  const hash16 = sha256.slice(0, 16);
  const index = {
    distros: [
      {
        name: PINS.distro,
        version: PINS.version,
        file: `${PINS.distro}.erofs`,
        hashedFile: `${PINS.distro}-${hash16}.erofs`,
        size: imgSize,
        prefetch,
        background,
        sha256,
        image: imageId,
      },
    ],
  };
  writeFileSync(path.join(DIST, "distros.json"), JSON.stringify(index, null, 2) + "\n");

  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`\nDone in ${secs}s!`);
  console.log(`  Image      : ${path.relative(ROOT, finalImg)} (${(imgSize / 1048576).toFixed(1)} MiB, metazone=${mzBlocks} blocks)`);
  console.log(`  Prefetch   : ${(prefetch / 1048576).toFixed(1)} MiB (${insideReads} boot reads inside, ${outsideReads} outside [${(outsideBytes / 1024).toFixed(1)} KiB])`);
  if (background) {
    console.log(`  Background : up to ${(background / 1048576).toFixed(1)} MiB (+${((background - prefetch) / 1048576).toFixed(1)} MiB warm set for dnf5/rpm/openssl)`);
  }
  console.log(`  ID         : ${imageId}`);
  console.log(`  SHA256     : ${sha256}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
