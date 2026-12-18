import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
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
  "packages/scripts/setup-vibestack.ts",
  "packages/sim/run.ts",
  "packages/scripts/ci-hash.ts",
] as const;

const deployment = ["apps/backend", "apps/backup", "packages/deploy", "apps/site/deploy"];
const sites = ["apps/site", "apps/ntwrk.party", "apps/peon.biz", "apps/friends.help", "apps/slop.date"];
const evaluations = ["packages/sim/evals", "packages/network/service/qualified.json", "packages/engine/src/clef-relay-weights.json"];

const BLOCK_EXTRA_PATHS: Readonly<Record<string, readonly string[]>> = {
  evals: evaluations,
  onboard: evaluations,
  relay: evaluations,
  network: ["packages/sim/synthetic", "packages/sim/scenarios", ...evaluations, "packages/sim/src/cli.ts"],
  matching: ["packages/core/src", "packages/engine/src/packs", "packages/sim/src/planted.ts", "packages/sim/src/planted-career.ts"],
  love: evaluations,
  friendship: evaluations,
  career: evaluations,
  "career-seats": evaluations,
  exchange: evaluations,
  fallback: evaluations,
  meetup: evaluations,
  clef: [...evaluations, "packages/sim/clef-fit.ts"],
  "five-city": evaluations,
  journeys: evaluations,
  safety: ["packages/db", "packages/network/db", "packages/platform/db", "apps/observatory/db", ...evaluations],
  ops: ["packages/db", "packages/network/db", "packages/platform/db", "apps/observatory/db", ...deployment],
  pipeline: ["packages/db", "packages/network/db", "packages/platform/db", "packages/mcp/src/pages"],
  "pipeline-love": ["packages/db", "packages/network/db", "packages/platform/db", "packages/mcp/src/pages"],
  audit: ["packages/db", "packages/network/db", "packages/platform/db", "packages/sim/synthetic", ...sites, "packages/design-system", ...deployment],
  "full-app": ["packages/plugin-network/src", "packages/plugin-network/spec/network", "packages/db", "packages/network/db", "packages/platform/db", ...sites, "packages/design-system", "packages/mcp/src/pages", "packages/mock-services", ...deployment],
};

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
  for (const top of ["packages", "apps"]) {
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
      for (const condition of ["default", "import", "require", "types"]) {
        const picked = resolveValue((value as Record<string, unknown>)[condition], star);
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

export function simBlockInputs(block: string, root = process.cwd()): Set<string> {
  const entry = `packages/sim/blocks/${block}.ts`;
  if (!existsSync(join(root, entry))) throw new Error(`sim block ${block} has no entry file ${entry}`);
  const files = new Set<string>(GLOBAL_RUNTIME_FILES);
  const closure = importClosure([entry], root);
  for (const rel of closure) {
    files.add(rel);
    const parts = rel.split("/");
    if (parts.length >= 2 && (parts[0] === "packages" || parts[0] === "apps")) {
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
