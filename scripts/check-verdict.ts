import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
import type { Result } from "../tools/vibestack/vibestack/gen-fast.ts";
import { acceptable, show } from "../tools/vibestack/vibestack/pipeline.ts";

type Verdict = { ok: boolean; results: Result[]; next: string; wrote: Record<string, string> };

const waitsForOwner = (r: Result) => !r.ok && r.stage === "review" && r.summary.endsWith("then run `pnpm accept`");

function parse(line: string): Partial<Result & Verdict> | undefined {
  if (!line.startsWith("{")) return undefined;
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

const isResult = (r: unknown): r is Result =>
  typeof r === "object" && r !== null &&
  typeof (r as Result).ok === "boolean" &&
  typeof (r as Result).stage === "string" && (r as Result).stage.length > 0 &&
  typeof (r as Result).summary === "string" &&
  typeof (r as Result).detail === "string";

// Only the check's own verdict counts: a non-empty result list whose `ok`
// agrees with its stages, plus the `next` and `wrote` fields the check
// prints with it. Anything else (an empty `results`, a stage row missing
// its fields, a stray JSON line from a tool the check ran) must not
// replace a real verdict or stand in for one, so the gate fails closed
// below exactly as it does when no verdict arrives at all. The check
// prints exactly one verdict, so a second well-formed verdict line is
// ambiguous and also fails closed instead of replacing the first.
const isVerdict = (value: Partial<Result & Verdict> | undefined): value is Verdict =>
  typeof value?.ok === "boolean" &&
  Array.isArray(value.results) && value.results.length > 0 &&
  value.results.every(isResult) &&
  typeof value.next === "string" &&
  typeof value.wrote === "object" && value.wrote !== null && !Array.isArray(value.wrote) &&
  Object.values(value.wrote).every((text) => typeof text === "string") &&
  value.ok === value.results.every((r) => r.ok);

let verdict: Verdict | undefined;
let ambiguous = false;
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const value = parse(line);
  if (isVerdict(value)) {
    if (verdict) ambiguous = true;
    else verdict = value;
  } else if (typeof value?.stage === "string") console.log(show(value as Result));
  else console.log(line);
}

if (ambiguous) {
  console.log("::error title=Vibestack check::The check printed more than one verdict, so no verdict can be trusted.");
  process.exit(1);
}
if (!verdict) {
  console.log("::error title=Vibestack check::The check ended without a verdict (crash or deadline).");
  process.exit(1);
}
const signOff = acceptable(verdict.results);
const failed = verdict.results.filter((r) => !r.ok && !(signOff && waitsForOwner(r)));
const pending = signOff ? verdict.results.filter(waitsForOwner) : [];
const report = [
  `### Vibestack check: ${failed.length ? `${failed.length} failing stage result(s)` : "no failing stage"}`,
  ...failed.map((r) => `- ✗ ${r.stage}: ${r.summary}`),
  ...(pending.length ? [`\n${pending.length} review item(s) wait for the owner's \`pnpm accept\`. They do not fail CI:`, ...pending.map((r) => `- ${r.summary}`)] : []),
].join("\n");
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`);
if (pending.length) console.log(`::warning title=Owner sign-off pending::${pending.length} review item(s) wait for \`pnpm accept\`.`);
console.log(report);
process.exitCode = failed.length ? 1 : 0;
