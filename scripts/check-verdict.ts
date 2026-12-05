import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
import type { Result } from "../tools/vibestack/vibestack/gen-fast.ts";
import { acceptable, show } from "../tools/vibestack/vibestack/pipeline.ts";

type Verdict = { ok: boolean; results: Result[] };

const waitsForOwner = (r: Result) => !r.ok && r.stage === "review" && r.summary.endsWith("then run `pnpm accept`");

function parse(line: string): Partial<Result & Verdict> | undefined {
  if (!line.startsWith("{")) return undefined;
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

let verdict: Verdict | undefined;
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const value = parse(line);
  if (Array.isArray(value?.results)) verdict = value as Verdict;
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
  ...failed.map((r) => `- ✗ ${r.stage}: ${r.summary}`),
  ...(pending.length ? [`\n${pending.length} review item(s) wait for the owner's \`pnpm accept\`. They do not fail CI:`, ...pending.map((r) => `- ${r.summary}`)] : []),
].join("\n");
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`);
if (pending.length) console.log(`::warning title=Owner sign-off pending::${pending.length} review item(s) wait for \`pnpm accept\`.`);
console.log(report);
process.exitCode = failed.length ? 1 : 0;
