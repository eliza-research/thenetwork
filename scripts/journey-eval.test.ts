import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

const root = join(import.meta.dirname, "..");

function runJourneyEval(args: string[]) {
  const env = { ...process.env };
  delete env.SURPLUS_API_KEY;
  delete env.OPENAI_API_KEY;
  return spawnSync(process.execPath, ["--import", "tsx", "scripts/journey-eval.ts", ...args], {
    cwd: root,
    env,
    encoding: "utf8",
    timeout: 30_000,
  });
}

describe("journey-eval argument parsing", () => {
  test("an empty --channel selection is refused instead of running every channel", () => {
    for (const args of [["--live", "--channel=,"], ["--live", "--channel="], ["--live", "--channel"]]) {
      const result = runJourneyEval(args);
      expect(result.status, result.stdout).toBe(2);
      expect(result.stderr).toContain("--channel");
    }
  });

  test("an unknown flag is refused instead of silently changing the run", () => {
    const result = runJourneyEval(["--livee"]);
    expect(result.status, result.stdout).toBe(2);
    expect(result.stderr).toContain("--livee");
  });

  test("a named channel still reaches the live missing-key skip", () => {
    const result = runJourneyEval(["--live", "--channel=imessage_direct"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("Neither SURPLUS_API_KEY");
  });
});

