import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
import type { Result } from "../tools/vibestack/vibestack/gen-fast.ts";
import { acceptable, show } from "../tools/vibestack/vibestack/pipeline.ts";

type Verdict = { ok: boolean; results: Result[] };

const waitsForOwner = (r: Result) => !r.ok && r.stage === "review" && r.summary.endsWith("then run `pnpm accept`");

// Stage names and summaries arrive inside a JSON verdict, so they can carry
// embedded newlines that the line-based stdin reader never saw. Flatten them
// before they reach the step summary or the log: a summary containing
// "\n::error title=...::..." must stay one report line, not become a second
// GitHub workflow command of its own.
const oneLine = (value: string): string => value.replace(/\s+/g, " ").trim();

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

// Only a well-formed verdict counts: a non-empty result list whose `ok`
// agrees with its stages. Anything else (an empty `results`, a stage row
// missing its fields, a stray JSON line from a tool the check ran) must not
// replace a real verdict or stand in for one, so the gate fails closed
// below exactly as it does when no verdict arrives at all.
const isVerdict = (value: Partial<Result & Verdict> | undefined): value is Verdict =>
  typeof value?.ok === "boolean" &&
  Array.isArray(value.results) && value.results.length > 0 &&
  value.results.every(isResult) &&
  value.ok === value.results.every((r) => r.ok);

let verdict: Verdict | undefined;
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const value = parse(line);
  if (isVerdict(value)) verdict = value;
  else if (typeof value?.stage === "string") console.log(show(value as Result));
  else console.log(line);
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
  ...failed.map((r) => `- ✗ ${oneLine(r.stage)}: ${oneLine(r.summary)}`),
  ...(pending.length ? [`\n${pending.length} review item(s) wait for the owner's \`pnpm accept\`. They do not fail CI:`, ...pending.map((r) => `- ${oneLine(r.summary)}`)] : []),
].join("\n");
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`);
if (pending.length) console.log(`::warning title=Owner sign-off pending::${pending.length} review item(s) wait for \`pnpm accept\`.`);
console.log(report);
process.exitCode = failed.length ? 1 : 0;
