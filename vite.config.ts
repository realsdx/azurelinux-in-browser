import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { defineConfig, type Plugin } from "vite";
import { attachWispServer } from "./scripts/wisp-server.ts";

const DIST_DIR = path.resolve(import.meta.dirname, "dist");

function serveRangeFile(req: IncomingMessage, res: ServerResponse, filePath: string, immutable: boolean) {
  const st = statSync(filePath);
  const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
  const isJson = filePath.endsWith(".json");

  res.setHeader("Content-Type", isJson ? "application/json; charset=utf-8" : "application/octet-stream");
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("ETag", etag);
  res.setHeader("Last-Modified", st.mtime.toUTCString());
  res.setHeader("Cache-Control", immutable ? "public, max-age=31536000, immutable" : "no-cache");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");

  if (req.method === "HEAD") {
    res.setHeader("Content-Length", String(st.size));
    res.statusCode = 200;
    res.end();
    return;
  }

  const range = req.headers.range;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (!m) {
      res.statusCode = 416;
      res.setHeader("Content-Range", `bytes */${st.size}`);
      res.end();
      return;
    }
    let start = m[1] ? Number(m[1]) : 0;
    let end = m[2] ? Number(m[2]) : st.size - 1;
    if (!m[1] && m[2]) {
      start = Math.max(0, st.size - Number(m[2]));
      end = st.size - 1;
    }
    if (start >= st.size || start > end) {
      res.statusCode = 416;
      res.setHeader("Content-Range", `bytes */${st.size}`);
      res.end();
      return;
    }
    end = Math.min(end, st.size - 1);
    res.statusCode = 206;
    res.setHeader("Content-Range", `bytes ${start}-${end}/${st.size}`);
    res.setHeader("Content-Length", String(end - start + 1));
    createReadStream(filePath, { start, end }).pipe(res);
    return;
  }

  res.statusCode = 200;
  res.setHeader("Content-Length", String(st.size));
  createReadStream(filePath).pipe(res);
}

function azureLinuxDevPlugin(): Plugin {
  let distroBaseUrl = "";
  let isBuild = false;
  const srcKernelWasm = path.resolve(import.meta.dirname, "node_modules", "unkernel", "dist", "unkernel.wasm");
  const gzKernelPath = path.resolve(import.meta.dirname, ".cache", "unkernel.wasm.gz");

  const attach = (middlewares: { use: Function }, httpServer: Server | null) => {
    middlewares.use((req: IncomingMessage, res: ServerResponse, next: () => void) => {
      // Required for SharedArrayBuffer (SMP multi-CPU + worker shared rings) & OPFS.
      res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
      res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");

      const pathname = (req.url ?? "").split("?")[0];
      if (!pathname.startsWith("/distros/")) return next();
      const rel = pathname.slice("/distros/".length);
      const image = /^azurelinux(?:-([0-9a-f]{16}))?\.erofs$/.exec(rel);
      const toolArchive = /^tools\/([a-z0-9-]+)-v[0-9.]+(?:-([0-9a-f]{16}))?-linux-arm64\.gz$/.exec(rel);
      const isToolsJson = rel === "tools/tools.json";
      if (rel !== "distros.json" && !image && !isToolsJson && !toolArchive) {
        res.statusCode = 404;
        res.end(`Not found: ${pathname}`);
        return;
      }
      let filePath = path.join(DIST_DIR, rel);
      // Map content-hashed /distros/azurelinux-<hash>.erofs -> dist/azurelinux.erofs only when hash matches distros.json.
      if (image?.[1] && !existsSync(filePath)) {
        const indexPath = path.join(DIST_DIR, "distros.json");
        if (existsSync(indexPath)) {
          try {
            const parsed = JSON.parse(readFileSync(indexPath, "utf8")) as { distros?: Array<{ hashedFile?: string }> };
            const fast = Array.isArray(parsed?.distros) ? parsed.distros[0] : undefined;
            if (fast?.hashedFile === rel) filePath = path.join(DIST_DIR, "azurelinux.erofs");
          } catch {
            // Ignore malformed or mid-write distros.json; falls through to 404.
          }
        }
      }
      // Map content-hashed /distros/tools/<tool>-vX-<hash>-linux-arm64.gz -> dist/tools/<file> when hash matches tools.json.
      if (toolArchive?.[2] && !existsSync(filePath)) {
        const toolsManifestPath = path.join(DIST_DIR, "tools", "tools.json");
        if (existsSync(toolsManifestPath)) {
          try {
            const parsed = JSON.parse(readFileSync(toolsManifestPath, "utf8")) as {
              tools?: Record<string, { file?: string; hashedFile?: string }>;
            };
            const baseName = rel.slice("tools/".length);
            const entry = parsed?.tools?.[toolArchive[1]];
            if (entry?.hashedFile === baseName && entry.file && !entry.file.includes("/") && !entry.file.includes("..")) {
              filePath = path.join(DIST_DIR, "tools", entry.file);
            }
          } catch {
            // Ignore malformed or mid-write tools.json; falls through to 404.
          }
        }
      }
      if (!existsSync(filePath)) {
        res.statusCode = 404;
        res.end(`Not found: ${pathname}. Run 'pnpm build:image' first.`);
        return;
      }
      serveRangeFile(req, res, filePath, Boolean(image?.[1] || toolArchive?.[2]));
    });

    if (httpServer) {
      attachWispServer(httpServer, "/wisp/");
    }
  };

  return {
    name: "azurelinux-unkernel",
    configResolved(config) {
      distroBaseUrl = (config.env.VITE_DISTRO_BASE_URL ?? process.env.VITE_DISTRO_BASE_URL ?? "").trim();
      isBuild = config.command === "build";
    },
    buildStart() {
      // Pre-gzip unkernel.wasm (~13.3 MB -> ~5.0 MB) before Rollup asset hashing so static hosts
      // (e.g. Cloudflare Workers Assets, which skips edge caching above 10 MiB) serve it as an
      // immutable cache HIT with exact Content-Length, and index-*.js gets a fresh content hash.
      // unkernel's loadKernelModule() auto-decompresses gzip magic bytes natively via DecompressionStream.
      if (!isBuild || !existsSync(srcKernelWasm)) return;
      const srcMtime = statSync(srcKernelWasm).mtimeMs;
      if (!existsSync(gzKernelPath) || statSync(gzKernelPath).mtimeMs < srcMtime) {
        mkdirSync(path.dirname(gzKernelPath), { recursive: true });
        writeFileSync(gzKernelPath, gzipSync(readFileSync(srcKernelWasm), { level: 9 }));
      }
    },
    transform(code, id) {
      if (!isBuild) return null;
      const normId = id.replace(/\\/g, "/");
      if (!normId.endsWith("/node_modules/unkernel/dist/web.mjs")) return null;
      const needle = 'new URL("./unkernel.wasm", import.meta.url)';
      if (!code.includes(needle) || !existsSync(gzKernelPath)) return null;
      let rel = path.relative(path.dirname(id), gzKernelPath).replace(/\\/g, "/");
      if (!rel.startsWith(".")) rel = `./${rel}`;
      return {
        code: code.replace(needle, `new URL(${JSON.stringify(rel)}, import.meta.url)`),
        map: null,
      };
    },
    transformIndexHtml() {
      if (!distroBaseUrl || !/^https?:\/\//i.test(distroBaseUrl)) return [];
      try {
        const origin = new URL(distroBaseUrl).origin;
        return [
          {
            tag: "link",
            attrs: { rel: "preconnect", href: origin, crossorigin: "" },
            injectTo: "head",
          },
        ];
      } catch {
        return [];
      }
    },
    configureServer(server) {
      attach(server.middlewares, server.httpServer as Server | null);
    },
    configurePreviewServer(server) {
      attach(server.middlewares, server.httpServer as Server | null);
    },
  };
}

export default defineConfig({
  server: {
    host: "127.0.0.1",
    port: 5173,
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
    },
    watch: {
      ignored: ["**/.cache/**", "**/dist/**", "**/dist-web/**"],
    },
  },
  optimizeDeps: {
    exclude: ["unkernel"],
  },
  worker: {
    format: "es",
  },
  build: {
    target: "esnext",
    outDir: "dist-web",
  },
  plugins: [azureLinuxDevPlugin()],
});
