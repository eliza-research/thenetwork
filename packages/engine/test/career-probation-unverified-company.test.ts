import { DAY, type Facet } from "@thenetwork/core";
import { describe, expect, test } from "vitest";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { careerPack } from "../src/packs/career/index.ts";
import { jobs } from "../src/packs/career/profile.ts";
import { JOB_INTENT, T } from "../src/packs/career/schema.ts";
import { careerSeats, seatIdOf } from "../src/packs/career/seats.ts";
import { slateCap } from "../src/packs/career/selection.ts";
import { baseMember, emptyInput } from "../src/testkit.ts";
import type { EngineInput } from "../src/types.ts";
import { World } from "../src/world.ts";

describe("career probation trust", () => {
  test("an unverified seat claiming a trusted company name stays on probation", () => {
    const now = Date.UTC(2026, 10, 16, 12);
    const input: EngineInput = emptyInput(now);
    input.members.push(
      baseMember("hm-verified", { state: "normal" }),
      baseMember("hm-claimant", { state: "normal" }),
      baseMember("cand-1"),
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
      } satisfies Facet);
    };
    input.intents.push(
      { id: "post-verified", memberId: "hm-verified", category: "professional", objective: "Hire SWE", details: JOB_INTENT, status: "active", createdAt: now - 2 * DAY, horizonDays: 60 },
      { id: "post-claimant", memberId: "hm-claimant", category: "professional", objective: "Hire SWE", details: JOB_INTENT, status: "active", createdAt: now - 2 * DAY, horizonDays: 60 },
    );
    addFacet("hm-verified", [`${T.posting}post-verified`, `${T.openings}3`, `${T.family}software_engineer`, `${T.seniority}2`, `${T.mode}remote`], "3 openings");
    addFacet("hm-verified", [`${T.company}acme`, T.verified], "Acme verified");
    addFacet("hm-claimant", [`${T.posting}post-claimant`, `${T.openings}3`, `${T.family}software_engineer`, `${T.seniority}2`, `${T.mode}remote`], "3 openings");
    // The claimant names the same company but has no verified-employer facet.
    addFacet("hm-claimant", [`${T.company}acme`], "Acme");
    addFacet("cand-1", [`${T.entity}candidate`, `${T.family}software_engineer`, `${T.seniority}2`], "candidate");

    const projected = careerSeats(input);
    const verifiedSeat = seatIdOf("post-verified");
    const claimantSeat = seatIdOf("post-claimant");
    projected.interactions = [{
      id: "answered-1",
      kind: "intro",
      category: "professional",
      participants: [verifiedSeat, "cand-1"],
      at: now - DAY,
      outcome: "declined",
      acceptedBy: ["cand-1"],
      declinedBy: [verifiedSeat],
    }];

    const w = new World(projected, resolveConfig({ seed: 1 }), localEmbed, careerPack);
    const verifiedJob = jobs(w).find(j => j.id === verifiedSeat)!;
    const claimantJob = jobs(w).find(j => j.id === claimantSeat)!;
    expect(verifiedJob).toMatchObject({ company: "acme", verified: true });
    expect(claimantJob).toMatchObject({ company: "acme", verified: false });

    // Three openings plan a 12-probe slate once probation is lifted. The verified
    // company has answered, so its seat is trusted; the unverified claimant is a
    // different probation group and remains capped at the 3-probe probation budget.
    expect(slateCap(w, verifiedJob)).toBe(12);
    expect(slateCap(w, claimantJob)).toBe(3);
  });
});
