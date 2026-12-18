// Tangled standalone Quint state machines keep the safety, reachability and trace checks from the
// source branch. See spec/models/README.md for the Markdown source and command options.
import { spawnProcess } from "@thenetwork/core/runtime/process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { basename, join } from "node:path";

const ROOT = join(import.meta.dirname, "../..");
export const MODEL_DIR = "spec/models";
const OUTPUT_DIR = "runs/quint-models";
const DEFAULT_CACHE_DIR = join(ROOT, ".cache/quint-models");
const QUINT = join(ROOT, ".vibestack/node_modules/.bin/quint");
const QUINT_PKG = join(ROOT, ".vibestack/node_modules/@informalsystems/quint/package.json");
const SIMULATOR = join(ROOT, ".vibestack/vibestack/simulator.ts");
const RUNNER = join(ROOT, ".vibestack/vibestack/run.ts");
const CHECKER = join(ROOT, "packages/scripts/quint-check.ts");
const SIMULATOR_OWNER = {};
const SEED = "0x5eed";

function rustThreadsFor(jobs: number): string {
  return String(Math.max(1, Math.floor(availableParallelism() / Math.max(1, jobs))));
}

function quintVersionKey(): string {
  try {
    const pkg = JSON.parse(readFileSync(QUINT_PKG, "utf8")) as { version?: string };
    return pkg.version ?? "unknown";
  } catch {
    return "unknown";
  }
}

function fileKey(path: string, readFile: (p: string) => Buffer | string = readFileSync): string {
  try {
    return createHash("sha256").update(readFile(path)).digest("hex");
  } catch {
    return "unknown";
  }
}

export function modelCacheKey(
  text: string,
  verify: boolean,
  typecheckOnly: boolean,
  safetyCap: number,
  readFile: (p: string) => Buffer | string = readFileSync,
): string {
  return createHash("sha256")
    .update(JSON.stringify({
      v: 3,
      quint: quintVersionKey(),
      simulator: fileKey(SIMULATOR, readFile),
      runner: fileKey(RUNNER, readFile),
      checker: fileKey(CHECKER, readFile),
      seed: SEED,
      verify,
      typecheckOnly,
      safetyCap: Number.isFinite(safetyCap) ? safetyCap : "inf",
      text,
    }))
    .digest("hex")
    .slice(0, 24);
}

export function modelName(file: string): string | undefined {
  return /^[a-z][a-z0-9_]*\.md$/.test(file) ? basename(file, ".md") : undefined;
}

export function modelNames(): string[] {
  return readdirSync(join(ROOT, MODEL_DIR)).sort().flatMap((file) => modelName(file) ?? []);
}

export function modelSource(name: string): string {
  if (!/^[a-z][a-z0-9_]*$/.test(name)) throw new Error(`Invalid Quint model name: ${name}`);
  const spec = `${MODEL_DIR}/${name}.md`;
  const markdown = readFileSync(join(ROOT, spec), "utf8");
  const blocks = [...markdown.matchAll(/^```quint\n([\s\S]*?)^```[ \t]*$/gm)];
  if (blocks.length !== 1 || !new RegExp(`^module ${name}\\b`, "m").test(blocks[0][1])) {
    throw new Error(`${spec} must contain one complete Quint module named ${name}`);
  }
  return blocks[0][1];
}

function tangle(name: string): string {
  const source = modelSource(name);
  const file = `${OUTPUT_DIR}/${name}.qnt`;
  writeFileSync(join(ROOT, file), source);
  return file;
}

type Bounds = { maxSteps: number; maxSamples: number; verifySteps: number };
type Simulation = Pick<Bounds, "maxSteps" | "maxSamples"> & { invariant: string };
type Step = { name: string; args: string[]; expectViolation: boolean; simulation?: Simulation; expectRun?: string };

function bounds(text: string): Bounds {
  const b: Bounds = { maxSteps: 20, maxSamples: 4000, verifySteps: 8 };
  const line = text.match(/^\/\/\s*quint-check:(.*)$/m)?.[1] ?? "";
  for (const [, k, v] of line.matchAll(/([a-z-]+)=(\d+)/g)) {
    if (k === "max-steps") b.maxSteps = Number(v);
    if (k === "max-samples") b.maxSamples = Number(v);
    if (k === "verify-steps") b.verifySteps = Number(v);
  }
  return b;
}

// A small pool: at most `jobs` quint processes run at one time, across all models.
function pool(jobs: number) {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (running >= jobs) await new Promise<void>((r) => waiting.push(r));
    running++;
    try {
      return await fn();
    } finally {
      running--;
      waiting.shift()?.();
    }
  };
}

async function command(argv: string[], cwd = ROOT): Promise<{ code: number; out: string }> {
  const p = spawnProcess(argv, { cwd, stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code, out: out + err };
}

function simulationArgs(file: string, sim: Simulation): string[] {
  return [file, "--main", basename(file, ".qnt"), "--seed", SEED, "--max-steps", String(sim.maxSteps),
    "--max-samples", String(sim.maxSamples), "--invariant", sim.invariant];
}

function scratchFor(text: string): string | undefined {
  // The CLI requires init and step to be actions. Pass other forms to the CLI for validation.
  if (!/^\s*action\s+init\b/m.test(text) || !/^\s*action\s+step\b/m.test(text)) return;
  try {
    return mkdtempSync(join(tmpdir(), "thenetwork-quint-"));
  } catch {
    // The legacy CLI can run without writable temporary storage for compiled inputs.
  }
}

async function compileModel(file: string, scratch: string): Promise<boolean> {
  try {
    const { serve } = await import("../../.vibestack/vibestack/run.ts");
    const r = await serve(SIMULATOR_OWNER, SIMULATOR, [], undefined, {
      cwd: scratch,
      args: ["compile", join(ROOT, file), "--main", basename(file, ".qnt")],
    });
    return r.status === 0 && !r.stopped;
  } catch {
    return false;
  }
}

async function compiledSimulation(file: string, sim: Simulation, scratch: string, rustThreads: string): Promise<"safe" | "violation" | undefined> {
  const trace = join(scratch, `${sim.invariant}.itf.json`);
  try {
    const { serve } = await import("../../.vibestack/vibestack/run.ts");
    const r = await serve(SIMULATOR_OWNER, SIMULATOR, [], undefined, {
      cwd: scratch,
      args: ["run", ...simulationArgs(join(ROOT, file), sim),
        "--step", "step", "--n-traces", "1", "--n-threads", rustThreads, "--out-itf", trace],
    });
    if (r.stopped || !statSync(trace).size) return;
    if (r.status === 0) return "safe";
    if (r.status === 1 && /invariant violated/i.test(r.stdout + r.stderr)) return "violation";
  } catch {
    // Missing traces and evaluator errors need the legacy CLI.
  }
}

function stepsFor(file: string, text: string, verify: boolean, safetyCap: number): { steps: Step[]; problems: string[] } {
  const main = basename(file, ".qnt");
  const b = bounds(text);
  const steps: Step[] = [];
  const problems: string[] = [];
  if (/^\s*run\s+\w+/m.test(text)) {
    steps.push({ name: "test", args: ["test", file, "--main", main, "--seed", SEED], expectViolation: false });
  }
  const addSimulation = (invariant: string, maxSamples: number, expectViolation: boolean) => {
    const simulation = { invariant, maxSamples, maxSteps: b.maxSteps };
    steps.push({
      name: expectViolation ? `${invariant} (must be reachable)` : invariant,
      args: ["run", ...simulationArgs(file, simulation), "--backend", "rust"],
      expectViolation, simulation,
    });
  };
  if (/^\s*val\s+safety\b/m.test(text)) {
    addSimulation("safety", Math.min(b.maxSamples, safetyCap), false);
  } else problems.push(`${file} has no \`val safety\``);
  const witnesses = [...text.matchAll(/^\s*val\s+(witness_\w+)/gm)].map((m) => m[1]);
  if (!witnesses.length) problems.push(`${file} has no \`val witness_*\``);
  const traces = new Map<string, string>();
  for (const [, witness, trace] of text.matchAll(/^\/\/\s*quint-witness:\s+(witness_\w+)\s+(\w+)\s*$/gm)) {
    if (!witnesses.includes(witness) || traces.has(witness)) {
      problems.push(`${file} has an unknown or repeated witness trace for ${witness}`);
      continue;
    }
    const run = new RegExp(String.raw`^\s*run ${trace}\s*=(.*(?:\n[ \t]{4,}[^\n]*)*)`, "m").exec(text)?.[1];
    if (!run?.includes(`.expect(not(${witness}))`)) {
      problems.push(`${file} ${trace} must assert .expect(not(${witness}))`);
      continue;
    }
    traces.set(witness, trace);
  }
  for (const witness of witnesses) {
    const trace = traces.get(witness);
    if (trace) steps.push({ name: `${witness} (replayed by ${trace})`,
      args: ["test", file, "--main", main, "--seed", SEED, "--match", `^${trace}$`],
      expectViolation: false, expectRun: trace });
    else addSimulation(witness, b.maxSamples, true);
  }
  if (verify) {
    steps.push({ name: "verify safety", args: ["verify", file, "--main", main, "--invariant", "safety",
      "--max-steps", String(b.verifySteps)], expectViolation: false });
  }
  return { steps, problems };
}

async function checkModel(file: string, verify: boolean, typecheckOnly: boolean, safetyCap: number, run: ReturnType<typeof pool>, streamProgress: boolean, rustThreads: string, cacheDir?: string, dedicatedSafetyThreads?: string): Promise<string[]> {
  const text = readFileSync(join(ROOT, file), "utf8");
  const cacheKey = cacheDir ? modelCacheKey(text, verify, typecheckOnly, safetyCap) : undefined;
  const cacheFile = cacheDir && cacheKey ? join(cacheDir, `${basename(file, ".qnt")}-${cacheKey}.json`) : undefined;
  if (cacheFile && existsSync(cacheFile)) {
    try {
      const cached = JSON.parse(readFileSync(cacheFile, "utf8")) as { ok?: boolean; key?: string; lines?: string[] };
      if (cached.ok === true && cached.key === cacheKey && Array.isArray(cached.lines)) {
        console.log(`ok   ${file} (cached ${cacheKey})`);
        return [];
      }
    } catch {
      // Ignore corrupt cache entries and recompute cleanly.
    }
  }
  const lines: string[] = [];
  const failures: string[] = [];
  const report = (line: string) => {
    lines.push(line);
    if (streamProgress) console.log(line);
  };
  const progress = (phase: "start" | "fallback", name: string) => {
    if (streamProgress) console.log(`${phase} ${file} ${name}`);
  };
  const record = (name: string, ok: boolean, out: string, ms: number) => {
    report(`${ok ? "ok  " : "FAIL"} ${file} ${name} (${(ms / 1000).toFixed(1)}s)`);
    if (!ok) {
      failures.push(`${file} ${name}`);
      report(out.split("\n").slice(-40).join("\n"));
    }
  };
  const scratch = typecheckOnly ? undefined : scratchFor(text);
  try {
    const compiled = await run(async () => {
      const t0 = performance.now();
      progress("start", `typecheck (${scratch ? "compile" : "Quint CLI"})`);
      if (scratch && await compileModel(file, scratch)) {
        record("typecheck", true, "", performance.now() - t0);
        return scratch;
      }
      if (scratch) progress("fallback", "typecheck (Quint CLI)");
      const r = await command([QUINT, "typecheck", file]);
      record("typecheck", r.code === 0, r.out, performance.now() - t0);
    });
    if (!failures.length && !typecheckOnly) {
      const exec = (step: Step, threads = rustThreads) => run(async () => {
        const t0 = performance.now();
        progress("start", `${step.name} (${compiled && step.simulation ? `compiled evaluator, ${threads} threads` : "Quint CLI"})`);
        const simulated = compiled && step.simulation ? await compiledSimulation(file, step.simulation, compiled, threads) : undefined;
        if (simulated === (step.expectViolation ? "violation" : "safe")) {
          record(step.name, true, "", performance.now() - t0);
          return;
        }
        if (compiled && step.simulation) progress("fallback", `${step.name} (Quint CLI)`);
        const r = await command([QUINT, ...step.args]);
        const ok = step.expectViolation ? r.code !== 0 && /invariant violated/i.test(r.out)
          : r.code === 0 && (step.expectRun === undefined || r.out.includes(`${step.expectRun} passed 1 test(s)`));
        const disagreement = ok && !step.expectViolation && simulated === "violation";
        const out = disagreement ? `Invariant violated in the compiled simulation. The CLI retry did not reproduce it.\n${r.out}` : r.out;
        record(step.name, ok && !disagreement, out, performance.now() - t0);
      });
      const { steps, problems } = stepsFor(file, text, verify, safetyCap);
      failures.push(...problems);
      const verifySteps = steps.filter((s) => s.name === "verify safety");
      const dedicatedSafety = dedicatedSafetyThreads ? steps.find((s) => s.name === "safety") : undefined;
      const parallelSteps = steps.filter((s) => s.name !== "verify safety" && s !== dedicatedSafety);
      await Promise.all(parallelSteps.map((s) => exec(s)));
      if (dedicatedSafety) await exec(dedicatedSafety, dedicatedSafetyThreads);
      for (const s of verifySteps) await exec(s);
    }
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
  if (!streamProgress) console.log(lines.join("\n"));
  if (!failures.length && cacheDir && cacheFile && cacheKey) {
    mkdirSync(cacheDir, { recursive: true });
    const tmp = `${cacheFile}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ ok: true, key: cacheKey, lines }) + "\n");
    renameSync(tmp, cacheFile);
  }
  return failures;
}

export interface QuintCheckArgs {
  verify: boolean;
  cacheDir: string | undefined;
  jobs: number;
  safetyCap: number;
  named: string[];
  tangleOnly: boolean;
  typecheckOnly: boolean;
}

/**
 * Parse the CLI. Value options accept `--jobs 4` and `--jobs=4`; an unknown option is an
 * error, so a typo such as `--verfy` cannot silently run a weaker check than asked for.
 */
export function parseQuintCheckArgs(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): QuintCheckArgs {
  let verify = false;
  let useCache = Boolean(env.QUINT_CACHE_DIR);
  let cacheDir: string | undefined;
  let jobs: number | undefined;
  let safetyCap: number | undefined;
  let tangleOnly = false;
  let typecheckOnly = false;
  const named: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) { named.push(arg); continue; }
    const eq = arg.indexOf("=");
    const flag = eq >= 0 ? arg.slice(0, eq) : arg;
    const inline = eq >= 0 ? arg.slice(eq + 1) : undefined;
    const value = () => {
      const v = inline ?? argv[++i];
      if (v === undefined || v === "" || v.startsWith("--")) throw new Error(`${flag} takes a value`);
      return v;
    };
    switch (flag) {
      case "--verify": verify = true; break;
      case "--cache": useCache = true; break;
      case "--tangle-only": tangleOnly = true; break;
      case "--typecheck-only": typecheckOnly = true; break;
      case "--cache-dir": cacheDir = value(); break;
      case "--jobs": jobs = Number(value()); break;
      case "--safety-samples": safetyCap = Number(value()); break;
      default: throw new Error(`unknown option ${flag}`);
    }
    if (inline !== undefined && ["--verify", "--cache", "--tangle-only", "--typecheck-only"].includes(flag)) {
      throw new Error(`${flag} takes no value`);
    }
  }
  const resolvedJobs = jobs ?? availableParallelism();
  if (!Number.isInteger(resolvedJobs) || resolvedJobs < 1) throw new Error("--jobs takes a whole number of 1 or more");
  const resolvedCap = safetyCap ?? Infinity;
  if (safetyCap !== undefined && (!Number.isInteger(resolvedCap) || resolvedCap < 1)) {
    throw new Error("--safety-samples takes a whole number of 1 or more");
  }
  return {
    verify,
    cacheDir: cacheDir ?? (useCache ? (env.QUINT_CACHE_DIR || DEFAULT_CACHE_DIR) : undefined),
    jobs: resolvedJobs,
    safetyCap: resolvedCap,
    named,
    tangleOnly,
    typecheckOnly,
  };
}

if (import.meta.main) {
  let parsed: QuintCheckArgs;
  try {
    parsed = parseQuintCheckArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
  const { verify, cacheDir, jobs, safetyCap, named } = parsed;
  const names = named.length ? [...new Set(named.map((a) => basename(a).replace(/\.(qnt|md)$/, "")))] : modelNames();
  if (!names.length) {
    console.error(`No Quint models in ${MODEL_DIR}/`);
    process.exit(1);
  }
  mkdirSync(join(ROOT, OUTPUT_DIR), { recursive: true });
  const files = names.map(tangle);
  if (parsed.tangleOnly) {
    console.log(`Tangled ${files.length} models to ${OUTPUT_DIR}/`);
    process.exit(0);
  }
  if (!existsSync(QUINT)) {
    console.error("Quint is missing. Run pnpm run spec:setup.");
    process.exit(1);
  }
  const typecheckOnly = parsed.typecheckOnly;
  const t0 = performance.now();
  const run = pool(jobs);
  const rustThreads = rustThreadsFor(Math.min(jobs, files.length === 1 ? jobs : files.length));
  const dedicatedSafetyThreads = files.length === 1 ? String(Math.max(1, availableParallelism())) : undefined;
  const streamProgress = files.length === 1;
  const failures = (await Promise.all(files.map((f) => checkModel(f, verify, typecheckOnly, safetyCap, run, streamProgress, rustThreads, cacheDir, dedicatedSafetyThreads)))).flat();
  console.log(`\n${files.length} models, ${failures.length} failures, ${jobs} jobs (${dedicatedSafetyThreads ?? rustThreads} rust threads), ${((performance.now() - t0) / 1000).toFixed(0)}s`);
  for (const f of failures) console.log(`  ${f}`);
  process.exitCode = failures.length ? 1 : 0;
}
