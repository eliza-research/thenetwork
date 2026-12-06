import { describe, expect, test } from "vitest";
import { DAY } from "@thenetwork/core";
import { simulatedReviewJudge } from "../../engine/src/reviewJudge.ts";
import { parseProbeReply } from "../src/classify.ts";
import { Mini } from "./mini.ts";

const opts = [
  { key: "a", start: Date.UTC(2026, 9, 10, 23), end: Date.UTC(2026, 9, 11, 1), label: "Saturday 7pm" },
  { key: "b", start: Date.UTC(2026, 9, 11, 23), end: Date.UTC(2026, 9, 12, 1), label: "Sunday 7pm" },
];

describe("network-431 direct decline reading", () => {
  test("direct doesn't-work and prefer-not declines read as no", () => {
    for (const reply of [
      "doesn't work for me", "that doesn't work for me", "doesn't work for me, sorry",
      "sorry, not gonna work for me", "prefer not, thanks", "I'd prefer not to",
    ]) {
      expect(parseProbeReply(reply).answer, reply).toBe("no");
      expect(parseProbeReply(reply, opts).answer, reply).toBe("no");
    }
  });

  test("reported, quoted, conditional and day-scoped forms do not decline the offer", () => {
    for (const reply of [
      "she said it doesn't work for her", "\"doesn't work for me\"",
      "if it doesn't work for me, tell me", "she said she'd prefer not to",
    ]) {
      expect(parseProbeReply(reply).answer, reply).not.toBe("no");
    }
    expect(parseProbeReply("Saturday doesn't work for me", opts).answer).not.toBe("no");
    const pick = parseProbeReply("Saturday doesn't work, Sunday does", opts);
    expect(pick.answer).toBe("yes");
    expect(pick.keys).toEqual(["b"]);
  });

  test("a doesn't-work decline closes the probe and releases the member who said yes", async () => {
    const w = new Mini([
      { id: "a", name: "Ana Diaz", age: 30, area: "Williamsburg", interests: ["coffee", "climbing", "books"], wants: [{ objective: "find a climbing partner", category: "hobby" }] },
      { id: "b", name: "Ben Ito", age: 31, area: "Williamsburg", interests: ["coffee", "climbing", "books"], skills: ["belaying"] },
    ], { inlineJudge: simulatedReviewJudge({ exceptions: false }), plans: false, growth: false, probeOrder: "parallel" });
    await w.onboard("a", "b");
    const state = w.net.exportState();
    const now = w.clock.now();
    const oppId = "decline-431-1";
    state.opps.push({
      id: oppId, origin: "engine", kind: "intro", category: "social",
      objective: "coffee meetup", detail: "grabbing coffee",
      participants: ["a", "b"], alternates: [], primed: [],
      status: [["a", "queued"], ["b", "queued"]],
      explanations: { a: "Shared interests nearby.", b: "Shared interests nearby." },
      stage: "probing", deadline: now + 3 * DAY, createdAt: now, score: 0.85,
      components: { fit: 0.8, mutualBenefit: 0.8, warmPath: 0, novelty: 0.4, timingFit: 0.8, activationCost: 0, interruptionCost: 0, load: 0, repetition: 0, socialRisk: 0, confidence: 0.9 },
      generator: "shared_interest", exploration: false, tags: ["coffee"], replacements: 0, sameDay: false,
      contacted: [], reminded: [], feedbackFrom: [],
      review: { queuedAt: now, deadline: now + DAY, decision: "approve", approver: "judge", reviewer: "sim_judge" },
    } as unknown as (typeof state.opps)[number]);
    w.net.importState(state);
    expect(await w.runUntil(() => w.probed("a") && w.probed("b"), 2 * DAY)).toBe(true);
    const mark = w.mark();
    await w.say("a", "yes");
    await w.say("b", "that doesn't work for me");
    const opp = w.net.exportState().opps.find(o => o.id === oppId);
    expect(opp?.stage).toBe("closed");
    const toA = w.to("a", mark).map(m => m.body).join(" ");
    expect(toA).toContain("didn't come together");
    expect(w.probed("b")).toBe(false);
    expect(w.meetings).toHaveLength(0);
  });
});
