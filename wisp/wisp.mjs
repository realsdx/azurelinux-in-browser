import dgram from "node:dgram";
import dns from "node:dns/promises";
import net from "node:net";
import { WebSocketServer } from "ws";

const PKT_CONNECT = 0x01;
const PKT_DATA = 0x02;
const PKT_CONTINUE = 0x03;
const PKT_CLOSE = 0x04;

const STREAM_TCP = 0x01;
const STREAM_UDP = 0x02;

const INITIAL_CREDIT = 256;
const MAX_CHUNK = 64 * 1024;
const MAX_PENDING_BYTES = 256 * 1024;
const HIGH_WATER_WS = 4 * 1024 * 1024;
const LOW_WATER_WS = 1024 * 1024;

export const DEFAULT_ALLOWED_HOSTS = [
  "packages.microsoft.com",
  "*.microsoft.com",
  "*.blob.core.windows.net",
  "github.com",
  "*.github.com",
  "*.githubusercontent.com",
  "pypi.org",
  "files.pythonhosted.org",
  "registry.npmjs.org",
  "proxy.golang.org",
  "sum.golang.org",
  "storage.googleapis.com",
  "crates.io",
  "*.crates.io",
];

function makePacket(type, streamId, payload) {
  const buf = Buffer.allocUnsafe(5 + (payload ? payload.length : 0));
  buf[0] = type;
  buf.writeUInt32LE(streamId >>> 0, 1);
  if (payload) buf.set(payload, 5);
  return buf;
}

function makeContinue(streamId, credit) {
  const p = Buffer.allocUnsafe(4);
  p.writeUInt32LE(credit >>> 0, 0);
  return makePacket(PKT_CONTINUE, streamId, p);
}

function makeClose(streamId, reason) {
  return makePacket(PKT_CLOSE, streamId, Uint8Array.of(reason));
}

function mapErrorReason(err) {
  switch (err?.code) {
    case "ECONNREFUSED":
      return 0x44;
    case "ETIMEDOUT":
      return 0x43;
    case "ENOTFOUND":
    case "EHOSTUNREACH":
    case "ENETUNREACH":
      return 0x42;
    default:
      return 0x03;
  }
}

function isBlockedIpv4(ip) {
  const parts = ip.split(".");
  if (parts.length !== 4) return true;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = nums;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8 (RFC 1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local & cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24
  if (a >= 224) return true; // multicast + reserved + broadcast
  return false;
}

function expandIpv6(ip) {
  const clean = ip.split("%")[0].toLowerCase();
  const mappedDotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(clean);
  let normalized = clean;
  if (mappedDotted) {
    const octets = mappedDotted[2].split(".").map(Number);
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return null;
    }
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    normalized = `${mappedDotted[1]}${hi}:${lo}`;
  }

  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;

  const groups = [...left, ...new Array(missing).fill("0"), ...right];
  if (groups.length !== 8) return null;
  const words = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    words.push(parseInt(g, 16));
  }
  return words;
}

function isBlockedIpv6(ip) {
  const words = expandIpv6(ip);
  if (!words) return true;
  const allZeroPrefix =
    words[0] === 0 && words[1] === 0 && words[2] === 0 && words[3] === 0 && words[4] === 0;
  if (allZeroPrefix && words[5] === 0 && words[6] === 0 && (words[7] === 0 || words[7] === 1)) {
    return true;
  }
  if (allZeroPrefix && words[5] === 0xffff) {
    const v4 = `${words[6] >> 8}.${words[6] & 0xff}.${words[7] >> 8}.${words[7] & 0xff}`;
    return isBlockedIpv4(v4);
  }
  if (
    words[0] === 0x0064 &&
    words[1] === 0xff9b &&
    words[2] === 0 &&
    words[3] === 0 &&
    words[4] === 0 &&
    words[5] === 0
  ) {
    const v4 = `${words[6] >> 8}.${words[6] & 0xff}.${words[7] >> 8}.${words[7] & 0xff}`;
    return isBlockedIpv4(v4);
  }
  if ((words[0] & 0xfe00) === 0xfc00) return true; // fc00::/7
  if ((words[0] & 0xffc0) === 0xfe80) return true; // fe80::/10
  if ((words[0] & 0xff00) === 0xff00) return true; // ff00::/8
  return false;
}

export function isBlockedIp(ip) {
  const family = net.isIP(ip);
  if (family === 4) return isBlockedIpv4(ip);
  if (family === 6) return isBlockedIpv6(ip);
  return true;
}

export function matchAllowedHost(host, allowedHosts) {
  const clean = host.toLowerCase().replace(/\.$/, "");
  if (!clean) return false;
  for (const rawPattern of allowedHosts) {
    const pattern = rawPattern.trim().toLowerCase().replace(/\.$/, "");
    if (!pattern) continue;
    if (pattern === "*") return true;
    if (pattern.startsWith("*.")) {
      const suffix = pattern.slice(1); // includes leading dot, e.g. ".microsoft.com"
      if (clean.endsWith(suffix) && clean.length > suffix.length) return true;
    } else if (clean === pattern) {
      return true;
    }
  }
  return false;
}

export function isOriginAllowed(origin, hostHeader, allowedOrigins) {
  if (!origin) return false;
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;

  const normalized = parsed.origin.toLowerCase();
  if (allowedOrigins && allowedOrigins.length > 0) {
    for (const item of allowedOrigins) {
      const p = item.trim().toLowerCase().replace(/\/$/, "");
      if (p === "*") return true;
      if (p === normalized) return true;
    }
    return false;
  }

  // Fallback when no explicit allowlist is configured: require exact same-origin match with Host.
  if (!hostHeader) return false;
  return parsed.host.toLowerCase() === hostHeader.toLowerCase();
}

export function getClientIp(req, trustProxy) {
  if (trustProxy) {
    const cf = req.headers["cf-connecting-ip"];
    if (typeof cf === "string" && cf.trim()) return cf.trim();
    const xff = req.headers["x-forwarded-for"];
    if (typeof xff === "string" && xff.trim()) {
      return xff.split(",")[0].trim();
    }
  }
  return req.socket.remoteAddress || "unknown";
}

function rejectHttp(socket, status, text) {
  socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

/**
 * Attach a hardened Wisp v1 WebSocket server to an existing Node HTTP server.
 */
export function attachWispServer(httpServer, userConfig = {}) {
  const config = {
    mountPath: userConfig.mountPath ?? "/wisp/",
    allowedOrigins: userConfig.allowedOrigins ?? [],
    allowedHosts: userConfig.allowedHosts ?? DEFAULT_ALLOWED_HOSTS,
    allowedPorts: new Set(userConfig.allowedPorts ?? [80, 443]),
    allowUdp: Boolean(userConfig.allowUdp ?? false),
    allowPrivate: Boolean(userConfig.allowPrivate ?? false),
    trustProxy: Boolean(userConfig.trustProxy ?? false),
    maxConns: userConfig.maxConns ?? 100,
    maxConnsPerIp: userConfig.maxConnsPerIp ?? 4,
    rateLimitPerMin: userConfig.rateLimitPerMin ?? 30,
    maxStreamsPerClient: userConfig.maxStreamsPerClient ?? 48,
    maxWsPayload: userConfig.maxWsPayload ?? 1024 * 1024,
    idleTimeoutMs: userConfig.idleTimeoutMs ?? 120_000,
    heartbeatMs: userConfig.heartbeatMs ?? 30_000,
    maxBytesPerConn: userConfig.maxBytesPerConn ?? 0, // 0 = unlimited
    log: userConfig.log ?? (() => {}),
  };

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: config.maxWsPayload,
  });

  const connsByIp = new Map();
  const rateByIp = new Map(); // ip -> number[] timestamps in last 60s
  let totalConns = 0;

  function checkRateLimit(ip) {
    if (config.rateLimitPerMin <= 0) return true;
    const now = Date.now();
    const cutoff = now - 60_000;
    const list = (rateByIp.get(ip) ?? []).filter((t) => t > cutoff);
    if (list.length >= config.rateLimitPerMin) {
      rateByIp.set(ip, list);
      return false;
    }
    list.push(now);
    rateByIp.set(ip, list);
    return true;
  }

  // Periodic cleanup of stale rate-limit buckets + WebSocket keepalive heartbeat.
  const sweepTimer = setInterval(() => {
    const cutoff = Date.now() - 60_000;
    for (const [ip, list] of rateByIp) {
      const kept = list.filter((t) => t > cutoff);
      if (kept.length === 0) rateByIp.delete(ip);
      else rateByIp.set(ip, kept);
    }
    for (const ws of wss.clients) {
      if (ws._isAlive === false) {
        ws.terminate();
        continue;
      }
      ws._isAlive = false;
      try {
        ws.ping();
      } catch {}
    }
  }, config.heartbeatMs);
  sweepTimer.unref();

  async function resolveTarget(host) {
    if (!host || host.length > 255 || /[\s\u0000-\u001f\u007f]/.test(host)) {
      return { reason: 0x41 };
    }
    const cleanHost = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
    if (!matchAllowedHost(cleanHost, config.allowedHosts)) {
      return { reason: 0x41 };
    }

    const ipFamily = net.isIP(cleanHost);
    if (ipFamily === 4 || ipFamily === 6) {
      if (!config.allowPrivate && isBlockedIp(cleanHost)) {
        return { reason: 0x41 };
      }
      return { address: cleanHost, family: ipFamily };
    }

    let results;
    try {
      results = await dns.lookup(cleanHost, { all: true, verbatim: true });
    } catch (err) {
      return { reason: mapErrorReason(err) };
    }
    if (!results.length) return { reason: 0x42 };

    if (!config.allowPrivate) {
      for (const r of results) {
        if (isBlockedIp(r.address)) return { reason: 0x41 };
      }
    }
    const preferred = results.find((r) => r.family === 4) ?? results[0];
    return { address: preferred.address, family: preferred.family === 6 ? 6 : 4 };
  }

  function handleClient(ws, clientIp) {
    ws._isAlive = true;
    ws.on("pong", () => {
      ws._isAlive = true;
    });

    const streams = new Map();
    let bytesTransferred = 0;

    const send = (buf, cb) => {
      if (ws.readyState === ws.OPEN) ws.send(buf, cb);
    };

    const accountBytes = (n) => {
      if (config.maxBytesPerConn <= 0) return true;
      bytesTransferred += n;
      if (bytesTransferred > config.maxBytesPerConn) {
        config.log(`[wisp] closing ${clientIp}: exceeded byte cap (${config.maxBytesPerConn})`);
        ws.close(1008, "Byte limit exceeded");
        return false;
      }
      return true;
    };

    // Wisp v1 server handshake: announce initial per-stream credit on stream 0.
    send(makeContinue(0, INITIAL_CREDIT));

    ws.on("message", (raw) => {
      const buf = Buffer.isBuffer(raw)
        ? raw
        : Array.isArray(raw)
          ? Buffer.concat(raw)
          : Buffer.from(raw);
      if (buf.length < 5) return;

      const type = buf[0];
      const streamId = buf.readUInt32LE(1);
      const payload = buf.subarray(5);

      if (type === PKT_CONNECT) {
        if (payload.length < 4 || streams.has(streamId) || streams.size >= config.maxStreamsPerClient) {
          send(makeClose(streamId, 0x41));
          return;
        }
        const streamType = payload[0];
        const port = payload.readUInt16LE(1);
        const host = payload.subarray(3).toString("utf8");

        if (streamType === STREAM_UDP && !config.allowUdp) {
          send(makeClose(streamId, 0x41));
          return;
        }
        if (
          (streamType !== STREAM_TCP && streamType !== STREAM_UDP) ||
          port < 1 ||
          port > 65535 ||
          (config.allowedPorts.size > 0 && !config.allowedPorts.has(port))
        ) {
          send(makeClose(streamId, 0x41));
          return;
        }

        let closed = false;
        let pendingBytes = 0;
        const pending = [];
        let delegate = null;

        const abort = (reason, notify = true) => {
          if (closed) return;
          closed = true;
          pending.length = 0;
          streams.delete(streamId);
          delegate?.close();
          delegate = null;
          if (notify) send(makeClose(streamId, reason));
        };

        const entry = {
          write(data) {
            if (closed) return;
            if (!accountBytes(data.length)) return;
            if (delegate) {
              delegate.write(data);
              return;
            }
            if (pendingBytes + data.length > MAX_PENDING_BYTES) {
              abort(0x03);
              return;
            }
            pendingBytes += data.length;
            pending.push(Buffer.from(data));
          },
          close() {
            abort(0x02, false);
          },
        };
        streams.set(streamId, entry);

        void resolveTarget(host).then((resolved) => {
          if (closed) return;
          if ("reason" in resolved) {
            abort(resolved.reason);
            return;
          }

          if (streamType === STREAM_TCP) {
            let pendingAck = 0;
            const sock = net.createConnection({
              host: resolved.address,
              port,
              family: resolved.family,
            });
            sock.setNoDelay(true);
            sock.setTimeout(config.idleTimeoutMs, () => abort(0x43));

            sock.on("data", (chunk) => {
              if (closed) return;
              if (!accountBytes(chunk.length)) {
                sock.destroy();
                return;
              }
              for (let off = 0; off < chunk.length; off += MAX_CHUNK) {
                const slice = chunk.subarray(off, off + MAX_CHUNK);
                send(makePacket(PKT_DATA, streamId, slice), () => {
                  if (!closed && sock.isPaused() && ws.bufferedAmount < LOW_WATER_WS) {
                    sock.resume();
                  }
                });
              }
              if (ws.bufferedAmount > HIGH_WATER_WS) {
                sock.pause();
              }
            });
            sock.on("end", () => abort(0x02));
            sock.on("error", (err) => abort(mapErrorReason(err)));
            sock.on("close", () => abort(0x02));

            delegate = {
              write(data) {
                if (closed) return;
                sock.write(data, () => {
                  if (closed) return;
                  pendingAck++;
                  if (pendingAck >= 32 || sock.writableLength === 0) {
                    pendingAck = 0;
                    send(makeContinue(streamId, INITIAL_CREDIT));
                  }
                });
              },
              close() {
                sock.destroy();
              },
            };
          } else {
            const udp = dgram.createSocket(resolved.family === 6 ? "udp6" : "udp4");
            let idleTimer = setTimeout(() => abort(0x43), config.idleTimeoutMs);
            const bumpIdle = () => {
              clearTimeout(idleTimer);
              idleTimer = setTimeout(() => abort(0x43), config.idleTimeoutMs);
            };

            udp.on("message", (msg) => {
              if (closed) return;
              bumpIdle();
              if (!accountBytes(msg.length)) return;
              send(makePacket(PKT_DATA, streamId, msg));
            });
            udp.on("error", (err) => abort(mapErrorReason(err)));

            delegate = {
              write(data) {
                if (closed) return;
                bumpIdle();
                udp.send(data, port, resolved.address);
              },
              close() {
                clearTimeout(idleTimer);
                try {
                  udp.close();
                } catch {}
              },
            };
          }

          for (const chunk of pending) {
            if (closed) break;
            delegate.write(chunk);
          }
          pending.length = 0;
        });
      } else if (type === PKT_DATA) {
        streams.get(streamId)?.write(payload);
      } else if (type === PKT_CLOSE) {
        streams.get(streamId)?.close();
      }
    });

    ws.on("close", () => {
      for (const s of streams.values()) s.close();
      streams.clear();
      totalConns = Math.max(0, totalConns - 1);
      const count = (connsByIp.get(clientIp) ?? 1) - 1;
      if (count <= 0) connsByIp.delete(clientIp);
      else connsByIp.set(clientIp, count);
    });
  }

  const normalizedMount = config.mountPath.replace(/\/$/, "") || "/";

  httpServer.on("upgrade", (req, socket, head) => {
    const pathname = (req.url ?? "").split("?")[0];
    const matchRoot = normalizedMount === "/" && pathname === "/";
    const matchPath =
      normalizedMount !== "/" && (pathname === normalizedMount || pathname === `${normalizedMount}/`);
    if (!matchRoot && !matchPath) {
      rejectHttp(socket, 404, "Not Found");
      return;
    }

    if (!isOriginAllowed(req.headers.origin, req.headers.host, config.allowedOrigins)) {
      rejectHttp(socket, 403, "Forbidden");
      return;
    }

    const clientIp = getClientIp(req, config.trustProxy);
    const ipCount = connsByIp.get(clientIp) ?? 0;
    if (totalConns >= config.maxConns || ipCount >= config.maxConnsPerIp || !checkRateLimit(clientIp)) {
      rejectHttp(socket, 429, "Too Many Requests");
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      totalConns++;
      connsByIp.set(clientIp, ipCount + 1);
      handleClient(ws, clientIp);
    });
  });

  return {
    wss,
    stats: () => ({ totalConns, uniqueIps: connsByIp.size }),
    close() {
      clearInterval(sweepTimer);
      for (const ws of wss.clients) {
        try {
          ws.close(1001, "Server shutting down");
        } catch {}
      }
      wss.close();
    },
  };
}
