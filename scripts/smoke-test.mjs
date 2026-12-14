#!/usr/bin/env node
/**
 * Automated end-to-end smoke test for Azure Linux 4.0 on unkernel.
 *
 * Verifies:
 *   1. Boot speed and /etc/os-release (Azure Linux 4.0)
 *   2. Default unprivileged user (`user`, uid 1000) and passwordless `sudo`
 *   3. OpenSSL 3.5 + SymCrypt provider active and functional (SHA-256 + AES-128-CBC)
 *   4. RPM 6 SQLite database & installed packages
 *   5. Pre-baked dnf5 / libsolv offline metadata query speed
 *   6. Live HTTPS + dnf5 install of a real Azure Linux 4.0 package (`jq`)
 *   7. Clean VM shutdown
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { createKernel, directBackend, NetStack, readDistroHeader } from "unkernel/node";

const ROOT = path.resolve(import.meta.dirname, "..");
const DIST = path.join(ROOT, "dist");
const IMAGE = path.join(DIST, "azurelinux.erofs");
const skipNet = process.argv.includes("--no-net");

if (!existsSync(IMAGE)) {
  console.error(`Missing ${IMAGE}. Run 'pnpm build:image' first.`);
  process.exit(1);
}

function assert(cond, msg) {
  if (!cond) throw new Error(`FAIL: ${msg}`);
}

// Verify manifest SHA-256, KWDISTRO header, and compact prefetch budgets.
const [distroEntry] = JSON.parse(readFileSync(path.join(DIST, "distros.json"), "utf8")).distros;
const imageBytes = readFileSync(IMAGE);
const header = readDistroHeader(imageBytes.subarray(0, 136), imageBytes.length);
const digest = createHash("sha256").update(imageBytes).digest("hex");
assert(distroEntry?.file === "azurelinux.erofs", "Missing azurelinux.erofs entry in dist/distros.json");
assert(
  distroEntry.sha256 === digest && distroEntry.hashedFile === `azurelinux-${digest.slice(0, 16)}.erofs`,
  `Stale hash in dist/distros.json for ${distroEntry.file}`,
);
assert(
  header?.distro === "azurelinux" &&
    header.image === distroEntry.image &&
    header.size === distroEntry.size &&
    header.prefetch === distroEntry.prefetch &&
    header.background === distroEntry.background,
  `Incorrect KWDISTRO header for ${distroEntry.file}`,
);
assert(distroEntry.prefetch > 0 && distroEntry.prefetch <= 6 * 1048576, `Fast prefetch exceeded 6 MiB (${distroEntry.prefetch})`);
if (distroEntry.systemdPrefetch) {
  assert(
    distroEntry.systemdPrefetch > distroEntry.prefetch && distroEntry.systemdPrefetch <= 16 * 1048576,
    `Unexpected systemdPrefetch (${distroEntry.systemdPrefetch})`,
  );
}
console.log(
  `  PASS  single-image manifest, KWDISTRO header & prefetch budgets (Fast ${(distroEntry.prefetch / 1048576).toFixed(1)} MiB${
    distroEntry.systemdPrefetch ? `, systemd ${(distroEntry.systemdPrefetch / 1048576).toFixed(1)} MiB` : ""
  })`,
);

const tBoot = Date.now();
const vm = await createKernel({
  distro: IMAGE,
  memoryMiB: 1024,
  net: skipNet ? undefined : new NetStack({ backend: directBackend(), log: () => {} }),
  log: () => {},
});

const runCheck = async (label, cmd, args = [], opts = {}) => {
  const t0 = Date.now();
  const r = await vm.exec(cmd, args, { timeout: 120_000, ...opts });
  const ms = Date.now() - t0;
  if (r.exitCode !== 0) {
    throw new Error(`FAIL [${label}] (exit ${r.exitCode}):\nSTDOUT:\n${r.stdout}\nSTDERR:\n${r.stderr}`);
  }
  console.log(`  PASS  ${label} (${ms} ms)`);
  return r;
};

try {
  console.log("Running Azure Linux 4.0 on unkernel smoke tests...\n");

  const osRel = await runCheck("boot + /etc/os-release", "cat", ["/etc/os-release"]);
  console.log(`        boot -> first exec: ${Date.now() - tBoot} ms`);
  assert(osRel.stdout.includes("ID=azurelinux"), "expected ID=azurelinux");
  assert(osRel.stdout.includes("VERSION_ID=4.0"), "expected VERSION_ID=4.0");

  const uname = await runCheck("uname -a (aarch64)", "uname", ["-a"]);
  console.log(`        ${uname.stdout.trim()}`);
  assert(uname.stdout.includes("aarch64"), "expected aarch64 userspace");

  const who = await runCheck("default user = user(1000)", "id", []);
  assert(who.stdout.includes("uid=1000(user)"), `expected uid=1000(user), got: ${who.stdout}`);

  const sudoId = await runCheck("passwordless sudo", "sudo", ["-n", "id"]);
  assert(sudoId.stdout.includes("uid=0(root)"), `expected root via sudo, got: ${sudoId.stdout}`);

  const noShims = await runCheck("unkernel auto-download shims disabled", "bash", [
    "-lc",
    `case ":$PATH:" in *:/usr/lib/kw/bin:*) exit 1;; esac; ! command -v node >/dev/null 2>&1 && ! command -v npm >/dev/null 2>&1`,
  ]);
  assert(noShims.exitCode === 0, "expected unkernel shims to be absent from PATH");

  const awkOut = await runCheck("gawk / awk available", "sh", ["-c", `printf 'azure linux 4\n' | awk '{print $1, $3}'`]);
  assert(awkOut.stdout.trim() === "azure 4", `unexpected awk output: ${awkOut.stdout}`);

  await runCheck("/usr/sbin base symlinks (iconvconfig, ldconfig, chroot, alternatives)", "sh", [
    "-c",
    "for f in iconvconfig ldconfig chroot alternatives; do [ -x /usr/sbin/$f ] || exit 1; done",
  ]);

  const compat = await runCheck("container readiness (/dev/net/tun 0666 + subuid/subgid + PID 1 kw-init)", "sh", [
    "-c",
    `[ "$(stat -c %a /dev/net/tun)" = "666" ] && grep -q '^user:100000:65536$' /etc/subuid && grep -q '^user:100000:65536$' /etc/subgid && [ "$(cat /proc/1/comm)" = "kw-init" ]`,
  ]);
  assert(compat.exitCode === 0, "container readiness check failed");

  const ossl = await runCheck(
    "OpenSSL + SymCrypt provider + crypto",
    "bash",
    [
      "-c",
      [
        "set -e",
        "openssl version",
        "openssl list -providers",
        "printf 'azurelinux4' | openssl dgst -sha256",
        "printf 'hello azure linux' | openssl enc -aes-128-cbc -pbkdf2 -pass pass:test | openssl enc -d -aes-128-cbc -pbkdf2 -pass pass:test",
      ].join(" && "),
    ],
  );
  assert(ossl.stdout.includes("symcryptprovider"), "expected SymCrypt OpenSSL provider to be loaded");
  assert(ossl.stdout.includes("hello azure linux"), "expected AES round-trip to match");

  const rpms = await runCheck("rpm -qa database", "sh", ["-c", "rpm -qa | wc -l"]);
  const rpmCount = Number(rpms.stdout.trim());
  console.log(`        installed RPMs: ${rpmCount}`);
  assert(rpmCount >= 80, `expected >= 80 RPMs, got ${rpmCount}`);

  const dnfCache = await runCheck("dnf5 offline cache query (libsolv)", "dnf5", ["info", "bash", "--cacheonly"]);
  assert(dnfCache.stdout.includes("Name") && dnfCache.stdout.includes("bash"), "expected dnf5 info bash output");

  if (!skipNet) {
    await runCheck(
      "HTTPS curl to packages.microsoft.com (SymCrypt TLS)",
      "curl",
      ["-fsSI", "https://packages.microsoft.com/azurelinux/4/prod/base/aarch64/repodata/repomd.xml"],
    );

    await runCheck(
      "live dnf5 install -y jq (GPG verified via rpm-sequoia)",
      "sudo",
      ["-n", "dnf5", "install", "-y", "jq"],
    );
    const jqRun = await runCheck("run newly installed jq", "sh", [
      "-c",
      `echo '{"distro":"Azure Linux","version":4}' | jq -r '"\\(.distro) \\(.version)"'`,
    ]);
    assert(jqRun.stdout.trim() === "Azure Linux 4", `unexpected jq output: ${jqRun.stdout}`);
  } else {
    console.log("  SKIP  network tests (--no-net)");
  }

  console.log("\nAll fast-boot (kw-init) smoke tests passed!");
} finally {
  await vm.stop();
}

// Verify opt-in systemd boot (azl.init=systemd) + pre-baked caches + clean poweroff.
if (distroEntry.systemdPrefetch) {
  console.log("\nVerifying opt-in systemd mode (azl.init=systemd)...");
  const tSys = Date.now();
  const sysVm = await createKernel({
    distro: IMAGE,
    cmdline: "console=hvc0 rdinit=/init azl.init=systemd",
    memoryMiB: 1024,
    log: () => {},
  });
  try {
    const sysState = await sysVm.exec(
      "bash",
      [
        "-c",
        [
          `state=$(systemctl is-system-running --wait 2>&1 || true)`,
          `failed=$(systemctl --failed --no-legend | wc -l)`,
          `ldc=$(systemctl show -p ConditionResult --value ldconfig.service)`,
          `catdb=$(test -s /var/lib/systemd/catalog/database && echo ok || echo missing)`,
          `echo "pid1=$(cat /proc/1/comm) state=$state failed=$failed ldconfig_cond=$ldc catalog=$catdb"`,
        ].join("; "),
      ],
      { timeout: 60_000 },
    );
    const ms = Date.now() - tSys;
    assert(sysState.exitCode === 0, `systemd exec failed: ${sysState.stderr}`);
    const out = sysState.stdout.trim();
    assert(out.includes("pid1=systemd"), `expected PID 1 systemd, got: ${out}`);
    assert(out.includes("state=running"), `expected systemd state=running, got: ${out}`);
    assert(out.includes("failed=0"), `expected 0 failed units, got: ${out}`);
    assert(out.includes("ldconfig_cond=no"), `expected ldconfig.service ConditionNeedsUpdate skipped, got: ${out}`);
    assert(out.includes("catalog=ok"), `expected pre-built journal catalog database, got: ${out}`);
    console.log(`  PASS  opt-in systemd PID 1 (${out}, ${ms} ms)`);

    const tOff = Date.now();
    void sysVm.exec("poweroff", [], { timeout: 15_000 }).catch(() => {});
    const exited = await Promise.race([
      sysVm.exited,
      new Promise((_, rej) => setTimeout(() => rej(new Error("systemd poweroff timed out")), 15_000).unref()),
    ]);
    assert(exited.kind === "halt" && exited.code === 0, `unexpected systemd poweroff exit: ${JSON.stringify(exited)}`);
    console.log(`  PASS  clean systemd poweroff (${Date.now() - tOff} ms)`);
  } finally {
    await sysVm.stop();
  }
}
console.log("\nAll Azure Linux 4.0 smoke tests passed!");
