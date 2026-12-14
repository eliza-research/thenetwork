import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");

const BROWSER_PREFIXES = [
  "tests/e2e/",
  "tests/qa/",
  "packages/mock-services/test/",
  "sites/test/",
  "test/",
] as const;

const HEAVY_FILE_WEIGHTS: Readonly<Record<string, number>> = {
  "packages/network/test/opp-detail-messages.integration.test.ts": 100,
  "packages/network/test/probe-offered-slots.integration.test.ts": 95,
  "packages/network/test/probe-offered-slots-2.integration.test.ts": 95,
  "packages/network/test/review-judge.integration.test.ts": 70,
  "packages/network/test/crossapp.test.ts": 60,
  "tests/e2e/twins-full-stack.e2e.test.ts": 60,
  "packages/network/test/line-routing.integration.test.ts": 50,
  "packages/network/test/shared-agent.integration.test.ts": 50,
  "packages/network/test/experiment-exposure.integration.test.ts": 40,
  "packages/network/test/experiment-median.integration.test.ts": 40,
};

const ISOLATION_PATTERN = /(?:@vitest-environment|happy-dom|\binstallDom\b|\bglobalThis\.\w+\s*=|\bglobalThis\[[^\]]+\]\s*=(?![=>])|\bvi\.(?:mock|doMock|stubEnv|stubGlobal|useFakeTimers)\s*\(|\bvi\.spyOn\(\s*globalThis\b|delete\s+process\.env(?:\.|\[)|process\.env\.[A-Z0-9_]+\s*=|process\.env\[[^\]]+\]\s*=(?![=>]))/;

export type ShardKind = "node" | "browser" | "all";

export function isBrowserTestFile(rel: string): boolean {
  const normalized = rel.replaceAll("\\", "/").replace(/^\.\//, "");
  return BROWSER_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

export function fileWeight(rel: string, sizeBytes = 0): number {
  const normalized = rel.replaceAll("\\", "/").replace(/^\.\//, "");
  const explicit = HEAVY_FILE_WEIGHTS[normalized];
  if (explicit !== undefined) return explicit;
  if (/\/browser-agent-[^/]+\.e2e\.test\.tsx?$/.test(normalized)) return 45;
  if (/\.e2e\.test\.tsx?$/.test(normalized)) return 25;
  if (/\.qa\.test\.tsx?$/.test(normalized)) return 25;
  if (/\.pg\.test\.tsx?$/.test(normalized)) return 18;
  if (/\.integration\.test\.tsx?$/.test(normalized)) return 12;
  return Math.max(1, Math.min(10, Math.ceil(sizeBytes / 6000)));
}

export function assignShards(entries: readonly { file: string; weight: number }[], total: number): string[][] {
  if (!Number.isInteger(total) || total < 1) throw new Error(`Invalid shard count: ${total}`);
  const buckets: { load: number; files: string[] }[] = Array.from({ length: total }, () => ({ load: 0, files: [] }));
  const sorted = [...entries].sort((a, b) => b.weight - a.weight || a.file.localeCompare(b.file));
  for (const entry of sorted) {
    let best = 0;
    for (let i = 1; i < buckets.length; i++) {
      if (buckets[i]!.load < buckets[best]!.load) best = i;
    }
    buckets[best]!.files.push(entry.file);
    buckets[best]!.load += entry.weight;
  }
  return buckets.map((b) => b.files.sort());
}

export function needsIsolation(absPath: string): boolean {
  try {
    return ISOLATION_PATTERN.test(readFileSync(absPath, "utf8"));
  } catch {
    return true;
  }
}

export function parseVitestListOutput(stdout: string, root = ROOT): string[] {
  const seen = new Set<string>();
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trim().replace(/^\[[^\]]+\]\s+/, "");
    if (!line || !/\.test\.tsx?$/.test(line)) continue;
    const rel = line.startsWith("/") ? relative(root, line) : line;
    const normalized = rel.replaceAll("\\", "/");
    if (!normalized.startsWith("..")) seen.add(normalized);
  }
  return [...seen].sort();
}

function listVitestFiles(changedBase?: string): string[] {
  const args = [
    join(ROOT, "node_modules/vitest/vitest.mjs"),
    "list",
    "--filesOnly",
    "--project", "integration",
    "--project", "e2e",
    "--project", "qa",
  ];
  if (changedBase) args.push("--changed", changedBase);
  const res = spawnSync(process.execPath, ["--env-file-if-exists=.env", ...args], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.status !== 0) {
    process.stderr.write(res.stdout + res.stderr);
    process.exit(res.status ?? 1);
  }
  return parseVitestListOutput(res.stdout, ROOT);
}

function runVitestBatch(files: readonly string[], maxWorkers: number, isolate: boolean): number {
  if (!files.length) return 0;
  const args = [
    "--env-file-if-exists=.env",
    join(ROOT, "node_modules/vitest/vitest.mjs"),
    "run",
    "--project", "integration",
    "--project", "e2e",
    "--project", "qa",
    `--maxWorkers=${maxWorkers}`,
    ...(isolate ? [] : ["--no-isolate"]),
    ...files,
  ];
  const res = spawnSync(process.execPath, args, {
    cwd: ROOT,
    stdio: "inherit",
    env: process.env,
  });
  return res.status ?? 1;
}

export function parseArgs(argv: readonly string[]) {
  let kind: ShardKind = "all";
  let shard = "1/1";
  let changedBase: string | undefined;
  let maxWorkers = 4;
  let forceIsolate = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    // Accept the --flag=value spelling every other CLI takes; silently
    // ignoring it (or a typo'd flag) ran every shard of every kind instead
    // of the one shard that was asked for.
    const eq = arg.indexOf("=");
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    const inline = eq > 0 ? arg.slice(eq + 1) : undefined;
    const value = () => {
      const v = inline ?? argv[++i];
      if (v === undefined) throw new Error(`Missing value for ${flag}`);
      return v;
    };
    if (flag === "--kind") kind = value() as ShardKind;
    else if (flag === "--shard") shard = value();
    else if (flag === "--changed") changedBase = value();
    else if (flag === "--max-workers") maxWorkers = Number(value());
    else if (flag === "--isolate" && inline === undefined) forceIsolate = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  const [indexStr, totalStr] = shard.split("/");
  const index = Number(indexStr);
  const total = Number(totalStr);
  if (!["node", "browser", "all"].includes(kind)) throw new Error(`Invalid --kind: ${kind}`);
  if (!Number.isInteger(index) || !Number.isInteger(total) || index < 1 || index > total) {
    throw new Error(`Invalid --shard: ${shard}`);
  }
  if (!Number.isInteger(maxWorkers) || maxWorkers < 1) throw new Error(`Invalid --max-workers: ${maxWorkers}`);
  return { kind, index, total, changedBase, maxWorkers, forceIsolate };
}

if (import.meta.main) {
  if (process.env.LIVE_TESTS) {
    console.error("LIVE_TESTS must be unset in CI");
    process.exit(1);
  }
  const opts = parseArgs(process.argv.slice(2));
  const listed = listVitestFiles(opts.changedBase);
  const filtered = listed.filter((file) => {
    if (opts.kind === "browser") return isBrowserTestFile(file);
    if (opts.kind === "node") return !isBrowserTestFile(file);
    return true;
  });
  const weighted = filtered.map((file) => {
    let size = 0;
    try {
      size = statSync(join(ROOT, file)).size;
    } catch {
      size = 0;
    }
    return { file, weight: fileWeight(file, size) };
  });
  const shards = assignShards(weighted, opts.total);
  const selected = shards[opts.index - 1] ?? [];
  const totalLoad = selected.reduce((sum, f) => sum + (weighted.find((w) => w.file === f)?.weight ?? 1), 0);
  console.log(`Shard ${opts.kind} ${opts.index}/${opts.total}: ${selected.length} test file(s) (weight=${totalLoad}, pool=${filtered.length}/${listed.length})`);
  if (!selected.length) process.exit(0);

  const isolated: string[] = [];
  const shared: string[] = [];
  for (const file of selected) {
    if (opts.forceIsolate || needsIsolation(join(ROOT, file))) isolated.push(file);
    else shared.push(file);
  }
  let code = 0;
  if (shared.length) {
    console.log(`Running ${shared.length} test file(s) with --no-isolate`);
    code = runVitestBatch(shared, opts.maxWorkers, false);
    if (code !== 0) process.exit(code);
  }
  if (isolated.length) {
    console.log(`Running ${isolated.length} isolated test file(s)`);
    code = runVitestBatch(isolated, Math.min(opts.maxWorkers, isolated.length), true);
  }
  process.exit(code);
}
