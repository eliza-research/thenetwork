import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { enableCompileCache } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { precomputeSimulations, prepareProofReceipts, readSpecs, withFormalCache } from "../../.vibestack/vibestack/formal.ts";
import { show, type Result, type Spec } from "../../.vibestack/vibestack/pipeline.ts";
import { assertUnchanged, formalFiles, prepareProject, root } from "./vibestack.ts";

const weights: Record<string, number> = JSON.parse(readFileSync(join(import.meta.dirname, "formal-shard-weights.json"), "utf8"));
const weight = (spec: Spec) => weights[spec.name] ?? 8;

function shardOf(specs: Spec[], index: number, count: number): Spec[] {
  const bins = Array.from({ length: count }, () => ({ seconds: 0, specs: [] as Spec[] }));
  const ordered = [...specs].sort((a, b) => weight(b) - weight(a) || a.name.localeCompare(b.name, "en"));
  for (const spec of ordered) {
    const lane = bins.reduce((least, bin) => bin.seconds < least.seconds ? bin : least);
    lane.seconds += weight(spec);
    lane.specs.push(spec);
  }
  return bins[index - 1].specs;
}

async function main([indexArg, countArg, ...flags]: string[]): Promise<number> {
  const index = Number(indexArg);
  const count = Number(countArg);
  const allowedFlags = new Set(["--list", "--with-proofs", "--proofs-only"]);
  const seen = new Set(flags);
  if (!/^\d+$/.test(indexArg) || !/^\d+$/.test(countArg) || !Number.isSafeInteger(index) || !Number.isSafeInteger(count)
      || index < 1 || index > count || flags.some((flag) => !allowedFlags.has(flag)) || seen.size !== flags.length
      || (seen.has("--with-proofs") && seen.has("--proofs-only"))) {
    throw new Error("Usage: node packages/scripts/precompute-formal-shard.ts <shard index, starting at 1> <shard count> [--list] [--with-proofs|--proofs-only]");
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

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
