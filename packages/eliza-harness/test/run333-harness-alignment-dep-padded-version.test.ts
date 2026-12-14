import { describe, expect, test } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { prepare } from "../src/checkout.ts";

describe("harness-alignment-dep-padded-version", () => {
  test("harness-alignment-dep-padded-version", async () => {
    const root = mkdtempSync(join(tmpdir(), "root-")); spawnSync("git", ["init", "-q", root]); spawnSync("git", ["-C", root, "-c", "user.email=a@b.c", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "x"]); const head = spawnSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim(); const names: Record<string, string> = { "packages/core": "@elizaos/core", "packages/plugin-network": "@elizaos/plugin-network" }; for (const rel of Object.keys(names)) { mkdirSync(join(root, rel, "dist", "src"), { recursive: true }); writeFileSync(join(root, rel, "package.json"), JSON.stringify({ name: names[rel] })); writeFileSync(join(root, rel, "dist", "src", "index.js"), "x"); writeFileSync(join(root, rel, "dist", "src", "index.d.ts"), "x"); } mkdirSync(join(root, ".thenetwork"), { recursive: true }); writeFileSync(join(root, ".thenetwork", "ready.json"), JSON.stringify({ commit: head, packages: ["@elizaos/core", "@elizaos/plugin-network"] })); const local = JSON.parse(readFileSync(new URL("../../core/package.json", import.meta.url), "utf8")) as { dependencies: Record<string, string> }; const prevDir = process.env.NETWORK_ELIZA_DIR; process.env.NETWORK_ELIZA_DIR = root; writeFileSync(join(root, "packages", "plugin-network", "package.json"), JSON.stringify({ name: "@elizaos/plugin-network", dependencies: { effect: ` ${local.dependencies.effect} `, "vibelang-runtime": "0.0.0-wrong" } })); await expect(prepare()).rejects.toThrow(/vibelang-runtime/);
    writeFileSync(join(root, "packages", "plugin-network", "package.json"), JSON.stringify({ name: "@elizaos/plugin-network", dependencies: { effect: "0.0.0-wrong", "vibelang-runtime": "0.0.0-wrong" } })); try { await expect(prepare()).rejects.toThrow(/"effect"/); } finally { if (prevDir === undefined) delete process.env.NETWORK_ELIZA_DIR; else process.env.NETWORK_ELIZA_DIR = prevDir; }
  });
});
