# Standalone Wisp v1 Server

A small, hardened [Wisp v1](https://github.com/MercuryWorkshop/wisp-protocol) WebSocket-to-TCP proxy for running guest networking (`dnf5`, `curl`, `git`, etc.) from a browser deployment of Azure Linux 4.0.

It is self-contained (only `ws` as a dependency) and ready to run locally, in Docker, or on any Linux VPS.

## Security Defaults

- **Origin allowlist (`WISP_ALLOWED_ORIGINS`)**: Rejects missing or non-matching browser `Origin` headers with `403 Forbidden`. Defaults to exact same-origin when unset.
- **Destination host allowlist (`WISP_ALLOW_HOSTS`)**: Defaults to `*` (any public host on allowed ports) so `dnf5`, `curl`, `git`, etc. all work out of the box. Set a comma-separated list (e.g. `packages.microsoft.com,*.microsoft.com,github.com,*.githubusercontent.com`) if you want to restrict destinations.
- **Port allowlist (`WISP_ALLOWED_PORTS`)**: Defaults to `80,443` (blocks SMTP/SSH abuse).
- **SSRF protection**: Resolves DNS before connecting, rejects loopback, RFC 1918 private, CGNAT, link-local, multicast, IPv4-mapped IPv6, and cloud-metadata (`169.254.169.254`) addresses, and dials the verified IP directly.
- **UDP disabled by default (`WISP_ALLOW_UDP=0`)**: `unkernel`'s Wisp client only needs TCP for `dnf5`/`curl`/`git`.
- **Abuse limits**: Per-IP concurrent connection cap (`4`), global connection cap (`100`), per-IP connect rate limit (`30/min`), per-client stream cap (`48`), 1 MiB max WebSocket frame, 30 s ping/pong heartbeat, and socket pause/resume backpressure.

## Run Locally

```bash
cd wisp
npm install
WISP_ALLOWED_ORIGINS="http://localhost:5173,https://azl.yourdomain.com" npm start
```

Run tests:

```bash
npm test
```

Health check: `GET /healthz` returns `{"ok":true,"connections":0}`.

## Deploy on a VPS / Docker

### Docker

```bash
docker build -t azl4-wisp ./wisp
docker run -d --restart unless-stopped -p 127.0.0.1:6001:6001 \
  -e WISP_ALLOWED_ORIGINS="https://azl.yourdomain.com" \
  -e WISP_TRUST_PROXY=1 \
  azl4-wisp
```

### Reverse Proxy & TLS (VPS + Cloudflare DNS)

Put Caddy or nginx in front of `127.0.0.1:6001` to terminate TLS for `wisp.yourdomain.com` (for example, a 3-line Caddyfile):

```caddyfile
wisp.yourdomain.com {
    reverse_proxy 127.0.0.1:6001
}
```

In Cloudflare DNS, point `wisp.yourdomain.com` at your VPS IP as **DNS only (gray cloud)** so Caddy/nginx handles WebSockets directly without Cloudflare's ~100 s idle WebSocket timeout.

## Environment Variables

See [`.env.example`](.env.example) for the complete list and defaults.
