import { describe, expect, test } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { ready } from "../src/checkout.ts";

describe("harness-artifacts-directory", () => {
  test("harness-artifacts-directory", () => {
    const root = mkdtempSync(join(tmpdir(), "root-"));
    spawnSync("git", ["init", "-q", root]); spawnSync("git", ["-C", root, "-c", "user.email=a@b.c", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "x"]);
    const head = spawnSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
    mkdirSync(join(root, ".thenetwork"), { recursive: true });
    writeFileSync(join(root, ".thenetwork", "ready.json"), JSON.stringify({ commit: head, packages: ["@elizaos/core", "@elizaos/plugin-network"] }));
    for (const rel of ["packages/core", "packages/plugin-network"]) { mkdirSync(join(root, rel, "dist", "src", "index.js"), { recursive: true }); writeFileSync(join(root, rel, "dist", "src", "index.d.ts"), "x"); }
    const at = { repo: root, linkPath: join(root, ".eliza"), root, remote: "x", branch: "develop", commit: head } as never;
    expect(ready(at)).toBe(false);
    for (const rel of ["packages/core", "packages/plugin-network"]) { rmSync(join(root, rel, "dist", "src", "index.js"), { recursive: true }); writeFileSync(join(root, rel, "dist", "src", "index.js"), "x"); }
    expect(ready(at)).toBe(true);
  });
});
