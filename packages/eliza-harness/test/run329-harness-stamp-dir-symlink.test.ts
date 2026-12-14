import { describe, expect, test } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { ready } from "../src/checkout.ts";

describe("harness-stamp-dir-symlink", () => {
  test("harness-stamp-dir-symlink", () => {
    const root = mkdtempSync(join(tmpdir(), "root-")); spawnSync("git", ["init", "-q", root]); spawnSync("git", ["-C", root, "-c", "user.email=a@b.c", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "x"]); const head = spawnSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim(); for (const rel of ["packages/core", "packages/plugin-network"]) { mkdirSync(join(root, rel, "dist", "src"), { recursive: true }); writeFileSync(join(root, rel, "dist", "src", "index.js"), "x"); writeFileSync(join(root, rel, "dist", "src", "index.d.ts"), "x"); } mkdirSync(join(root, ".thenetwork"), { recursive: true }); const stamp = (packages: unknown[]) => writeFileSync(join(root, ".thenetwork", "ready.json"), JSON.stringify({ commit: head, packages })); stamp(["@elizaos/core", "@elizaos/plugin-network"]); expect(ready({ root, commit: head } as never)).toBe(true);
    const elsewhere = mkdtempSync(join(tmpdir(), "stamp-")); writeFileSync(join(elsewhere, "ready.json"), JSON.stringify({ commit: head, packages: ["@elizaos/core", "@elizaos/plugin-network"] }));
    rmSync(join(root, ".thenetwork"), { recursive: true, force: true }); symlinkSync(elsewhere, join(root, ".thenetwork"), "dir");
    expect(ready({ root, commit: head } as never)).toBe(false);
  });
});
