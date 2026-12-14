# Azure Linux 4.0 in a browser tab

An experiment that boots the stock Azure Linux 4.0 `aarch64` container image inside a browser tab, with nothing recompiled.

It runs on [unkernel](https://github.com/pithings/unkernel), a Linux kernel built for WebAssembly that also emulates aarch64 programs. Above the kernel is the Azure Linux 4.0 userland built from `mcr.microsoft.com/azurelinux/core:4` and official Azure Linux RPMs, including glibc, `dnf5`, `rpm`, and OpenSSL with SymCrypt.

![Azure Linux 4.0 running in a browser tab: os-release, the SymCrypt OpenSSL provider, and a live dnf install of jq](.github/screenshot.png)

> [!WARNING]
> This is a research project. It is not an official Azure Linux project and isn't meant for real use.

## Highlights

- No Azure Linux package is patched or rebuilt. SymCrypt and RPM GPG checks stay on.
- `dnf install` pulls signed RPMs from packages.microsoft.com, and TLS ends inside the guest.
- The root image is 74 MiB, but only about 6 MiB is downloaded before boot. The rest streams in as it's needed.
- Heavier tools run too: `python3`, `nodejs`, `azure-cli`, Go, and even building an RPM with azldev and mock.
- Your changes persist across page reloads in the browser's storage.

## Limitations

- Everything is emulated, so CPU-heavy work is slow. Building azldev took about 15 minutes.
- There's no systemd.
- After a large install, the tab's memory use stays at its peak.
- Only one browser tab can use the VM at a time, and the persistent disk is limited to 4 GiB.
- Your browser needs WebAssembly JSPI: Chrome/Edge 137+, Firefox 153+, or Safari 27+.

Every change from the stock image, and why it was needed, is listed in [`docs/image-changes.md`](docs/image-changes.md).

## Run it

You need Node.js 24.20+ and pnpm. Building the image also needs `python3`, `curl`, `patch`, `tar`, and a C compiler.

```bash
pnpm install
pnpm build:image   # build dist/azurelinux.erofs
pnpm dev           # open http://127.0.0.1:5173/
pnpm cli           # or run it in your terminal (Ctrl-] quits)
pnpm test          # end-to-end checks
```

## How it works

- `scripts/build-image.mjs` downloads the pinned container image, installs a few base packages inside unkernel, and packs the result into a compressed EROFS image laid out in boot order.
- The browser reads that image on demand over HTTP Range requests and puts a writable persistent disk on top of it.
- Guest network traffic goes over a WebSocket (using the Wisp protocol) to a small proxy in `scripts/wisp-server.ts` (for local dev) or the standalone hardened server in [`wisp/`](wisp/) (for public deployments).

See [`docs/guide.md`](docs/guide.md) for networking details, running your own Wisp server, and deploying on Cloudflare.

## License

MIT. See [`LICENSE`](LICENSE) and [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md). This project is built on [unkernel](https://github.com/pithings/unkernel) and [Azure Linux](https://github.com/microsoft/azurelinux).
