import { appendFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { matchesGlob } from "node:path";
import { wholeSuiteTriggers } from "./ci-triggers.ts";

type Integration = "none" | "changed" | "all";
export type Plan = { fast: boolean; integration: Integration; shards: readonly number[]; sims: boolean; matching: boolean; reason: string };
export type Trigger = { event: string; ref: string; baseRef: string; draft: boolean };

const ALL_SHARDS = [1, 2, 3, 4];
const CHANGED_SHARDS = [1, 2];
const docs = /^(docs\/(?!marketing\/)|research\/|\.agents\/|\.claude\/|[^/]+\.md$)/;
const matchingInputs = /^(packages\/(engine|sim|core)\/|packages\/network\/(src\/|service\/packs\.ts$)|scripts\/sim(\.ts$|\/)|evals\/|data\/|package\.json$|pnpm-lock\.yaml$|pnpm-workspace\.yaml$|\.nvmrc$|\.github\/)/;

function mergedChanges(): string[] | undefined {
  const diff = spawnSync("git", ["diff", "--name-only", "--no-renames", "-z", "HEAD^1", "HEAD"], { encoding: "utf8" });
  return diff.status === 0 ? diff.stdout.split("\0").filter(Boolean) : undefined;
}

export function plan(trigger: Trigger, changes = mergedChanges): Plan {
  const everything = { fast: true, integration: "all", shards: ALL_SHARDS, sims: true, matching: true } as const;
  const fastOnly = { fast: true, integration: "none", shards: [], sims: false, matching: false } as const;
  if (trigger.event === "schedule" || trigger.event === "workflow_dispatch") return { ...everything, reason: `${trigger.event} runs everything` };
  if (trigger.event === "push") {
    return trigger.ref === "refs/heads/main"
      ? { ...everything, reason: "a push to main runs everything" }
      : { ...fastOnly, reason: "a push to develop runs the fast checks; the scheduled develop run covers the rest" };
  }
  if (trigger.baseRef === "main") return { ...everything, reason: "a pull request into main runs everything" };
  if (trigger.draft) return { ...fastOnly, reason: "a draft pull request runs the fast checks" };
  const changed = changes();
  if (!changed) return { ...everything, reason: "the merge commit has no first parent to compare: everything" };
  const code = changed.filter((file) => !docs.test(file));
  if (!code.length) return { ...fastOnly, fast: false, reason: `${changed.length} changed documentation file(s): nothing to run` };
  const forced = changed.find((file) => wholeSuiteTriggers.some((glob) => matchesGlob(file, glob)));
  const matching = code.some((file) => matchingInputs.test(file));
  return forced
    ? { ...everything, matching, reason: `${forced} is an input the module graph cannot see: the whole suite` }
    : { fast: true, integration: "changed", shards: CHANGED_SHARDS, sims: true, matching, reason: `${code.length} changed file(s): the tests the change reaches` };
}

if (import.meta.main) {
  const env = process.env;
  const result = plan({ event: env.EVENT ?? "", ref: env.GITHUB_REF ?? "", baseRef: env.BASE_REF ?? "", draft: env.DRAFT === "true" });
  console.error(`CI plan: ${result.reason}${result.matching ? "; the matching packs" : ""}`);
  const outputs = { fast: result.fast, integration: result.integration, shards: JSON.stringify(result.shards), total: result.shards.length, sims: result.sims, matching: result.matching };
  const text = Object.entries(outputs).map(([key, value]) => `${key}=${value}\n`).join("");
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, text);
  else process.stdout.write(text);
}
