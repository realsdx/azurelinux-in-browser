import dgram from "node:dgram";
import dns from "node:dns/promises";
import type { IncomingMessage, Server } from "node:http";
import net from "node:net";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";

const PKT_CONNECT = 0x01;
const PKT_DATA = 0x02;
const PKT_CONTINUE = 0x03;
const PKT_CLOSE = 0x04;

const STREAM_TCP = 0x01;
const STREAM_UDP = 0x02;

const INITIAL_CREDIT = 256;
const MAX_CHUNK = 64 * 1024;
const MAX_STREAMS_PER_CLIENT = 64;
const MAX_WS_PAYLOAD = 1024 * 1024; // 1 MiB
const MAX_PENDING_BYTES = 256 * 1024; // Buffer cap while DNS lookup is in flight
const HIGH_WATER_WS = 4 * 1024 * 1024;
const LOW_WATER_WS = 1024 * 1024;
const SOCKET_IDLE_TIMEOUT_MS = 120_000;

const ALLOW_PRIVATE = process.env.WISP_ALLOW_PRIVATE === "1";

function makePacket(type: number, streamId: number, payload?: Uint8Array): Buffer {
  const buf = Buffer.allocUnsafe(5 + (payload ? payload.length : 0));
  buf[0] = type;
  buf.writeUInt32LE(streamId >>> 0, 1);
  if (payload) buf.set(payload, 5);
  return buf;
}

function makeContinue(streamId: number, credit: number): Buffer {
  const p = Buffer.allocUnsafe(4);
  p.writeUInt32LE(credit >>> 0, 0);
  return makePacket(PKT_CONTINUE, streamId, p);
}

function makeClose(streamId: number, reason: number): Buffer {
  return makePacket(PKT_CLOSE, streamId, Uint8Array.of(reason));
}

function mapErrorReason(err: NodeJS.ErrnoException): number {
  switch (err.code) {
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

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split(".");
  if (parts.length !== 4) return true;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = nums;
  if (a === 0) return true; // 0.0.0.0/8 (unspecified / current network)
  if (a === 10) return true; // 10.0.0.0/8 (RFC 1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT / Tailscale)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local & cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF protocol)
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return false;
}

function expandIpv6(ip: string): number[] | null {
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

  const groups = [...left, ...new Array<string>(missing).fill("0"), ...right];
  if (groups.length !== 8) return null;
  const words: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    words.push(parseInt(g, 16));
  }
  return words;
}

function isBlockedIpv6(ip: string): boolean {
  const words = expandIpv6(ip);
  if (!words) return true;
  const allZeroPrefix =
    words[0] === 0 && words[1] === 0 && words[2] === 0 && words[3] === 0 && words[4] === 0;
  // :: (unspecified) and ::1 (loopback)
  if (allZeroPrefix && words[5] === 0 && words[6] === 0 && (words[7] === 0 || words[7] === 1)) {
    return true;
  }
  // ::ffff:0:0/96 (IPv4-mapped) or ::ffff:0:0:0/96 (IPv4-translated)
  if (allZeroPrefix && words[5] === 0xffff) {
    const v4 = `${words[6] >> 8}.${words[6] & 0xff}.${words[7] >> 8}.${words[7] & 0xff}`;
    return isBlockedIpv4(v4);
  }
  // 64:ff9b::/96 (NAT64)
  if (words[0] === 0x0064 && words[1] === 0xff9b && words[2] === 0 && words[3] === 0 && words[4] === 0 && words[5] === 0) {
    const v4 = `${words[6] >> 8}.${words[6] & 0xff}.${words[7] >> 8}.${words[7] & 0xff}`;
    return isBlockedIpv4(v4);
  }
  // fc00::/7 (unique local / private)
  if ((words[0] & 0xfe00) === 0xfc00) return true;
  // fe80::/10 (link-local)
  if ((words[0] & 0xffc0) === 0xfe80) return true;
  // ff00::/8 (multicast)
  if ((words[0] & 0xff00) === 0xff00) return true;
  return false;
}

export function isBlockedIp(ip: string): boolean {
  const family = net.isIP(ip);
  if (family === 4) return isBlockedIpv4(ip);
  if (family === 6) return isBlockedIpv6(ip);
  return true;
}

async function resolveTarget(host: string): Promise<{ address: string; family: 4 | 6 } | { reason: number }> {
  if (!host || host.length > 255 || /[\s\u0000-\u001f\u007f]/.test(host)) {
    return { reason: 0x41 };
  }
  const cleanHost = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  const ipFamily = net.isIP(cleanHost);
  if (ipFamily === 4 || ipFamily === 6) {
    if (!ALLOW_PRIVATE && isBlockedIp(cleanHost)) {
      return { reason: 0x41 };
    }
    return { address: cleanHost, family: ipFamily };
  }

  let results: Array<{ address: string; family: number }>;
  try {
    results = await dns.lookup(cleanHost, { all: true, verbatim: true });
  } catch (err) {
    return { reason: mapErrorReason(err as NodeJS.ErrnoException) };
  }
  if (!results.length) return { reason: 0x42 };

  if (!ALLOW_PRIVATE) {
    for (const r of results) {
      if (isBlockedIp(r.address)) return { reason: 0x41 };
    }
  }
  const preferred = results.find((r) => r.family === 4) ?? results[0];
  return { address: preferred.address, family: preferred.family === 6 ? 6 : 4 };
}

function isSameOriginUpgrade(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  const host = req.headers.host;
  if (!origin || !host) return false;
  try {
    const u = new URL(origin);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    return u.host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}

interface ActiveStream {
  write(data: Uint8Array): void;
  close(): void;
}

function handleClient(ws: WebSocket) {
  const streams = new Map<number, ActiveStream>();
  const send = (buf: Buffer, cb?: () => void) => {
    if (ws.readyState === ws.OPEN) ws.send(buf, cb);
  };

  // Wisp v1 server handshake: announce per-stream packet credit on stream 0.
  send(makeContinue(0, INITIAL_CREDIT));

  ws.on("message", (raw: Buffer | ArrayBuffer | Buffer[]) => {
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
      if (payload.length < 4 || streams.has(streamId) || streams.size >= MAX_STREAMS_PER_CLIENT) {
        send(makeClose(streamId, 0x41));
        return;
      }
      const streamType = payload[0];
      const port = payload.readUInt16LE(1);
      const host = payload.subarray(3).toString("utf8");

      if (port < 1 || port > 65535 || (streamType !== STREAM_TCP && streamType !== STREAM_UDP)) {
        send(makeClose(streamId, 0x41));
        return;
      }

      // Register stream synchronously so pipelined PKT_DATA before DNS resolves is preserved.
      let closed = false;
      let pendingBytes = 0;
      const pending: Buffer[] = [];
      let delegate: ActiveStream | null = null;

      const abort = (reason: number, notify = true) => {
        if (closed) return;
        closed = true;
        pending.length = 0;
        streams.delete(streamId);
        delegate?.close();
        delegate = null;
        if (notify) send(makeClose(streamId, reason));
      };

      const entry: ActiveStream = {
        write(data) {
          if (closed) return;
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
          // Avoid 40ms Nagle delays on TLS handshakes (SymCrypt) and small HTTP writes.
          sock.setNoDelay(true);
          sock.setTimeout(SOCKET_IDLE_TIMEOUT_MS, () => abort(0x43));

          sock.on("data", (chunk: Buffer) => {
            if (closed) return;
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
          let idleTimer = setTimeout(() => abort(0x43), SOCKET_IDLE_TIMEOUT_MS);
          const bumpIdle = () => {
            clearTimeout(idleTimer);
            idleTimer = setTimeout(() => abort(0x43), SOCKET_IDLE_TIMEOUT_MS);
          };

          udp.on("message", (msg) => {
            if (closed) return;
            bumpIdle();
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

        // Flush any packets buffered while DNS lookup was in flight.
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
  });
}

export function attachWispServer(httpServer: Server, mountPath = "/wisp/"): void {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD });
  wss.on("connection", handleClient);

  httpServer.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const pathname = (req.url ?? "").split("?")[0];
    if (pathname !== mountPath && pathname !== mountPath.replace(/\/$/, "")) return;
    if (!isSameOriginUpgrade(req)) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });
}
