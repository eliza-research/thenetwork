import { appendFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { matchesGlob } from "node:path";
import { browserTestClosure, simBlockHash } from "./ci-hash.ts";
import { wholeSuiteTriggers } from "./ci-triggers.ts";

type Integration = "none" | "changed" | "all";
export type ShardSpec = { label: string; kind: "node" | "browser"; shard: number; total: number };
export type Plan = {
  fast: boolean;
  integration: Integration;
  shards: readonly number[];
  shardSpecs: readonly ShardSpec[];
  sims: boolean;
  matching: boolean;
  since: string;
  reason: string;
};
export type Trigger = { event: string; ref: string; baseRef: string; draft: boolean; before?: string };

const ALL_SHARDS = [1, 2, 3, 4];
const ALL_SHARD_SPECS: readonly ShardSpec[] = [
  { label: "node 1/3", kind: "node", shard: 1, total: 3 },
  { label: "node 2/3", kind: "node", shard: 2, total: 3 },
  { label: "node 3/3", kind: "node", shard: 3, total: 3 },
  { label: "browser 1/1", kind: "browser", shard: 1, total: 1 },
];
const BROWSER_TEST_PREFIXES = [
  "tests/e2e/",
  "tests/qa/",
  "apps/marketing/test/",
  "packages/mock-services/test/",
  "sites/test/",
  "test/",
] as const;
const WIDE_IMPACT_PREFIXES = [
  "packages/core/src/",
  "packages/engine/src/",
  "packages/network/src/",
  "packages/platform/src/",
  "packages/mcp/src/",
  "packages/db/",
] as const;
const docs = /^(docs\/(?!marketing\/)|research\/|\.agents\/|\.claude\/|[^/]+\.md$)/;

function changesSince(since: string): string[] | undefined {
  const diff = spawnSync("git", ["diff", "--name-only", "--no-renames", "-z", since, "HEAD"], { encoding: "utf8" });
  return diff.status === 0 ? diff.stdout.split("\0").filter(Boolean) : undefined;
}

function isBrowserTestPath(file: string): boolean {
  return BROWSER_TEST_PREFIXES.some((prefix) => file.startsWith(prefix));
}

function changedShardSpecs(code: readonly string[], browserClosure: () => ReadonlySet<string>): ShardSpec[] {
  const allBrowserOnlyTests = code.every((file) => isBrowserTestPath(file) && /\.test\.tsx?$/.test(file));
  if (allBrowserOnlyTests) return [{ label: "browser 1/1", kind: "browser", shard: 1, total: 1 }];

  const allNodeOnlyTests = code.every((file) => !isBrowserTestPath(file) && /\.test\.tsx?$/.test(file));
  if (allNodeOnlyTests) {
    return code.length > 6
      ? [
          { label: "node 1/2", kind: "node", shard: 1, total: 2 },
          { label: "node 2/2", kind: "node", shard: 2, total: 2 },
        ]
      : [{ label: "node 1/1", kind: "node", shard: 1, total: 1 }];
  }

  const closure = browserClosure();
  const touchesBrowser = code.some((file) => isBrowserTestPath(file) || closure.has(file) || !/\.tsx?$/.test(file));
  const wide = code.length > 4 || code.some((file) => WIDE_IMPACT_PREFIXES.some((p) => file.startsWith(p)));
  const specs: ShardSpec[] = wide
    ? [
        { label: "node 1/2", kind: "node", shard: 1, total: 2 },
        { label: "node 2/2", kind: "node", shard: 2, total: 2 },
      ]
    : [{ label: "node 1/1", kind: "node", shard: 1, total: 1 }];
  if (touchesBrowser) specs.push({ label: "browser 1/1", kind: "browser", shard: 1, total: 1 });
  return specs;
}

export function plan(
  trigger: Trigger,
  changes: (since: string) => string[] | undefined = changesSince,
  browserClosure: () => ReadonlySet<string> = () => browserTestClosure(),
): Plan {
  const since = trigger.event === "push" && trigger.before && !/^0+$/.test(trigger.before) ? trigger.before : "HEAD^1";
  const everything = {
    fast: true,
    integration: "all",
    shards: ALL_SHARDS,
    shardSpecs: ALL_SHARD_SPECS,
    sims: true,
    matching: true,
    since,
  } as const;
  const fastOnly = {
    fast: true,
    integration: "none",
    shards: [],
    shardSpecs: [],
    sims: false,
    matching: false,
    since,
  } as const;
  if (trigger.event === "schedule" || trigger.event === "workflow_dispatch") return { ...everything, reason: `${trigger.event} runs everything` };
  if (trigger.event === "push" && trigger.ref === "refs/heads/main") return { ...everything, reason: "a push to main runs everything" };
  if (trigger.event !== "push" && trigger.baseRef === "main") return { ...everything, reason: "a pull request into main runs everything" };
  if (trigger.event !== "push" && trigger.draft) return { ...fastOnly, reason: "a draft pull request runs the fast checks" };
  const after = trigger.event === "push" ? { sims: true, matching: true } : { sims: false, matching: false };
  const reaches = trigger.event === "push" ? "the commits since the last develop run that started reach" : "the change reaches";
  const listed = changes(since);
  if (!listed) return { ...everything, ...after, reason: `${since} is not available to compare: the whole suite` };
  const changed = [...new Set(listed)];
  const code = changed.filter((file) => !docs.test(file));
  if (!code.length) return { ...fastOnly, fast: false, reason: `${changed.length} changed documentation file(s): nothing to run` };
  const forced = changed.find((file) => wholeSuiteTriggers.some((glob) => matchesGlob(file, glob)));
  if (forced) {
    return { ...everything, ...after, reason: `${forced} is an input the module graph cannot see: the whole suite` };
  }
  const shardSpecs = changedShardSpecs(code, browserClosure);
  const shards = shardSpecs.map((_, idx) => idx + 1);
  return {
    fast: true,
    integration: "changed",
    shards,
    shardSpecs,
    ...after,
    since,
    reason: `${code.length} changed file(s): the tests ${reaches} (${shardSpecs.map((s) => s.label).join(", ")})`,
  };
}

if (import.meta.main) {
  const env = process.env;
  const result = plan({ event: env.EVENT ?? "", ref: env.GITHUB_REF ?? "", baseRef: env.BASE_REF ?? "", draft: env.DRAFT === "true", before: env.BEFORE });
  console.error(`CI plan: ${result.reason}${result.matching ? "; the matching packs" : ""}`);
  const networkHash = result.sims ? simBlockHash("network") : "";
  const matchingHash = result.matching ? simBlockHash("matching") : "";
  const outputs = {
    fast: result.fast,
    integration: result.integration,
    shards: JSON.stringify(result.shards),
    shard_matrix: JSON.stringify(result.shardSpecs),
    total: result.shards.length,
    sims: result.sims,
    matching: result.matching,
    since: result.since,
    network_hash: networkHash,
    matching_hash: matchingHash,
  };
  const text = Object.entries(outputs).map(([key, value]) => `${key}=${value}\n`).join("");
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, text);
  else process.stdout.write(text);
}
