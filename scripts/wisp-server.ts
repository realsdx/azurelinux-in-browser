import dgram from "node:dgram";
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

interface ActiveStream {
  write(data: Uint8Array): void;
  close(): void;
}

function handleClient(ws: WebSocket) {
  const streams = new Map<number, ActiveStream>();
  const send = (buf: Buffer) => {
    if (ws.readyState === ws.OPEN) ws.send(buf);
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
      if (payload.length < 4 || streams.has(streamId)) {
        send(makeClose(streamId, 0x41));
        return;
      }
      const streamType = payload[0];
      const port = payload.readUInt16LE(1);
      const host = payload.subarray(3).toString("utf8");

      if (streamType === STREAM_TCP) {
        let closed = false;
        let pendingAck = 0;
        const sock = net.createConnection({ host, port });
        // Avoid 40ms Nagle delays on TLS handshakes (SymCrypt) and small HTTP writes.
        sock.setNoDelay(true);

        const finish = (reason: number) => {
          if (closed) return;
          closed = true;
          streams.delete(streamId);
          sock.destroy();
          send(makeClose(streamId, reason));
        };

        sock.on("data", (chunk: Buffer) => {
          for (let off = 0; off < chunk.length; off += MAX_CHUNK) {
            send(makePacket(PKT_DATA, streamId, chunk.subarray(off, off + MAX_CHUNK)));
          }
        });
        sock.on("end", () => finish(0x02));
        sock.on("error", (err) => finish(mapErrorReason(err)));
        sock.on("close", () => finish(0x02));

        streams.set(streamId, {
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
            if (closed) return;
            closed = true;
            streams.delete(streamId);
            sock.destroy();
          },
        });
      } else if (streamType === STREAM_UDP) {
        let closed = false;
        const udp = dgram.createSocket("udp4");
        const finish = (reason: number) => {
          if (closed) return;
          closed = true;
          streams.delete(streamId);
          try {
            udp.close();
          } catch {}
          send(makeClose(streamId, reason));
        };
        udp.on("message", (msg) => {
          if (!closed) send(makePacket(PKT_DATA, streamId, msg));
        });
        udp.on("error", (err) => finish(mapErrorReason(err)));

        streams.set(streamId, {
          write(data) {
            if (!closed) udp.send(data, port, host);
          },
          close() {
            if (closed) return;
            closed = true;
            streams.delete(streamId);
            try {
              udp.close();
            } catch {}
          },
        });
      } else {
        send(makeClose(streamId, 0x41));
      }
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
  const wss = new WebSocketServer({ noServer: true });
  wss.on("connection", handleClient);

  httpServer.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const pathname = (req.url ?? "").split("?")[0];
    if (pathname !== mountPath && pathname !== mountPath.replace(/\/$/, "")) return;
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });
}
