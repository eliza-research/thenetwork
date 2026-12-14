import { describe, expect, test } from "vitest";
import { ready } from "../src/checkout.ts"; import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path"; import { spawnSync } from "node:child_process";

describe("harness-git-env-leak", () => {
  test("harness-git-env-leak", async () => {
    // setup: fabricate a stamp+artifacts root whose HEAD only matches via an ambient GIT_DIR repo
    const other = mkdtempSync(join(tmpdir(), "other-"));
    spawnSync("git", ["init", "-q", other]); spawnSync("git", ["-C", other, "-c", "user.email=a@b.c", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "x"]);
    const head = spawnSync("git", ["-C", other, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
    const root = mkdtempSync(join(tmpdir(), "root-"));
    mkdirSync(join(root, ".git")); mkdirSync(join(root, ".thenetwork"), { recursive: true });
    writeFileSync(join(root, ".thenetwork", "ready.json"), JSON.stringify({ commit: head, packages: ["@elizaos/core", "@elizaos/plugin-network"] }));
    for (const rel of ["packages/core", "packages/plugin-network"]) { mkdirSync(join(root, rel, "dist", "src"), { recursive: true }); writeFileSync(join(root, rel, "dist", "src", "index.js"), "x"); writeFileSync(join(root, rel, "dist", "src", "index.d.ts"), "x"); }
    process.env.GIT_DIR = join(other, ".git");
    const at = { repo: root, linkPath: join(root, ".eliza"), root, remote: "x", branch: "develop", commit: head } as never;
    expect(ready(at)).toBe(false);
    delete process.env.GIT_DIR;
  });
});
