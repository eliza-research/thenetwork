import { appendFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { matchesGlob } from "node:path";
import { wholeSuiteTriggers } from "./ci-triggers.ts";

type Integration = "none" | "changed" | "all";
export type Plan = { fast: boolean; integration: Integration; shards: readonly number[]; sims: boolean; matching: boolean; since: string; reason: string };
export type Trigger = { event: string; ref: string; baseRef: string; draft: boolean; before?: string };

const ALL_SHARDS = [1, 2, 3, 4];
const CHANGED_SHARDS = [1, 2];
const docs = /^(docs\/(?!marketing\/)|research\/|\.agents\/|\.claude\/|[^/]+\.md$)/;

function changesSince(since: string): string[] | undefined {
  const diff = spawnSync("git", ["diff", "--name-only", "--no-renames", "-z", since, "HEAD"], { encoding: "utf8" });
  return diff.status === 0 ? diff.stdout.split("\0").filter(Boolean) : undefined;
}

export function plan(trigger: Trigger, changes = changesSince): Plan {
  const since = trigger.event === "push" && trigger.before && !/^0+$/.test(trigger.before) ? trigger.before : "HEAD^1";
  const everything = { fast: true, integration: "all", shards: ALL_SHARDS, sims: true, matching: true, since } as const;
  const fastOnly = { fast: true, integration: "none", shards: [], sims: false, matching: false, since } as const;
  if (trigger.event === "schedule" || trigger.event === "workflow_dispatch") return { ...everything, reason: `${trigger.event} runs everything` };
  if (trigger.event === "push" && trigger.ref === "refs/heads/main") return { ...everything, reason: "a push to main runs everything" };
  if (trigger.event !== "push" && trigger.baseRef === "main") return { ...everything, reason: "a pull request into main runs everything" };
  if (trigger.event !== "push" && trigger.draft) return { ...fastOnly, reason: "a draft pull request runs the fast checks" };
  const after = trigger.event === "push" ? { sims: true, matching: true } : { sims: false, matching: false };
  const reaches = trigger.event === "push" ? "the commits since the last develop run that started reach" : "the change reaches";
  const changed = changes(since);
  if (!changed) return { ...everything, ...after, reason: `${since} is not available to compare: the whole suite` };
  const code = changed.filter((file) => !docs.test(file));
  if (!code.length) return { ...fastOnly, fast: false, reason: `${changed.length} changed documentation file(s): nothing to run` };
  const forced = changed.find((file) => wholeSuiteTriggers.some((glob) => matchesGlob(file, glob)));
  return forced
    ? { ...everything, ...after, reason: `${forced} is an input the module graph cannot see: the whole suite` }
    : { fast: true, integration: "changed", shards: CHANGED_SHARDS, ...after, since, reason: `${code.length} changed file(s): the tests ${reaches}` };
}

if (import.meta.main) {
  const env = process.env;
  const result = plan({ event: env.EVENT ?? "", ref: env.GITHUB_REF ?? "", baseRef: env.BASE_REF ?? "", draft: env.DRAFT === "true", before: env.BEFORE });
  console.error(`CI plan: ${result.reason}${result.matching ? "; the matching packs" : ""}`);
  const outputs = { fast: result.fast, integration: result.integration, shards: JSON.stringify(result.shards), total: result.shards.length, sims: result.sims, matching: result.matching, since: result.since };
  const text = Object.entries(outputs).map(([key, value]) => `${key}=${value}\n`).join("");
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, text);
  else process.stdout.write(text);
}
