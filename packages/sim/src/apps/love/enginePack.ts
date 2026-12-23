// The Love AppPack in the love world: a LoveMatcher that runs the REAL engine (runEngine with
// lovePack) on the agent-visible snapshot each week and maps its output onto the harness:
//   EngineProposal (participants [first, partner], in selection order) -> LoveProposal with the
//   pack's booked first-date plan (activity, public venue, 2-3 time options, market);
//   EngineAsk (reason love_*) -> LoveAsk (the member answers or not; visible next week).
// Exposure debt is carried between weeks (runLog.exposureDebt -> input.exposureDebt), and the
// asks the agent already sent are fed back as input.recentAsks (cooldowns, "answered").
// It reads ONLY ctx.snapshot (no hidden truth). This is also the wiring the platform needs for
// love:<market>: snapshot fields -> EngineInput, asks out, the plan for the booked reveal.
import type { MemberId } from "@thenetwork/core";
import { runEngine } from "@thenetwork/engine/src/engine.ts";
import type { EngineConfigInput } from "@thenetwork/engine/src/config.ts";
import { LoveStandings, type LoveStandingValidity } from "@thenetwork/engine/src/packs/love/standing.ts";
import type { World } from "@thenetwork/engine/src/world.ts";
import { standingUncertaintyCeiling } from "@thenetwork/core/rules/matchLane";
import type { AppPack } from "@thenetwork/engine/src/pack.ts";
import { makeLovePack, planFromInput, LOVE_ENGINE_CONFIG, loveProfiles, type LovePackOptions } from "@thenetwork/engine/src/packs/love/index.ts";
import type { DeepPartial } from "@thenetwork/engine/src/packs/love/options.ts";
import type { AskRecord, EngineInput } from "@thenetwork/engine/src/types.ts";
import { publicAppId, hash32 } from "@thenetwork/core";
import { LOVE_CITIES, type LoveCity } from "./geo.ts";
import type { LoveActivity } from "./persona.ts";
import type { LoveAskField, LoveSnapshot } from "./snapshot.ts";
import { probeFacts } from "./visible.ts";
import type { MatcherContext, LoveAsk, LoveMatcher, LoveProposal } from "./world.ts";

export interface LoveEngineMatcherOptions {
  name?: string;
  /** Pack options (ablations); ignored when `pack` is given. */
  options?: DeepPartial<LovePackOptions>;
  pack?: AppPack & { options: LovePackOptions };
  /** Engine config overrides on top of LOVE_ENGINE_CONFIG. */
  cfg?: EngineConfigInput;
  seed?: number;
  /** Diagnostics: the engine's funnel per week. */
  onRun?: (week: number, r: Awaited<ReturnType<typeof runEngine>>) => void;
  onStanding?: (week: number, s: LoveStandingWeek) => void;
}
interface LoveStandingWeek { validity: LoveStandingValidity; placed: number; narrowed: number }

const FIELD: Record<string, LoveAskField> = { love_orientation: "orientation", love_age_range: "age_range", love_distance: "distance", love_basics: "basics", love_type: "type", love_widen: "widen" };
const REASON: Record<LoveAskField, string> = { orientation: "love_orientation", age_range: "love_age_range", distance: "love_distance", basics: "love_basics", type: "love_type", widen: "love_widen" };

/** The engine input for a love snapshot (what the platform builds from Postgres for love:<market>). */
export function loveEngineInput(s: LoveSnapshot, exposureDebt: Record<MemberId, number> = {}): EngineInput {
  const recentAsks: AskRecord[] = [];
  for (const a of s.asks) {
    if (!Object.hasOwn(REASON, a.field)) continue;
    recentAsks.push({
      memberId: a.memberId,
      at: a.at,
      reason: REASON[a.field],
      ...(a.answeredAt !== undefined ? { answeredAt: a.answeredAt } : {}),
    });
  }
  return {
    now: s.now, members: s.members, facets: s.facets, intents: s.intents, presence: s.presence, edges: s.edges, recentProposals: s.recentProposals,
    interactions: s.interactions, feedback: s.feedback, safetyHolds: s.safetyHolds, recentAsks, exposureDebt: { ...exposureDebt },
  };
}

export function loveEngineMatcher(o: LoveEngineMatcherOptions = {}): LoveMatcher {
  const pack = o.pack ?? makeLovePack(o.options ?? {});
  let debt: Record<MemberId, number> = {};
  return {
    name: o.name ?? "love-pack",
    async propose(ctx: MatcherContext) {
      const input = loveEngineInput(ctx.snapshot, debt);
      const cfg: EngineConfigInput = { ...LOVE_ENGINE_CONFIG, ...(o.cfg ?? {}), seed: hash32(o.seed ?? 0, `${publicAppId("love")}-engine`, ctx.week) };
      let world: World | undefined;
      const vectors = pack.vectors;
      const seen: AppPack = o.onStanding && vectors ? { ...pack, vectors: { ...vectors, standing: (w, e) => { world = w; return vectors.standing(w, e); } } } : pack;
      const r = await runEngine(input, cfg, { pack: seen });
      o.onRun?.(ctx.week, r);
      if (o.onStanding && world) {
        const standings = new LoveStandings(world, pack.options);
        let placed = 0, narrowed = 0;
        for (const p of loveProfiles(world.input, world.canonical).values()) {
          const s = standings.standing(p, p.homeMarket);
          if (s.evidenceIds === undefined) continue;
          placed++;
          if (s.uncertainty < standingUncertaintyCeiling) narrowed++;
        }
        o.onStanding(ctx.week, { validity: standings.validity, placed, narrowed });
      }
      debt = { ...r.runLog.exposureDebt };
      const markets = (cfg.cities ?? LOVE_CITIES) as LoveCity[];
      const P = loveProfiles(input);
      const proposals: LoveProposal[] = [];
      for (const p of r.proposals) {
        if (!p || !Array.isArray(p.participants) || p.participants.length < 2) continue;
        const [first, partner] = p.participants as [MemberId, MemberId];
        if (!first || !partner || first === partner) continue;
        const firstProfile = P.get(first);
        const partnerProfile = P.get(partner);
        if (!firstProfile || !partnerProfile) continue;
        const plan = planFromInput(input, first, partner, markets, pack.options);
        if (!plan) continue;
        proposals.push({
          first, partner, city: plan.market as LoveCity, activity: plan.activity as LoveActivity, options: plan.options,
          ...probeFacts(firstProfile, partnerProfile), source: p,
        });
      }
      const asks: LoveAsk[] = r.asks
        .filter(a => Object.hasOwn(FIELD, a.reason))
        .map(a => ({ memberId: a.memberId, field: FIELD[a.reason]! }));
      return { proposals, asks };
    },
  };
}
