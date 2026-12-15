import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const CASES: Array<{ args: string[]; message: string }> = [
  { args: ["--only", "evals", "--with-capita"], message: "unknown argument: --with-capita" },
  { args: ["--only", "evals", "--help"], message: "unknown argument: --help" },
  { args: ["evals"], message: "unknown argument: evals" },
  { args: ["--only", "evals", "--json"], message: "--json requires a value." },
  { args: ["--only", "journeys", "--max-cost-usd="], message: "--max-cost-usd requires a value." },
  { args: ["--only", "journeys", "--max-requests", "1.5"], message: "--max-requests must be a positive integer." },
  { args: ["--only", "evals", "--quick=true"], message: "--quick takes no value." },
  { args: ["--only", "evals", "--json", "a.json", "--json", "b.json"], message: "--json must not repeat." },
  { args: ["--only", "evals", "--jobs", "2", "--jobs", "3"], message: "--jobs must not repeat." },
];

describe("sim argument parsing", () => {
  it("refuses unknown and malformed arguments before any blocking gate", () => {
    for (const { args, message } of CASES) {
      const result = spawnSync(process.execPath, ["--import", "tsx", "scripts/sim.ts", ...args], {
        encoding: "utf8",
      });
      expect(result.status, args.join(" ")).toBe(2);
      expect(result.stderr).toContain(message);
      expect(result.stdout.toLowerCase()).not.toContain("blocking gates");
    }
  });
});
