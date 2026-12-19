// spec/careerCapacity.md, "Story: Reserve one opening for each candidate still in the hiring flow"
import { DAY, HOUR, type Facet } from "@thenetwork/core";
import { describe, expect, test } from "vitest";
import {
  bookedCapacityReached,
  bookedNeedsSyntheticAcceptance,
  bookedRecordOccupies,
  capSlate,
  closeUnbookedItems,
  initial,
  interactionOccupies,
  lawClosedPostingClosesUnbookedItems,
  lawEndedInteractionFreesOpening,
  lawFeedbackReplacesSyntheticAcceptance,
  lawMissedInterviewDoesNotFillOpening,
  lawOpenOpportunityOccupies,
  lawPendingReviewDoesNotFillOpening,
  lawCareerAcceptanceHistoryKeepsRecordedTime,
  lawCareerAcceptanceIsVisibleAtItsRecordedTime,
  lawCareerJobSeatKeepsOtherBudgets,
  lawCareerProbationCountsPriorAndReserved,
  lawRemainingNeverNegative,
  lawSlateRespectsRemaining,
  lawUnboundCareerFeedbackKeepsNoAcceptance,
  normalJobSeatUsesOpenBudget,
  careerAcceptedHistoryAt,
  careerApplicationAnswered,
  careerFeedbackRetainsAcceptance,
  careerProbationRemaining,
  remainingOpenings,
  seatRecordOccupies,
  step,
  stepPublishedOccupancyStaysFixed,
} from "../../core/src/generated/careerCapacity.ts";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { memberReason } from "../src/filters.ts";
import { careerPack } from "../src/packs/career/index.ts";
import { jobs } from "../src/packs/career/profile.ts";
import { GIG_INTENT, JOB_INTENT, SAFETY, T } from "../src/packs/career/schema.ts";
import { careerSeatCapacity, careerSeats, gigSeatIdOf, seatFills, seatIdOf } from "../src/packs/career/seats.ts";
import { careerAllows, slateCap } from "../src/packs/career/selection.ts";
import { baseMember, emptyInput } from "../src/testkit.ts";
import type { EngineInput } from "../src/types.ts";
import { pairKey, World } from "../src/world.ts";

describe("careerCapacity seat ledger, acceptance timestamps, remaining openings, and probation", () => {
  test("SeatLedger occupies once per candidate for live/booked records, frees on ended/no-show, and stays fixed after publish", () => {
    expect(bookedRecordOccupies("accepted")).toBe(true);
    expect(bookedRecordOccupies("completed")).toBe(true);
    expect(bookedRecordOccupies("pending")).toBe(false);
    expect(bookedRecordOccupies("no_show")).toBe(false);
    expect(interactionOccupies("pending")).toBe(true);
    expect(interactionOccupies("declined")).toBe(false);
    expect(interactionOccupies("expired")).toBe(false);
    expect(interactionOccupies("cancelled")).toBe(false);
    expect(interactionOccupies("no_show")).toBe(false);

    expect(bookedNeedsSyntheticAcceptance(true, false, false)).toBe(true);
    expect(bookedNeedsSyntheticAcceptance(true, false, true)).toBe(false);
    expect(bookedNeedsSyntheticAcceptance(true, true, false)).toBe(false);
    expect(lawFeedbackReplacesSyntheticAcceptance(true, false)).toBe(true);
    expect(lawOpenOpportunityOccupies("declined")).toBe(true);
    expect(lawEndedInteractionFreesOpening(false)).toBe(true);
    expect(lawMissedInterviewDoesNotFillOpening(false)).toBe(true);
    expect(lawPendingReviewDoesNotFillOpening(false)).toBe(true);

    // State machine deduplication and publish lock
    let ledger = initial;
    ledger = step(ledger, { type: "observeCandidate", candidate: "c1", occupies: true });
    ledger = step(ledger, { type: "observeCandidate", candidate: "c1", occupies: true });
    ledger = step(ledger, { type: "observeCandidate", candidate: "c2", occupies: false });
    expect(ledger.occupied).toEqual(["c1"]);
    const published = step(ledger, { type: "publishLedger" });
    expect(published.phase).toBe("Published");
    const after = step(published, { type: "observeCandidate", candidate: "c3", occupies: true });
    expect(stepPublishedOccupancyStaysFixed(published, after)).toBe(true);
    expect(after).toEqual(published);
  });

  test("acceptance time precedence, interview feedback retention, remaining openings, and probation caps", () => {
    // Acceptance time: recorded >= 0 > earlier legacy receipt > interview time
    expect(careerAcceptedHistoryAt(1000, 500, 2000)).toBe(1000);
    expect(careerAcceptedHistoryAt(-1, 500, 2000)).toBe(500);
    expect(careerAcceptedHistoryAt(-1, 2500, 2000)).toBe(2000);
    expect(careerAcceptedHistoryAt(-1, -1, 2000)).toBe(2000);
    expect(lawCareerAcceptanceHistoryKeepsRecordedTime(1000, 500, 2000)).toBe(true);

    // Feedback retains acceptance only for own feedback on matching roster after interview
    expect(careerFeedbackRetainsAcceptance(true, true, true)).toBe(true);
    expect(careerFeedbackRetainsAcceptance(true, true, false)).toBe(false);
    expect(lawUnboundCareerFeedbackKeepsNoAcceptance(true, true)).toBe(true);
    expect(careerApplicationAnswered(1000, 1000, false, false)).toBe(true);
    expect(careerApplicationAnswered(1000, 999, false, false)).toBe(false);
    expect(lawCareerAcceptanceIsVisibleAtItsRecordedTime(1000, 1200)).toBe(true);

    // Remaining openings, slate cap, and closing unbooked items
    expect(remainingOpenings(3, 1)).toBe(2);
    expect(remainingOpenings(2, 5)).toBe(0);
    expect(capSlate(5, 2)).toBe(2);
    expect(capSlate(1, 4)).toBe(1);
    expect(capSlate(5, -1)).toBe(0);
    expect(bookedCapacityReached(2, 2)).toBe(true);
    expect(closeUnbookedItems(true, 5, 0)).toBe(true);
    expect(closeUnbookedItems(false, 2, 2)).toBe(true);
    expect(closeUnbookedItems(false, 2, 1)).toBe(false);
    expect(lawClosedPostingClosesUnbookedItems(5, 0)).toBe(true);
    expect(lawRemainingNeverNegative(1, 4)).toBe(true);
    expect(lawSlateRespectsRemaining(6, 2)).toBe(true);

    // Normal job seat gets open budget; quiet/receiving/paused keep manager state
    expect(normalJobSeatUsesOpenBudget("normal")).toBe(true);
    expect(normalJobSeatUsesOpenBudget("quiet")).toBe(false);
    expect(normalJobSeatUsesOpenBudget("paused")).toBe(false);
    expect(lawCareerJobSeatKeepsOtherBudgets("quiet")).toBe(true);
    expect(careerProbationRemaining(3, 1, 1)).toBe(1);
    expect(careerProbationRemaining(3, 2, 2)).toBe(0);
    expect(lawCareerProbationCountsPriorAndReserved(3, 2, 1)).toBe(true);
  });

  test("careerSeats, seatFills, careerSeatCapacity, and slateCap reserve live candidates and cap remaining openings", () => {
    const now = Date.UTC(2026, 10, 16, 12);
    const input: EngineInput = emptyInput(now);
    // Normal manager -> seat gets "open" state; quiet manager -> seat keeps "quiet" state
    input.members.push(
      baseMember("hm-normal", { state: "normal" }),
      baseMember("hm-quiet", { state: "quiet" }),
      baseMember("cand-1"),
      baseMember("cand-2"),
      baseMember("cand-3"),
    );
    const addFacet = (memberId: string, tags: string[], value: string, kind: Facet["kind"] = "fact") => {
      input.facets.push({
        id: `${memberId}:${input.facets.length}`,
        memberId,
        kind,
        value,
        tags,
        scope: "shareable",
        confidence: 1,
        provenance: "said",
      });
    };
    input.intents.push(
      { id: "post-1", memberId: "hm-normal", category: "professional", objective: "Hire SWE", details: JOB_INTENT, status: "active", createdAt: now - 2 * DAY, horizonDays: 60 },
      { id: "post-2", memberId: "hm-quiet", category: "professional", objective: "Hire Analyst", details: JOB_INTENT, status: "active", createdAt: now - 2 * DAY, horizonDays: 60 },
    );
    addFacet("hm-normal", [`${T.posting}post-1`, `${T.openings}3`, `${T.family}software_engineer`, `${T.seniority}2`, `${T.mode}remote`], "3 openings");
    addFacet("hm-normal", [`${T.company}acme`, T.verified], "Acme verified");
    addFacet("hm-quiet", [`${T.posting}post-2`, `${T.openings}2`, `${T.family}data_analyst`, `${T.seniority}2`, `${T.mode}remote`], "2 openings");

    const projected = careerSeats(input);
    const seat1 = seatIdOf("post-1");
    const seat2 = seatIdOf("post-2");
    expect(projected.members.find(m => m.id === seat1)?.state).toBe("open");
    expect(projected.members.find(m => m.id === seat2)?.state).toBe("quiet");

    // cand-1 has BOTH an accepted interaction AND an open opportunity -> occupies 1 opening (deduplicated)
    // cand-2 has a declined interaction and a no_show interaction -> occupies 0 openings
    // cand-3 has a pending interaction -> occupies 1 opening
    const withHistory: EngineInput = {
      ...projected,
      interactions: [
        { id: "i1", kind: "intro", category: "professional", participants: [seat1, "cand-1"], at: now - DAY, outcome: "accepted" },
        { id: "i2", kind: "intro", category: "professional", participants: [seat1, "cand-2"], at: now - DAY, outcome: "declined" },
        { id: "i3", kind: "intro", category: "professional", participants: [seat1, "cand-2"], at: now - HOUR, outcome: "no_show" },
        { id: "i4", kind: "intro", category: "professional", participants: [seat1, "cand-3"], at: now - HOUR, outcome: "pending" },
      ],
      openOpportunities: [
        { id: "o1", participants: [seat1, "cand-1"], stage: "inviting" },
      ],
    };

    const fills = seatFills(withHistory);
    expect([...(fills.get(seat1) ?? [])].sort()).toEqual(["cand-1", "cand-3"]);

    // 3 posted - 2 occupied = 1 remaining opening
    const capped = careerSeatCapacity(withHistory);
    const openingsFacet = capped.facets.find(f => f.id === `${seat1}:openings`);
    expect(openingsFacet?.tags).toContain(`${T.openings}1`);
    expect(openingsFacet?.tags).toContain(`${T.seatCap}1`);

    // slateCap respects the remaining seatCap of 1
    const w = new World(capped, resolveConfig({ seed: 1 }), localEmbed, careerPack);
    const job1 = jobs(w).find(j => j.id === seat1)!;
    expect(slateCap(w, job1)).toBe(1);
    expect(slateCap(w, job1, id => (id === seat1 ? 1 : 0))).toBe(0);
  });

  test("Hire weekly capacity counts recent proactive sends, not only this run", () => {
    const now = Date.UTC(2026, 10, 16, 12);
    const input: EngineInput = emptyInput(now);
    input.members.push(baseMember("hm-cap", { state: "open" }), baseMember("cand-cap", { state: "open" }),
      baseMember("other-1"), baseMember("other-2"), baseMember("other-3"));
    const addFacet = (memberId: string, tags: string[], value: string) => {
      input.facets.push({
        id: `${memberId}:${input.facets.length}`, memberId, kind: "fact", value, tags,
        scope: "shareable", confidence: 1, provenance: "said",
      });
    };
    input.intents.push(
      { id: "post-cap", memberId: "hm-cap", category: "professional", objective: "Hire SWE", details: JOB_INTENT, status: "active", createdAt: now - 2 * DAY, horizonDays: 60 },
    );
    addFacet("hm-cap", [`${T.posting}post-cap`, `${T.openings}3`, `${T.family}software_engineer`, `${T.seniority}2`, `${T.mode}remote`], "3 openings");
    addFacet("hm-cap", [`${T.company}acme`, T.verified], "Acme verified");
    addFacet("cand-cap", [`${T.entity}candidate`, `${T.family}software_engineer`, `${T.seniority}2`], "candidate");
    const projected = careerSeats(input);
    const seat = seatIdOf("post-cap");
    // Three role intros already sent this week: the Hire weekly capacity (3) is full.
    for (let i = 0; i < 3; i++) {
      projected.recentProposals.push({
        id: `rp-cap-${i}`, kind: "intro", participants: [`other-${i + 1}`, "cand-cap"], alternates: [], objective: "Role intro",
        city: "nyc", score: 0.5,
        components: { fit: 0.5, mutualBenefit: 0.5, warmPath: 0, novelty: 0.5, timingFit: 0.5, activationCost: 0.2, interruptionCost: 0.2, load: 0, repetition: 0, socialRisk: 0, confidence: 0.8 },
        exploration: false, explanations: {}, generator: "seed", createdAt: now - HOUR,
      } as never);
    }
    const w = new World(projected, resolveConfig({ seed: 1 }), localEmbed, careerPack);
    expect(w.get("cand-cap")?.recentProactive).toBe(3);
    expect(slateCap(w, jobs(w).find(j => j.id === seat)!)).toBeGreaterThan(0);
    const candidate = {
      key: "hire-cap", kind: "intro", generator: "test", category: "professional",
      participants: [seat, "cand-cap"], roles: {}, format: "async", objective: "Role intro",
      channels: new Set<string>(), evidence: {}, fit: 0.5, benefit: {}, warm: 0, alternates: [],
      exploration: false, safetyClass: "standard", timeSensitive: false, riskText: "", lane: "Hire",
    } as never;
    expect(careerAllows(w, candidate, () => 0)).toBe(false);
  });

  test("careerSeats copies the owner's reliability, quality, and vampire entries to the seat", () => {
    const now = Date.UTC(2026, 10, 16, 12);
    const input: EngineInput = emptyInput(now);
    input.members.push(baseMember("hm-1"));
    input.intents.push(
      { id: "post-1", memberId: "hm-1", category: "professional", objective: "Hire SWE", details: JOB_INTENT, status: "active", createdAt: now - 2 * DAY, horizonDays: 60 },
    );
    const reliability = { noShows: 3, completedSinceLastNoShow: 0, strikes: 9 };
    const quality = { provenanceScore: 5, specificityScore: 10, hygieneScore: 15, completionScore: 5, voipOrPumping: true, sybilFlagged: false, chronicLowEffort: false, unverifiedHype: false, newcomerDays: 0 };
    const vampire = { pitchSignals90d: 9, distinctSelfPromoReports90d: 9 };
    input.reliability = { "hm-1": reliability as never };
    input.qualityByMember = { "hm-1": quality };
    input.vampireByMember = { "hm-1": vampire as never };

    const projected = careerSeats(input);
    const seat = seatIdOf("post-1");
    expect(projected.reliability?.[seat]).toEqual(reliability);
    expect(projected.qualityByMember?.[seat]).toEqual(quality);
    expect(projected.vampireByMember?.[seat]).toEqual(vampire);
  });

  test("careerSeats copies alias-keyed reliability, quality, and vampire entries and prefers canonical keys", () => {
    const now = Date.UTC(2026, 10, 16, 12);
    const input: EngineInput = emptyInput(now);
    input.members.push(baseMember("hm-alias"), baseMember("hm-both"));
    input.idAliases = { "old:hm-alias": "hm-alias", "old:hm-both": "hm-both" };
    input.intents.push(
      { id: "post-alias", memberId: "old:hm-alias", category: "professional", objective: "Hire SWE", details: JOB_INTENT, status: "active", createdAt: now - 2 * DAY, horizonDays: 60 },
      { id: "post-both", memberId: "hm-both", category: "professional", objective: "Hire PM", details: JOB_INTENT, status: "active", createdAt: now - 2 * DAY, horizonDays: 60 },
    );
    const aliasRel = { noShows: 3, completedSinceLastNoShow: 0, strikes: 9 };
    const aliasQuality = { provenanceScore: 5, specificityScore: 10, hygieneScore: 15, completionScore: 5, voipOrPumping: true, sybilFlagged: false, chronicLowEffort: false, unverifiedHype: false, newcomerDays: 0 };
    const aliasVampire = { pitchSignals90d: 9, distinctSelfPromoReports90d: 9 };
    const canonicalRel = { noShows: 0, completedSinceLastNoShow: 5, strikes: 0 };
    input.reliability = { "old:hm-alias": aliasRel as never, "old:hm-both": aliasRel as never, "hm-both": canonicalRel as never };
    input.qualityByMember = { "old:hm-alias": aliasQuality };
    input.vampireByMember = { "old:hm-alias": aliasVampire as never };

    const projected = careerSeats(input);
    const aliasSeat = seatIdOf("post-alias");
    const bothSeat = seatIdOf("post-both");
    expect(projected.reliability?.[aliasSeat]).toEqual(aliasRel);
    expect(projected.qualityByMember?.[aliasSeat]).toEqual(aliasQuality);
    expect(projected.vampireByMember?.[aliasSeat]).toEqual(aliasVampire);
    expect(projected.reliability?.[bothSeat]).toEqual(canonicalRel);
  });

  test("careerSeats propagates direct and aliased safety holds, blocks, and owner safety facets to job and gig seats", () => {
    const now = Date.UTC(2026, 10, 16, 12);
    const input: EngineInput = emptyInput(now);
    input.members.push(
      baseMember("hm-held"),
      baseMember("hm-alias"),
      baseMember("hm-expired"),
      baseMember("cand-1"),
    );
    input.idAliases = { "old:hm-alias": "hm-alias" };
    input.intents.push(
      { id: "post-held", memberId: "hm-held", category: "professional", objective: "Hire SWE", details: JOB_INTENT, status: "active", createdAt: now - 2 * DAY, horizonDays: 60 },
      { id: "post-alias", memberId: "old:hm-alias", category: "professional", objective: "Hire Designer", details: JOB_INTENT, status: "active", createdAt: now - 2 * DAY, horizonDays: 60 },
      { id: "gig-alias", memberId: "hm-alias", category: "professional", objective: "Fix landing page", details: GIG_INTENT, status: "active", createdAt: now - 2 * DAY, horizonDays: 14 },
      { id: "post-expired", memberId: "hm-expired", category: "professional", objective: "Hire PM", details: JOB_INTENT, status: "active", createdAt: now - 2 * DAY, horizonDays: 60 },
    );
    input.facets.push(
      { id: "f-scam", memberId: "old:hm-alias", kind: "fact", value: "scam signal", tags: [SAFETY.scam], scope: "agent_private", confidence: 1, provenance: "vouched" },
      { id: "f-verified", memberId: "old:hm-alias", kind: "fact", value: "verified", tags: [T.verified, `${T.company}beta`], scope: "shareable", confidence: 1, provenance: "vouched" },
    );
    input.presence.push(
      { memberId: "old:hm-alias", city: "nyc", type: "home", areas: ["soho"], from: now, to: now + 7 * DAY },
    );
    input.edges.push(
      { from: "cand-1", to: "old:hm-alias", type: "blocked", strength: 1, explicit: true, createdAt: now - DAY },
    );
    input.safetyHolds = [
      { memberId: "hm-held", from: now - DAY, reason: "open safety case" },
      { memberId: "old:hm-alias", from: now - DAY, reason: "aliased safety case" },
      { memberId: "hm-expired", from: now - 2 * DAY, to: now, reason: "expired hold" },
      { memberId: "hm-expired", from: now + DAY, reason: "future hold" },
    ];

    const projected = careerSeats(input);
    const heldSeat = seatIdOf("post-held");
    const aliasJobSeat = seatIdOf("post-alias");
    const aliasGigSeat = gigSeatIdOf("gig-alias");
    const expiredSeat = seatIdOf("post-expired");

    const w = new World(projected, resolveConfig({ seed: 1 }), localEmbed, careerPack);
    expect(w.holds.has(heldSeat)).toBe(true);
    expect(w.holds.has(aliasJobSeat)).toBe(true);
    expect(w.holds.has(aliasGigSeat)).toBe(true);
    expect(w.holds.has(expiredSeat)).toBe(false);

    const check = { category: "professional" as const, role: "peer" as const, format: "one_to_one" as const, timeSensitive: false, lane: "Hire" as const };
    expect(memberReason(w, heldSeat, check)).toBe("safety_hold");
    expect(memberReason(w, aliasJobSeat, check)).toBe("safety_hold");
    expect(memberReason(w, aliasGigSeat, { ...check, lane: "Gig" as const })).toBe("safety_hold");

    expect(w.blocked.has(pairKey(aliasJobSeat, "cand-1"))).toBe(true);
    expect(w.blocked.has(pairKey(aliasGigSeat, "cand-1"))).toBe(true);
    expect(jobs(w).find(j => j.id === aliasJobSeat)?.scamCue).toBe(true);
    expect(w.get(aliasJobSeat)?.presence.some(p => p.city === "nyc")).toBe(true);
  });

  test("seatFills and careerSeatCapacity deduplicate aliased candidate records to one opening", () => {
    const now = Date.UTC(2026, 10, 16, 12);
    const input: EngineInput = emptyInput(now);
    input.members.push(baseMember("hm-1"), baseMember("cand-1"));
    input.idAliases = { "old:cand-1": "cand-1" };
    input.intents.push(
      { id: "post-1", memberId: "hm-1", category: "professional", objective: "Hire SWE", details: JOB_INTENT, status: "active", createdAt: now - 2 * DAY, horizonDays: 60 },
    );
    input.facets.push(
      { id: "hm-1:post", memberId: "hm-1", kind: "fact", value: "2 openings", tags: [`${T.posting}post-1`, `${T.openings}2`, `${T.family}software_engineer`, `${T.seniority}2`, `${T.mode}remote`], scope: "shareable", confidence: 1, provenance: "said" },
    );

    const projected = careerSeats(input);
    const seat = seatIdOf("post-1");
    const withHistory: EngineInput = {
      ...projected,
      interactions: [
        { id: "i1", kind: "intro", category: "professional", participants: [seat, "cand-1"], at: now - DAY, outcome: "accepted" },
      ],
      openOpportunities: [
        { id: "o1", participants: [seat, "old:cand-1"], stage: "inviting" },
      ],
    };

    const fills = seatFills(withHistory);
    expect([...(fills.get(seat) ?? [])]).toEqual(["cand-1"]);

    const capped = careerSeatCapacity(withHistory);
    const openingsFacet = capped.facets.find(f => f.id === `${seat}:openings`);
    expect(openingsFacet?.tags).toContain(`${T.openings}1`);
    expect(openingsFacet?.tags).toContain(`${T.seatCap}1`);
  });
});
