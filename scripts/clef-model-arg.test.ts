import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { expect, test } from "vitest";

// `in` walks the prototype chain, so `--model toString` used to pass the
// CLEF_MODEL_IDS check in both operator CLIs: the price lookup then gave NaN,
// the cost estimate was NaN, and the --budget-usd gate (estimate > budget)
// could never block a live run. Only the two own keys are models.
const root = join(import.meta.dirname, "..");

function run(args: string[]) {
  const r = spawnSync(process.execPath, ["--import", "tsx", ...args], {
    cwd: root,
    encoding: "utf8",
    timeout: 60_000,
  });
  return { status: r.status, out: `${r.stdout}\n${r.stderr}` };
}

test("relay-eval refuses a prototype-chain --model name", () => {
  for (const model of ["toString", "constructor", "__proto__"]) {
    const r = run(["scripts/relay-eval.ts", "--model", model]);
    expect(r.status, r.out).toBe(2);
    expect(r.out).toContain("--model must be clef-flash or clef");
  }
});

test("clef-fit features refuses a prototype-chain --model name", () => {
  const r = run([
    "scripts/clef-fit.ts", "features",
    "--photos", "no-such-dir", "--manifest", "no-such.jsonl",
    "--model", "constructor",
  ]);
  expect(r.status, r.out).toBe(2);
  expect(r.out).toContain("--model must be clef or clef-flash");
});
