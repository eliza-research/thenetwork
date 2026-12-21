import { describe, expect, test } from "vitest";
import { scorecard } from "../src/health.ts";

const opp = (id: string, decision: string, approver: string) => ({
  id, source: "shadow", state: "PROPOSED", participants: ["a", "b"], status: {}, enjoyment: {},
  review: { reviewer: approver === "judge" ? "judge" : "staff-1", decision, approver, edits: [] },
});

describe("scorecard shadow precision", () => {
  test("a judge rejection is left out like a judge approval", () => {
    const metrics = scorecard({
      now: 0, start: 0, members: [], messages: [], requests: [],
      opps: [opp("o1", "approve", "staff"), opp("o2", "reject", "judge"), opp("o3", "reject", "staff")],
      invites: 0, accepts: 0, reviewSeconds: 0, sentProposals: 0, inviters: 0,
      minorContacts: null, leaks: null,
    } as never);
    const m = metrics.find(x => x.key === "shadow_precision")!;
    expect(m.n).toBe(2);
    expect(m.value).toBe(0.5);
  });
});
