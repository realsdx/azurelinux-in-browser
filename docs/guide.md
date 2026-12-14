# Guide: Running, Networking, and Deploying

This guide explains how the browser workbench works under the hood, how guest networking uses Wisp, how to run your own Wisp server locally or on your own domain, and how to deploy the frontend on Cloudflare.

---

## 1. How the Browser App Works

- **Startup mode:** Fast (the default) starts a shell with `kw-init`. Choose **systemd** for services, `systemctl`, and `journalctl`. Both boot the same `dist/azurelinux.erofs` image on [unkernel](https://github.com/pithings/unkernel) and share the same persistent `/data` disk.
- **Lazy streaming:** The ~84 MiB root image isn't downloaded up front. Fast prefetches ~6 MiB in 2 HTTP `Range` requests, opt-in `systemd` prefetches ~16 MiB from the same image (reusing cached bytes when switching modes), and `dnf5`/`rpm`/`openssl` files warm in the background.
- **Persistent `/data` disk:** Everything you write (your home directory, installed RPMs, config files) goes onto a 4 GiB ext4 overlay stored locally in your browser via OPFS (or IndexedDB if OPFS isn't available).
- **Pre-install tools:** On the Welcome card (expandable under **Pre-install tools**) or anytime in **Settings → Optional Tools**, you can opt in to `azldev`, `Azure CLI`, `PowerShell`, `RPM Build (mock)`, `Git`, `Python 3`, `Go`, or `Node.js`. Nothing is downloaded unless selected — `azldev` streams from the CDN (~8 MiB gzipped, SHA-256 verified) while stock RPMs install via `dnf5` into persistent `/data` so you only pay the install once. URL deep-linking is supported (e.g., `?tools=azldev` or `?tools=azldev,git,python`).
- **Differences from stock `mcr.microsoft.com/azurelinux/core:4`:** See [`docs/image-changes.md`](image-changes.md).

---

## 2. How Guest Networking Works (Wisp)

Browsers cannot open raw TCP sockets from JavaScript. To let `dnf5`, `curl`, `git`, and other Linux tools talk to the internet without modifying them, `unkernel` tunnels guest TCP streams over a single WebSocket using the [Wisp v1](https://github.com/MercuryWorkshop/wisp-protocol) protocol.

- **TLS stays end to end inside Azure Linux:** `curl` and `dnf5` run OpenSSL + SymCrypt inside the guest VM. The Wisp proxy only forwards encrypted TCP bytes and sees the destination hostname/port — never your HTTPS payloads.
- **Local development (`pnpm dev`):** Vite mounts a localhost-only Wisp server at `/wisp/` automatically (`scripts/wisp-server.ts`), so networking works with zero extra setup.
- **Public deployment:** Point the app at your own deployed Wisp server (using `VITE_WISP_URL` at build time), or let users enter their own Wisp URL in **Settings** or `?wisp=wss://...`.

---

## 3. Running Your Own Wisp Server

The [`wisp/`](../wisp/) directory is a small, self-contained, hardened Wisp v1 server you can run on your own machine or deploy publicly.

### Run Locally (Connect From Any Hosted Frontend)

If you are visiting a hosted copy of the app and want your own local proxy (so package downloads go straight through your machine):

```bash
cd wisp
npm install
WISP_ALLOWED_ORIGINS="https://azl.yourdomain.com,http://localhost:5173" npm start
```

Or with Docker:

```bash
docker build -t azl4-wisp ./wisp
docker run --rm -p 127.0.0.1:6001:6001 \
  -e WISP_ALLOWED_ORIGINS="https://azl.yourdomain.com" \
  azl4-wisp
```

Then open **Settings → Network → Wisp WebSocket URL** in the browser app, enter `ws://127.0.0.1:6001/`, and click **Sync & Reboot** (or open the page with `?wisp=ws://127.0.0.1:6001/`).

> **Note:** Chrome, Edge, and Firefox allow an `https://` page to connect to `ws://127.0.0.1` as a trustworthy loopback origin. By default `WISP_ALLOW_HOSTS=*` allows any public host on ports 80/443 while still blocking private/loopback/metadata IPs.

---

## 4. Deploying on Your Own Domain (Cloudflare + Wisp)

### Step A — Deploy the Wisp Proxy

You have two options:

- **Linux VPS / Docker (`wisp/`):** Run the standalone server in [`wisp/`](../wisp/) behind Caddy or nginx (see [`wisp/README.md`](../wisp/README.md)). Supports every destination (including Cloudflare-hosted sites like `registry.npmjs.org`) and has no Worker CPU limits.
  - Set `WISP_ALLOWED_ORIGINS=https://azl.yourdomain.com` so only your site can connect.
  - `WISP_ALLOW_HOSTS` defaults to `*` (any public website); narrow it to specific hosts if you want to restrict destinations.
  - Leave `WISP_ALLOWED_PORTS=80,443`, `WISP_ALLOW_UDP=0`, and `WISP_ALLOW_PRIVATE=0` to block SMTP spam, UDP amplification, and SSRF.
  - Point `wisp.yourdomain.com` at your VPS in Cloudflare DNS as **DNS only (gray cloud)** so your reverse proxy terminates TLS without Cloudflare's ~100 s idle WebSocket timeout.
- **Cloudflare Worker (`cloudflare:sockets`):** For a lightweight, $0/month setup with no VPS, a small Cloudflare Worker using `cloudflare:sockets` handles `dnf5`, `curl`, `git`, `pip`, and `go` cleanly. Caveat: Cloudflare blocks `connect()` to Cloudflare-hosted IPs (such as `registry.npmjs.org`), and very large transfers on the Free plan can hit the per-invocation CPU limit.

### Step B — Build & Host the Frontend + EROFS Image on Cloudflare

1. Build the Azure Linux image and the static frontend configured with your Wisp URL:

   ```bash
   pnpm build:image
   VITE_WISP_URL="wss://wisp.yourdomain.com/" pnpm build
   ```

   *(If you serve the EROFS image from a separate R2 custom domain such as `https://cdn.yourdomain.com/distros`, also set `VITE_DISTRO_BASE_URL="https://cdn.yourdomain.com/distros"` and enable CORS on that R2 bucket for `GET`/`HEAD` + `Range`.)*

2. Deploy `dist-web/` to Cloudflare Pages or Workers Static Assets. `public/_headers` is automatically copied into `dist-web/_headers` to set the required isolation headers (`Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`).

3. Upload `dist/azurelinux.erofs` (under `distros[0].hashedFile` from `dist/distros.json`, with `Cache-Control: public, max-age=31536000, immutable`) and then upload `dist/distros.json` **last** (`Cache-Control: no-cache`) to an R2 bucket attached to a custom domain (e.g. `cdn.yourdomain.com`). Keep older hashed images available for open tabs.

4. Add this CORS policy to the R2 bucket so `unkernel`'s cross-origin `Range` requests can read `Content-Range` and `ETag`:

   ```json
   [
     {
       "AllowedOrigins": ["https://azl.yourdomain.com"],
       "AllowedMethods": ["GET", "HEAD"],
       "AllowedHeaders": ["Range", "If-None-Match", "If-Modified-Since", "Cache-Control"],
       "ExposeHeaders": ["Content-Range", "Content-Length", "Accept-Ranges", "ETag", "Last-Modified"],
       "MaxAgeSeconds": 86400
     }
   ]
   ```

---

## 5. Useful Tips & Troubleshooting

- **Multi-tab disk lock:** OPFS only lets one browser tab hold `/data` at a time. If you see *"Persistent Disk Already Open"*, close the other tab and click **Retry**.
- **Heavy builds (`golang`, `mock`, `azldev`):** Open **Settings** and raise Memory to `1536M` or `2G`, then click **Sync & Reboot**.
- **Uploading & downloading files:** Drag and drop any file onto the terminal to upload it into your current shell directory, or click **Files** in the top bar to browse guest folders and download files (up to 256 MiB).
- **Resetting to a clean state:** Open **Settings → Persistent Storage → Reset Disk…** to wipe `/data` and boot fresh.
