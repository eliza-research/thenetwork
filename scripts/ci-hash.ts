import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const IMPORT_SPECIFIER = /(?:^|[^\w$.])(?:import|export)\s*(?:type\s+)?(?:[\w*{}\s,$]+?\s+from\s+)?["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g;
const HASH_VERSION = "v1";

const GLOBAL_RUNTIME_FILES = [
  ".nvmrc",
  ".npmrc",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "eliza.lock.json",
  "scripts/sim.ts",
  "scripts/ci-hash.ts",
] as const;

const BLOCK_EXTRA_PATHS: Readonly<Record<string, readonly string[]>> = {
  evals: ["evals"],
  onboard: ["evals"],
  relay: ["evals"],
  network: ["data/synthetic", "packages/sim/scenarios", "evals", "packages/sim/src/cli.ts", "scripts/synthetic"],
  matching: ["packages/core/src", "packages/engine/src/packs", "packages/sim/src/planted.ts", "packages/sim/src/planted-peon.ts"],
  slop: ["evals"],
  friends: ["evals"],
  peon: ["evals"],
  "peon-seats": ["evals"],
  exchange: ["evals"],
  fallback: ["evals"],
  meetup: ["evals"],
  clef: ["evals", "scripts/clef-fit.ts"],
  "five-city": ["evals"],
  journeys: ["evals"],
  capital: ["data/synthetic"],
  safety: ["packages/db", "packages/network/db", "packages/platform/db", "apps/observatory/db", "evals"],
  ops: ["packages/db", "packages/network/db", "packages/platform/db", "apps/observatory/db", "deploy"],
  pipeline: ["packages/db", "packages/network/db", "packages/platform/db", "packages/mcp/src/pages"],
  "pipeline-slop": ["packages/db", "packages/network/db", "packages/platform/db", "packages/mcp/src/pages"],
  audit: ["packages/db", "packages/network/db", "packages/platform/db", "data/synthetic", "sites", "apps/site", "packages/design-system", "deploy"],
  "full-app": ["packages/db", "packages/network/db", "packages/platform/db", "sites", "apps/site", "packages/design-system", "packages/mcp/src/pages", "packages/mock-services", "test/twins", "deploy"],
};

const QUINT_SHARED_FILES = [
  ".nvmrc",
  "tools/vibestack/pnpm-lock.yaml",
  "scripts/quint-check.ts",
  "packages/core/src/runtime/process.ts",
  "packages/core/src/runtime/streams.ts",
  "tools/vibestack/vibestack/run.ts",
  "tools/vibestack/vibestack/memory.ts",
  "tools/vibestack/vibestack/simulator.ts",
  ".github/actions/setup-quint/action.yml",
] as const;

interface WorkspacePackage {
  dir: string;
  main: string;
  exports?: Record<string, unknown>;
}

let cachedPackages: Map<string, WorkspacePackage> | undefined;
let cachedPackagesRoot: string | undefined;

function workspacePackages(root: string): Map<string, WorkspacePackage> {
  if (cachedPackages && cachedPackagesRoot === root) return cachedPackages;
  const entries = new Map<string, WorkspacePackage>();
  for (const top of ["packages", "apps", "plugins", "sites"]) {
    const topDir = join(root, top);
    if (!existsSync(topDir)) continue;
    for (const dir of readdirSync(topDir)) {
      const manifest = join(topDir, dir, "package.json");
      if (!existsSync(manifest)) continue;
      const { name, main, exports } = JSON.parse(readFileSync(manifest, "utf8")) as {
        name?: string;
        main?: string;
        exports?: Record<string, unknown>;
      };
      if (name) entries.set(name, { dir: join(topDir, dir), main: main ?? "src/index.ts", exports });
    }
  }
  cachedPackages = entries;
  cachedPackagesRoot = root;
  return entries;
}

function exportTarget(exportsMap: Record<string, unknown> | undefined, key: string): string | undefined {
  if (!exportsMap) return undefined;
  const resolveValue = (value: unknown, star: string): string | undefined => {
    if (typeof value === "string") return value.replace("*", star);
    if (value && typeof value === "object") {
      // Node and Vitest (vitest.config.ts: conditions node/module) resolve a
      // condition object in the order its keys are written, taking the first
      // condition that is active -- not "default" first. Hashing the default
      // target when a "node" target is written first would hash a file the
      // tests never load and miss the one they do. "types" is not a runtime
      // condition, so a types-only entry falls through to the package main.
      const active = new Set(["node", "module", "module-sync", "import", "default"]);
      for (const [condition, target] of Object.entries(value as Record<string, unknown>)) {
        if (!active.has(condition)) continue;
        const picked = resolveValue(target, star);
        if (picked) return picked;
      }
    }
    return undefined;
  };
  const direct = resolveValue(exportsMap[key], "");
  if (direct) return direct;
  for (const [pattern, value] of Object.entries(exportsMap)) {
    const starAt = pattern.indexOf("*");
    if (starAt < 0) continue;
    const prefix = pattern.slice(0, starAt);
    const suffix = pattern.slice(starAt + 1);
    if (key.startsWith(prefix) && key.endsWith(suffix) && key.length >= prefix.length + suffix.length) {
      const picked = resolveValue(value, key.slice(prefix.length, key.length - suffix.length));
      if (picked) return picked;
    }
  }
  return undefined;
}

const fileImportsCache = new Map<string, readonly string[]>();

function importsOf(absFile: string): readonly string[] {
  const cached = fileImportsCache.get(absFile);
  if (cached) return cached;
  const specs: string[] = [];
  const text = readFileSync(absFile, "utf8");
  for (const match of text.matchAll(IMPORT_SPECIFIER)) {
    const spec = match[1] ?? match[2];
    if (spec) specs.push(spec);
  }
  fileImportsCache.set(absFile, specs);
  return specs;
}

export function importClosure(roots: readonly string[], root = process.cwd()): Set<string> {
  const packages = workspacePackages(root);
  const sourceFile = (candidate: string): string | undefined =>
    [candidate, `${candidate}.ts`, `${candidate}.tsx`, join(candidate, "index.ts"), candidate.replace(/\.js$/, ".ts")]
      .find((p) => existsSync(p) && statSync(p).isFile());
  const target = (from: string, specifier: string): string | undefined => {
    if (specifier.startsWith(".")) return sourceFile(resolve(dirname(from), specifier));
    const name = specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/");
    const pkg = packages.get(name);
    if (!pkg) return undefined;
    const subpath = specifier.slice(name.length + 1);
    const exported = exportTarget(pkg.exports, subpath ? `./${subpath}` : ".");
    if (exported) return sourceFile(join(pkg.dir, exported));
    return sourceFile(join(pkg.dir, subpath || pkg.main));
  };
  const seen = new Set<string>();
  const pending = roots.map((r) => resolve(root, r)).filter((p) => existsSync(p));
  for (let file = pending.pop(); file; file = pending.pop()) {
    if (seen.has(file)) continue;
    seen.add(file);
    for (const spec of importsOf(file)) {
      const next = target(file, spec);
      if (next && !seen.has(next)) pending.push(next);
    }
  }
  return new Set([...seen].map((f) => relative(root, f)));
}

function collectFiles(relPath: string, root: string, out: Set<string>, dataOnly = false): void {
  const abs = join(root, relPath);
  if (!existsSync(abs)) return;
  const st = statSync(abs);
  if (st.isFile()) {
    if (!dataOnly || /\.(json|jsonl|csv|txt|sql|css|html|yaml|yml|toml|vibe|md)$/.test(relPath)) {
      out.add(relPath);
    }
    return;
  }
  if (!st.isDirectory()) return;
  for (const entry of readdirSync(abs, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".cache" || entry.name === "generated") continue;
    const child = join(relPath, entry.name);
    if (entry.isDirectory()) collectFiles(child, root, out, dataOnly);
    else if (entry.isFile()) {
      if (!dataOnly || /\.(json|jsonl|csv|txt|sql|css|html|yaml|yml|toml|vibe|md)$/.test(entry.name)) {
        out.add(child);
      }
    }
  }
}

function hashFileSet(files: Iterable<string>, root: string, salt = ""): string {
  const sorted = [...new Set(files)].sort();
  const h = createHash("sha256").update(HASH_VERSION).update("\0").update(salt).update("\0");
  for (const rel of sorted) {
    const abs = join(root, rel);
    if (!existsSync(abs) || !statSync(abs).isFile()) continue;
    h.update(rel).update("\0").update(readFileSync(abs)).update("\0");
  }
  return h.digest("hex").slice(0, 24);
}

const BLOCK_ENTRY: Readonly<Record<string, string>> = {
  "age-liar": "corp",
};

export function simBlockInputs(block: string, root = process.cwd()): Set<string> {
  const entry = `scripts/sim/${BLOCK_ENTRY[block] ?? block}.ts`;
  if (!existsSync(join(root, entry))) throw new Error(`sim block ${block} has no entry file ${entry}`);
  const files = new Set<string>(GLOBAL_RUNTIME_FILES);
  const closure = importClosure([entry], root);
  for (const rel of closure) {
    files.add(rel);
    const parts = rel.split("/");
    if (parts.length >= 2 && (parts[0] === "packages" || parts[0] === "apps" || parts[0] === "plugins" || parts[0] === "sites")) {
      const pkgJson = `${parts[0]}/${parts[1]}/package.json`;
      if (existsSync(join(root, pkgJson))) files.add(pkgJson);
    }
  }
  const extras = BLOCK_EXTRA_PATHS[block] ?? [];
  for (const extra of extras) {
    const dataOnly = block === "matching" && extra === "packages/core/src";
    collectFiles(extra, root, files, dataOnly);
  }
  return files;
}

export function simBlockHash(block: string, root = process.cwd()): string {
  return hashFileSet(simBlockInputs(block, root), root, `sim:${block}`);
}

export function quintShardHash(models: readonly string[], root = process.cwd()): string {
  const files = new Set<string>(QUINT_SHARED_FILES);
  for (const model of models) {
    const rel = `spec/models/${model}.md`;
    if (existsSync(join(root, rel))) files.add(rel);
  }
  return hashFileSet(files, root, `quint:${[...models].sort().join(",")}`);
}

const BROWSER_TEST_DIRS = [
  "tests/e2e",
  "tests/qa",
  "packages/mock-services/test",
  "sites/test",
  "test",
] as const;

export function browserTestClosure(root = process.cwd()): Set<string> {
  const roots: string[] = [];
  const walk = (relDir: string) => {
    const absDir = join(root, relDir);
    if (!existsSync(absDir)) return;
    for (const entry of readdirSync(absDir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      const rel = `${relDir}/${entry.name}`;
      if (entry.isDirectory()) walk(rel);
      else if (entry.isFile() && /\.test\.tsx?$/.test(entry.name)) roots.push(rel);
    }
  };
  for (const dir of BROWSER_TEST_DIRS) walk(dir);
  return importClosure(roots, root);
}

export function allQuintShardHashes(root = process.cwd()): Record<string, string> {
  const modelDir = join(root, "spec/models");
  const all = existsSync(modelDir)
    ? readdirSync(modelDir)
        .filter((f) => /^[a-z][a-z0-9_]*\.md$/.test(f))
        .map((f) => f.slice(0, -3))
        .sort()
    : [];
  const dedicated = ["candidate_pool", "oauth_mcp", "opportunity"] as const;
  const dedicatedSet = new Set<string>(dedicated);
  const other = all.filter((m) => !dedicatedSet.has(m));
  const out: Record<string, string> = {};
  for (const name of dedicated) out[name] = quintShardHash([name], root);
  out.other = quintShardHash(other, root);
  return out;
}

if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2);
  const root = process.cwd();
  if (cmd === "block" && rest[0]) {
    process.stdout.write(`${simBlockHash(rest[0], root)}\n`);
  } else if (cmd === "matching" || cmd === "network") {
    process.stdout.write(`${simBlockHash(cmd, root)}\n`);
  } else if (cmd === "quint-shard" && rest.length > 0) {
    process.stdout.write(`${quintShardHash(rest, root)}\n`);
  } else if (cmd === "all-quint-outputs") {
    const hashes = allQuintShardHashes(root);
    const lines = Object.entries(hashes).map(([k, v]) => `hash_${k}=${v}\n`).join("");
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, lines);
    else process.stdout.write(lines);
  } else if (cmd === "all-sim-outputs") {
    const matchingHash = simBlockHash("matching", root);
    const networkHash = simBlockHash("network", root);
    const lines = `matching_hash=${matchingHash}\nnetwork_hash=${networkHash}\n`;
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, lines);
    else process.stdout.write(lines);
  } else {
    console.error("Usage: node scripts/ci-hash.ts <matching|network|block <name>|quint-shard <m...>|all-sim-outputs|all-quint-outputs>");
    process.exit(2);
  }
}
