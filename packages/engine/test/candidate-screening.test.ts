// spec/candidateScreening.md, "Story: Refuse an ineligible match before scoring it"
import { DAY, HOUR, type MemberId } from "@thenetwork/core";
import { describe, expect, test } from "vitest";
import {
  alwaysRefusalHasReason,
  candidateBackfillAllowed,
  initial,
  lawCandidateBackfillNeedsAvailableMember,
  step,
  stepCompletedScreenStaysClosed,
  stepPassedRequiresPresence,
  type CheckPhase,
} from "../../core/src/generated/candidateScreening.ts";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { screenCandidate } from "../src/filters.ts";
import { networkPack } from "../src/packs/network/index.ts";
import { baseMember, emptyInput, facet } from "../src/testkit.ts";
import type { Candidate } from "../src/types.ts";
import { World } from "../src/world.ts";

function makeCandidate(overrides: Partial<Candidate> = {}): Candidate {
  return {
    key: "cand:a:b",
    kind: "intro",
    category: "social",
    lane: "Friend",
    format: "one_to_one",
    generator: "interest_cluster",
    participants: ["a", "b"],
    alternates: [],
    roles: { a: "peer", b: "peer" },
    objective: "Meet over coffee",
    channels: new Set(["interest"]),
    evidence: { a: [], b: [] },
    benefit: { a: 0.8, b: 0.8 },
    fit: 0.8,
    warm: 0,
    exploration: false,
    timeSensitive: false,
    safetyClass: "low",
    riskText: "",
    ...overrides,
  };
}

describe("candidateScreening fixed order, first refusal, and backfill floor", () => {
  test("hard checks advance through the fixed stage order and stop on the first refusal", () => {
    const stages: CheckPhase[] = ["Duplicates", "PackPre", "Age", "Intermediary", "Members", "Pairs", "PackPost", "Presence"];
    let state = initial;
    for (const stage of stages) {
      const next = step(state, { type: "recordCheck", checked: stage, reason: "" });
      expect(alwaysRefusalHasReason(next)).toBe(true);
      expect(stepPassedRequiresPresence(state, next)).toBe(true);
      state = next;
    }
    expect(state).toEqual({ phase: "Passed", refusal: "" });
    // Passed stays closed
    const afterPassed = step(state, { type: "recordCheck", checked: "Presence", reason: "late_error" });
    expect(stepCompletedScreenStaysClosed(state, afterPassed)).toBe(true);
    expect(afterPassed).toEqual(state);

    // First refusal closes immediately and retains original reason
    const refused = step(initial, { type: "recordCheck", checked: "Duplicates", reason: "duplicate_participant" });
    expect(refused).toEqual({ phase: "Refused", refusal: "duplicate_participant" });
    expect(alwaysRefusalHasReason(refused)).toBe(true);
    const afterRefused = step(refused, { type: "recordCheck", checked: "PackPre", reason: "other_reason" });
    expect(stepCompletedScreenStaysClosed(refused, afterRefused)).toBe(true);
    expect(afterRefused).toEqual(refused);
  });

  test("screenCandidate enforces fixed order across duplicates, pack pre, age, intermediary, members, pairs, presence, and filters alternates", () => {
    const input = emptyInput();
    input.members.push(
      baseMember("a", { homeCity: "nyc", state: "normal" }),
      baseMember("b", { homeCity: "nyc", state: "normal" }),
      baseMember("alt-ok", { homeCity: "nyc", state: "normal" }),
      baseMember("alt-held", { homeCity: "nyc", state: "normal" }),
      baseMember("paused-via", { homeCity: "nyc", state: "paused" }),
      baseMember("minor-m", { homeCity: "nyc", age: 16 }),
      baseMember("sf-only", { homeCity: "sf", state: "normal" }),
    );
    for (const id of ["a", "b", "alt-ok", "alt-held", "paused-via", "minor-m"]) {
      input.presence.push({ memberId: id, city: "nyc", type: "home", areas: ["west village"] });
      input.facets.push(facet(id, 0, "interest", "coffee and climbing", ["coffee", "climbing"]));
    }
    input.presence.push({ memberId: "sf-only", city: "sf", type: "home", areas: ["mission"] });
    input.facets.push(facet("sf-only", 0, "interest", "coffee and climbing", ["coffee", "climbing"]));
    input.safetyHolds = [{ memberId: "alt-held", from: input.now - DAY }];
    input.edges.push({ from: "a", to: "b", type: "knows", strength: 0.5, explicit: true, createdAt: input.now - DAY });

    const w = new World(input, resolveConfig({ seed: 1 }), localEmbed, networkPack);

    // 1. Duplicates wins before PackPre, Age, Members, Presence
    expect(screenCandidate(w, makeCandidate({ participants: ["a", "a"], riskFlags: ["risk"] }))).toEqual({
      phase: "Refused",
      refusal: "duplicate_participant",
    });

    // 2. PackPre (high_risk) wins before Age
    expect(screenCandidate(w, makeCandidate({ participants: ["a", "minor-m"], riskFlags: ["flagged"] }))).toEqual({
      phase: "Refused",
      refusal: "high_risk",
    });

    // 3. Age wins before Intermediary
    expect(screenCandidate(w, makeCandidate({ participants: ["a", "minor-m"], via: "paused-via" }))).toEqual({
      phase: "Refused",
      refusal: "underage",
    });

    // 4. Intermediary (paused via) wins before Presence
    expect(screenCandidate(w, makeCandidate({ participants: ["a", "sf-only"], via: "paused-via" }))).toEqual({
      phase: "Refused",
      refusal: "state_paused",
    });

    // 5. Pairs refusal (different market -> no_pair_value) wins before Presence
    expect(screenCandidate(w, makeCandidate({ participants: ["a", "sf-only"] }))).toEqual({
      phase: "Refused",
      refusal: "no_pair_value",
    });

    // 6. Presence refusal (valid NYC pair with non-overlapping fixedWindow) runs after Pairs
    expect(screenCandidate(w, makeCandidate({
      participants: ["a", "b"],
      fixedWindow: { start: input.now - 2 * DAY, end: input.now - DAY },
    }))).toEqual({
      phase: "Refused",
      refusal: "no_presence_overlap",
    });

    // 7. Eligible candidate passes and filters alternates through candidateBackfillAllowed (drops unknown and held)
    const passed = screenCandidate(w, makeCandidate({
      participants: ["a", "b"],
      alternates: ["alt-ok", "alt-held", "unknown-member" as MemberId],
    }));
    expect(passed).toEqual({ phase: "Passed", alternates: ["alt-ok"] });

    // Pure backfill safety floor law
    expect(candidateBackfillAllowed(true, false)).toBe(true);
    expect(candidateBackfillAllowed(true, true)).toBe(false);
    expect(candidateBackfillAllowed(false, false)).toBe(false);
    for (const known of [false, true]) {
      for (const held of [false, true]) {
        expect(lawCandidateBackfillNeedsAvailableMember(known, held)).toBe(true);
      }
    }
  });

  test("presence refuses a candidate whose shared presence is fragmented below minOverlapHours", () => {
    const input = emptyInput();
    input.members.push(
      baseMember("a", { homeCity: "sf", state: "normal" }),
      baseMember("b", { homeCity: "sf", state: "normal" }),
    );
    for (const id of ["a", "b"]) {
      input.presence.push({ memberId: id, city: "sf", type: "home", areas: ["mission"] });
      input.facets.push(facet(id, 0, "interest", "coffee and climbing", ["coffee", "climbing"]));
    }
    // Member A spends most of the week on dated trips to NYC, leaving only seven
    // 2-hour fragments of shared SF presence (14h total, so the geo gate passes)
    // but no single 3-hour slot to meet in.
    const trips: [number, number][] = [[0, 20], [22, 44], [46, 68], [70, 92], [94, 116], [118, 140], [142, 164], [166, 168]];
    for (const [from, to] of trips) {
      input.presence.push({ memberId: "a", city: "nyc", type: "temporary", areas: ["midtown"], from: input.now + from * HOUR, to: input.now + to * HOUR });
    }
    input.edges.push({ from: "a", to: "b", type: "knows", strength: 0.5, explicit: true, createdAt: input.now - DAY });
    const w = new World(input, resolveConfig({ seed: 1 }), localEmbed, networkPack);
    expect(screenCandidate(w, makeCandidate({ participants: ["a", "b"] }))).toEqual({
      phase: "Refused",
      refusal: "no_presence_overlap",
    });
  });
});
