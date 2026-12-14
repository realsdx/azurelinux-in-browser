#!/usr/bin/env node
/**
 * Standalone hardened Wisp v1 WebSocket proxy server.
 *
 * Configure with environment variables (see wisp/.env.example and wisp/README.md).
 */
import http from "node:http";
import { attachWispServer, DEFAULT_ALLOWED_HOSTS } from "./wisp.mjs";

function parseList(raw, fallback) {
  if (raw === undefined) return fallback;
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function parsePorts(raw, fallback) {
  if (raw === undefined) return fallback;
  if (raw.trim() === "*") return [];
  return raw
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n >= 1 && n <= 65535);
}

function parseIntEnv(raw, fallback) {
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

const PORT = parseIntEnv(process.env.PORT, 6001);
const HOST = process.env.HOST || "0.0.0.0";
const MOUNT_PATH = process.env.WISP_PATH || "/";
const ALLOWED_ORIGINS = parseList(process.env.WISP_ALLOWED_ORIGINS, []);
const ALLOWED_HOSTS = parseList(process.env.WISP_ALLOW_HOSTS, DEFAULT_ALLOWED_HOSTS);
const ALLOWED_PORTS = parsePorts(process.env.WISP_ALLOWED_PORTS, [80, 443]);
const ALLOW_UDP = process.env.WISP_ALLOW_UDP === "1";
const ALLOW_PRIVATE = process.env.WISP_ALLOW_PRIVATE === "1";
const TRUST_PROXY = process.env.WISP_TRUST_PROXY === "1";
const MAX_CONNS = parseIntEnv(process.env.WISP_MAX_CONNS, 100);
const MAX_CONNS_PER_IP = parseIntEnv(process.env.WISP_MAX_CONNS_PER_IP, 4);
const RATE_LIMIT_PER_MIN = parseIntEnv(process.env.WISP_RATE_LIMIT_PER_MIN, 30);
const MAX_STREAMS = parseIntEnv(process.env.WISP_MAX_STREAMS, 48);
const MAX_BYTES_PER_CONN = parseIntEnv(process.env.WISP_MAX_BYTES_PER_CONN, 0);

const server = http.createServer((req, res) => {
  const pathname = (req.url ?? "").split("?")[0];
  if (pathname === "/healthz" || pathname === "/health") {
    const stats = wisp.stats();
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true, connections: stats.totalConns }));
    return;
  }
  res.writeHead(426, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Wisp v1 WebSocket endpoint. Connect with a Wisp client.\n");
});

const wisp = attachWispServer(server, {
  mountPath: MOUNT_PATH,
  allowedOrigins: ALLOWED_ORIGINS,
  allowedHosts: ALLOWED_HOSTS,
  allowedPorts: ALLOWED_PORTS,
  allowUdp: ALLOW_UDP,
  allowPrivate: ALLOW_PRIVATE,
  trustProxy: TRUST_PROXY,
  maxConns: MAX_CONNS,
  maxConnsPerIp: MAX_CONNS_PER_IP,
  rateLimitPerMin: RATE_LIMIT_PER_MIN,
  maxStreamsPerClient: MAX_STREAMS,
  maxBytesPerConn: MAX_BYTES_PER_CONN,
  log: (msg) => console.error(msg),
});

server.listen(PORT, HOST, () => {
  console.log(`Wisp v1 server listening on http://${HOST}:${PORT}${MOUNT_PATH}`);
  console.log(
    `  origins : ${ALLOWED_ORIGINS.length ? ALLOWED_ORIGINS.join(", ") : "(same-origin only)"}`,
  );
  console.log(`  hosts   : ${ALLOWED_HOSTS.join(", ")}`);
  console.log(`  ports   : ${ALLOWED_PORTS.length ? ALLOWED_PORTS.join(", ") : "(any)"}`);
  console.log(`  udp     : ${ALLOW_UDP ? "enabled" : "disabled"}`);
  console.log(`  private : ${ALLOW_PRIVATE ? "allowed" : "blocked"}`);
});

function shutdown(signal) {
  console.log(`Received ${signal}, shutting down...`);
  wisp.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
