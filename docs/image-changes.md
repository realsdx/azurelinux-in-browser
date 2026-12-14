# Changes Made on Top of the Azure Linux 4.0 Container Image

Base image: `mcr.microsoft.com/azurelinux/core:4` (`aarch64`, 81 RPMs).  
No Azure Linux binaries are patched or recompiled — every change below is configuration, startup scripts, extra stock RPMs, or image packaging.

## 1. Startup & Shutdown (`guest/rootfs/`)

- **`/usr/local/sbin/kw-init` and `/usr/sbin/init` symlink** — Container images have no init system. `unkernel` needs a PID 1 script to run its startup hooks (`/usr/lib/kw/rc`, `/usr/lib/kw/net`), start the login shell on `/dev/hvc0`, and run `kwbox tty serve` so the host/browser can run commands. Uses `/run/kw-lower/bin/busybox setsid` for the default fast boot, sets `/dev/net/tun` to standard Linux `0666` permissions and `/` to shared mount propagation (so rootless containers like `podman` work cleanly), mounts an empty read-only `tmpfs` over `/usr/lib/kw/bin` to hide `unkernel`'s auto-download shims, and starts `kwbox tty serve` immediately without waiting on network. When `azl.init=systemd` is passed on the kernel command line, `kw-init` hands PID 1 over to stock Azure Linux `systemd` (`exec /usr/lib/systemd/systemd --unit=multi-user.target`).
- **Opt-in `systemd` integration units** — Adds `/etc/systemd/system/kw-console.service` (login shell on `/dev/hvc0` with `KillSignal=SIGHUP` for fast shutdown), `/etc/systemd/system/kw-runtime.service` (`kw/net` + `kwbox tty serve`), `/usr/lib/systemd/system-shutdown/kw-shutdown` (clean `/data` unmount on halt), and masks `serial-getty@hvc0.service` (avoids a 90 s udev wait). Unused unless `azl.init=systemd` is enabled.
- **`/usr/local/sbin/poweroff`, `reboot`, `halt`** — Delegates to `systemctl` when PID 1 is `systemd`, or sends `SIGUSR1`/`SIGUSR2` to `kw-init` in fast-boot mode so shutting down flushes the persistent disk cleanly before stopping the VM.
- **`/usr/lib/kw-distro` and `/usr/lib/kw-image`** — Tells `unkernel` the distro name (`azurelinux`) and image version hash so it can save persistent changes under `/data/distros/azurelinux/`.
- **`/etc/hostname` and `/etc/hosts`** — Sets the machine hostname to `azurelinux` and maps `localhost`.

## 2. Packages & `dnf5` Cache (`guest/pins.json`, `scripts/build-image.mjs`)

- **Installed 15 stock Azure Linux RPMs (+ dependencies)**:
  `sudo`, `iproute`, `procps-ng`, `less`, `vim-minimal`, `tar`, `gzip`, `xz`, `zstd`, `which`, `gawk`, `ncurses`, `openssl`, `systemd`, `dbus-broker`.
  Needed for a usable interactive shell, passwordless `sudo`, `ip`/`ps`/`awk` tools, archive tools, the `openssl` CLI, and opt-in `systemd` boot (`azl.init=systemd`). Because EROFS streams lazily, `systemd` files are not downloaded at boot in the default fast `kw-init` mode. Also upgrades `openssl-libs` and imports Microsoft's RPM GPG key.
- **`/etc/dnf/dnf.conf`** — Turns off weak deps (`install_weak_deps=False`), skips optional metadata (`optional_metadata_types=`, avoiding the 534 MiB uncompressed `filelists.xml`), disables keeping `.rpm` files (`keepcache=False`), and extends `metadata_expire=14d` so `dnf5` stays fast and light in the browser. Stock `/etc/yum.repos.d/*.repo` files are untouched.
- **Kept `/var/cache/libdnf5/` in the image** — Pre-bakes the parsed `libsolv` package database (`azurelinux-base.solv`) so `dnf5` does not have to download and parse ~288 MiB of XML on first use in the browser.
- **Refreshed `/etc/ld.so.cache` and compacted `rpmdb.sqlite`** — Runs `ldconfig` after installing the extra RPMs and `VACUUM` on the RPM SQLite database to remove dead pages from package upgrades (no behavioral change).
- **`/usr/sbin` compatibility symlinks** — In the base container, `/usr/sbin` is a shortcut to `bin`, but `unkernel`'s overlay layer turns `/usr/sbin` into a real folder (because it puts `kw-overlay` there). Azure Linux's `filesystem` package automatically creates `/usr/sbin/<tool> -> ../bin/<tool>` shortcuts for newly installed packages, so during image build we also create the missing shortcuts for the base container's tools using `filesystem`'s own built-in list (e.g., `iconvconfig`, `ldconfig`, `chroot`, `alternatives`). This prevents RPM install scripts (like `glibc-gconv-extra`) from failing.

## 3. User Account & Shell (`guest/rootfs/`, `scripts/build-image.mjs`)

- **Added `user` (uid/gid `1000`)** — Added to `/etc/passwd`, `/etc/group` (`wheel`, `audio`, `video`, `input`, `users`), `/etc/shadow`, `/etc/gshadow`, `/etc/subuid`, and `/etc/subgid` (`user:100000:65536` for rootless containers), plus `/home/user` (copied from `/etc/skel`) and a short `README`. `unkernel` logs interactive sessions in as `user` by default.
- **`/etc/sudoers.d/kw-user` (mode `0440`)** — Lets `user` run `sudo` without a password (needed for `dnf` and `poweroff`).
- **`/etc/profile.d/kw-prompt.sh`** — Sets the prompt and runs `history -a` after each command so shell history is saved even if the browser tab is closed.
- **`/etc/profile.d/kw-dnf.sh`** — Aliases `dnf`, `dnf5`, `tdnf`, and `yum` to run with `sudo` for non-root interactive shells.
- **`/etc/profile.d/kw-zz-noshim.sh`** — Removes `/usr/lib/kw/bin` from `PATH` in login and interactive shells so `unkernel`'s auto-download tool shims are not exposed.
- **`/etc/bashrc` (appended 1 line)** — Sources `/usr/lib/kw/shrc` so non-login shells also get the prompt, `dnf` alias, and clean `PATH`.
- **`/etc/profile` (1-line guard)** — Only calls `/usr/bin/hostnamectl` when `/run/systemd/system` is present (so fast `kw-init` logins skip a failing dbus call and don't pull 4 MiB of `libsystemd-shared` into boot prefetch).

## 4. Filesystem Packaging (`scripts/mktree.py`, `scripts/build-image.mjs`)

- **Restored Linux file permissions (`scripts/mktree.py`)** — Building without root on macOS strips special Linux ownership and bits; `mktree.py` restores original `uid`/`gid`/modes from the upstream layer and build tar (e.g., setuid `4755` on `/usr/bin/sudo`, `0440` on `/etc/sudoers*`, `0000` on `/etc/shadow`).
- **Packed as 4 KiB-block Zstd EROFS labelled `kwroot`, ordered for fast streaming** — `unkernel` mounts the block device labelled `kwroot` as the read-only root filesystem. We build patched `erofs-utils 1.9.4` (`.cache/erofs-utils`) with `zstd` compression (near-LZMA size with much faster Wasm decompression) and `-b 4096` (required on Apple Silicon macOS so Linux can mount it). Traced boot files (`guest/boot-files`) and first-command files (`guest/warm-files`: `dnf5`, `rpm`, `openssl`, `SymCrypt`, `curl`) are placed contiguously right after the front metadata zone (`--sort=tar --nofrag-first --MZ --MZ-front`) so booting downloads one sequential prefix instead of dozens of random range requests.
- **Prepended 136-byte `KWDISTRO` header** — Written into the unused first 1024 bytes before the EROFS superblock with `prefetch` (6 MiB boot set) and `background` (up to 24 MiB warm set) hints so the browser SDK prefetches boot files in one HTTP request and warms `dnf5`/`openssl` in the background.
