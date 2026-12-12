// spec/contributionHistory.md, "Show verified acts a page at a time": a replay of the committed
// capital log orders by event time, then by the replay priority of the event kind.
import { expect, test } from "vitest";
import { capitalWiring, replayCapitalEvents, type CapitalEvent } from "../src/capital.ts";

test("restart replay keeps stored events that another runtime saved out of time order", () => {
  const t0 = Date.UTC(2026, 10, 16, 16);
  const hour = 3600_000;
  // Stored (seq) order: a second runtime saved the t0+3h outcome before the first runtime's
  // t0+2h review reached the log, and feedback landed ahead of the attendance it follows.
  const stored: CapitalEvent[] = [
    { id: "joined:a", t: t0, type: "member_joined", member: "a", age: 30 },
    { id: "joined:b", t: t0, type: "member_joined", member: "b", age: 30 },
    { id: "accepted:a:p1", t: t0 + hour, type: "plan_accepted", member: "a", planId: "p1", kind: "plan", startsAt: t0 + 2 * hour },
    { id: "feedback:a:p1", t: t0 + 3 * hour, type: "feedback_given", member: "a", planId: "p1" },
    {
      id: "attended:a:p1", t: t0 + 3 * hour, type: "plan_attended", member: "a", planId: "p1",
      counterparts: ["b"], verifiedBy: ["counterpart"], origin: "member", publicVenue: true,
    },
    { id: "review:a", t: t0 + 2 * hour, type: "review_completed", member: "a", items: 1 },
  ];
  const wiring = capitalWiring();
  replayCapitalEvents(wiring, stored);
  expect(wiring.rejects()).toEqual([]);
  expect(wiring.ledger.internalEntries("a").map(e => e.category).sort()).toEqual(["attendance", "feedback", "review"]);
});
