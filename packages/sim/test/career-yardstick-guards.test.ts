import { describe, expect, it } from "vitest";
import type { MemberId } from "@thenetwork/core";
import { careerPack } from "@thenetwork/engine/src/packs/career/index.ts";
import type { EngineResult } from "@thenetwork/engine/src/engine.ts";
import type { EngineInput } from "@thenetwork/engine/src/types.ts";
import { careerMarket, marketMeasures, type CareerMarket } from "../src/apps/career/yardstick.ts";

describe("career yardstick hardening", () => {
  it("handles missing proposal participants and non-pair proposals in careerMarket without throwing", () => {
    const snap: EngineInput = {
      now: Date.UTC(2026, 10, 2, 16, 0, 0),
      members: [],
      facets: [],
      intents: [],
      presence: [],
      edges: [],
      interactions: [],
      recentProposals: [],
    };
    const res = {
      proposals: [
        {
          id: "p-missing",
          lane: "Hire",
          participants: ["ghost-cand" as MemberId, "ghost-job" as MemberId],
        },
        {
          id: "p-solo",
          lane: "Hire",
          participants: ["ghost-only" as MemberId],
        },
      ],
      runLog: { scored: [] },
    } as unknown as EngineResult;

    const market = careerMarket(0, snap, {}, careerPack, res);
    expect(market.pairs).toEqual([]);
    expect(market.load.get("ghost-cand" as MemberId)).toEqual({ proposals: 1, room: 0 });
  });

  it("ignores non-finite or negative room and NaN pair values in marketMeasures", () => {
    const m: CareerMarket = {
      week: 0,
      pairs: [
        { cand: "c1" as MemberId, job: "j1" as MemberId, value: 800, proposed: true },
        { cand: "c2" as MemberId, job: "j2" as MemberId, value: Number.NaN, proposed: true },
      ],
      room: new Map<MemberId, number>([
        ["c1" as MemberId, 2],
        ["j1" as MemberId, 2],
        ["c2" as MemberId, -1],
        ["j2" as MemberId, Number.NaN],
      ]),
      load: new Map(),
    };
    const measures = marketMeasures([m]);
    expect(measures.greedyValue).toBe(800);
    expect(measures.optimumValue).toBe(800);
    expect(measures.seatWeeks).toBe(1);
    expect(measures.candidatesUnserved).toBe(0);
  });
});
