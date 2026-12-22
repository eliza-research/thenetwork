// Upstream Vibestack v0.7.0 (includes the Dafny Event destructor disambiguation fix from c14fc41b6).
// Pin commit and archive SHA-256 together so `.vibestack/` is reproducible across checkouts and CI.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const commit = "3209673a4367e7f94ed0bfcbda56e5e0972c9afd";
const sha256 = "5978617e99c5e19952ad76e9a912f2e8e93d9f9474f73ceed74d465ee249a8e8";
const root = resolve(import.meta.dirname, "../..");
const target = join(root, ".vibestack");
const stamp = join(target, ".source");

async function install() {
  if (!existsSync(stamp) || readFileSync(stamp, "utf8") !== sha256) {
    const response = await fetch(`https://codeload.github.com/lalalune/vibestack/tar.gz/${commit}`, {
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) throw new Error(`Vibestack download failed (HTTP ${response.status})`);
    const archive = Buffer.from(await response.arrayBuffer());
    if (createHash("sha256").update(archive).digest("hex") !== sha256) {
      throw new Error("Vibestack archive checksum mismatch");
    }
    const staging = mkdtempSync(join(root, ".vibestack-"));
    try {
      execFileSync("tar", ["-xzf", "-", "-C", staging, "--strip-components=1", `vibestack-${commit}`], { input: archive });
      writeFileSync(join(staging, ".source"), sha256);
      if (existsSync(stamp)) rmSync(target, { recursive: true });
      renameSync(staging, target);
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }

  const args = process.argv.slice(2);
  if (args[0] === "--install") {
    const pnpmArgs = args.slice(1);
    execFileSync("corepack", ["pnpm@10.24.0", "install", "--frozen-lockfile", "--ignore-scripts", ...pnpmArgs], {
      cwd: target,
      stdio: "inherit",
    });
    execFileSync("corepack", ["pnpm@10.24.0", "--filter", "vibestack", "run", "build"], {
      cwd: target,
      stdio: "inherit",
    });
  }
}

await install();
