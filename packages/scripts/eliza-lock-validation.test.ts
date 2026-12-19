import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readLock } from "./eliza/checkout.ts";

const lockWith = (remote: string, branch = "develop") => {
  const root = mkdtempSync(join(tmpdir(), "eliza-lock-"));
  writeFileSync(join(root, "eliza.lock.json"), JSON.stringify({
    remote, branch, commit: "6c7bd66eb9b9b1671ba74018a3e752c635c98a55",
  }));
  return () => readLock(root);
};

describe("eliza lock git arguments", () => {
  it("refuses a git transport-helper remote", () => {
    expect(lockWith("ext::id>/tmp/pwn")).toThrow(/transport helpers/);
    expect(lockWith("fd::17")).toThrow(/transport helpers/);
  });

  it("refuses a branch that is a fetch refspec", () => {
    expect(lockWith("https://github.com/elizaOS/eliza.git", "develop:refs/heads/evil")).toThrow(/plain branch/);
    expect(lockWith("https://github.com/elizaOS/eliza.git", "+develop:refs/heads/evil")).toThrow(/plain branch/);
  });

  it("keeps plain remotes and branches", () => {
    expect(lockWith("https://github.com/elizaOS/eliza.git")().branch).toBe("develop");
    expect(lockWith("git@github.com:elizaOS/eliza.git", "feature/ok")().branch).toBe("feature/ok");
    expect(lockWith("/tmp/eliza")().remote).toBe("/tmp/eliza");
  });
});
