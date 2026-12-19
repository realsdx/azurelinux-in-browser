# Azure Linux 4.0 in a browser tab

Run **Azure Linux 4.0 (`aarch64`)** right inside a browser tab or Node.js CLI — built from stock `mcr.microsoft.com/azurelinux/core:4` container layers and official RPMs from `packages.microsoft.com`, with no Azure Linux binaries patched or recompiled.

**Live demo:** [azl.realsdx.com](https://azl.realsdx.com)

> [!IMPORTANT]
> **Disclaimer:** **Azure Linux** is a product of Microsoft ([microsoft/azurelinux](https://github.com/microsoft/azurelinux)). This repository is an independent personal experiment and is **not** an official Microsoft or Azure Linux project. It is not affiliated with, endorsed by, or supported by Microsoft, and is intended for experimentation and learning rather than production use.

It runs on [unkernel](https://github.com/pithings/unkernel), a Linux kernel compiled to WebAssembly that emulates `aarch64` user space. Above the kernel sits the real Azure Linux 4.0 userland — including `glibc`, `bash`, `dnf5`, `rpm 6`, and OpenSSL 3.5 with the **SymCrypt** provider.

![Azure Linux 4.0 running in a browser tab: os-release, the SymCrypt OpenSSL provider, and a live dnf install of jq](.github/screenshot.png)

## Highlights

- **Authentic Azure Linux 4.0:** Stock ARM64 packages with `SymCrypt-OpenSSL` active and RPM GPG verification (`gpgcheck=1` / `rpm-sequoia`) enabled.
- **Real `dnf5` over end-to-end guest HTTPS:** `dnf install` pulls signed RPMs directly from `packages.microsoft.com`, with TLS terminating inside the guest via OpenSSL + SymCrypt.
- **Fast boot + opt-in `systemd` from one image:** Default Fast mode (`kw-init`) prefetches ~6 MiB (`~150 ms` warm boot). Switch to **systemd** (~16 MiB) in the Welcome card or Settings for `systemctl`, `journalctl`, and services.
- **On-demand developer tools:** Optionally install `azldev`, Azure CLI (`az`), PowerShell (`pwsh`), `mock` + `rpm-build`, `git`, `python3`, `go`, or `node` from the Welcome card, **Settings → Optional Tools**, or URL parameters (`?tools=azldev,mock`). Nothing is downloaded unless selected.
- **Workbench UX:** Multi-tab shells (`+`), drag-and-drop file upload, guest **Files** browser & downloads, System Telemetry, light/dark themes, mobile touch bar, and 4 GiB persistent `/data` storage (OPFS / IndexedDB).

## Limitations

- **Emulated CPU speed:** `aarch64` user space is JIT-compiled to WebAssembly, so heavy compilation (such as building large RPMs with `mock` or Go toolchains) is slower than native hardware. Use **4 vCPUs, 2 GiB RAM** in Settings for builds.
- **Tab memory stays at peak:** WebAssembly linear memory cannot return touched pages (including Linux page cache) to the host OS until the browser tab reloads or closes.
- **Single-tab storage lock:** OPFS only lets one tab hold the 4 GiB `/data` disk at a time.
- **Shared Wisp proxy limits:** The public demo uses a free-tier Cloudflare Worker Wisp proxy (Cloudflare-hosted targets like `registry.npmjs.org` are blocked by `cloudflare:sockets`). You can point **Settings → Network** at your own [`wisp/`](wisp/) server anytime.
- **Browser support:** Requires WebAssembly JSPI — Chrome/Edge 137+, Firefox 153+, or Safari 27+.

Every configuration change made on top of stock `mcr.microsoft.com/azurelinux/core:4`, and why it was needed, is documented in [`docs/image-changes.md`](docs/image-changes.md).

## Run it locally

Requires **Node.js 24.20+** and **pnpm**. Building the EROFS image also requires `python3`, `curl`, `patch`, `tar`, and a C compiler.

```bash
pnpm install
pnpm build:image   # build dist/azurelinux.erofs + dist/tools/tools.json
pnpm dev           # open http://127.0.0.1:5173/ (with built-in /wisp/ proxy)
pnpm cli           # or boot interactively in your terminal (Ctrl-] quits)
pnpm test          # automated end-to-end smoke tests (Fast + systemd)
```

## How it works

- `scripts/build-image.mjs` fetches and SHA-256 verifies the pinned `mcr.microsoft.com/azurelinux/core:4` ARM64 layer, installs 15 interactive base RPMs + pre-bakes `libsolv`/systemd caches inside `unkernel`, traces boot/warm reads, and packs a deterministic 4-tier boot-ordered Zstd EROFS image (`dist/azurelinux.erofs`).
- The browser streams `dist/azurelinux.erofs` lazily over HTTP `Range` requests and mounts a persistent 4 GiB ext4 `/data` overlay on top.
- Guest TCP traffic is tunneled over WebSocket using [Wisp v1](https://github.com/MercuryWorkshop/wisp-protocol) via `scripts/wisp-server.ts` (local dev) or the standalone hardened server in [`wisp/`](wisp/) (self-hosted VPS/Docker).

See [`docs/guide.md`](docs/guide.md) for networking details, URL parameters, running your own Wisp server, and Cloudflare deployment.

## License & Notices

MIT. See [`LICENSE`](LICENSE) and [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md). Built on [unkernel](https://github.com/pithings/unkernel) and [Azure Linux](https://github.com/microsoft/azurelinux). All trademarks (including Microsoft and Azure Linux) belong to their respective owners.
