import { describe, expect, test } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { ready } from "../src/checkout.ts";

describe("harness-ready-blank-root", () => {
  test("harness-ready-blank-root", () => {
    const root = mkdtempSync(join(tmpdir(), "root-"));
    spawnSync("git", ["init", "-q", root]); spawnSync("git", ["-C", root, "-c", "user.email=a@b.c", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "x"]);
    const head = spawnSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
    mkdirSync(join(root, ".thenetwork"), { recursive: true });
    writeFileSync(join(root, ".thenetwork", "ready.json"), JSON.stringify({ commit: head, packages: ["@elizaos/core", "@elizaos/plugin-network"] }));
    for (const rel of ["packages/core", "packages/plugin-network"]) { mkdirSync(join(root, rel, "dist", "src"), { recursive: true }); writeFileSync(join(root, rel, "dist", "src", "index.js"), "x"); writeFileSync(join(root, rel, "dist", "src", "index.d.ts"), "x"); }
    const cwd = process.cwd();
    process.chdir(root);
    try { expect(ready({ repo: root, linkPath: join(root, ".eliza"), root: "", remote: "x", branch: "develop", commit: head } as never)).toBe(false); } finally { process.chdir(cwd); }
    expect(ready({ repo: root, linkPath: join(root, ".eliza"), root, remote: "x", branch: "develop", commit: head } as never)).toBe(true);
  });
});
