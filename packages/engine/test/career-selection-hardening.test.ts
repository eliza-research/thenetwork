import { DAY, type Facet } from "@thenetwork/core";
import { describe, expect, test } from "vitest";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { careerPack } from "../src/packs/career/index.ts";
import { jobs } from "../src/packs/career/profile.ts";
import { JOB_INTENT, T } from "../src/packs/career/schema.ts";
import { careerSeats, seatIdOf } from "../src/packs/career/seats.ts";
import { firstSlate, slateCap } from "../src/packs/career/selection.ts";
import type { Scored } from "../src/scoring.ts";
import { baseMember, emptyInput } from "../src/testkit.ts";
import type { EngineInput } from "../src/types.ts";
import { World } from "../src/world.ts";

function buildCareerWorld() {
  const now = Date.UTC(2026, 10, 16, 12);
  const input: EngineInput = emptyInput(now);
  input.members.push(
    baseMember("hm-1", { state: "open" }),
    baseMember("cand-1", { state: "open" }),
    baseMember("cand-2", { state: "open" }),
  );
  const addFacet = (memberId: string, tags: string[], value: string) => {
    input.facets.push({
      id: `${memberId}:${input.facets.length}`,
      memberId,
      kind: "fact",
      value,
      tags,
      scope: "shareable",
      confidence: 1,
      provenance: "said",
    });
  };
  input.intents.push({
    id: "post-1",
    memberId: "hm-1",
    category: "professional",
    objective: "Hire SWE",
    details: JOB_INTENT,
    status: "active",
    createdAt: now - 2 * DAY,
    horizonDays: 60,
  });
  addFacet("hm-1", [`${T.posting}post-1`, `${T.openings}2`, `${T.family}software_engineer`, `${T.seniority}2`, `${T.mode}remote`], "2 openings");
  addFacet("hm-1", [`${T.company}acme`, T.verified], "Acme verified");
  addFacet("cand-1", [`${T.entity}candidate`, `${T.family}software_engineer`, `${T.seniority}2`], "cand-1");
  addFacet("cand-2", [`${T.entity}candidate`, `${T.family}software_engineer`, `${T.seniority}2`], "cand-2");
  const projected = careerSeats(input);
  const seat1 = seatIdOf("post-1");
  const w = new World(projected, resolveConfig({ seed: 1 }), localEmbed, careerPack);
  const job1 = jobs(w).find(j => j.id === seat1)!;
  return { w, seat1, job1 };
}

function makeHireScored(seat: string, cand: string, key: string): Scored {
  return {
    c: {
      key,
      kind: "intro",
      generator: "career",
      category: "professional",
      participants: [seat, cand],
      roles: {},
      format: "async",
      objective: "Role intro",
      channels: new Set(),
      evidence: {},
      fit: 0.7,
      benefit: {},
      warm: 0,
      alternates: [],
      exploration: false,
      safetyClass: "low",
      timeSensitive: false,
      riskText: "",
      lane: "Hire",
    },
    score: 0.7,
    components: {} as never,
    explanations: {},
  } as unknown as Scored;
}

describe("career selection non-finite, uncached-job, and extraProactive hardening", () => {
  test("slateCap handles non-finite fillBy, non-finite seatCap/reservedFor, and jobs outside cached jobs(w)", () => {
    const { w, job1 } = buildCareerWorld();

    const withNaNFillBy = slateCap(w, { ...job1, fillBy: Number.NaN });
    expect(Number.isFinite(withNaNFillBy)).toBe(true);
    expect(withNaNFillBy).toBeGreaterThan(0);

    const withNaNReserved = slateCap(w, { ...job1, seatCap: Number.NaN }, () => Number.NaN);
    expect(Number.isFinite(withNaNReserved)).toBe(true);
    expect(withNaNReserved).toBeGreaterThanOrEqual(0);

    // Job profile not present in jobs(w) must not throw TypeError in companyBudget
    const uncached = { ...job1, id: "seat-uncached", company: "unknown-co", verified: false };
    const uncachedCap = slateCap(w, uncached);
    expect(Number.isFinite(uncachedCap)).toBe(true);
    expect(uncachedCap).toBeGreaterThanOrEqual(0);
  });

  test("firstSlate enforces Hire weeklyCapacity with extraProactive and ignores non-finite values", () => {
    const { w, seat1 } = buildCareerWorld();
    const row1 = makeHireScored(seat1, "cand-1", "k1");
    const row2 = makeHireScored(seat1, "cand-2", "k2");

    // cand-1 already used all 3 Hire weekly slots via extraProactive in this run
    const values = new Map<Scored, number>([
      [row1, 900],
      [row2, Number.NaN],
    ]);
    const bonuses = firstSlate(w, values, {
      extraProactive: new Map([["cand-1", 3]]),
    });
    expect(bonuses.has(row1)).toBe(false);
    expect(bonuses.has(row2)).toBe(false);
  });
});
