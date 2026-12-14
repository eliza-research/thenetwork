import { describe, expect, test } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepare } from "../src/checkout.ts";

describe("harness-lock-owner-shape", () => {
  test("harness-lock-owner-shape", async () => {
    const parent = mkdtempSync(join(tmpdir(), "lockshape-")); const root = join(parent, "eliza"); const lockDir = `${root}.building`; mkdirSync(lockDir, { recursive: true }); writeFileSync(join(lockDir, "owner.json"), JSON.stringify({ pid: process.pid, token: "", startedAt: Date.now() })); const old = new Date(Date.now() - 10_000); utimesSync(lockDir, old, old); const prevDir = process.env.NETWORK_ELIZA_DIR; const prevSource = process.env.NETWORK_ELIZA_SOURCE; process.env.NETWORK_ELIZA_DIR = root; process.env.NETWORK_ELIZA_SOURCE = join(parent, "missing-source"); await expect(prepare()).rejects.toThrow(/Command failed/); expect(existsSync(lockDir)).toBe(false);
    mkdirSync(lockDir, { recursive: true }); writeFileSync(join(lockDir, "owner.json"), JSON.stringify({ pid: process.pid, token: "live", startedAt: Date.now() })); utimesSync(lockDir, old, old); const pending = prepare(); await new Promise(resolve => setTimeout(resolve, 250)); expect(existsSync(join(lockDir, "owner.json"))).toBe(true); rmSync(lockDir, { recursive: true, force: true }); try { await expect(pending).rejects.toThrow(/Command failed/); } finally { if (prevDir === undefined) delete process.env.NETWORK_ELIZA_DIR; else process.env.NETWORK_ELIZA_DIR = prevDir; if (prevSource === undefined) delete process.env.NETWORK_ELIZA_SOURCE; else process.env.NETWORK_ELIZA_SOURCE = prevSource; }
  });
});
