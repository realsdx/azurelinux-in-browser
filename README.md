# Azure Linux 4.0 in the Browser (on unkernel)

Experimental project running **Azure Linux 4.0 (`aarch64`)** userland in the browser and terminal on top of [`unkernel`](https://github.com/pithings/unkernel)'s Linux-in-WebAssembly kernel.

## What Works

- **Real Azure Linux 4.0 `aarch64` packages** from `mcr.microsoft.com/azurelinux/core:4` (`glibc 2.42`, `bash`, `coreutils`, `dnf5`, `rpm 6` + `rpm-sequoia`, `OpenSSL 3.5.10` + **`SymCrypt` provider `1.11.3`**).
- **Sub-second boot** (~170 ms in Node, 2 HTTP requests / 6.0 MiB prefetch in the browser) via a boot-ordered, Zstd-compressed EROFS image (`dist/azurelinux.erofs`) streamed lazily over HTTP `Range` requests with background warm-set prefetching for `dnf5`/`rpm`/`openssl`.
- **Fast `dnf5` package management** with pre-baked `libsolv` caches (`/var/cache/libdnf5`), `optional_metadata_types=` (skipping 534 MiB `filelists.xml`), and GPG signature verification via `rpm-sequoia`.
- **Browser app (`pnpm dev`)** with `@wterm/dom`, 2-CPU SMP in Web Workers (`COOP`/`COEP`), OPFS persistent `/data` overlay disk, and a built-in local **Wisp v1 WebSocket proxy (`/wisp/`)** so `dnf install` and `curl https://...` work locally with zero external proxy.
- **Interactive CLI (`pnpm cli`)** and **automated smoke tests (`pnpm test`)** via `unkernel/node`.

## Prerequisites

- **Node.js >= 24.20** (with WebAssembly JSPI) and **pnpm**
- **Standard build tools** for `pnpm build:image` (`python3`, `curl`, `patch`, `tar`, and a C compiler `cc`/`clang` — patched `erofs-utils 1.9.4` with `lz4` + `zstd` is built automatically into `.cache/erofs-utils/`)

## Quick Start

```bash
pnpm install
pnpm build:image   # downloads MCR azurelinux/core:4 arm64, bakes base RPMs + libsolv cache -> dist/azurelinux.erofs
pnpm test          # runs end-to-end smoke tests (boot, sudo, SymCrypt, rpm, dnf5 offline + live install)
pnpm dev           # opens browser app at http://localhost:5173/ (with local /wisp/ proxy + OPFS disk)
pnpm cli           # runs Azure Linux 4.0 interactively in your terminal (Ctrl-] quits)
```

### URL Parameters (Browser App)

| Parameter | Description |
| --- | --- |
| `?mem=1024` | Guest RAM in MiB (default `1024`) |
| `?cpus=2` | Guest CPU count in worker mode (default up to `2`) |
| `?zram=50%` | Enable zram swap (auto-enabled at `50%` when `mem <= 512`) |
| `?data=0` | Ephemeral RAM root (skip OPFS/IndexedDB persistence) |
| `?net=0` | Boot without networking |
| `?wisp=wss://...` | Override the local `/wisp/` proxy URL |
| `?worker=0` | Run kernel on the main thread instead of a Web Worker |

## Project Layout

- `AGENTS.md` — Project goals, Azure Linux fidelity rules, and build/runtime invariants
- `docs/image-changes.md` — Concise list of every change made on top of `mcr.microsoft.com/azurelinux/core:4` and why
- `guest/pins.json` — Pinned `mcr.microsoft.com/azurelinux/core:4` (`arm64`) OCI digest and baked package list
- `guest/rootfs/` — Azure Linux 4.0 overlay files (`kw-init` PID 1, `dnf.conf`, `sudoers`, prompt, `poweroff`/`reboot`/`halt`)
- `guest/boot-files` & `guest/warm-files` — Traced file lists used to lay out boot and `dnf5`/`openssl` data at the front of `dist/azurelinux.erofs`
- `scripts/build-erofs-utils.sh` & `scripts/erofs-utils-patches/` — Builds patched `erofs-utils 1.9.4` with `zstd` and `--sort=tar --MZ --MZ-front`
- `scripts/mktree.py` & `scripts/erofs-trace.py` — Rootless tar packager (preserving Linux uid/gid/setuid modes) and EROFS block-read tracer
- `scripts/build-image.mjs` — Two-stage EROFS builder (runs `dnf5` inside `unkernel/node` and builds the boot-ordered image)
- `scripts/wisp-server.ts` — Local Wisp v1 WebSocket-to-TCP/UDP proxy attached to Vite
- `scripts/cli.mjs` & `scripts/smoke-test.mjs` — Terminal runner (`unkernel/node`) and automated verification suite
- `web/` & `index.html` — Browser terminal app (`unkernel/web` + `@wterm/dom`)
