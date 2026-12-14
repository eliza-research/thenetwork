import { describe, expect, test } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { ready } from "../src/checkout.ts";

describe("harness-stamp-unknown-keys", () => {
  test("harness-stamp-unknown-keys", () => {
    const root = mkdtempSync(join(tmpdir(), "root-")); spawnSync("git", ["init", "-q", root]); spawnSync("git", ["-C", root, "-c", "user.email=a@b.c", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "x"]); const head = spawnSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim(); for (const rel of ["packages/core", "packages/plugin-network"]) { mkdirSync(join(root, rel, "dist", "src"), { recursive: true }); writeFileSync(join(root, rel, "package.json"), "{}"); writeFileSync(join(root, rel, "dist", "src", "index.js"), "x"); writeFileSync(join(root, rel, "dist", "src", "index.d.ts"), "x"); } mkdirSync(join(root, ".thenetwork"), { recursive: true }); const stamp = (extra: Record<string, unknown> = {}) => writeFileSync(join(root, ".thenetwork", "ready.json"), JSON.stringify({ commit: head, packages: ["@elizaos/core", "@elizaos/plugin-network"], ...extra })); stamp(); expect(ready({ root, commit: head } as never)).toBe(true);
    stamp({ ready: true }); expect(ready({ root, commit: head } as never)).toBe(false); stamp(); expect(ready({ root, commit: head } as never)).toBe(true);
  });
});
