import { describe, expect, test } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { ready } from "../src/checkout.ts";

describe("harness-artifacts-package-json-symlink", () => {
  test("harness-artifacts-package-json-symlink", () => {
    const root = mkdtempSync(join(tmpdir(), "root-")); spawnSync("git", ["init", "-q", root]); spawnSync("git", ["-C", root, "-c", "user.email=a@b.c", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "x"]); const head = spawnSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim(); const names: Record<string, string> = { "packages/core": "@elizaos/core", "packages/plugin-network": "@elizaos/plugin-network" }; for (const rel of Object.keys(names)) { mkdirSync(join(root, rel, "dist", "src"), { recursive: true }); writeFileSync(join(root, rel, "package.json"), JSON.stringify({ name: names[rel] })); writeFileSync(join(root, rel, "dist", "src", "index.js"), "x"); writeFileSync(join(root, rel, "dist", "src", "index.d.ts"), "x"); } mkdirSync(join(root, ".thenetwork"), { recursive: true }); writeFileSync(join(root, ".thenetwork", "ready.json"), JSON.stringify({ commit: head, packages: ["@elizaos/core", "@elizaos/plugin-network"] })); expect(ready({ root, commit: head } as never)).toBe(true);
    const elsewhere = join(root, "elsewhere.json"); writeFileSync(elsewhere, JSON.stringify({ name: "@elizaos/core" })); rmSync(join(root, "packages", "core", "package.json")); symlinkSync(elsewhere, join(root, "packages", "core", "package.json")); expect(ready({ root, commit: head } as never)).toBe(false);
  });
});
