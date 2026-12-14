# Azure Linux 4.0 in the Browser (on unkernel)

Experimental project running **unmodified Azure Linux 4.0 (`aarch64`)** userland packages in the browser and terminal on top of [`unkernel`](https://github.com/pithings/unkernel)'s Linux-in-WebAssembly kernel.

## Highlights

- **Authentic Azure Linux 4.0 `aarch64` userland** from `mcr.microsoft.com/azurelinux/core:4` (`glibc 2.42`, `bash`, `coreutils`, `dnf5`, `rpm 6` + `rpm-sequoia`, `OpenSSL 3.5` + **`SymCrypt` provider**).
- **Sub-second boot** (~150 ms in Node, 2 HTTP requests / 6.0 MiB prefetch in the browser) via a boot-ordered, Zstd-compressed EROFS image (`dist/azurelinux.erofs`) streamed lazily over HTTP `Range` requests with background warm-set prefetching for `dnf5`/`rpm`/`openssl`.
- **Fast `dnf5` package management** with pre-baked `libsolv` caches (`/var/cache/libdnf5`), `optional_metadata_types=` (skipping 534 MiB `filelists.xml`), and GPG signature verification via `rpm-sequoia`.
- **Terminal-first browser workbench (`pnpm dev`)**:
  - Multi-tab shells (`Console` + up to 5 extra `bash -l` tabs via `vm.spawn()`) with paused painting on inactive tabs
  - In-terminal search (`⌘F` / `Ctrl+Shift+F`), Dark & Light themes, adjustable font size, OSC-52 clipboard support, and mobile touch key strip
  - Drag-and-drop file uploads + collapsible **Files** drawer with one-click guest file downloads
  - **Settings** modal for RAM, vCPUs, zram swap, Wisp network URL, disk sync, and persistent `/data` disk reset
  - Clickable live **System Telemetry** popover (uptime, EROFS/block I/O, JIT blocks, guest RAM, and `/data` disk usage)
  - 2-CPU SMP in Web Workers (`COOP`/`COEP`), OPFS persistent `/data` disk, and a hardened localhost **Wisp v1 proxy (`/wisp/`)** so `dnf install` and `curl https://...` work locally with zero external proxy
- **Interactive CLI (`pnpm cli`)** and **automated smoke tests (`pnpm test`)** via `unkernel/node`.

## Prerequisites

- **Node.js >= 24.20** (with WebAssembly JSPI) and **pnpm**
- **Browser** (for `pnpm dev`): Chrome/Edge 137+, Firefox 153+, or Safari 27+ (requires WebAssembly JSPI; `Cross-Origin-Opener-Policy` + `Cross-Origin-Embedder-Policy` enable SMP workers and OPFS)
- **Build tools** (for `pnpm build:image`): `python3`, `curl`, `patch`, `tar`, and a C compiler (`cc`/`clang`). Pinned, SHA-256 verified `erofs-utils 1.9.4` (with `lz4` + `zstd`) is compiled automatically into `.cache/erofs-utils/`.

## Quick Start

```bash
pnpm install
pnpm build:image   # downloads MCR azurelinux/core:4 arm64, bakes base RPMs + libsolv cache -> dist/azurelinux.erofs
pnpm test          # runs end-to-end smoke tests (boot, sudo, SymCrypt, rpm, dnf5 offline + live install)
pnpm dev           # opens browser app at http://localhost:5173/ (with local /wisp/ proxy + OPFS disk)
pnpm cli           # runs Azure Linux 4.0 interactively in your terminal (Ctrl-] quits)
```

### URL Parameters (Browser App)

Settings can be configured in the **Settings** modal (persisted in `localStorage`) or overridden per-session via query parameters:

| Parameter | Description |
| --- | --- |
| `?mem=1024` | Guest RAM in MiB (`512`, `1024`, `1536`, `2048`; default `1024`) |
| `?cpus=2` | Guest CPU count in worker mode (default up to `2`) |
| `?zram=1` | Enable 50% RAM compressed swap on zram (auto-enabled when `mem <= 512`) |
| `?net=0` | Boot without networking |
| `?wisp=wss://...` | Override the local `/wisp/` proxy URL (`ws://` or `wss://`) |
| `?worker=0` | Run kernel on the main thread instead of a Web Worker |

## Static Deployment (`pnpm build`)

`pnpm build` writes the static web bundle to `dist-web/`. To host it:

1. Serve `dist-web/` with `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` headers.
2. Copy `dist/distros.json` and `dist/azurelinux.erofs` (renamed to the `hashedFile` name in `dist/distros.json`) to `/distros/` on your static host with HTTP `Range` (`Accept-Ranges: bytes`) support. Set `Cache-Control: public, max-age=31536000, immutable` on the hashed `.erofs` file and `Cache-Control: no-cache` on `distros.json`.
3. Provide a Wisp v1 WebSocket endpoint at `/wisp/` (or point users to one via Settings / `?wisp=wss://...`).

## Security Notes

- **Local Wisp proxy (`scripts/wisp-server.ts`)**: Attached to Vite's `dev`/`preview` server, which binds to `127.0.0.1` by default. It enforces same-origin WebSocket upgrades, resolves DNS before connecting, blocks loopback/private/link-local/cloud-metadata IP ranges (`WISP_ALLOW_PRIVATE=1` overrides this if you explicitly need local network access), and caps per-client streams and WebSocket payload sizes. Do not expose `scripts/wisp-server.ts` directly to the public internet without additional authentication and rate limiting.
- **Guest sandbox**: The default `user` account has passwordless `sudo` inside the client-side browser VM (`guest/rootfs/etc/sudoers.d/kw-user`) for convenience with `dnf5` and system tools; everything runs strictly inside WebAssembly and the browser origin's isolated storage.

## Project Layout

- `AGENTS.md` — Project goals, Azure Linux fidelity rules, and build/runtime invariants
- `docs/image-changes.md` — Plain-language list of every change made on top of `mcr.microsoft.com/azurelinux/core:4` and why
- `guest/pins.json` — Pinned `mcr.microsoft.com/azurelinux/core:4` (`arm64`) OCI digest and baked package list
- `guest/rootfs/` — Azure Linux 4.0 overlay files (`kw-init` PID 1, `dnf.conf`, `sudoers`, prompt, `poweroff`/`reboot`/`halt`)
- `guest/boot-files` & `guest/warm-files` — Traced file lists used to lay out boot and `dnf5`/`openssl` data at the front of `dist/azurelinux.erofs`
- `scripts/build-erofs-utils.sh` & `scripts/erofs-utils-patches/` — Builds patched `erofs-utils 1.9.4` with `zstd` and `--sort=tar --MZ --MZ-front`
- `scripts/mktree.py` & `scripts/erofs-trace.py` — Rootless tar packager (preserving Linux uid/gid/setuid modes) and EROFS block-read tracer
- `scripts/build-image.mjs` — Two-stage EROFS builder (runs `dnf5` inside `unkernel/node` and builds the boot-ordered image)
- `scripts/wisp-server.ts` — Hardened local Wisp v1 WebSocket-to-TCP/UDP proxy attached to Vite
- `scripts/cli.mjs` & `scripts/smoke-test.mjs` — Terminal runner (`unkernel/node`) and automated verification suite
- `web/` & `index.html` — Browser terminal workbench (`unkernel/web` + `@wterm/dom`)

## License

MIT License — see [`LICENSE`](LICENSE). Third-party notices and per-file build script attributions (including `scripts/erofs-trace.py` under `GPL-2.0-or-later`) are documented in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
