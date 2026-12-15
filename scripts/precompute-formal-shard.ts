import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { enableCompileCache } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { precomputeSimulations, prepareProofReceipts, readSpecs, withFormalCache } from "../tools/vibestack/vibestack/formal.ts";
import { show, type Result, type Spec } from "../tools/vibestack/vibestack/pipeline.ts";
import { assertUnchanged, formalFiles, prepareProject, root } from "./vibestack.ts";

const weights: Record<string, number> = JSON.parse(readFileSync(join(import.meta.dirname, "formal-shard-weights.json"), "utf8"));
const weight = (spec: Spec) => weights[spec.name] ?? 8;

// A recorded weight of zero (an instant spec), a negative entry or a
// non-finite one must not attract every spec to the first bin: the shard
// guard below promises `count` nonempty shards whenever there are at least
// `count` specs, and an empty shard exits 0 having precomputed nothing.
const cleanWeight = (value: number): number => (Number.isFinite(value) && value > 0 ? value : 0);

export function shardOf(specs: Spec[], index: number, count: number, weightOf: (spec: Spec) => number = weight): Spec[] {
  const bins = Array.from({ length: count }, () => ({ seconds: 0, specs: [] as Spec[] }));
  const ordered = [...specs].sort((a, b) => cleanWeight(weightOf(b)) - cleanWeight(weightOf(a)) || a.name.localeCompare(b.name, "en"));
  for (const spec of ordered) {
    // Ties on estimated seconds go to the bin holding fewer specs, so
    // zero-weight specs still spread across every shard.
    const lane = bins.reduce((least, bin) =>
      bin.seconds < least.seconds || (bin.seconds === least.seconds && bin.specs.length < least.specs.length) ? bin : least);
    lane.seconds += cleanWeight(weightOf(spec));
    lane.specs.push(spec);
  }
  return bins[index - 1]!.specs;
}

async function main([indexArg, countArg, ...flags]: string[]): Promise<number> {
  const index = Number(indexArg);
  const count = Number(countArg);
  const allowedFlags = new Set(["--list", "--with-proofs", "--proofs-only"]);
  const seen = new Set(flags);
  if (!/^\d+$/.test(indexArg) || !/^\d+$/.test(countArg) || !Number.isSafeInteger(index) || !Number.isSafeInteger(count)
      || index < 1 || index > count || flags.some((flag) => !allowedFlags.has(flag)) || seen.size !== flags.length
      || (seen.has("--with-proofs") && seen.has("--proofs-only"))) {
    throw new Error("Usage: node scripts/precompute-formal-shard.ts <shard index, starting at 1> <shard count> [--list] [--with-proofs|--proofs-only]");
  }
  const compiled = enableCompileCache();
  if (compiled.directory) process.env.NODE_COMPILE_CACHE ??= compiled.directory;
  const files = formalFiles();
  const formalCache = join(root, ".spec-cache/formal");
  const project = mkdtempSync(join(tmpdir(), "thenetwork-formal-shard-"));
  try {
    prepareProject(project, files);
    const specs = readSpecs(project);
    if (count > specs.length) throw new Error(`Cannot assign ${specs.length} specs to ${count} nonempty shards`);
    const targets = shardOf(specs, index, count);
    const targetNames = targets.map((spec) => spec.name);
    console.log(JSON.stringify({ index, count, totalModels: specs.length, estimatedToolSeconds: Number(targets.reduce((sum, spec) => sum + weight(spec), 0).toFixed(1)), modules: targetNames }));
    if (seen.has("--list")) return 0;
    const results: Result[] = await withFormalCache(formalCache, async () => {
      const combined: Result[] = [];
      if (!seen.has("--proofs-only")) {
        combined.push(...await precomputeSimulations(project, specs, targetNames));
      }
      if (seen.has("--with-proofs") || seen.has("--proofs-only")) {
        const seedDir = mkdtempSync(join(tmpdir(), "thenetwork-proof-seed-"));
        try {
          const prepared = await prepareProofReceipts(project, specs, targetNames, seedDir);
          combined.push(...prepared.results);
        } finally {
          rmSync(seedDir, { recursive: true, force: true });
        }
      }
      return combined;
    });
    for (const verdict of results) console.log(`${verdict.where ?? ""}: ${show(verdict)}`);
    assertUnchanged(files);
    return results.every((verdict) => verdict.ok) ? 0 : 1;
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
