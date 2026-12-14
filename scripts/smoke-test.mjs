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
import { existsSync } from "node:fs";
import path from "node:path";
import { createKernel, directBackend, NetStack } from "unkernel/node";

const ROOT = path.resolve(import.meta.dirname, "..");
const IMAGE = path.join(ROOT, "dist", "azurelinux.erofs");
const skipNet = process.argv.includes("--no-net");

if (!existsSync(IMAGE)) {
  console.error(`Missing ${IMAGE}. Run 'pnpm build:image' first.`);
  process.exit(1);
}

function assert(cond, msg) {
  if (!cond) throw new Error(`FAIL: ${msg}`);
}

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

  console.log("\nAll Azure Linux 4.0 smoke tests passed!");
} finally {
  await vm.stop();
}
