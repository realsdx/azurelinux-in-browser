# Third-Party Notices

This repository is licensed under the **MIT License** (see `LICENSE`), except for the explicitly attributed third-party build files and runtime components listed below.

## Included Build Scripts & Patches

### `scripts/erofs-trace.py`
- **Origin:** [`unkernel`](https://github.com/pithings/unkernel)
- **Copyright:** Copyright (C) 2026 Pooya Parsa `<pooya@pi0.io>`
- **License:** `GPL-2.0-or-later`
- **Usage:** Build-time helper script invoked by `scripts/build-image.mjs --trace` to map block reads on an uncompressed EROFS image to file paths. Not bundled into the browser application or EROFS rootfs image.

### `scripts/erofs-utils-patches/*.patch`
- **Origin:** [`unkernel`](https://github.com/pithings/unkernel)
- **Copyright:** Copyright (C) 2026 Pooya Parsa `<pooya@pi0.io>`
- **License:** `GPL-2.0-or-later OR MIT`
- **Usage:** Build-time patches applied to upstream `erofs-utils 1.9.4` inside `.cache/erofs-utils/` for tar-ordered layout (`--sort=tar --nofrag-first --MZ-front`) and multithreaded fragment worker teardown safety.

## Runtime & Build Dependencies

- **[`unkernel`](https://github.com/pithings/unkernel)** — `MIT AND GPL-2.0-only` (Copyright Pooya Parsa; includes the Linux-in-WebAssembly kernel binary and SDK).
- **[`@wterm/dom`](https://github.com/pithings/wterm)** — MIT License (terminal emulator).
- **Build-time downloaded tools** (`scripts/build-erofs-utils.sh`, compiled into `.cache/erofs-utils/` and not redistributed in this repository):
  - `erofs-utils` (`GPL-2.0-or-later` / `Apache-2.0` / `MIT`)
  - `lz4` (`BSD-2-Clause`)
  - `zstd` (`BSD-3-Clause` / `GPL-2.0-only`)
- **Azure Linux 4.0 packages** — Downloaded at build time from `mcr.microsoft.com/azurelinux/core:4` and `packages.microsoft.com` (not redistributed in this repository). Azure Linux is developed by Microsoft and individual RPM packages remain subject to their respective open-source licenses.
