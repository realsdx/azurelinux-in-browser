#!/usr/bin/env node
/**
 * Boot Azure Linux 4.0 interactively in your terminal using unkernel/node.
 *
 *   node scripts/cli.mjs [--mem 1024] [--cpus 2] [--data data.img] [--no-net] [--mount HOST:GUEST]
 *
 * Press Ctrl-] to quit.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import {
  bundledBoot,
  bundledKernelUrl,
  createImageFromKwsparse,
  createKernel,
  directBackend,
  loadKernelModule,
  NetStack,
  nodeFs,
  openDisk,
} from "unkernel/node";

const ROOT = path.resolve(import.meta.dirname, "..");
const DEFAULT_IMAGE = path.join(ROOT, "dist", "azurelinux.erofs");

const args = process.argv.slice(2);
let mem = 1024;
let cpus = 1;
let dataPath = null;
let netEnabled = true;
let useSystemd = false;
let imagePath = DEFAULT_IMAGE;
const mounts = {};

while (args.length) {
  const a = args.shift();
  if (a === "--mem") mem = Number(args.shift());
  else if (a === "--cpus") cpus = Number(args.shift());
  else if (a === "--data") dataPath = args.shift();
  else if (a === "--no-net") netEnabled = false;
  else if (a === "--systemd") useSystemd = true;
  else if (a === "--image") imagePath = args.shift();
  else if (a === "--mount") {
    const spec = args.shift();
    const [host, guest] = spec.split(":");
    if (!host || !guest) throw new Error(`Invalid --mount ${spec}, expected HOST:GUEST`);
    mounts[guest] = nodeFs(path.resolve(host));
  } else if (a === "--help" || a === "-h") {
    console.log("Usage: node scripts/cli.mjs [--mem 1024] [--cpus 1] [--data data.img] [--systemd] [--image FILE] [--no-net] [--mount HOST:GUEST]");
    process.exit(0);
  } else {
    throw new Error(`Unknown option: ${a} (use --help)`);
  }
}

if (!existsSync(imagePath)) {
  console.error(`Missing ${imagePath}. Run 'pnpm build:image' first.`);
  process.exit(1);
}

const disks = [];
if (dataPath) {
  const resolved = path.resolve(dataPath);
  if (!existsSync(resolved)) {
    const mod = await loadKernelModule(bundledKernelUrl);
    const boot = bundledBoot(mod);
    if (!boot.datadisk) throw new Error("Bundled kernel has no data disk template");
    await createImageFromKwsparse(resolved, boot.datadisk);
    console.error(`[cli] Created persistent data disk: ${resolved}`);
  }
  disks.push(await openDisk(resolved));
}

const vm = await createKernel({
  distro: imagePath,
  ...(useSystemd ? { cmdline: "console=hvc0 rdinit=/init azl.init=systemd" } : {}),
  memoryMiB: mem,
  cpus,
  disks,
  mounts: Object.keys(mounts).length ? mounts : undefined,
  net: netEnabled ? new NetStack({ backend: directBackend(), log: () => {} }) : undefined,
  consoleSize: process.stdout.isTTY ? { cols: process.stdout.columns, rows: process.stdout.rows } : undefined,
  log: () => {},
});

vm.onOutput((bytes) => process.stdout.write(bytes));

if (process.stdin.isTTY) {
  process.stdin.setRawMode(true);
}
process.stdin.resume();
process.stdin.on("data", (chunk) => {
  // Ctrl-] (0x1d) exits immediately
  if (chunk.includes(0x1d)) {
    vm.stop().finally(() => process.exit(0));
    return;
  }
  vm.write(chunk);
});

if (process.stdout.isTTY) {
  process.stdout.on("resize", () => {
    vm.resize(process.stdout.columns, process.stdout.rows);
  });
}

const res = await vm.exited;
if (process.stdin.isTTY) process.stdin.setRawMode(false);
process.exit(res.code ?? 0);
