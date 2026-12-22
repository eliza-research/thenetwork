import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { overlap, paired, pairedLine, saltSeed, idsSalted } from "../src/paired.ts";

type Block = "friendship" | "love" | "network";
interface SeedResult { seed: number; values: Record<string, number>; events: string[] }

const ARMS = {
  friendship: { n: 400, weeks: 8 },
  love: { weeks: 4, perCity: 300, world: { catfish: 0.005, bodyTypes: true, verification: true, relay: { engine: true }, review: 3, widen: true, checkin: true, rater: true } },
  network: { days: 21 },
};

const num = (x: unknown) => (typeof x === "number" ? x : NaN);

async function child(baseline: boolean, block: Block, seeds: number[], salt: number, opts: Record<string, unknown>): Promise<SeedResult[]> {
  const tree = process.cwd();
  const load = async (path: string) => import(pathToFileURL(join(tree, path)).href);
  const out: SeedResult[] = [];
  if (block === "friendship") {
    const { runFriendshipWorld } = await load("packages/sim/src/apps/friendship/world.ts");
    const { friendshipPackMatcher } = await load("packages/sim/src/apps/friendship/packMatcher.ts");
    const { friendshipMetrics } = await load("packages/sim/src/apps/friendship/metrics.ts");
    for (const seed of seeds) {
      const res = runFriendshipWorld({ seed, n: ARMS.friendship.n, weeks: ARMS.friendship.weeks, matcher: idsSalted(friendshipPackMatcher(opts), salt) });
      const m = friendshipMetrics(res);
      out.push({ seed, values: { meetups: m.meetups, v14: m.v14, repeatRate: m.repeatRate, evPerProposal: num(m.expected?.perProposal), evPerMember: num(m.expected?.perMember) },
        events: res.meetups.map((x: { activity: string; attendees: string[] }) => `${x.activity}:${[...x.attendees].sort().join(",")}`) });
      process.stderr.write(`  friendship seed ${seed} done\n`);
    }
  } else if (block === "love") {
    const { runLoveWorldAsync } = await load("packages/sim/src/apps/love/world.ts");
    const { loveEngineMatcher } = await load("packages/sim/src/apps/love/enginePack.ts");
    const { loveMetrics } = await load("packages/sim/src/apps/love/metrics.ts");
    const { worldOptions } = await load("packages/sim/src/apps/love/packEval.ts");
    const { world, weeks, perCity } = ARMS.love;
    for (const seed of seeds) {
      const res = await runLoveWorldAsync({ seed, perCity, weeks, matcher: loveEngineMatcher({ name: "love", options: opts, seed: saltSeed(seed, salt) }), ...worldOptions(world) });
      const m = loveMetrics(res);
      out.push({ seed, values: { dates: m.dates, secondDates: Math.round(m.secondDateRate * m.dates), goodDates: Math.round(m.goodDateRate * m.dates), evGoodPerProposal: num(m.expected?.goodPerProposal), evSecondPerProposal: num(m.expected?.secondPerProposal), evGoodPerMember: num(m.expected?.goodPerMember) },
        events: res.flows.filter((f: { stage: string }) => f.stage === "date").map((f: { first: string; partner: string }) => [f.first, f.partner].sort().join("|")) });
      process.stderr.write(`  love seed ${seed} done\n`);
    }
  } else {
    // Only arm A can be a checkout from before the harness moved into sim.
    const current = "packages/sim/harness/experiment.ts";
    const legacy = "packages/network/harness/experiment.ts";
    const useLegacy = baseline && !existsSync(join(tree, current)) && existsSync(join(tree, legacy));
    const { runArm } = await load(useLegacy ? legacy : current);
    for (const seed of seeds) {
      let events: string[] = [];
      const r = await runArm("consent", { days: ARMS.network.days, seed, network: { ...opts, ...(salt ? { seed: seed + 1000 * salt } : {}) },
        onRecords: (records: { type: string; attendance?: Record<string, { showed: boolean }> }[]) => {
          events = records.filter(x => x.type === "outcome").map(o => Object.entries(o.attendance ?? {}).filter(([, a]) => a.showed).map(([id]) => id).sort()).filter(ids => ids.length >= 2).map(ids => ids.join(","));
        } });
      out.push({ seed, values: { meetings: r.meetingsHeld, everyoneYes: r.proposalsAllYes, joined: r.newMembersJoined, evPerProposal: num(r.expected?.perProposal), evPerMember: num(r.expected?.perMember) }, events });
      process.stderr.write(`  network seed ${seed} done\n`);
    }
  }
  return out;
}

function checkTree(tree: string): void {
  const root = realpathSync(tree), bad: string[] = [];
  const scopes = [join("node_modules", "@thenetwork"), ...readdirSync(join(tree, "packages")).map(pkg => join("packages", pkg, "node_modules", "@thenetwork"))];
  for (const scope of scopes) {
    if (!existsSync(join(tree, scope))) continue;
    for (const l of readdirSync(join(tree, scope))) {
      const real = realpathSync(join(tree, scope, l));
      if (!real.startsWith(root + "/")) bad.push(`${scope}/${l} -> ${real}`);
    }
  }
  if (bad.length) throw new Error(`paired: ${tree} resolves workspace packages outside itself:\n  ${bad.join("\n  ")}`);
}

function runChild(arm: "A" | "B", tree: string, block: Block, seeds: number[], salt: number, opts: string): SeedResult[] {
  checkTree(tree);
  const r = spawnSync(process.execPath, ["--import", "tsx", import.meta.filename, "--child", block, "--arm", arm, "--seeds", seeds.join(","), "--salt", String(salt), "--opts", opts],
    { cwd: tree, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 1 << 28 });
  const line = r.stdout.split("\n").find(l => l.startsWith("RESULT "));
  if (r.status !== 0 || !line) throw new Error(`paired: the arm in ${tree} failed (exit ${r.status})\n${r.stdout.slice(-2000)}`);
  return parseResults(line.slice(7), tree);
}

const BLOCKS: readonly Block[] = ["friendship", "love", "network"];

function parseBlock(s: string | undefined): Block {
  const block = BLOCKS.find(b => b === s);
  if (!block) throw new Error(`paired: --block must be one of ${BLOCKS.join("|")}, got ${String(s)}`);
  return block;
}

function parseCount(name: string, s: string | undefined): number {
  const n = Number(s);
  if (s === undefined || !Number.isSafeInteger(n) || n < 0) throw new Error(`paired: --${name} must be a whole number 0 or more, got ${String(s)}`);
  return n;
}

function seedList(s: string | undefined): number[] {
  if (!s) throw new Error("paired: --seeds needs a list such as 1-20 or 1,3,5");
  return s.split(",").flatMap(part => {
    const [a, b, ...rest] = part.split("-");
    const lo = parseCount("seeds", a), hi = b === undefined ? lo : parseCount("seeds", b);
    if (rest.length || hi < lo) throw new Error(`paired: --seeds range ${part} is not valid`);
    return Array.from({ length: hi - lo + 1 }, (_, i) => lo + i);
  });
}

function parseOpts(name: string, s: string | undefined): Record<string, unknown> {
  let v: unknown;
  try { v = JSON.parse(s ?? "{}"); } catch (e) { throw new Error(`paired: --${name} is not JSON: ${e instanceof Error ? e.message : String(e)}`); }
  if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error(`paired: --${name} must be a JSON object`);
  return Object.fromEntries(Object.entries(v));
}

function parseResults(line: string, tree: string): SeedResult[] {
  const v: unknown = JSON.parse(line);
  const ok = Array.isArray(v) && v.every(r => r !== null && typeof r === "object" && typeof r.seed === "number"
    && r.values !== null && typeof r.values === "object" && Array.isArray(r.events) && r.events.every((e: unknown) => typeof e === "string"));
  if (!ok) throw new Error(`paired: the arm in ${tree} wrote a result of the wrong shape`);
  return v;
}

async function main() {
  const args = process.argv.slice(2);
  const arg = (name: string, d?: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1]! : d; };
  if (args[0] === "--child") {
    const res = await child(arg("arm") === "A", parseBlock(args[1]), seedList(arg("seeds")), parseCount("salt", arg("salt")), parseOpts("opts", arg("opts")));
    process.stdout.write(`RESULT ${JSON.stringify(res)}\n`);
    return;
  }
  const block = parseBlock(arg("block"));
  const here = resolve(import.meta.dirname, "../../..");
  const treeA = resolve(arg("a", here)!), treeB = resolve(arg("b", treeA)!);
  const seeds = seedList(arg("seeds", "1-20"));
  const saltA = parseCount("a-salt", arg("a-salt", "0")), saltB = parseCount("b-salt", arg("b-salt", "0"));
  parseOpts("a-opts", arg("a-opts", "{}")); parseOpts("b-opts", arg("b-opts", "{}"));
  console.log(`paired ${block}: seeds ${seeds.join(",")} (n ${seeds.length})\n  A ${treeA} salt ${saltA} ${arg("a-opts", "{}")}\n  B ${treeB} salt ${saltB} ${arg("b-opts", "{}")}`);
  const A = runChild("A", treeA, block, seeds, saltA, arg("a-opts", "{}")!);
  const B = runChild("B", treeB, block, seeds, saltB, arg("b-opts", "{}")!);
  const metrics: Record<string, unknown> = {};
  const report: Record<string, unknown> = { block, seeds, a: { tree: treeA, salt: saltA, opts: arg("a-opts", "{}") }, b: { tree: treeB, salt: saltB, opts: arg("b-opts", "{}") }, metrics };
  for (const k of Object.keys(A[0]!.values)) {
    const a = A.map(r => r.values[k] ?? NaN), b = B.map(r => r.values[k] ?? NaN);
    const absent = [a.some(x => !Number.isFinite(x)) && "A", b.some(x => !Number.isFinite(x)) && "B"].filter(Boolean);
    if (absent.length) { console.log(`  ${k}: not reported by arm ${absent.join(" and ")}`); continue; }
    console.log(`  ${k}: ${pairedLine(a, b)}`);
    metrics[k] = { a, b, ...paired(a, b) };
  }
  const same = A.map((r, i) => overlap(r.events, B[i]!.events));
  console.log(`  same events (Jaccard per seed): ${same.map(x => x.toFixed(2)).join(", ")}`);
  report.overlap = same;
  const out = arg("json");
  if (out) writeFileSync(out, JSON.stringify(report, null, 1));
}

await main();
