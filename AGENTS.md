# AGENTS.md

## Purpose

This repository runs **Azure Linux 4.0 (`aarch64`)** in the browser (and Node.js CLI) on top of [`unkernel`](https://github.com/pithings/unkernel)'s Linux-in-WebAssembly kernel.

We follow **Path A**: reuse `unkernel`'s prebuilt WebAssembly kernel and run **unmodified Azure Linux 4.0 ARM64 userland packages** on top of it (`mcr.microsoft.com/azurelinux/core:4` + stock RPMs from `packages.microsoft.com`). Do not fork or rebuild the Linux kernel unless explicitly requested.

## Core Rule: Keep Azure Linux 4.0 Authentic

The whole point of this project is real Azure Linux 4.0 behavior in a browser. Optimize **packaging, streaming, caching, and host/browser plumbing** — never strip away what makes Azure Linux behave like Azure Linux.

### Explicitly Avoid

- **Do not disable or strip `SymCrypt` / `SymCrypt-OpenSSL`.** It must stay active as the OpenSSL provider.
- **Do not disable RPM signature checks (`gpgcheck=1` / `rpm-sequoia`).**
- **Do not replace Azure Linux tools (`dnf5`, `rpm`, `bash`, GNU `coreutils`, `openssl`)** with BusyBox, `tdnf`, `microdnf`, or custom wrappers that alter behavior.
- **Do not patch or recompile upstream Azure Linux binaries.**
- **Do not strip locales, `/usr/lib64/gconv`, or standard library/runtime files** to shrink the `.erofs` file on disk. EROFS is fetched lazily via HTTP `Range` requests, so unused files cost 0 bytes of browser boot download and 0 bytes of guest RAM.
- **Do not rewrite stock `/etc/yum.repos.d/*.repo` URLs** away from `https://packages.microsoft.com/...` (keep end-to-end guest HTTPS over Wisp unless explicitly asked to add a mirror/CORS route).
- **Do not delete `primary.xml.gz` from `/var/cache/libdnf5/`.** `libdnf5` checks for it and invalidates `azurelinux-base.solv` if it is missing, forcing a 31 MiB re-download.
- **Do not expose `unkernel`'s `/usr/lib/kw/bin` auto-download shims** (`node`, `npm`, `bun`, `uv`, `claude`, `opencode`, `fx`). Keep a pure Azure Linux experience where tools are installed via `dnf5` or the user directly.
- **Do not switch PID 1 to `systemd` by default.** Keep the minimal `kw-init` unless explicitly experimenting with systemd.

## Documentation & Image Invariants

- **Keep `docs/image-changes.md` up to date.** Every time you add, remove, or change anything applied on top of `mcr.microsoft.com/azurelinux/core:4`, update `docs/image-changes.md` in brief, simple, plain language explaining what changed and why.
- **Always pass `-b 4096` to `mkfs.erofs`.** Apple Silicon macOS defaults to 16 KiB blocks, which Linux rejects (`blkszbits 14 isn't supported`).
- **Preserve Linux file metadata in `scripts/mktree.py`:**
  - Never lose setuid/special modes when staging unprivileged on macOS (`/usr/bin/sudo` `4755`, `/etc/sudoers*` `0440`, `/etc/shadow` `0000`, `/home/user` `1000:1000`).
  - Keep `--keep-mtime var/cache/libdnf5` so `libdnf5` trusts the pre-baked `.solv` cache.
- **Handle `/usr/sbin` UsrMerge cleanly.** In `core:4`, `/usr/sbin` is a symlink to `bin`, but `unkernel`'s `/kw/layer` provides a real `/usr/sbin` directory. Preserve `/usr/sbin` compatibility symlinks and `/usr/sbin/init -> /usr/local/sbin/kw-init`.
- **Keep browser isolation headers in `vite.config.ts`:** `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Embedder-Policy: require-corp`, and `optimizeDeps.exclude: ["unkernel"]`.

## Repo Layout & Commands

- `docs/image-changes.md` — Concise list of all changes made on top of the stock Azure Linux 4.0 container image.
- `guest/pins.json`, `guest/rootfs/`, `guest/boot-files`, `guest/warm-files` — Pinned MCR OCI digest, baked RPM list, rootfs overlay files, and traced EROFS layout lists.
- `scripts/build-erofs-utils.sh` & `scripts/erofs-utils-patches/` — Builds patched `erofs-utils 1.9.4` (`zstd` + `--sort=tar --MZ --MZ-front`) into `.cache/erofs-utils/`.
- `scripts/build-image.mjs`, `scripts/mktree.py`, `scripts/erofs-trace.py` — Two-stage rootless builder producing boot-ordered `dist/azurelinux.erofs` + `dist/distros.json`.
- `scripts/wisp-server.ts` — Local Wisp v1 WebSocket-to-TCP/UDP proxy attached to Vite (`/wisp/`).
- `scripts/cli.mjs` & `scripts/smoke-test.mjs` — Node CLI runner and automated end-to-end tests.
- `web/` & `index.html` — Browser UI (`unkernel/web` + `@wterm/dom`).

```bash
pnpm build:image   # build dist/azurelinux.erofs (reuses cached Stage 1 delta; -- --no-cache to rebuild fresh)
pnpm test          # automated end-to-end smoke test (boot, sudo, SymCrypt, rpm, dnf5 offline + live install)
pnpm typecheck     # TypeScript check
pnpm build         # production Vite bundle
pnpm dev           # local browser app + /wisp/ proxy
pnpm cli           # interactive terminal session (Ctrl-] quits)
```

## Verification

- After code or image changes, run `pnpm typecheck` and `pnpm test` (and `pnpm build:image` if image inputs changed).
- Close any background dev server started for testing once verification finishes.

## Commit Rules

- **Title format**: Start with a short verb prefix and colon (such as `add:`, `update:`, `fix:`, `refactor:`) followed by a concise description of the change.
- **Description**: Add a brief body explaining what was done in simple, plain language.
- **Author**: Always commit using the repository's configured git author (`user.name` / `user.email`) only. Never override the author or add any other author or `Co-Authored-By` trailers.
