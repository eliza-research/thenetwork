import { expect, test } from "vitest";
import { DAY, type RunRecord } from "@thenetwork/core";
import type { World } from "@thenetwork/sim";
import { summarize } from "../harness/experiment.ts";

test("experiment first-outcome scorecard counts only held meetings, not a solo show", () => {
  const records: RunRecord[] = [
    { t: 0, type: "run_start", runId: "first-outcome", seed: 1, config: {}, start: 0 },
    { t: 0, type: "join", memberId: "solo" },
    { t: 0, type: "join", memberId: "paired" },
    { t: 0, type: "join", memberId: "partner" },
    // "solo" showed up but the other attendee did not: no meeting was held.
    { t: 2 * DAY, type: "outcome", meetingId: "m1", proposalId: "p1", at: 2 * DAY, attendance: {
      solo: { showed: true, cancelledWithNotice: false, enjoyment: 0.9 },
      ghost: { showed: false, cancelledWithNotice: false, enjoyment: 0 },
    } },
    { t: 3 * DAY, type: "outcome", meetingId: "m2", proposalId: "p2", at: 3 * DAY, attendance: {
      paired: { showed: true, cancelledWithNotice: false, enjoyment: 0.9 },
      partner: { showed: true, cancelledWithNotice: false, enjoyment: 0.9 },
    } },
  ];
  const world = { personaList: () => [], clock: { now: () => 21 * DAY } } as unknown as World;
  const result = summarize("consent", 21, records, world);
  expect(result.meetingsHeld).toBe(1);
  // 2 of the 3 early joiners had a first good held meeting within 14 days.
  expect(result.scorecard.firstOutcome14d).toBe(0.667);
});
