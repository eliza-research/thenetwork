import { describe as suite, expect, test } from "vitest";
import { describe } from "../src/events.ts";
import type { EventRow } from "@thenetwork/network/service/event-rows";

const row = (decision: string): EventRow => ({
  at: 0, actor_type: "reviewer", actor_id: "sam", type: "review_decision",
  object_type: null, object_id: null, payload: { decision, reviewer: "sam" },
});

suite("describe review_decision", () => {
  test("a decision that is not an approval is not labelled approved", () => {
    expect(describe(row("deferred"))).toMatchObject({ text: "Review decision: deferred by sam" });
    expect(describe(row("deferred")).severity).toBeUndefined();
  });

  test("approve and reject keep their labels", () => {
    expect(describe(row("approve"))).toMatchObject({ text: "Approved by sam", severity: "good" });
    expect(describe(row("reject"))).toMatchObject({ text: "Rejected in review by sam", severity: "warn" });
  });
});
