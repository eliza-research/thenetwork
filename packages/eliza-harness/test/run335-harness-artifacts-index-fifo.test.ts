import { describe, expect, test } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { ready } from "../src/checkout.ts";

describe("harness-artifacts-index-fifo", () => {
  test("harness-artifacts-index-fifo", () => {
    const root = mkdtempSync(join(tmpdir(), "root-")); spawnSync("git", ["init", "-q", root]); spawnSync("git", ["-C", root, "-c", "user.email=a@b.c", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "x"]); const head = spawnSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim(); mkdirSync(join(root, ".thenetwork"), { recursive: true }); writeFileSync(join(root, ".thenetwork", "ready.json"), JSON.stringify({ commit: head, packages: ["@elizaos/core", "@elizaos/plugin-network"] })); for (const rel of ["packages/core", "packages/plugin-network"]) { mkdirSync(join(root, rel, "dist", "src"), { recursive: true }); writeFileSync(join(root, rel, "package.json"), "{}"); writeFileSync(join(root, rel, "dist", "src", "index.js"), "x"); writeFileSync(join(root, rel, "dist", "src", "index.d.ts"), "x"); } rmSync(join(root, "packages", "core", "dist", "src", "index.js")); spawnSync("mkfifo", [join(root, "packages", "core", "dist", "src", "index.js")]); expect(ready({ root, commit: head } as never)).toBe(false);
    rmSync(join(root, "packages", "core", "dist", "src", "index.js")); writeFileSync(join(root, "packages", "core", "dist", "src", "index.js"), "x"); expect(ready({ root, commit: head } as never)).toBe(true);
  });
});
