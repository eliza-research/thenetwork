import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

function runClef(args: string[]) {
  return spawnSync(process.execPath, ["--import", "tsx", "scripts/clef-fit.ts", ...args], {
    encoding: "utf8",
    env: { ...process.env, PATH: process.env.PATH, PLATFORM_ENV: "dev" },
  });
}

describe("clef-fit argument parsing", () => {
  it("clef refuses unknown, repeated and valueless arguments and reads --flag=value", () => {
    const bad: Array<[string[], string]> = [
      [["synth", "--bogus"], "unknown argument: --bogus"],
      [["synth", "--seeds", "1", "--seeds", "2"], "--seeds given more than once"],
      [["synth", "--curve=true"], "--curve takes no value"],
      [["synth", "extra"], "unknown argument: extra"],
      [["features", "--budget-usd="], "--budget-usd needs a value"],
      [["fit", "--out"], "--out needs a value"],
      [
        ["fit", "--features", "features.jsonl", "--pairs", "labels.jsonl", "--l2", "abc"],
        "--l2 must be auto or a non-negative number",
      ],
      [["features", "--live=true"], "--live takes no value"],
    ];
    for (const [args, message] of bad) {
      const res = runClef(args);
      expect(res.status, args.join(" ")).toBe(2);
      expect(res.stderr).toContain(message);
    }
    const ok = runClef(["synth", "--curve", "--seeds=1", "--counts=125"]);
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain("seeds 1;");
    expect(ok.stdout).toContain("125");
    expect(ok.stdout).not.toContain("8000");
  }, 120_000);
});
