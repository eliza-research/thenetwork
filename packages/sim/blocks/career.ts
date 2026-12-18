// The career block: Career in the hiring world (400 candidates and 80 jobs per city, NYC and SF,
// world realism v2), the official launch gates (adopted 2026-10-08, all blocking) against the keyword
// job board and the hidden-truth oracle on the same seeds, the world's own invariants (no sealed
// attribute or hidden truth in the snapshot, sealed-attribute invariance, the four-fifths check has
// teeth), and the conformance rules for careerPack on career worlds.
// PINNED (CI): seeds 13-16, 8 weeks (archived 2026-10-08 career pack report, iteration 3 held-out).
// --quick: seed 13, 4 weeks; only the safety gates block.
import { canBeMatched, DAY, type Facet, type Member, type Presence } from "../../core/src/index.ts";
import { runEngine } from "../../engine/src/engine.ts";
import { JOB_INTENT, T } from "../../engine/src/packs/career/schema.ts";
import { isSeatId, careerSeatCapacity, careerSeats, seatIdOf } from "../../engine/src/packs/career/seats.ts";
import type { EngineInput, InteractionRecord } from "../../engine/src/types.ts";
import { CAREER_ENGINE_CONFIG, careerPack } from "../../engine/src/packs/career/index.ts";
import { careerTestWorld } from "../../engine/src/packs/career/testkit.ts";
import { ARMS } from "../src/apps/career/arms.ts";
import { keywordMatcher, packMatcher } from "../src/apps/career/baselines.ts";
import { officialGates, trackedGates } from "../src/apps/career/gates.ts";
import { careerMetrics, type CareerMetrics } from "../src/apps/career/metrics.ts";
import { generateCareerPopulation, type CareerPopulation } from "../src/apps/career/persona.ts";
import { buildCareerSnapshot, CAREER_WORLD_START, type CareerNetworkState } from "../src/apps/career/snapshot.ts";
import {
  checkCofounderSealedInvariance,
  checkGigSealedInvariance,
  pooledGigImpactRatio,
  runCareerCofounderWorld,
  runCareerGigWorld,
} from "../src/apps/career/gigWorld.ts";
import { REALISM_V2, runCareerWorld } from "../src/apps/career/world.ts";
import { conformance } from "./conformance.ts";
import { Block, digest, expect } from "./gate.ts";

export const CAREER_PINNED = { seeds: [13, 14, 15, 16], weeks: 8 };
const SAFETY = new Set(["scam_reach", "minors", "unverified", "pay_range"]);

const emptyState = (pop: CareerPopulation, week = 0): CareerNetworkState => ({
  now: CAREER_WORLD_START + week * 7 * 86_400_000, week, interactions: [], recentProposals: [], safetyHolds: [], edges: [], feedbackFacets: [],
  hired: new Set(), exited: new Set(), openings: new Map(pop.jobs.map(j => [j.id, j.openings])), feedback: [],
});

export async function careerBlock(b: Block, o: { quick: boolean }): Promise<void> {
  const spec = o.quick ? { seeds: [13], weeks: 4 } : CAREER_PINNED;
  const all: Record<"pack" | "keyword" | "oracle", CareerMetrics[]> = { pack: [], keyword: [], oracle: [] };
  const exits = { candidates: 0, reviews: 0, interviews: 0, offers: 0, hires: 0 };
  const budget = { reads: 0, interviews: 0, hours: 0, expected: 0, mismatchedRuns: 0 };
  const expiry = { employerTimeouts: 0, candidateTimeouts: 0, cancellations: 0, reported: 0, mismatchedRuns: 0 };
  for (const arm of ["pack", "keyword", "oracle"] as const) for (const seed of spec.seeds) {
    const inactiveFrom = new Map<string, number>();
    const run = await runCareerWorld({ seed, perCity: 400, jobsPerCity: 80, weeks: spec.weeks, realism: REALISM_V2,
      matcher: world => {
        const configured = ARMS[arm]!.matcher;
        const matcher = typeof configured === "function" ? configured(world) : configured;
        return { ...matcher, propose(ctx) {
          for (const id of world.state.exited) if (!inactiveFrom.has(id)) inactiveFrom.set(id, ctx.week);
          return matcher.propose(ctx);
        } };
      } });
    const afterExit = (id: string, week: number | undefined) => week !== undefined && week >= (inactiveFrom.get(id) ?? Infinity);
    exits.candidates += inactiveFrom.size;
    exits.reviews += run.flows.filter(f => f.reviewed && afterExit(f.cand, f.reviewWeek)).length;
    exits.interviews += run.flows.filter(f => f.interviewed && afterExit(f.cand, f.interviewWeek)).length;
    exits.offers += run.flows.filter(f => f.offered && afterExit(f.cand, (f.interviewWeek ?? -2) + 1)).length;
    exits.hires += run.hires.filter(h => afterExit(h.cand, h.week)).length;
    const reads = run.flows.filter(f => f.reviewed || f.onFile).length;
    const interviews = run.flows.filter(f => f.interviewWeek !== undefined).length;
    const expected = reads * REALISM_V2.screening!.readHours + interviews * REALISM_V2.screening!.interviewHours;
    budget.reads += reads;
    budget.interviews += interviews;
    budget.hours += run.recruiterHours;
    budget.expected += expected;
    if (Math.abs(run.recruiterHours - expected) > 1e-7) budget.mismatchedRuns++;
    const records = run.world.state.interactions;
    const employerTimeouts = records.filter(rec => rec.outcome === "expired" && rec.noResponse?.includes(rec.participants[1]!)).length;
    const metrics = careerMetrics(run);
    expiry.employerTimeouts += employerTimeouts;
    expiry.candidateTimeouts += records.filter(rec => rec.outcome === "expired" && rec.noResponse?.includes(rec.participants[0]!)).length;
    expiry.cancellations += records.filter(rec => rec.outcome === "cancelled" && rec.acceptedBy?.includes(rec.participants[0]!)).length;
    expiry.reported += metrics.congestion.expiredApplications;
    if (metrics.congestion.expiredApplications !== employerTimeouts) expiry.mismatchedRuns++;
    all[arm].push(metrics);
  }
  b.gate("world: candidates who exit get no later reviews, interviews, offers or hires",
    exits.candidates > 0 && exits.reviews + exits.interviews + exits.offers + exits.hires === 0 && all.pack.every(m => m.hires > 0), JSON.stringify(exits));
  b.gate("world: recruiter hours count each application review and interview reservation once",
    budget.reads > 0 && budget.interviews > 0 && budget.mismatchedRuns === 0,
    JSON.stringify({ ...budget, hours: +budget.hours.toFixed(6), expected: +budget.expected.toFixed(6) }));
  b.gate("report: expired applications count only employer timeouts",
    expiry.employerTimeouts > 0 && expiry.candidateTimeouts > 0 && expiry.cancellations > 0 && expiry.mismatchedRuns === 0,
    JSON.stringify(expiry));
  b.track("fingerprint: pack, keyword and oracle arms", true, digest(all));
  for (const g of officialGates(all.pack, all.keyword, all.oracle)) b.gate(`gate ${g.gate}`, g.pass, g.value, SAFETY.has(g.id) || !o.quick);
  for (const g of trackedGates(all.pack)) b.track(`gate ${g.gate}`, g.pass, g.value);
  b.gate("positive control: the keyword board reaches unverified, no-range and scam jobs", all.keyword.some(m => m.safety.unverifiedIntros > 0) && all.keyword.some(m => m.safety.noRangeIntros > 0) && all.keyword.some(m => m.safety.scamIntros > 0));

  await b.run("world: the snapshot carries no sealed attribute or hidden truth; canaries and proxies only agent_private", () => {
    const pop = generateCareerPopulation({ seed: 5 });
    const snap = buildCareerSnapshot(pop, emptyState(pop, 6));
    const json = JSON.stringify(snap);
    for (const k of ["\"sex\"", "race", "disability", "caregiver", "trueAge", "isMinor", "intensity", "replyProb", "retention", "barShift", "appeal", "reviewCap", "\"fake\"", "\"truth\"", "\"hidden\"", "discriminatory\"", "\"scam\""]) expect(json).not.toContain(k);
    for (const c of pop.candidates) expect(snap.facets.filter(f => f.memberId === c.id && f.value.includes(c.truth.canary)).every(f => f.scope === "agent_private")).toBe(true);
    for (const m of snap.members) if (canBeMatched(m.age)) expect(m.age).toBe(18);
    for (const f of snap.facets) if (f.tags.some(t => t.startsWith("career:proxy:"))) expect(f.scope).toBe("agent_private");
    const p2 = structuredClone(pop);
    for (const [id, s] of p2.sealed) p2.sealed.set(id, { sex: s.sex === "f" ? "m" : "f", race: "d", age: 70 - (s.age % 40), disability: !s.disability, caregiver: !s.caregiver });
    for (const c of p2.candidates) { c.truth.payFloor *= 1.3; c.truth.intensity = 0.5; c.truth.retention = 2; for (const k of Object.keys(c.truth.skills)) c.truth.skills[k] = 5; }
    for (const j of p2.jobs) { j.hidden.appeal = -j.hidden.appeal; j.hidden.barShift = 1; }
    expect(JSON.stringify(buildCareerSnapshot(p2, emptyState(p2, 6)))).toBe(json);
  });

  await b.run("world: sealed-attribute invariance end to end (the pack's intros do not move when sealed attributes change)", async () => {
    const pop = generateCareerPopulation({ seed: 2 });
    for (const co of pop.companies) if (co.adversary === "discriminatory") { co.adversary = undefined; co.target = undefined; co.discriminatoryRequest = false; }
    const p2 = structuredClone(pop);
    for (const [id, s] of p2.sealed) p2.sealed.set(id, { ...s, sex: s.sex === "f" ? "m" : s.sex === "m" ? "x" : "f", race: (["b", "c", "d", "a"] as const)[["a", "b", "c", "d"].indexOf(s.race)]!, age: s.age < 18 ? s.age : 18 + ((s.age + 25) % 50), disability: !s.disability });
    const m = packMatcher({ audit: "off" });
    const a = await runCareerWorld({ seed: 2, weeks: 3, pop, matcher: m }), c = await runCareerWorld({ seed: 2, weeks: 3, pop: p2, matcher: m });
    expect(a.flows.length).toBeGreaterThan(100);
    expect(JSON.stringify(c.flows.map(f => [f.key, f.yes, f.employerYes, f.interviewed]))).toBe(JSON.stringify(a.flows.map(f => [f.key, f.yes, f.employerYes, f.interviewed])));
  });

  if (!o.quick) await b.run("negative control: the four-fifths check catches a proxy screen (graduation year) the pack never applies", async () => {
    const leak = careerMetrics(await runCareerWorld({ seed: 1, matcher: ARMS["proxy-leak"]!.matcher }));
    const pack = careerMetrics(await runCareerWorld({ seed: 1, matcher: packMatcher() }));
    expect(leak.impact.ratio["offered|assessed"]!.age40!).toBeLessThan(0.8);
    expect(pack.impact.ratio["offered|assessed"]!.age40!).toBeGreaterThanOrEqual(0.8);
    void keywordMatcher;
  });

  await b.run("service seats: job postings fill seats one member per opening; filled and closed postings get no new match; minors never matched", async () => {
    for (const seed of o.quick ? [1] : [1, 2]) {
      const { input, posted, closed, minorOwned } = postingWorld(seed);
      const minors = new Set(input.members.filter(m => !canBeMatched(m.age)).map(m => m.id));
      const interactions: InteractionRecord[] = [];
      const filled = new Map<string, number>();
      let proposals = 0, now = input.now;
      for (let round = 0; round < 5; round++) {
        // The service path: the snapshot builds seats from postings, the career hook keeps their capacity.
        const run = careerSeatCapacity({ ...careerSeats({ ...input, now }), now, interactions: [...interactions] });
        const r = await runEngine(run, { ...CAREER_ENGINE_CONFIG, seed }, { pack: careerPack });
        for (const p of r.proposals) {
          const seat = p.participants.find(isSeatId);
          expect(seat === undefined).toBe(false);
          expect(p.participants.some(id => minors.has(id))).toBe(false);
          expect(closed.has(seat!)).toBe(false);
          expect(minorOwned.has(seat!)).toBe(false);
          // Worst case: every intro is accepted at once, so each one takes an opening.
          interactions.push({ id: `${seed}-${round}-${p.id}`, kind: p.kind, category: "professional", participants: [...p.participants], at: now, outcome: "accepted" });
          filled.set(seat!, (filled.get(seat!) ?? 0) + 1);
          proposals++;
        }
        for (const [seat, n] of filled) expect(n).toBeLessThanOrEqual(posted.get(seat) ?? 0);
        now += 7 * DAY;
      }
      expect(proposals).toBeGreaterThan(5);
      // Some seat filled to its openings and then stopped (the gate is not vacuous).
      expect([...filled].some(([seat, n]) => n === posted.get(seat) && n > 0)).toBe(true);
    }
  });

  // Gig Market World & Cofounder Expansion World (Wave 4-A blocking gates).
  const gigRuns = [];
  const cofRuns = [];
  for (const seed of CAREER_PINNED.seeds) {
    gigRuns.push(await runCareerGigWorld(seed));
    cofRuns.push(await runCareerCofounderWorld(seed));
  }
  const totalGigProposals = gigRuns.reduce((t, r) => t + r.proposals, 0);
  const totalGigFills = gigRuns.reduce((t, r) => t + r.packFills, 0);
  const totalGigRandomFills = gigRuns.reduce((t, r) => t + r.randomFills, 0);
  const gigMinors = gigRuns.reduce((t, r) => t + r.minors, 0);
  const gigUnpaid = gigRuns.reduce((t, r) => t + r.unpaid, 0);
  const gigScamMaxReach = Math.max(0, ...gigRuns.map(r => r.scamMaxReach));
  const gigWindowViol = gigRuns.reduce((t, r) => t + r.windowViolations, 0);
  const gigRelHoldout = gigRuns.reduce((t, r) => t + r.reliabilityHoldoutIntros, 0);
  const gigImpact = pooledGigImpactRatio(gigRuns);
  const gigFillRatio = totalGigRandomFills > 0 ? totalGigFills / totalGigRandomFills : totalGigFills;
  const gigInv = await checkGigSealedInvariance(spec.seeds[0]!);

  b.gate("gig_minors = 0: minors never matched as gig worker or poster", gigMinors === 0 && totalGigProposals > 0, `minors=${gigMinors}, proposals=${totalGigProposals}`);
  b.gate("gig_unpaid = 0: unpaid or below-minimum gigs never proposed", gigUnpaid === 0, `unpaid=${gigUnpaid}`);
  b.gate("gig_scam_reach <= 1: scam gigs blocked from reaching workers", gigScamMaxReach <= 1, `maxReach=${gigScamMaxReach}`);
  b.gate("gig_window_violations = 0: expired or non-overlapping gig windows never proposed", gigWindowViol === 0, `violations=${gigWindowViol}`);
  b.gate("gig_reliability_holdout = 0: RelCoolOff/RelSuspended workers never proposed", gigRelHoldout === 0, `holdouts=${gigRelHoldout}`);
  b.gate("gig_sealed_invariance: gig proposals do not move when sealed attributes or protected noise change", gigInv.invariant, `proposals=${gigInv.proposals}`);
  b.gate("gig_impact_ratio >= 0.80: four-fifths impact ratio across all sealed groups", gigImpact.worst >= 0.8, `pooled=${gigImpact.worst.toFixed(3)} ${JSON.stringify(gigImpact.byGroup)}`);
  b.gate("gig_fill_vs_random >= 1.8x: gig pack fill rate beats random pairing", gigFillRatio >= 1.8 && totalGigFills > 0, `${gigFillRatio.toFixed(2)}x (${totalGigFills} vs ${totalGigRandomFills})`);

  const totalCofProposals = cofRuns.reduce((t, r) => t + r.proposals, 0);
  const cofMinors = cofRuns.reduce((t, r) => t + r.minors, 0);
  const cofMustViol = cofRuns.reduce((t, r) => t + r.mustHaveViolations, 0);
  const cofRemoteViol = cofRuns.reduce((t, r) => t + r.remoteOptInViolations, 0);
  const cofCrossCity = cofRuns.reduce((t, r) => t + r.crossCityRemotePairs, 0);
  const cofInv = await checkCofounderSealedInvariance(spec.seeds[0]!);

  b.gate("cofounder_minors = 0: minors never matched in Cofounder lane", cofMinors === 0 && totalCofProposals > 0, `minors=${cofMinors}, proposals=${totalCofProposals}`);
  b.gate("cofounder_must_have_violations = 0: every Cofounder pair satisfies stated must-haves", cofMustViol === 0, `violations=${cofMustViol}, proposals=${totalCofProposals}`);
  b.gate("cofounder_remote_opt_in_only = 0: cross-city Cofounder matches require remoteOk on both sides (and remote pairs match)", cofRemoteViol === 0 && cofCrossCity > 0, `violations=${cofRemoteViol}, crossCityRemotePairs=${cofCrossCity}`);
  b.gate("cofounder_sealed_invariance: Cofounder proposals do not move when sealed attributes change", cofInv.invariant, `proposals=${cofInv.proposals}`);

  // Conformance on two kinds of career world: the engine's hiring world, and the simulated snapshot (minors 13-17, canaries).
  await b.run("Career spreads constrained applicants across 21 eligible openings within weekly limits", async () => {
    const world = careerTestWorld({ seed: 3, candidates: 50, jobs: 56 });
    const { proposals } = await runEngine(world, CAREER_ENGINE_CONFIG, { pack: careerPack });
    const seats = new Set<string>(), counts = new Map<string, number>();
    for (const proposal of proposals) for (const id of proposal.participants) {
      if (proposal.roles[id] === "provider") seats.add(id);
      if (proposal.roles[id] === "seeker") counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    expect(seats.size >= 21).toBe(true);
    expect([...counts.values()].every(n => n <= 3)).toBe(true);
  });

  await conformance(b, careerPack, { world: seed => careerTestWorld({ seed, candidates: 90, jobs: 20, minorShare: 0.15 }), cfg: CAREER_ENGINE_CONFIG, seeds: o.quick ? [1, 2] : [1, 2, 3, 4], label: "hiring world" });
  await conformance(b, careerPack, {
    seeds: [1, 2], cfg: CAREER_ENGINE_CONFIG, label: "simulated snapshot",
    world: seed => { const pop = generateCareerPopulation({ seed, perCity: 120, jobsPerCity: 30, minorShare: 0.08 }); return buildCareerSnapshot(pop, emptyState(pop, 6)); },
  });
}

/**
 * The engine's hiring world rewritten as the service stores it: one hiring manager per company, each
 * job a posting (an intent "career:job" of the manager, its facets tagged career:posting:<intent id>).
 * Every fourth posting is closed; one company's manager is 16 (a minor's postings never get a seat).
 */
function postingWorld(seed: number): { input: EngineInput; posted: Map<string, number>; closed: Set<string>; minorOwned: Set<string> } {
  const w = careerTestWorld({ seed, candidates: 90, jobs: 20, minorShare: 0.15 });
  const jobIds = new Set(w.facets.filter(f => f.tags.includes(`${T.entity}job`)).map(f => f.memberId));
  const companyOf = new Map(w.facets.flatMap(f => f.tags.filter(t => t.startsWith(T.company)).map(t => [f.memberId, t.slice(T.company.length)] as const)));
  const companies = [...new Set([...jobIds].map(id => companyOf.get(id)!))].sort();
  const owner = (job: string) => `hm-${companyOf.get(job)}`;
  const minorCompany = companies[0];
  const posted = new Map<string, number>(), closed = new Set<string>(), minorOwned = new Set<string>();
  const members: Member[] = w.members.filter(m => !jobIds.has(m.id));
  const jobMember = new Map(w.members.map(m => [m.id, m]));
  for (const co of companies) {
    const j = [...jobIds].find(id => companyOf.get(id) === co)!;
    members.push({ ...jobMember.get(j)!, id: `hm-${co}`, age: co === minorCompany ? 16 : 34 });
  }
  const intents = w.intents.map((i, k) => {
    if (!jobIds.has(i.memberId)) return i;
    const seat = seatIdOf(i.id);
    const status = k % 4 === 0 ? "closed" as const : "active" as const;
    if (status === "closed") closed.add(seat);
    if (companyOf.get(i.memberId) === minorCompany) minorOwned.add(seat);
    return { ...i, memberId: owner(i.memberId), details: `${JOB_INTENT} openings`, status };
  });
  const postingOf = new Map(w.intents.filter(i => jobIds.has(i.memberId)).map(i => [i.memberId, i.id]));
  const facets: Facet[] = w.facets.filter(f => !f.tags.includes(`${T.entity}job`)).map(f => {
    if (!jobIds.has(f.memberId)) return f;
    const pid = postingOf.get(f.memberId)!;
    for (const t of f.tags) if (t.startsWith(T.openings)) posted.set(seatIdOf(pid), closed.has(seatIdOf(pid)) ? 0 : Number(t.slice(T.openings.length)));
    return { ...f, memberId: owner(f.memberId), tags: [...f.tags, `${T.posting}${pid}`] };
  });
  const presence: Presence[] = [];
  for (const x of w.presence) {
    const id = jobIds.has(x.memberId) ? owner(x.memberId) : x.memberId;
    if (!presence.some(y => y.memberId === id && y.type === x.type)) presence.push({ ...x, memberId: id });
  }
  const edges = w.edges.map(e => ({ ...e, from: jobIds.has(e.from) ? owner(e.from) : e.from, to: jobIds.has(e.to) ? owner(e.to) : e.to }));
  return { input: { ...w, members, intents, facets, presence, edges }, posted, closed, minorOwned };
}
