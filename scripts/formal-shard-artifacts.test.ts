import { spawnSync } from "node:child_process";
import { describe, expect, test } from "vitest";

const script = new URL("./formal-shard-artifacts.py", import.meta.url).pathname;

describe("formal-shard-artifacts CLI", () => {
  test("malformed invocations print usage instead of crashing or ignoring operands", () => {
    const bad: string[][] = [
      [],
      ["bogus"],
      ["restore"],
      ["restore", "bundle", "extra"],
      ["stage", "out", "before", "extra"],
      ["--shard"],
      ["--shard", "1"],
      ["--shard", "x", "2", "restore", "bundle"],
      ["--shard", "0", "2", "restore", "bundle"],
      ["--shard", "3", "2", "restore", "bundle"],
      ["--shard", "1", "2", "--shard", "2", "2", "restore", "bundle"],
    ];
    for (const args of bad) {
      const run = spawnSync("python3", [script, ...args], { encoding: "utf8" });
      expect(run.status, args.join(" ")).not.toBe(0);
      expect(run.stderr, args.join(" ")).toContain("Usage: formal-shard-artifacts.py");
      expect(run.stderr, args.join(" ")).not.toContain("IndexError");
    }
  });
});
