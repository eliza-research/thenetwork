// This snapshot includes the Network's Dafny generator fix (c14fc41b6).
// Pin both source and lockfile together until upstream ships the same compiler.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const commit = "b9990672adc34f3b512d74ccf5d123976edfce02";
const sha256 = "001f567f350bb6f8212c541a686eefb5223f8f4caf10921a87370536eba50d3a";
const root = resolve(import.meta.dirname, "../..");
const target = join(root, ".vibestack");
const stamp = join(target, ".source");

async function install() {
  if (existsSync(stamp) && readFileSync(stamp, "utf8") === sha256) return;
  const response = await fetch(`https://codeload.github.com/eliza-research/thenetwork/tar.gz/${commit}`, {
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) throw new Error(`Vibestack download failed (HTTP ${response.status})`);
  const archive = Buffer.from(await response.arrayBuffer());
  if (createHash("sha256").update(archive).digest("hex") !== sha256) {
    throw new Error("Vibestack archive checksum mismatch");
  }
  const staging = mkdtempSync(join(root, ".vibestack-"));
  try {
    execFileSync("tar", ["-xzf", "-", "-C", staging, "--strip-components=3", `thenetwork-${commit}/tools/vibestack`], { input: archive });
    writeFileSync(join(staging, ".source"), sha256);
    if (existsSync(target)) rmSync(target, { recursive: true, force: true });
    renameSync(staging, target);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

await install();
