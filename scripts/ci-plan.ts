import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, matchesGlob, relative, resolve } from "node:path";
import { wholeSuiteTriggers } from "./ci-triggers.ts";

type Integration = "none" | "changed" | "all";
export type Plan = { fast: boolean; integration: Integration; shards: readonly number[]; sims: boolean; matching: boolean; reason: string };
export type Trigger = { event: string; ref: string; baseRef: string; draft: boolean };

const ALL_SHARDS = [1, 2, 3, 4];
const CHANGED_SHARDS = [1, 2];
const docs = /^(docs\/(?!marketing\/)|research\/|\.agents\/|\.claude\/|[^/]+\.md$)/;
const matchingData = /^(scripts\/sim\.ts$|evals\/|data\/|package\.json$|pnpm-lock\.yaml$|pnpm-workspace\.yaml$|\.nvmrc$|\.npmrc$|\.github\/|packages\/[^/]+\/package\.json$|packages\/(core|engine|sim|network|platform)\/.*\.(json|jsonl|csv|txt|sql)$)/;
const importSpecifier = /(?:^|[^\w$.])(?:import|export)\s*(?:type\s+)?(?:[\w*{}\s,$]+?\s+from\s+)?["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g;

function workspacePackages(root: string): Map<string, { dir: string; main: string }> {
  const entries = new Map<string, { dir: string; main: string }>();
  for (const top of ["packages", "apps", "plugins", "sites"]) {
    if (!existsSync(join(root, top))) continue;
    for (const dir of readdirSync(join(root, top))) {
      const manifest = join(root, top, dir, "package.json");
      if (!existsSync(manifest)) continue;
      const { name, main } = JSON.parse(readFileSync(manifest, "utf8")) as { name?: string; main?: string };
      if (name) entries.set(name, { dir: join(root, top, dir), main: main ?? "src/index.ts" });
    }
  }
  return entries;
}

export function importClosure(roots: readonly string[], root = process.cwd()): Set<string> {
  const packages = workspacePackages(root);
  const sourceFile = (path: string) =>
    [path, `${path}.ts`, `${path}.tsx`, join(path, "index.ts"), path.replace(/\.js$/, ".ts")].find((c) => existsSync(c) && statSync(c).isFile());
  const target = (from: string, specifier: string) => {
    if (specifier.startsWith(".")) return sourceFile(resolve(dirname(from), specifier));
    const name = specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/");
    const pkg = packages.get(name);
    return pkg && sourceFile(join(pkg.dir, specifier.slice(name.length + 1) || pkg.main));
  };
  const seen = new Set<string>();
  const pending = roots.map((r) => resolve(root, r));
  for (let file = pending.pop(); file; file = pending.pop()) {
    if (seen.has(file)) continue;
    seen.add(file);
    for (const [, staticSpec, dynamicSpec] of readFileSync(file, "utf8").matchAll(importSpecifier)) {
      const next = target(file, staticSpec ?? dynamicSpec ?? "");
      if (next) pending.push(next);
    }
  }
  return new Set([...seen].map((f) => relative(root, f)));
}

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
  const matchingSources = importClosure(["scripts/sim/matching.ts"]);
  const matching = code.some((file) => matchingData.test(file) || matchingSources.has(file));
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
