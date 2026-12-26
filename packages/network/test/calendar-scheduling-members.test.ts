import { expect, test } from "vitest";
import { DAY } from "@thenetwork/core";
import { schedulingCalendarMembers } from "../service/calendar-scheduling.ts";
import type { NetworkState } from "../src/network.ts";

// spec/calendarFreeBusy.md, "Exchange fresh proofs for one member of one app";
// spec/probeDispatch.md, "A reply or an expired deadline settles the probe"
test("calendar preload follows the participant response window, not the opportunity deadline", () => {
  const begin = Date.UTC(2026, 9, 5, 18);
  const member = (id: string) => ({
    id, first: id, age: 30, minor: false, minorSignal: false, optedOut: false, calendar: true, state: "active",
  });
  const state = {
    members: [member("ari"), member("blair")],
    declinedIds: [], trust: [], reports: [],
    opps: [{
      id: "opp-1", stage: "probing", createdAt: begin, deadline: begin + 2 * DAY,
      participants: ["ari", "blair"], status: [["ari", "yes"], ["blair", "probing"]],
      review: { queuedAt: begin, deadline: begin + DAY, decision: "approve", approver: "judge" },
      turnAt: { ari: begin, blair: begin + DAY }, sentAt: { ari: begin, blair: begin + DAY },
    }],
  } as unknown as NetworkState;
  const target = { kind: "member", memberId: "blair" } as const;

  // Blair's probe went out a day after probing began, so the 48-hour response
  // window is still open when the opportunity deadline passes.
  expect(schedulingCalendarMembers(state, target, begin + 2 * DAY, "friendship")).toEqual(["ari", "blair"]);
  expect(schedulingCalendarMembers(state, target, begin + 3 * DAY - 1, "friendship")).toEqual(["ari", "blair"]);
  expect(schedulingCalendarMembers(state, target, begin + 3 * DAY, "friendship")).toEqual([]);
  // A Love probe has a 24-hour window.
  expect(schedulingCalendarMembers(state, target, begin + 2 * DAY, "love")).toEqual([]);
  // Preload selection is read-only: it must not extend the response window,
  // so re-checking at/after the window end still selects nobody (no stale
  // snapshot can be taken for a booking once the window has closed).
  const before = JSON.stringify(state);
  expect(schedulingCalendarMembers(state, target, begin + 3 * DAY, "friendship")).toEqual([]);
  expect(schedulingCalendarMembers(state, target, begin + 4 * DAY, "friendship")).toEqual([]);
  expect(JSON.stringify(state)).toBe(before);
  // A participant who declined does not keep the preload open past the
  // opportunity deadline, even inside what would have been their window.
  const declined = structuredClone(state) as unknown as typeof state;
  (declined.opps[0] as { status: [string, string][] }).status = [["ari", "yes"], ["blair", "no"]];
  expect(schedulingCalendarMembers(declined, target, begin + 2 * DAY, "friendship")).toEqual([]);
});
