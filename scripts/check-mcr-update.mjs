#!/usr/bin/env node
/**
 * Check mcr.microsoft.com/azurelinux/core:4 (arm64) for a newer release than guest/pins.json.
 *
 *   node scripts/check-mcr-update.mjs [--write]
 *
 * Prints JSON summary to stdout: { updated, currentTag, latestTag, manifestDigest, layerDigest, layerSize }.
 * With --write, updates guest/pins.json in place when a newer digest is found.
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const PINS_PATH = path.join(ROOT, "guest", "pins.json");
const writeChanges = process.argv.includes("--write");

const pins = JSON.parse(readFileSync(PINS_PATH, "utf8"));
const { registry, repository } = pins.oci;

async function fetchJson(url, accept) {
  const res = await fetch(url, { headers: accept ? { Accept: accept } : undefined });
  if (!res.ok) throw new Error(`GET ${url} failed: HTTP ${res.status}`);
  return { json: await res.json(), digest: res.headers.get("docker-content-digest") };
}

// 1. Resolve the arm64 child manifest from the floating :4 tag.
const { json: index } = await fetchJson(
  `${registry}/v2/${repository}/manifests/4`,
  "application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json",
);
const arm64Desc = (index.manifests ?? []).find(
  (m) => m.platform?.os === "linux" && m.platform?.architecture === "arm64",
);
if (!arm64Desc?.digest) {
  throw new Error("Could not find linux/arm64 manifest in azurelinux/core:4 index");
}

// 2. Fetch the arm64 manifest to get the layer digest and exact byte size.
const { json: manifest } = await fetchJson(
  `${registry}/v2/${repository}/manifests/${arm64Desc.digest}`,
  "application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json",
);
if (!Array.isArray(manifest.layers) || manifest.layers.length !== 1) {
  throw new Error(`Expected single-layer OCI image, got ${manifest.layers?.length ?? 0} layers`);
}
const layer = manifest.layers[0];
if (!layer?.digest || !Number.isInteger(layer.size)) {
  throw new Error("Invalid layer entry in OCI manifest");
}

// 3. Best-effort lookup of the exact dated arm64 tag (e.g. 4-2026121602-arm64).
let latestTag = "4";
try {
  const { json: tagList } = await fetchJson(`${registry}/v2/${repository}/tags/list`);
  const datedArm64 = (tagList.tags ?? [])
    .filter((t) => /^4-\d{10}-arm64$/.test(t))
    .sort()
    .reverse()
    .slice(0, 6);
  for (const tag of datedArm64) {
    const head = await fetch(`${registry}/v2/${repository}/manifests/${tag}`, {
      method: "HEAD",
      headers: {
        Accept: "application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json",
      },
    });
    if (head.ok && head.headers.get("docker-content-digest") === arm64Desc.digest) {
      latestTag = tag;
      break;
    }
  }
} catch {
  // Keep "4" if tag listing fails.
}

const updated =
  arm64Desc.digest !== pins.oci.manifestDigest || layer.digest !== pins.oci.layerDigest;

if (updated && writeChanges) {
  pins.oci = {
    ...pins.oci,
    tag: latestTag,
    manifestDigest: arm64Desc.digest,
    layerDigest: layer.digest,
    layerSize: layer.size,
  };
  writeFileSync(PINS_PATH, JSON.stringify(pins, null, 2) + "\n");
}

console.log(
  JSON.stringify(
    {
      updated,
      currentTag: pins.oci.tag,
      latestTag,
      manifestDigest: arm64Desc.digest,
      layerDigest: layer.digest,
      layerSize: layer.size,
    },
    null,
    2,
  ),
);
