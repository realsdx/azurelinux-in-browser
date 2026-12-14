import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { describe, it } from "node:test";
import { WebSocket } from "ws";
import { attachWispServer, isBlockedIp, isOriginAllowed, matchAllowedHost } from "./wisp.mjs";

function encodeConnect(streamId, streamType, host, port) {
  const h = Buffer.from(host, "utf8");
  const pkt = Buffer.alloc(5 + 3 + h.length);
  pkt[0] = 0x01;
  pkt.writeUInt32LE(streamId, 1);
  pkt[5] = streamType;
  pkt.writeUInt16LE(port, 6);
  h.copy(pkt, 8);
  return pkt;
}

function encodeData(streamId, data) {
  const body = Buffer.from(data);
  const pkt = Buffer.alloc(5 + body.length);
  pkt[0] = 0x02;
  pkt.writeUInt32LE(streamId, 1);
  body.copy(pkt, 5);
  return pkt;
}

async function startServer(opts = {}) {
  const server = http.createServer((req, res) => {
    if (req.url === "/healthz") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(426).end();
  });
  const wisp = attachWispServer(server, { mountPath: "/", ...opts });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    port,
    url: `ws://127.0.0.1:${port}/`,
    async close() {
      wisp.close();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function connectWs(url, origin) {
  return new Promise((resolve) => {
    const headers = origin ? { Origin: origin } : {};
    const ws = new WebSocket(url, { headers });
    ws.once("open", () => resolve({ ok: true, ws }));
    ws.once("unexpected-response", (_req, res) => resolve({ ok: false, status: res.statusCode }));
    ws.once("error", () => {});
  });
}

describe("wisp security helpers", () => {
  it("blocks private, loopback, link-local, metadata, and IPv4-mapped IPv6 addresses", () => {
    for (const ip of [
      "0.0.0.0",
      "127.0.0.1",
      "10.0.0.5",
      "172.16.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "224.0.0.1",
      "::",
      "::1",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "fc00::1",
      "fe80::1",
      "64:ff9b::127.0.0.1",
    ]) {
      assert.equal(isBlockedIp(ip), true, `expected blocked: ${ip}`);
    }
    for (const ip of ["1.1.1.1", "8.8.8.8", "13.107.213.58", "2606:4700:4700::1111"]) {
      assert.equal(isBlockedIp(ip), false, `expected allowed: ${ip}`);
    }
  });

  it("matches destination host allowlist without suffix-bypass bugs", () => {
    const list = ["packages.microsoft.com", "*.microsoft.com", "github.com"];
    assert.equal(matchAllowedHost("packages.microsoft.com", list), true);
    assert.equal(matchAllowedHost("mcr.microsoft.com", list), true);
    assert.equal(matchAllowedHost("github.com", list), true);
    assert.equal(matchAllowedHost("evilmicrosoft.com", list), false);
    assert.equal(matchAllowedHost("microsoft.com", ["*.microsoft.com"]), false);
    assert.equal(matchAllowedHost("example.com", list), false);
    assert.equal(matchAllowedHost("anything.example", ["*"]), true);
  });

  it("validates browser Origin allowlists strictly", () => {
    const allowed = ["https://azl.example.com", "http://localhost:5173"];
    assert.equal(isOriginAllowed("https://azl.example.com", "wisp.example.com", allowed), true);
    assert.equal(isOriginAllowed("http://localhost:5173", "wisp.example.com", allowed), true);
    assert.equal(isOriginAllowed("https://azl.example.com.evil.com", "wisp.example.com", allowed), false);
    assert.equal(isOriginAllowed(undefined, "wisp.example.com", allowed), false);
    assert.equal(isOriginAllowed("javascript://foo", "wisp.example.com", ["*"]), false);
  });
});

describe("wisp server runtime enforcement", () => {
  it("enforces Origin allowlist, destination host/port policy, SSRF protection, and UDP policy", async () => {
    const srv = await startServer({
      allowedOrigins: ["https://azl.example.com"],
      allowedHosts: ["packages.microsoft.com", "127.0.0.1"],
      allowedPorts: [443],
      allowUdp: false,
      allowPrivate: false,
    });
    try {
      const rMissing = await connectWs(srv.url);
      assert.equal(rMissing.ok, false);
      assert.equal(rMissing.status, 403);

      const rEvil = await connectWs(srv.url, "https://evil.example");
      assert.equal(rEvil.ok, false);
      assert.equal(rEvil.status, 403);

      const rOk = await connectWs(srv.url, "https://azl.example.com");
      assert.equal(rOk.ok, true);
      const { ws } = rOk;

      const closedReasons = new Map();
      ws.on("message", (d) => {
        const b = Buffer.from(d);
        if (b[0] === 0x04) closedReasons.set(b.readUInt32LE(1), b[5]);
      });

      // Stream 1: disallowed host
      ws.send(encodeConnect(1, 0x01, "example.com", 443));
      // Stream 2: disallowed port (SMTP 25)
      ws.send(encodeConnect(2, 0x01, "packages.microsoft.com", 25));
      // Stream 3: loopback SSRF even if host string is in allowedHosts
      ws.send(encodeConnect(3, 0x01, "127.0.0.1", 443));
      // Stream 4: UDP disabled
      ws.send(encodeConnect(4, 0x02, "packages.microsoft.com", 443));

      await new Promise((r) => setTimeout(r, 200));
      assert.equal(closedReasons.get(1), 0x41);
      assert.equal(closedReasons.get(2), 0x41);
      assert.equal(closedReasons.get(3), 0x41);
      assert.equal(closedReasons.get(4), 0x41);

      ws.close();
    } finally {
      await srv.close();
    }
  });

  it("enforces per-IP connection limits and proxies TCP traffic cleanly", async () => {
    // Local TCP echo server to test full end-to-end streaming without needing internet.
    const echo = net.createServer((sock) => sock.pipe(sock));
    await new Promise((resolve) => echo.listen(0, "127.0.0.1", resolve));
    const echoPort = echo.address().port;

    const srv = await startServer({
      allowedOrigins: ["https://azl.example.com"],
      allowedHosts: ["127.0.0.1"],
      allowedPorts: [echoPort],
      allowPrivate: true,
      maxConnsPerIp: 1,
    });

    try {
      const first = await connectWs(srv.url, "https://azl.example.com");
      assert.equal(first.ok, true);

      // Second concurrent connection from same IP must get 429.
      const second = await connectWs(srv.url, "https://azl.example.com");
      assert.equal(second.ok, false);
      assert.equal(second.status, 429);

      // Test pipelined CONNECT + DATA echo over stream 1.
      const received = [];
      first.ws.on("message", (d) => {
        const b = Buffer.from(d);
        if (b[0] === 0x02 && b.readUInt32LE(1) === 1) {
          received.push(b.subarray(5).toString("utf8"));
        }
      });

      first.ws.send(encodeConnect(1, 0x01, "127.0.0.1", echoPort));
      first.ws.send(encodeData(1, "hello-wisp"));

      await new Promise((r) => setTimeout(r, 200));
      assert.equal(received.join(""), "hello-wisp");

      first.ws.close();
    } finally {
      await srv.close();
      await new Promise((resolve) => echo.close(resolve));
    }
  });
});
