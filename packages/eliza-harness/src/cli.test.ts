import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";

const cliPath = path.join(import.meta.dirname, "cli.ts");

function runCli(args: string[]) {
  return spawnSync(process.execPath, [cliPath, ...args], { encoding: "utf8" });
}

describe("eliza-harness CLI argument parsing", () => {
  it("prints usage for --help instead of preparing a checkout", () => {
    const result = runCli(["--help"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Usage: eliza-harness");
  });

  for (const args of [["--bogus"], ["--offline"], ["--link", "--pin"], ["--pin", "--pin"]]) {
    it(`rejects ${args.join(" ")} with usage instead of preparing or silently picking a mode`, () => {
      const result = runCli(args);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Unknown or conflicting arguments");
      expect(result.stderr).toContain("Usage: eliza-harness");
    });
  }
});
