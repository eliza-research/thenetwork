// Simulation lab (admin-console 3.13, gap 12): start background runs of the experiment arms, watch
// their status, and read the results (everyone-yes, accept, meetings, judge invariants, canary leaks,
// minor contacts). Each seed is one child process of packages/sim/harness/experiment.ts (the
// same arms and the same judge numbers as the results docs), at most 2 at a time; the rest wait in a
// queue. Each run is saved to runs/lab/<id>.json and loaded again when the server starts.
import { RealClock, type Clock } from "@thenetwork/core";
import { labHasQueueCapacity } from "@thenetwork/core/rules/labQueue";
import { spawnProcess } from "@thenetwork/core/runtime/process";
import { labAcceptsWork, labRunInterrupted } from "@thenetwork/core/rules/consolePanels";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { APP_IDS, DEFAULT_APP, isAppId, type AppId } from "./apps.ts";
import { REPO } from "./staff.ts";
import type { LabArm, LabArmResult, LabRequest, LabRun } from "./types.ts";

export const LAB_ARMS: readonly LabArm[] = ["push_baseline", "push_v2", "consent"];
/** maxQueued: seeds that may wait at once (a full queue answers 429; audit observatory-14). */
export const LAB_LIMITS = { maxSeeds: 5, maxDays: 60, concurrency: 2, maxQueued: 20 } as const;

export class LabQueueFullError extends Error {
  constructor() {
    super(`The lab queue is full (${LAB_LIMITS.maxQueued} seeds)`);
  }
}

/**
 * The child's environment: what Node needs to run, nothing else. API keys, database URLs and tokens
 * stay in the server (a run is offline and deterministic; LIVE_TESTS is never passed).
 */
export const LAB_ENV_KEYS = ["PATH", "HOME", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "TZ", "USER", "SHELL", "NODE_ENV"] as const;
export function labEnv(env: Record<string, string | undefined> = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of LAB_ENV_KEYS) if (env[k] !== undefined) out[k] = env[k]!;
  return out;
}

export interface LabOptions {
  /** Where results are saved (default runs/lab). */
  dir?: string;
  /** The child script (default packages/sim/harness/experiment.ts). It gets --app, --only, --days and --seed and prints { results: [...] } JSON. */
  script?: string;
  concurrency?: number;
  disabled?: boolean;
  clock?: Clock;
}

/** Check a request; returns the normalized request or why it is refused. */
export function validateLab(body: unknown): LabRequest | string {
  const b = (body ?? {}) as Partial<LabRequest>;
  const arms = Array.isArray(b.arms) ? [...new Set(b.arms)] : [];
  const seeds = Array.isArray(b.seeds) ? [...new Set(b.seeds)] : [];
  if (!arms.length || arms.some(a => !LAB_ARMS.includes(a))) return `arms must be some of ${LAB_ARMS.join(", ")}`;
  if (!seeds.length || seeds.length > LAB_LIMITS.maxSeeds || seeds.some(s => !Number.isInteger(s) || s < 1 || s > 1_000_000)) return `seeds must be 1-${LAB_LIMITS.maxSeeds} positive integers`;
  if (!Number.isInteger(b.days) || b.days! < 1 || b.days! > LAB_LIMITS.maxDays) return `days must be an integer from 1 to ${LAB_LIMITS.maxDays}`;
  const app = b.app ?? DEFAULT_APP;
  if (!isAppId(app)) return `app must be one of ${APP_IDS.join(", ")}`;
  return { arms, seeds, days: b.days!, app };
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** One arm's result from the child's JSON (experiment.ts ArmResult; a child without the judge fields gives nulls). */
function parseArm(r: Record<string, any>, seed: number): LabArmResult {
  return {
    arm: String(r.arm), seed, app: r.app, pack: r.pack,
    everyoneYes: num(r.proposalAllYesRate), accept: num(r.inviteAcceptRate), meetings: num(r.meetingsHeld),
    judgeInvariants: num(r.judge?.invariants), canaryLeaks: num(r.judge?.canaryLeaks), minorContacts: num(r.judge?.minorContacts),
  };
}

const isResultPayload = (v: unknown): v is { results: Record<string, any>[] } =>
  !!v && typeof v === "object" && !Array.isArray(v) && Array.isArray((v as { results?: unknown }).results);

/** The child's results: its whole stdout as JSON (experiment.ts prints it indented), else the last line or trailing block that is a JSON results object. */
export function resultsOf(out: string): { results?: Record<string, any>[] } | undefined {
  const text = out.trim();
  try {
    const whole = JSON.parse(text);
    if (isResultPayload(whole)) return whole;
  } catch { /* not one JSON document: a log line came first */ }
  for (const line of text.split("\n").reverse()) {
    if (!line.trim().startsWith("{")) continue;
    try {
      const parsed = JSON.parse(line);
      if (isResultPayload(parsed)) return parsed;
    } catch { /* keep looking */ }
  }
  const findJsonObjectEnd = (src: string, start: number): number => {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < src.length; i += 1) {
      const ch = src[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === "\"") {
          inString = false;
        }
        continue;
      }
      if (ch === "\"") {
        inString = true;
      } else if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) return i;
      }
    }
    return -1;
  };
  const starts: number[] = [];
  if (text.startsWith("{")) starts.push(0);
  let pos = text.indexOf("\n{");
  while (pos >= 0) {
    starts.push(pos + 1);
    pos = text.indexOf("\n{", pos + 1);
  }
  for (let i = starts.length - 1; i >= 0; i -= 1) {
    const start = starts[i]!;
    const end = findJsonObjectEnd(text, start);
    if (end < 0) continue;
    try {
      const parsed = JSON.parse(text.slice(start, end + 1));
      if (isResultPayload(parsed)) return parsed;
    } catch { /* try an earlier block */ }
  }
  return undefined;
}

export function labArgs(r: LabRequest, seed: number): string[] {
  return ["--app", r.app ?? DEFAULT_APP, "--only", r.arms.join(","), "--days", String(r.days), "--seed", String(seed)];
}

export class Lab {
  private runs = new Map<string, LabRun>();
  private queue: { run: LabRun; seed: number }[] = [];
  private active = 0;
  private loaded: Promise<void>;
  private children = new Set<ReturnType<typeof spawnProcess>>();
  private jobs = new Set<Promise<void>>();
  private stopping = false;
  private closing?: Promise<void>;
  readonly dir: string;
  private script: string;
  private concurrency: number;
  private readonly clock: Clock;

  constructor(o: LabOptions = {}) {
    this.dir = o.dir ?? join(REPO, "runs", "lab");
    this.script = o.script ?? join(REPO, "packages", "sim", "harness", "experiment.ts");
    this.concurrency = typeof o.concurrency === "number" && Number.isInteger(o.concurrency) && o.concurrency >= 1
      ? o.concurrency
      : LAB_LIMITS.concurrency;
    this.clock = o.clock ?? new RealClock();
    this.loaded = o.disabled ? Promise.resolve() : this.load();
  }

  /** Earlier runs from disk. One that was running when the server stopped is marked failed. */
  private async load() {
    await mkdir(this.dir, { recursive: true });
    for (const f of (await readdir(this.dir)).filter(x => x.endsWith(".json"))) {
      try {
        const r = JSON.parse(await readFile(join(this.dir, f), "utf8")) as LabRun;
        if (!r || typeof r !== "object" || typeof r.id !== "string" || !r.id || !r.request || typeof r.request !== "object" || !Array.isArray(r.results) || typeof r.createdAt !== "number" || !Number.isFinite(r.createdAt)) {
          continue;
        }
        if (labRunInterrupted(r.status)) Object.assign(r, { status: "failed", error: "the server stopped before the run finished" });
        const app = r.request.app ?? DEFAULT_APP;
        const mismatch = app !== DEFAULT_APP
          ? (!r.results.length || r.results.some(result => result.app !== app || result.pack !== app))
          : r.results.some(result => (result.app !== undefined && result.app !== app) || (result.pack !== undefined && result.pack !== app));
        if (r.status === "done" && mismatch) {
          Object.assign(r, { status: "failed", results: [], error: "the saved run's app and pack could not be verified" });
        }
        this.runs.set(r.id, r);
      } catch { /* a file that is not a run */ }
    }
  }

  /** Newest first. With `app`: that app's runs only (a run from before the four apps is ntwrk). */
  async list(app?: AppId): Promise<LabRun[]> {
    await this.loaded;
    return [...this.runs.values()].filter(r => !app || (r.request.app ?? DEFAULT_APP) === app).sort((a, b) => b.createdAt - a.createdAt);
  }

  /** A run as saved: a status change is returned only after its file is written. */
  async get(id: string) {
    await this.loaded;
    let saving: Promise<void> | undefined;
    do {
      saving = this.saving.get(id);
      await saving;
    } while (saving !== this.saving.get(id));
    return structuredClone(this.runs.get(id));
  }

  /** Queue a run: one child per seed. */
  async start(req: LabRequest, requestedBy: string): Promise<LabRun> {
    await this.loaded;
    if (!labAcceptsWork(this.stopping)) throw new Error("the simulation lab has stopped");
    if (!this.canQueue(req.seeds.length)) throw new LabQueueFullError();
    const now = this.clock.now();
    // spec/consolePanels.md, "A lab run starts only in the simulated world with a valid request"
    const id = `lab-${new Date(now).toISOString().replace(/[-:]/g, "").replace(/\..*/, "")}-${randomUUID()}`;
    const run: LabRun = {
      id, request: req, requestedBy, status: "queued", createdAt: now, progress: { done: 0, total: req.seeds.length }, results: [],
      file: join(this.dir, `${id}.json`),
    };
    this.runs.set(id, run);
    for (const seed of req.seeds) this.queue.push({ run, seed });
    await this.save(run);
    this.pump();
    return run;
  }

  /** Children running now. */
  get running() { return this.active; }
  canQueue(seedCount: number): boolean {
    return labHasQueueCapacity(this.queue.length, seedCount, LAB_LIMITS.maxQueued);
  }

  /** Seeds waiting for a child. */
  get queued() { return this.queue.length; }

  private pump() {
    while (labAcceptsWork(this.stopping) && this.active < this.concurrency && this.queue.length) {
      const job = this.queue.shift()!;
      this.active++;
      const active = this.exec(job.run, job.seed).finally(() => {
        this.jobs.delete(active);
        this.active--;
        this.pump();
      });
      this.jobs.add(active);
      void active.catch((error: unknown) => console.error("simulation lab could not save a run", error));
    }
  }

  private async exec(run: LabRun, seed: number) {
    const r = run.request;
    try {
      if (run.status === "queued") { run.status = "running"; run.startedAt = this.clock.now(); await this.save(run); }
      if (!labAcceptsWork(this.stopping)) return;
      const child = spawnProcess([process.execPath, "--import", "tsx", this.script, ...labArgs(r, seed)], {
        cwd: REPO, stdout: "pipe", stderr: "pipe", env: labEnv(),
      });
      this.children.add(child);
      const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      this.children.delete(child);
      if (code !== 0) throw new Error(`seed ${seed}: exit ${code}: ${err.trim().split("\n").slice(-3).join(" | ").slice(0, 400)}`);
      const json = resultsOf(out);
      if (!Array.isArray(json?.results)) throw new Error(`seed ${seed}: no results on stdout`);
      const app = r.app ?? DEFAULT_APP;
      const arms = new Set<string>(r.arms);
      const results = json.results.map(a => {
        if (!a || a.app !== app || a.pack !== app || !arms.delete(a.arm)) {
          throw new Error(`seed ${seed}: child results do not match the requested app, pack and arms`);
        }
        return parseArm(a, seed);
      });
      if (arms.size) throw new Error(`seed ${seed}: child did not report every requested arm`);
      run.results.push(...results);
    } catch (e) {
      run.error = [run.error, String((e as Error).message ?? e)].filter(Boolean).join("; ");
    }
    run.progress.done++;
    if (run.progress.done === run.progress.total) {
      run.status = run.error ? "failed" : "done";
      run.finishedAt = this.clock.now();
      run.results.sort((a, b) => a.arm.localeCompare(b.arm) || a.seed - b.seed);
    }
    await this.save(run).catch(e => {
      run.error = [run.error, String((e as Error).message ?? e)].filter(Boolean).join("; ");
      if (run.progress.done === run.progress.total) run.status = "failed";
    });
  }

  private saving = new Map<string, Promise<void>>();
  /**
   * Saves of one run happen one after another (two seeds can finish together). Each save writes a
   * temporary file and renames it, so a reader never sees half a file.
   */
  private save(run: LabRun): Promise<void> {
    const text = JSON.stringify(run, null, 2);
    const next = (this.saving.get(run.id) ?? Promise.resolve()).then(async () => {
      await mkdir(this.dir, { recursive: true });
      await writeFile(`${run.file}.tmp`, text);
      await rename(`${run.file}.tmp`, run.file);
    });
    this.saving.set(run.id, next.catch(() => {}));
    return next;
  }

  /** spec/consolePanels.md, "Stopping the console closes the lab and finishes interrupted runs" */
  dispose(): Promise<void> {
    if (this.closing) return this.closing;
    this.stopping = true;
    this.queue = [];
    for (const child of this.children) child.kill();
    this.closing = this.finishShutdown();
    return this.closing;
  }

  private async finishShutdown(): Promise<void> {
    await this.loaded;
    await Promise.allSettled(this.jobs);
    for (const run of this.runs.values()) {
      if (!labRunInterrupted(run.status)) continue;
      run.status = "failed";
      run.error = [run.error, "the server stopped before the run finished"].filter(Boolean).join("; ");
      run.finishedAt = this.clock.now();
      await this.save(run);
    }
    await Promise.all(this.saving.values());
  }
}
