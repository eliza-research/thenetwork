import { expect, test } from "vitest";
import { eventOf } from "../src/events.ts";

// Staff free-text notes (review_decision, safety_action) can name a member or quote
// contact details. describe() never shows them and countsOpp strips review.note for
// counts-only roles, so the stored event payload must not keep them either.
test("event payloads drop staff notes and other free text, keeping codes", () => {
  const review = eventOf({
    t: 0, type: "network_log", kind: "review_decision",
    detail: { oppId: "o1", decision: "reject", reason: "safety", reviewer: "staff@ntwrk.party", note: "Alice Smith, maya@example.com" },
  } as never);
  expect(review?.payload).toEqual({ oppId: "o1", decision: "reject", reason: "safety", reviewer: "staff@ntwrk.party" });

  const safety = eventOf({
    t: 0, type: "network_log", kind: "safety_action",
    detail: { action: "hold", memberId: "m1", actor: "staff@ntwrk.party", note: "reported by Alice Smith" },
  } as never);
  expect(safety?.payload).toEqual({ action: "hold", memberId: "m1", actor: "staff@ntwrk.party" });
});
