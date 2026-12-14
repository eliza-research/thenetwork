import { describe, expect, test } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { ready } from "../src/checkout.ts";

describe("harness-artifacts-symlink", () => {
  test("harness-artifacts-symlink", () => {
    const root = mkdtempSync(join(tmpdir(), "root-")); spawnSync("git", ["init", "-q", root]); spawnSync("git", ["-C", root, "-c", "user.email=a@b.c", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "x"]);
    const head = spawnSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
    for (const rel of ["packages/core", "packages/plugin-network"]) { mkdirSync(join(root, rel, "dist", "src"), { recursive: true }); writeFileSync(join(root, rel, "dist", "src", "index.d.ts"), "x"); }
    writeFileSync(join(root, "packages/plugin-network/dist/src/index.js"), "x"); const outside = join(root, "outside.js"); writeFileSync(outside, "x"); symlinkSync(outside, join(root, "packages/core/dist/src/index.js"));
    mkdirSync(join(root, ".thenetwork"), { recursive: true }); writeFileSync(join(root, ".thenetwork", "ready.json"), JSON.stringify({ commit: head, packages: ["@elizaos/core", "@elizaos/plugin-network"] }));
    expect(ready({ root, commit: head } as never)).toBe(false); rmSync(join(root, "packages/core/dist/src/index.js")); writeFileSync(join(root, "packages/core/dist/src/index.js"), "x"); expect(ready({ root, commit: head } as never)).toBe(true);
  });
});
