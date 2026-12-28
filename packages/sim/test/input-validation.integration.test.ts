import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import { generateFriendshipPersonas } from "../src/apps/friendship/persona.ts";
import { generateCareerPopulation } from "../src/apps/career/persona.ts";
import { createFriendshipWorld } from "../src/apps/friendship/world.ts";
import { createCareerWorld } from "../src/apps/career/world.ts";
import { createLoveWorld } from "../src/apps/love/world.ts";
import { generatePersonas } from "../src/generator.ts";
import { StubNetwork } from "../src/stubNetwork.ts";
import { loadScenario, runScenarioPassK } from "../src/scenario.ts";
import { runWorld } from "../src/world.ts";

const run = promisify(execFile);
const cli = (path: string, args: string[]) => run(process.execPath,
  ["--import", "tsx", path, ...args], { timeout: 90_000 });

test.each([undefined, 0, 73])("the scenario CLI applies a seed override of %s to the world and each repetition", async seed => {
  const path = "packages/sim/scenarios/stop-keyword.json";
  const scenario = await loadScenario(path);
  const factorySeeds: number[] = [];
  const reference = await runScenarioPassK(scenario, 2, { seed, network: (spec, runSeed) => {
    factorySeeds.push(runSeed);
    return new StubNetwork({ randomIntros: true, ...spec.stub, seed: runSeed });
  } });
  const args = ["--scenario", path, "--k", "2", "--no-log", ...(seed === undefined ? [] : [`--seed=${seed}`])];
  const output = await cli("packages/sim/src/cli.ts", args).catch(error => {
    if (error.code === 1 && !reference.passK) return { stdout: String(error.stdout) };
    throw error;
  });
  const first = seed ?? scenario.seed;
  expect(factorySeeds).toEqual([first, first + 1]);
  const rows = [...output.stdout.matchAll(/^\[(PASS|FAIL)\].+ seed=(\d+)$/gm)];
  expect(rows.map(row => [row[1], Number(row[2])])).toEqual(reference.runs.map(result => [result.pass ? "PASS" : "FAIL", result.seed]));
}, 100_000);

test("the simulation CLI validates all selected blocks and counts a repeated block once", async () => {
  const script = "packages/sim/run.ts";
  await expect(cli(script, ["--only=evals,"])).rejects.toMatchObject({ code: 2,
    stderr: expect.stringContaining("unknown block: <empty>"), stdout: "" });
  const result = await cli(script, ["--only", "evals", "--only=evals, evals"]);
  expect(result.stdout.match(/^== evals$/gm)).toEqual(["== evals"]);
  expect(result.stdout).toMatch(/PASS: [1-9][0-9]*\/[1-9][0-9]* blocking gates/);
}, 180_000);

test("the parallel simulation CLI runs wall-clock checks alone, in full, and reports blocks in request order", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sim-timings-"));
  try {
    const report = join(dir, "results.json");
    const args = ["--only", "journeys,evals", "--cache", "--cache-dir", dir, "--json", report];
    const first = await cli("packages/sim/run.ts", [...args, "--jobs", "2"]);
    const { total, timings, gates } = JSON.parse(readFileSync(report, "utf8"));
    expect(first.stdout.match(/^== .+$/gm)).toEqual(["== journeys", "== evals"]);
    expect([...new Set(gates.map((gate: { block: string }) => gate.block))]).toEqual(["journeys", "evals"]);
    expect(total + 0.2).toBeGreaterThanOrEqual(timings.journeys + timings.evals);

    const second = await cli("packages/sim/run.ts", args);
    expect(second.stdout).toContain("cached evals");
    expect(second.stdout).not.toContain("cached journeys");
    expect(second.stdout).toContain("runtime_offline_ms");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 180_000);

test.each(["", "consent,unknown", "consent,"])("the experiment refuses the complete malformed arm list %j", async selector => {
  await expect(cli("packages/sim/harness/experiment.ts", ["--days", "1", `--only=${selector}`])).rejects.toMatchObject({
    code: 2, stderr: expect.stringContaining("unknown experiment arm:"), stdout: "",
  });
}, 100_000);

test.each([
  ["packages/sim/src/cli.ts", "--seed=NaN", "--mode=discrete", "--personas=0", "--no-log", "--json"],
  ["packages/sim/harness/experiment.ts", "--seed=Infinity", "--only=push_baseline"],
])("the CLI %s rejects a malformed seed before emitting evidence", async (entry, ...args) => {
  await expect(cli(entry, ["--days", "1", ...args])).rejects.toMatchObject({
    code: 1, stderr: expect.stringContaining("--seed must be a finite number"), stdout: "",
  });
}, 100_000);

test.each([
  { args: ["--days=NaN"], code: 1, reason: "--days must be a positive finite number" },
  { args: ["--days=1", "--primed-met=NaN"], code: 1, reason: "--primed-met must be a finite number" },
  { args: ["--days=1", "--primed-partial=2"], code: 1, reason: "--primed-partial must be a finite number" },
  { args: ["--days=1", "--primed-identity="], code: 1, reason: "--primed-identity must be a finite number" },
  { args: ["--days=1", "--max-new=1.5"], code: 1, reason: "--max-new must be a non-negative safe integer" },
  { args: ["--days=1", "--plans=onn"], code: 2, reason: "unknown --plans value: onn" },
  { args: ["--days=1", "--sim-plans=offf"], code: 2, reason: "unknown --sim-plans value: offf" },
])("the experiment refuses $args before running an arm", async ({ args, code, reason }) => {
  await expect(cli("packages/sim/harness/experiment.ts", [...args, "--only=push_baseline"])).rejects.toMatchObject({
    code, stderr: expect.stringContaining(reason), stdout: "",
  });
}, 100_000);

test.each([
  ["friendship/cli.ts", "-3--1,1e-3", "-3,-2,-1,0.001", ["--only", "random", "--n", "8"], "1,,2"],
  ["career/cli.ts", "1e-3", "0.001", ["--arms", "keyword", "--per-city", "8", "--jobs", "2"], "1-2-3"],
  ["love/cli.ts", "-3--1", "-3,-2,-1", ["--only", "random", "--per-city", "8"], "3-1"],
  ["love/packEval.ts", "1-2", "1,2", ["--arms", "random", "--per-city", "8"], "0-10000"],
] as const)("the app CLI %s emits exactly the selected seeds and refuses a malformed list", async (entry, input, seeds, settings, invalid) => {
  const script = `packages/sim/src/apps/${entry}`;
  const report = await cli(script, ["--weeks", "1", ...settings, "--seeds", input]);
  expect(report.stdout).toContain(`seeds ${seeds}`);
  await expect(cli(script, ["--weeks", "1", ...settings, "--seeds", invalid])).rejects.toMatchObject({
    code: 1, stderr: expect.stringContaining("--seeds"), stdout: "",
  });
}, 180_000);

test("the native population generators reject malformed counts and preserve explicit zero", () => {
  for (const count of [NaN, -1, 2.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => generateFriendshipPersonas({ seed: 7, n: count })).toThrow(/non-negative safe integer/);
    expect(() => generateCareerPopulation({ seed: 7, perCity: count, jobsPerCity: 0 })).toThrow(/candidates per city/);
    expect(() => generateCareerPopulation({ seed: 7, perCity: 0, jobsPerCity: count })).toThrow(/jobs per city/);
  }
  expect(generateFriendshipPersonas({ seed: 7, n: 0 })).toEqual([]);
  expect(generateCareerPopulation({ seed: 7, perCity: 0, jobsPerCity: 0 })).toMatchObject({ candidates: [], jobs: [] });
  expect(generateCareerPopulation({ seed: 7, perCity: 2, jobsPerCity: 2 })).toMatchObject({
    candidates: expect.arrayContaining([expect.objectContaining({ id: "c-nyc-0000" })]),
    jobs: expect.any(Array),
  });
});

test.each([
  ["friendship", ["--n", " ", "--only", "pack"]],
  ["career", ["--per-city", "", "--arms", "pack"]],
  ["career", ["--per-city", "0", "--jobs"]],
] as const)("a blank or missing %s CLI population is invalid", async (app, args) => {
  await expect(cli(`packages/sim/src/apps/${app}/cli.ts`, ["--seeds", "1", "--weeks", "1", ...args])).rejects.toMatchObject({
    code: 1, stderr: expect.stringContaining("non-negative safe integer"),
  });
}, 100_000);


test.each([
  { args: ["--arms", "pack", "--realism", "v3"], reason: "invalid Career realism" },
  { args: ["--arms", "keyword,pack", "--gate-arm", "pak"], reason: "invalid Career gate arm" },
  { args: ["--arms", "pack", "--gate-arm", "pack"], reason: "invalid Career gate arm" },
])("Career rejects an invalid selector before emitting a result", async ({ args, reason }) => {
  await expect(cli("packages/sim/src/apps/career/cli.ts", ["--seeds", "1", "--weeks", "1", "--per-city", "2", "--jobs", "2", ...args]))
    .rejects.toMatchObject({ code: 1, stderr: expect.stringContaining(reason), stdout: "" });
}, 100_000);

test.each([["--preset", "missing"], ["--preset=constructor"], ["--preset="]])("Love refuses an invalid preset before emitting a result", async (...args) => {
  await expect(cli("packages/sim/src/apps/love/packEval.ts", ["--seeds", "1", "--weeks", "1", "--per-city", "2", "--arms", "love", ...args]))
    .rejects.toMatchObject({ code: 2, stderr: expect.stringContaining("unknown Love preset:"), stdout: "" });
}, 100_000);


test.each([
  { option: "--judge=0", reason: "--judge must be a positive safe integer" },
  { option: "--personas=", reason: "--personas must be a non-negative safe integer" },
  { option: "--adversarial-rate=NaN", reason: "adversarialRate must be a finite number" },
  { option: "--minor-share=", reason: "minorShare must be a finite number" },
  { option: "--days=0", reason: "world days must be a positive finite number" },
  { option: "--speed=0", reason: "accelerated speed must be a positive finite number" },
])("world CLI refuses $option before generating evidence", async ({ option, reason }) => {
  await expect(cli("packages/sim/src/cli.ts", ["--personas", "2", "--days", "1", "--mode", "accelerated", "--no-log", "--json", option]))
    .rejects.toMatchObject({ code: 1, stderr: expect.stringContaining(reason), stdout: "" });
}, 100_000);

test("native simulation inputs reject invalid values and support intentional empty populations", async () => {
  const seed = 7;
  const network = new StubNetwork({ seed });
  for (const days of [0, -1, NaN, Infinity]) {
    await expect(runWorld({ app: "ntwrk", seed, days, personas: [], network })).rejects.toThrow(/world days/);
  }
  for (const speed of [0, -1, NaN, Infinity]) {
    await expect(runWorld({ app: "ntwrk", seed, speed, mode: "accelerated", days: 1, personas: [], network })).rejects.toThrow(/accelerated speed/);
  }
  expect(() => generatePersonas({ seed, n: 2.5 })).toThrow(/personas/);
  for (const field of ["adversarialRate", "minorShare", "disclosureRate"] as const) {
    expect(() => generatePersonas({ seed, n: 2, [field]: Infinity })).toThrow(field);
  }
  expect(generatePersonas({ seed, n: 0, adversarialRate: 0, minorShare: 1, disclosureRate: 1 })).toEqual([]);
  const control = await runWorld({ app: "ntwrk", seed, days: 0.5, personas: [], network, writeLog: false });
  expect(control.records.filter(record => record.type === "persona")).toEqual([]);
});

test("all three weekly worlds reject partial or empty rounds before reading their populations", () => {
  for (const weeks of [0, -1, 1.5, NaN, Infinity]) {
    expect(() => createFriendshipWorld({ seed: 7, weeks })).toThrow(/weeks must be a positive safe integer/);
    expect(() => createCareerWorld({ seed: 7, weeks })).toThrow(/weeks must be a positive safe integer/);
    expect(() => createLoveWorld({ seed: 7, weeks })).toThrow(/weeks must be a positive safe integer/);
  }
});
