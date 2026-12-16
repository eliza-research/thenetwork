import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { expect, test } from "vitest";

// The numeric limits bound fresh LLM spend (--max-fresh refuses when too many
// members need new text), so a malformed value must refuse before any work:
// Number("abc") is NaN and `freshIds.length > NaN` is false, which used to
// let `--max-fresh abc` through, `--llm-limit=` read as unlimited, and
// `--concurrency abc` gave mapLimit zero workers. --dry-run exits 0 on the
// old code for every case below, so each one is red before the fix.
test("synthetic generate refuses malformed numeric limits before doing any work", () => {
  const root = join(import.meta.dirname, "..", "..");
  const run = (extra: string[]) => spawnSync(
    process.execPath,
    ["--import", "tsx", "scripts/synthetic/generate.ts", "--dry-run", ...extra],
    { cwd: root, env: { PATH: process.env.PATH }, encoding: "utf8", timeout: 60_000 },
  );
  for (const [extra, flag] of [
    [["--max-fresh", "abc"], "--max-fresh"],
    [["--max-fresh=-1"], "--max-fresh"],
    [["--llm-limit="], "--llm-limit"],
    [["--llm-limit", "1.5"], "--llm-limit"],
    [["--no-llm", "--concurrency", "abc"], "--concurrency"],
    [["--no-llm", "--concurrency", "0"], "--concurrency"],
  ] as const) {
    const result = run([...extra]);
    expect(result.status, `${extra.join(" ")}\n${result.stdout}\n${result.stderr}`).not.toBe(0);
    expect(result.stderr).toContain(flag);
  }
  const valid = run(["--no-llm", "--concurrency", "4", "--max-fresh", "0", "--llm-limit", "0"]);
  expect(valid.status, `${valid.stdout}\n${valid.stderr}`).toBe(0);
});
