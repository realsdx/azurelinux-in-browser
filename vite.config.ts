import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import path from "node:path";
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
  const attach = (middlewares: { use: Function }, httpServer: Server | null) => {
    middlewares.use((req: IncomingMessage, res: ServerResponse, next: () => void) => {
      // Required for SharedArrayBuffer (SMP multi-CPU + worker shared rings) & OPFS.
      res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
      res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");

      const pathname = (req.url ?? "").split("?")[0];
      if (!pathname.startsWith("/distros/")) return next();
      const rel = pathname.slice("/distros/".length);
      const image = /^azurelinux(?:-([0-9a-f]{16}))?\.erofs$/.exec(rel);
      if (rel !== "distros.json" && !image) {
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
      if (!existsSync(filePath)) {
        res.statusCode = 404;
        res.end(`Not found: ${pathname}. Run 'pnpm build:image' first.`);
        return;
      }
      serveRangeFile(req, res, filePath, Boolean(image?.[1]));
    });

    if (httpServer) {
      attachWispServer(httpServer, "/wisp/");
    }
  };

  return {
    name: "azurelinux-unkernel",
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
