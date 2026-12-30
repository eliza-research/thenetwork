// pnpm run sim: the single validation command. Offline and deterministic: no LLM, no network, and no
// Postgres except the safety block's Postgres scenarios, which run on a database of their own on the
// dev cluster (:54339) when it is there and are tracked as skipped when it is not. Each block runs
// simulations (or scores hand-written corpora) and checks named gates; the run exits 1 when any
// BLOCKING gate fails. Tracked gates are printed and never fail the run.
//
//   pnpm run sim                      evals, onboard, network, love, relay, career, friendship, clef (the CI run)
//   pnpm run sim --only love          one block (repeatable or comma-separated: --only network,career)
//   pnpm run sim --skip matching     run the default blocks except matching, which CI runs in parallel
//   pnpm run sim --only matching --matching-pack friendship  run one matching pack with the pinned workload
//   pnpm run sim --jobs 4             run independent blocks (and matching packs) in parallel child processes
//   pnpm run sim --quick              fewer seeds and shorter runs; quality gates become tracked
//   pnpm run sim --json out.json      write every gate to a file
//   pnpm run sim --only onboard --llm  also the onboarding LLM arm (keeps the provider keys; tracked only; never in CI)
//   pnpm run sim --only journeys --llm --max-cost-usd 0.25 --max-requests 80  journeys live-LLM friction rubric (tracked only)
//
// Blocks and pinned seeds (see each block's header in packages/sim/blocks/):
//   evals     packages/sim/evals/ corpora: consent replies, abuse, teen ages, wants, areas, negations, core replies, opt-out, leak guard
//   network   ConsentNetwork in the NYC world: invariants (seed 3, 10 days), consent vs push (seeds 1-3, 21 days) with the
//             attention and plans invariants, NYC scenarios, sim scenarios at pass^3, networkPack conformance
//   love      slop.date: seeds 13-16, 4 weeks, 300 per city; safety + passing quality gates block, known-failing gates tracked;
//             the relay inside the world (adversary personas after the reveal) and the photo in the probe; the love-live arm (the
//             service's love wiring and onboarding loop in the sim World, the stand-in review judge, seeds 21-22, 30 days)
//   relay     the relay policy (engine relay.ts): packages/sim/evals/relay/ corpora and scripted scenarios; photo-in-probe rule
//   career      peon.biz: seeds 13-16, 8 weeks; the official gates block
//   career-seats career job postings to seats to hiring managers through the ConsentNetwork (#9): intake, routing, double opt-in, exclusions, restart, close
//   friendship   friends.help: seeds 5-8, 8 weeks, 400 personas; the official gates block
//   meetup    5-city meetup setup, red-line venue selection, Top-1 + 3-pivot flow, external events & matchmakers, panic exit & no-show recovery (seeds 13-16, 4 weeks, 200 personas)
//   safety    slop.date photos (adults only, consent, rater), bans on every rejoin path, report -> hold -> ban, the reviewer
//             of record, SLA alerts and the bias monitor; its Postgres scenarios block when the dev Postgres runs, else tracked
//   ops       monitoring, alerts, cost, the console's deploy guards and image contents; on the dev Postgres (tracked):
//             the ops tables under row-level security and the backup drill (dump, restore, equal row counts)
//   pipeline  the real message path: signed Blooio webhook -> NetworkService -> Postgres (a throwaway database on the dev
//             cluster, :54339) -> persisted queue -> Blooio adapter -> fake provider, simulated clock; skipped (tracked) without Postgres
//   pipeline-love the love world on that path: 30 simulated days of joins, review, probes, dates, STOP, leave, a restart,
//             quiet hours, the person cap and a ban mid-relay through signed webhooks; skipped (tracked) without Postgres
//   audit     regression gates for the 2026-10-08 audit's P0/P1 fixes that lost their tests in the cleanup
//             (archived 2026-10-09 platform status report): NYC world (seed 3, 9 days), trust, plans, the four
//             site builds, the sites' API client and the Cloudflare deploy guard (refused commands only)
//   matching  the generic match core on planted worlds, engine only, per pack and lane: exactness against brute force
//             (seeds 1-10, N 100/200/400), pair-check cost (N 1k/10k/100k), parity, reciprocity, stability, circles
//   onboard   slop.date onboarding: packages/sim/evals/love-onboarding corpus gates (rules only) and the persona onboarding sim (seeds 13-14)
//   clef      P2 Clef weight fitting: synthetic labels from the love world's hidden appearance (seed 1, 2,000 labels
//             per dimension); ranking recovery, weights file round trip, extraction, bias audit
//   five-city 5-city (sf, nyc, la, chicago, miami) conversation-script suite through ConsentNetwork, VenueManager & MeetupCoordinator (--transcripts prints transcripts)
//   journeys  stratified 28-persona 4-channel suite + broad-spectrum 14-style / 6-age-bracket / 4-surface /
//             6-bad-actor / league-gap journey suite (<3s offline + optional --llm friction rubric)
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { writePath } from "../core/src/runtime/files.ts";
import { simBlockHash } from "./block-hash.ts";
import { Block, type Gate } from "./blocks/gate.ts";

type MatchingPhase = "core" | "core-1" | "core-2" | "hard";
type Opts = { quick: boolean; llm: boolean; transcripts: boolean; matchingPack?: string; matchingPhase?: MatchingPhase; innerJobs?: number; maxCostUsd?: number; maxRequests?: number };
const BLOCKS: Record<string, (b: Block, o: Opts) => Promise<void>> = {
  evals: async (b) => (await import("./blocks/evals.ts")).evalsBlock(b),
  network: async (b, o) => (await import("./blocks/network.ts")).networkBlock(b, o),
  matching: async (b, o) => (await import("./blocks/matching.ts")).matchingBlock(b, o),
  love: async (b, o) => (await import("./blocks/love.ts")).loveBlock(b, o),
  onboard: async (b, o) => (await import("./blocks/onboard.ts")).onboardBlock(b, o),
  relay: async (b) => (await import("./blocks/relay.ts")).relayBlock(b),
  career: async (b, o) => (await import("./blocks/career.ts")).careerBlock(b, o),
  "career-seats": async (b) => (await import("./blocks/career-seats.ts")).careerSeatsBlock(b),
  exchange: async (b, o) => (await import("./blocks/exchange.ts")).exchangeBlock(b, o),
  fallback: async (b, o) => (await import("./blocks/fallback.ts")).fallbackBlock(b, o),
  friendship: async (b, o) => (await import("./blocks/friendship.ts")).friendshipBlock(b, o),
  meetup: async (b, o) => (await import("./blocks/meetup.ts")).meetupBlock(b, o),
  pipeline: async (b) => (await import("./blocks/pipeline.ts")).pipelineBlock(b),
  "pipeline-love": async (b) => (await import("./blocks/pipeline-love.ts")).pipelineLoveBlock(b),
  safety: async (b) => (await import("./blocks/safety.ts")).safetyBlock(b),
  ops: async (b) => (await import("./blocks/ops.ts")).opsBlock(b),
  clef: async (b) => (await import("./blocks/clef.ts")).clefBlock(b),
  "five-city": async (b, o) => (await import("./blocks/five-city.ts")).fiveCityBlock(b, o),
  audit: async (b) => (await import("./blocks/audit.ts")).auditBlock(b),
  journeys: async (b, o) => (await import("./blocks/journeys.ts")).journeysBlock(b, o),
  "full-app": async (b, o) => (await import("./blocks/full-app.ts")).fullAppBlock(b, o),
  "age-liar": async (b, o) => (await import("./blocks/age-liar.ts")).ageLiarBlock(b, o),
};
const DEFAULT = ["evals", "onboard", "network", "matching", "love", "relay", "career", "career-seats", "exchange", "fallback", "friendship", "meetup", "clef", "five-city", "safety", "ops", "pipeline", "pipeline-love", "audit", "journeys", "full-app", "age-liar"];
const DISPATCH_WEIGHT: Readonly<Record<string, number>> = {
  "matching:ntwrk": 95,
  "matching:love": 92,
  "matching:friendship": 88,
  "matching:career": 84,
  matching: 95,
  network: 70,
  love: 65,
  friendship: 60,
  career: 55,
  "pipeline-love": 50,
  audit: 45,
  safety: 40,
  pipeline: 35,
  ops: 30,
  meetup: 28,
  "five-city": 25,
  onboard: 20,
  "age-liar": 15,
  relay: 15,
  "career-seats": 12,
  exchange: 12,
  fallback: 12,
  clef: 10,
  evals: 5,
};

const BLOCK_ALIASES: Readonly<Record<string, string>> = {
  love: "love",
  career: "career",
  friendship: "friendship",
};
const PG_BLOCKS = new Set(["pipeline", "pipeline-love", "safety", "ops", "audit", "full-app"]);
const WALL_CLOCK_BLOCKS = new Set(["full-app", "journeys"]);

export interface WorkerTask {
  readonly id: string;
  readonly block: string;
  readonly pack?: string;
}

export function resolveBlockName(name: string): string {
  return Object.hasOwn(BLOCK_ALIASES, name) ? BLOCK_ALIASES[name]! : name;
}

export function parsePositiveNumberFlag(
  args: readonly string[],
  flag: string,
): { ok: true; value: number | undefined } | { ok: false; error: string } {
  const raws: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === `--${flag}`) {
      const next = args[i + 1];
      raws.push(next !== undefined && !next.startsWith("--") ? next : "");
    } else if (arg.startsWith(`--${flag}=`)) {
      raws.push(arg.slice(flag.length + 3));
    }
  }
  if (raws.length === 0) return { ok: true, value: undefined };
  if (raws.length !== 1) return { ok: false, error: `--${flag} may only be specified once.` };
  const raw = raws[0]!.trim();
  const n = Number(raw);
  if (!raw || !Number.isFinite(n) || n <= 0) {
    return { ok: false, error: `--${flag} must be a positive number.` };
  }
  return { ok: true, value: n };
}

export function hasSkippedPgGate(block: string, gates: readonly Gate[]): boolean {
  if (!PG_BLOCKS.has(block)) return false;
  return gates.some(g => !g.blocking && /skipped/i.test(`${g.name} ${g.detail ?? ""}`));
}

export function canCacheBlockRun(block: string, gates: readonly Gate[]): boolean {
  if (gates.length === 0) return false;
  if (gates.some(g => g.blocking && !g.pass)) return false;
  if (hasSkippedPgGate(block, gates)) return false;
  return true;
}

export function validateCachedGates(block: string, expectedHash: string, raw: unknown): Gate[] | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const parsed = raw as { ok?: unknown; hash?: unknown; block?: unknown; gates?: unknown };
  if (parsed.ok !== true || parsed.hash !== expectedHash || parsed.block !== block || !Array.isArray(parsed.gates)) {
    return undefined;
  }
  const gates = parsed.gates as Gate[];
  if (!canCacheBlockRun(block, gates)) return undefined;
  return gates;
}

export function finalizeWorkerOutcome(
  task: WorkerTask,
  outFile: string,
  exit: { code: number | null; signal: NodeJS.Signals | null; spawnErr?: Error },
): { gates: Gate[]; cacheable: boolean } {
  const { code, signal, spawnErr } = exit;
  let gates: Gate[] = [];
  let parseError: string | undefined;
  if (existsSync(outFile)) {
    try {
      const parsed = JSON.parse(readFileSync(outFile, "utf8")) as { gates?: unknown };
      if (Array.isArray(parsed.gates) && parsed.gates.length > 0) {
        gates = parsed.gates as Gate[];
      } else {
        parseError = Array.isArray(parsed.gates) ? "worker reported zero gates" : "worker output missing gates array";
      }
    } catch (e) {
      parseError = (e as Error)?.message ?? String(e);
    }
  } else {
    parseError = spawnErr ? spawnErr.message : signal ? `killed by ${signal}` : `exited with code ${code}`;
  }
  if (parseError) {
    gates = [{ block: task.block, name: `${task.id} block ran to completion`, pass: false, blocking: true, detail: parseError }];
    return { gates, cacheable: false };
  }
  if (spawnErr || signal !== null || code !== 0) {
    if (!gates.some(g => g.blocking && !g.pass)) {
      const why = spawnErr ? spawnErr.message : signal ? `killed by ${signal}` : `exited with code ${code}`;
      gates = [...gates, { block: task.block, name: `${task.id} worker exited cleanly`, pass: false, blocking: true, detail: why }];
    }
    return { gates, cacheable: false };
  }
  return { gates, cacheable: canCacheBlockRun(task.block, gates) };
}

async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
const values = (k: string) => argv.flatMap((x, i) => (x === `--${k}` ? (argv[i + 1] ?? "").split(",") : x.startsWith(`--${k}=`) ? x.slice(k.length + 3).split(",") : []));
const only = [...new Set(values("only").map(name => resolveBlockName(name.trim())))];
const skip = [...new Set(values("skip").map(name => resolveBlockName(name.trim())))];
const unknown = [...new Set([...only, ...skip])].filter(x => !Object.hasOwn(BLOCKS, x)).map(name => name || "<empty>");
if (unknown.length) { console.error(`unknown block: ${unknown.join(", ")}; known: ${Object.keys(BLOCKS).join(", ")}`); process.exit(2); }
if (only.length && skip.length) { console.error("Choose --only or --skip."); process.exit(2); }
const run = only.length ? only : DEFAULT.filter(name => !skip.includes(name));
if (!run.length) { console.error("Select at least one simulation block."); process.exit(2); }
const matchingPacks = values("matching-pack").filter(Boolean);
const matchingPack = matchingPacks[0];
const matchingPhases = values("matching-phase").filter(Boolean);
const matchingPhaseRaw = matchingPhases[0];
const matchingPhase: MatchingPhase | undefined =
  matchingPhaseRaw === "core" || matchingPhaseRaw === "core-1" || matchingPhaseRaw === "core-2" || matchingPhaseRaw === "hard"
    ? matchingPhaseRaw
    : undefined;
if (argv.some(arg => arg === "--matching-phase" || arg.startsWith("--matching-phase="))) {
  if (matchingPhases.length !== 1 || !matchingPhase || !run.includes("matching")) {
    console.error("--matching-phase requires the matching block and one of core, core-1, core-2, hard.");
    process.exit(2);
  }
}
const envInnerJobs = Number(process.env.SIM_INNER_JOBS ?? "1");
const innerJobs = Number.isInteger(envInnerJobs) && envInnerJobs > 1 ? envInnerJobs : 1;
const parsePosNum = (flag: string): number | undefined => {
  const parsed = parsePositiveNumberFlag(argv, flag);
  if (!parsed.ok) { console.error(parsed.error); process.exit(2); }
  return parsed.value;
};
const maxCostUsd = parsePosNum("max-cost-usd");
const maxRequests = parsePosNum("max-requests");
const workerOut = values("sim-worker").find(Boolean);
const cacheWriteOnly = argv.includes("--cache-write-only");
const useCache = argv.includes("--cache") || cacheWriteOnly || Boolean(process.env.SIM_CACHE_DIR);
const cacheDir = values("cache-dir").find(Boolean) ?? (useCache ? (process.env.SIM_CACHE_DIR || join(process.cwd(), ".cache/sim-blocks")) : undefined);
const hasJobsFlag = argv.some(arg => arg === "--jobs" || arg.startsWith("--jobs="));
let jobs = 1;
if (hasJobsFlag) {
  const rawJobs = values("jobs").map(s => s.trim()).filter(Boolean);
  if (rawJobs.length === 0 || (rawJobs.length === 1 && rawJobs[0]!.startsWith("-"))) {
    jobs = Math.min(4, availableParallelism());
  } else if (rawJobs.length === 1 && /^\d+$/.test(rawJobs[0]!) && Number(rawJobs[0]!) >= 1) {
    jobs = Number(rawJobs[0]!);
  } else {
    console.error(`--jobs requires a positive integer (got: ${rawJobs.join(", ")}).`);
    process.exit(2);
  }
}
const opts: Opts = { quick: argv.includes("--quick"), llm: argv.includes("--llm"), transcripts: argv.includes("--transcripts"), matchingPack, matchingPhase, innerJobs, maxCostUsd, maxRequests };

// Simulations never call a model: fail fast if any code path tries. The one exception is --llm
// arms (onboard / journeys), which keep provider keys and emit tracked gates only.
if (opts.llm) { if (!workerOut) console.log("--llm: provider keys kept for --llm arms (tracked gates only)"); }
else for (const k of ["OPENAI_API_KEY", "SURPLUS_API_KEY", "CLOUDFLARE_AI_TOKEN", "CLOUDFLARE_API_TOKEN"]) delete process.env[k];

if (argv.some(arg => arg === "--matching-pack" || arg.startsWith("--matching-pack="))) {
  const { MATCHING_PACKS } = await import("./blocks/matching.ts");
  if (matchingPacks.length !== 1 || !MATCHING_PACKS.some(app => app === matchingPack) || !run.includes("matching")) {
    console.error(`--matching-pack requires the matching block and one of ${MATCHING_PACKS.join(", ")}.`);
    process.exit(2);
  }
}

if (workerOut) {
  const name = run[0]!;
  const b = new Block(name);
  const t = performance.now();
  try { await BLOCKS[name]!(b, opts); } catch (e) { b.gate(`${name} block ran to completion`, false, (e as Error)?.stack ?? String(e)); }
  const durationMs = performance.now() - t;
  await writePath(workerOut, JSON.stringify({ block: name, pack: opts.matchingPack ?? null, durationMs, gates: b.gates }));
  process.exit(b.gates.some(g => g.blocking && !g.pass) ? 1 : 0);
}

interface WorkerResult {
  readonly task: WorkerTask;
  readonly gates: Gate[];
  readonly stdout: string;
  readonly stderr: string;
  readonly startMs: number;
  readonly endMs: number;
}

function blockCacheFile(task: WorkerTask): { hash: string; file: string } | undefined {
  if (!cacheDir || opts.quick || opts.llm || WALL_CLOCK_BLOCKS.has(task.block)) return undefined;
  const pgTag = PG_BLOCKS.has(task.block) && process.env.REQUIRE_PG === "1" ? "pg1" : "pg0";
  const hash = simBlockHash(task.block);
  const safeId = task.id.replace(/[^a-z0-9_-]/gi, "_");
  const phaseSuffix = task.block === "matching" && opts.matchingPhase ? `-${opts.matchingPhase}` : "";
  return { hash, file: join(cacheDir, `${safeId}${phaseSuffix}-${pgTag}-${hash}.json`) };
}

function readBlockCache(task: WorkerTask): { hash: string; gates: Gate[] } | undefined {
  if (cacheWriteOnly) return undefined;
  const entry = blockCacheFile(task);
  if (!entry || !existsSync(entry.file)) return undefined;
  try {
    const gates = validateCachedGates(task.block, entry.hash, JSON.parse(readFileSync(entry.file, "utf8")));
    if (!gates) return undefined;
    return { hash: entry.hash, gates };
  } catch {
    return undefined;
  }
}

function writeBlockCache(task: WorkerTask, gates: readonly Gate[]): void {
  const entry = blockCacheFile(task);
  if (!entry) return;
  if (!canCacheBlockRun(task.block, gates)) return;
  mkdirSync(cacheDir!, { recursive: true });
  const tmp = `${entry.file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ ok: true, hash: entry.hash, block: task.block, gates }) + "\n");
  renameSync(tmp, entry.file);
}

function runWorkerTask(scriptPath: string, task: WorkerTask, outFile: string, workerInnerJobs?: number): Promise<WorkerResult> {
  const cached = readBlockCache(task);
  if (cached) {
    const now = performance.now();
    return Promise.resolve({
      task,
      gates: cached.gates,
      stdout: `  cached ${task.id} (${cached.hash})\n`,
      stderr: "",
      startMs: now,
      endMs: now,
    });
  }
  return new Promise(resolve => {
    const args = [...process.execArgv, scriptPath, "--only", task.block, "--sim-worker", outFile];
    if (task.pack) args.push("--matching-pack", task.pack);
    if (opts.matchingPhase) args.push("--matching-phase", opts.matchingPhase);
    if (opts.quick) args.push("--quick");
    if (opts.llm) args.push("--llm");
    if (opts.transcripts) args.push("--transcripts");
    if (opts.maxCostUsd !== undefined) args.push("--max-cost-usd", String(opts.maxCostUsd));
    if (opts.maxRequests !== undefined) args.push("--max-requests", String(opts.maxRequests));

    const startMs = performance.now();
    const env = workerInnerJobs && workerInnerJobs > 1
      ? { ...process.env, SIM_INNER_JOBS: String(workerInnerJobs) }
      : process.env;
    const child = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => outChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => errChunks.push(chunk));

    let settled = false;
    const finish = (code: number | null, signal: NodeJS.Signals | null, spawnErr?: Error) => {
      if (settled) return;
      settled = true;
      const endMs = performance.now();
      const stdout = Buffer.concat(outChunks).toString("utf8");
      const stderr = Buffer.concat(errChunks).toString("utf8");
      const { gates, cacheable } = finalizeWorkerOutcome(task, outFile, { code, signal, spawnErr });
      if (cacheable) writeBlockCache(task, gates);
      resolve({ task, gates, stdout, stderr, startMs, endMs });
    };

    child.on("error", err => finish(null, null, err));
    child.on("close", (code, signal) => finish(code, signal));
  });
}

const all: Gate[] = [];
const timings: Record<string, number> = {};
const t0 = performance.now();

const shouldParallelize = jobs > 1 && (run.length > 1 || (run.length === 1 && run[0] === "matching" && !opts.matchingPack));

if (!shouldParallelize) {
  for (const name of run) {
    console.log(`\n== ${name}${opts.quick ? " (quick)" : ""}`);
    const task: WorkerTask = { id: name === "matching" && opts.matchingPack ? `matching:${opts.matchingPack}` : name, block: name, ...(name === "matching" && opts.matchingPack ? { pack: opts.matchingPack } : {}) };
    const cached = readBlockCache(task);
    if (cached) {
      console.log(`  cached ${task.id} (${cached.hash})`);
      timings[name] = 0;
      all.push(...cached.gates);
      const failedCount = cached.gates.filter(g => g.blocking && !g.pass).length, tracked = cached.gates.filter(g => !g.blocking).length;
      console.log(`-- ${name}: ${cached.gates.length - tracked - failedCount}/${cached.gates.length - tracked} blocking gates pass${tracked ? `, ${tracked} tracked` : ""} (0s)`);
      continue;
    }
    const b = new Block(name);
    const t = performance.now();
    try { await BLOCKS[name]!(b, opts); } catch (e) { b.gate(`${name} block ran to completion`, false, (e as Error)?.stack ?? String(e)); }
    timings[name] = Math.round((performance.now() - t) / 100) / 10;
    all.push(...b.gates);
    writeBlockCache(task, b.gates);
    const failed = b.gates.filter(g => g.blocking && !g.pass).length, tracked = b.gates.filter(g => !g.blocking).length;
    console.log(`-- ${name}: ${b.gates.length - tracked - failed}/${b.gates.length - tracked} blocking gates pass${tracked ? `, ${tracked} tracked` : ""} (${timings[name]}s)`);
  }
} else {
  const { MATCHING_PACKS } = run.includes("matching") && !opts.matchingPack
    ? await import("./blocks/matching.ts")
    : { MATCHING_PACKS: [] as readonly string[] };
  const tasksByBlock = new Map<string, WorkerTask[]>();
  const tasks: WorkerTask[] = [];
  for (const name of run) {
    const group: WorkerTask[] = name === "matching" && !opts.matchingPack
      ? MATCHING_PACKS.map(pack => ({ id: `matching:${pack}`, block: "matching", pack }))
      : [{ id: name, block: name, ...(name === "matching" && opts.matchingPack ? { pack: opts.matchingPack } : {}) }];
    tasksByBlock.set(name, group);
    tasks.push(...group);
  }

  const timed = tasks.filter(task => WALL_CLOCK_BLOCKS.has(task.block));
  const queue = tasks.filter(task => !WALL_CLOCK_BLOCKS.has(task.block))
    .sort((a, b) => (DISPATCH_WEIGHT[b.id] ?? 10) - (DISPATCH_WEIGHT[a.id] ?? 10));
  const results = new Map<string, WorkerResult>();
  const scriptPath = fileURLToPath(import.meta.url);
  const tmpDir = mkdtempSync(join(tmpdir(), "thenetwork-sim-"));
  let nextPrintIdx = 0;

  const flushReadyBlocks = () => {
    while (nextPrintIdx < run.length) {
      const name = run[nextPrintIdx]!;
      const group = tasksByBlock.get(name)!;
      if (!group.every(t => results.has(t.id))) break;
      const done = group.map(t => results.get(t.id)!);
      console.log(`\n== ${name}${opts.quick ? " (quick)" : ""}`);
      const blockGates: Gate[] = [];
      let minStart = Infinity, maxEnd = 0;
      for (const r of done) {
        if (r.stdout) process.stdout.write(r.stdout);
        if (r.stderr) process.stderr.write(r.stderr);
        blockGates.push(...r.gates);
        if (r.startMs < minStart) minStart = r.startMs;
        if (r.endMs > maxEnd) maxEnd = r.endMs;
      }
      timings[name] = Math.round(Math.max(0, maxEnd - minStart) / 100) / 10;
      all.push(...blockGates);
      const failedCount = blockGates.filter(g => g.blocking && !g.pass).length;
      const tracked = blockGates.filter(g => !g.blocking).length;
      console.log(`-- ${name}: ${blockGates.length - tracked - failedCount}/${blockGates.length - tracked} blocking gates pass${tracked ? `, ${tracked} tracked` : ""} (${timings[name]}s)`);
      nextPrintIdx++;
    }
  };

  const dispatch = async (task: WorkerTask, idx: number) => {
    const outFile = join(tmpDir, `${idx}-${task.id.replace(/[^a-z0-9_-]/gi, "_")}.json`);
    const inner = (task.block === "friendship" || task.block === "love") && jobs >= 4 ? 2 : undefined;
    const res = await runWorkerTask(scriptPath, task, outFile, inner);
    results.set(task.id, res);
    flushReadyBlocks();
  };

  try {
    let cursor = 0;
    const workerCount = Math.min(jobs, queue.length);
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (cursor < queue.length) {
        const idx = cursor++;
        await dispatch(queue[idx]!, idx);
      }
    }));
    for (const [index, task] of timed.entries()) {
      console.log(`[sim] Running ${task.id} alone to measure wall time`);
      await dispatch(task, queue.length + index);
    }
    flushReadyBlocks();
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

const failed = all.filter(g => g.blocking && !g.pass);
const total = Math.round((performance.now() - t0) / 100) / 10;
console.log(`\n${failed.length ? "FAIL" : "PASS"}: ${all.filter(g => g.blocking).length - failed.length}/${all.filter(g => g.blocking).length} blocking gates, ${all.filter(g => !g.blocking && !g.pass).length} tracked off target, ${total}s (${Object.entries(timings).map(([k, v]) => `${k} ${v}s`).join(", ")})`);
for (const g of failed) console.error(`  FAIL [${g.block}] ${g.name}${g.detail ? `: ${g.detail.split("\n")[0]}` : ""}`);
const out = values("json").find(Boolean);
if (out) await writePath(out, JSON.stringify({ quick: opts.quick, blocks: run, timings, total, gates: all }, null, 1));
await new Promise<void>(resolve => {
  process.stdout.write("", () => {
    process.stderr.write("", () => resolve());
  });
});
process.exit(failed.length ? 1 : 0);
}

function safeRealpath(path: string): string {
  try { return realpathSync(path); } catch { return resolve(path); }
}

if (process.argv[1] && safeRealpath(process.argv[1]) === safeRealpath(fileURLToPath(import.meta.url))) {
  await main();
}
