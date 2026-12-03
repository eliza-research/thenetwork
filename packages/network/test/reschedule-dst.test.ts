import { expect, test } from "vitest";
import { fromLocal, MINUTE, seedVenuesForCity, type VenueRecord } from "@thenetwork/core";
import { localBookingStart } from "../src/rescheduling.ts";
import { Mini } from "./mini.ts";

const NY = "America/New_York";

function allNightVenue(): VenueRecord {
  const base = seedVenuesForCity("nyc")[0]!;
  return {
    ...base,
    id: "dst-all-night-diner",
    name: "DST All Night Diner",
    status: "active",
    hours: [0, 1, 2, 3, 4, 5, 6].map(weekday => ({ weekday, openMin: 0, closeMin: 1440 })),
  };
}

async function bookedPairAt(meetingAt: number, nowMs: number) {
  const venue = allNightVenue();
  const sim = new Mini([
    {
      id: "a",
      name: "Anton Q",
      age: 30,
      area: venue.neighborhood,
      quietHours: [5, 6],
      interests: ["climbing", "hiking"],
      skills: ["belaying"],
      wants: [{ objective: "find climbing partners", category: "hobby" }],
    },
    {
      id: "b",
      name: "Bnton Q",
      age: 30,
      area: venue.neighborhood,
      quietHours: [5, 6],
      interests: ["climbing", "hiking"],
      skills: ["belaying"],
      wants: [{ objective: "find climbing partners", category: "hobby" }],
    },
  ], { plans: false, venues: [venue] });
  await sim.onboard("a", "b");
  const oppId = sim.propose(["a", "b"]);
  await sim.answerProbes(["a", "b"]);
  const state = sim.net.exportState();
  const opp = state.opps.find(item => item.id === oppId)!;
  expect(opp.stage).toBe("scheduled");
  Object.assign(opp, { meetingAt, venueId: venue.id, venue: venue.name, venueArea: venue.neighborhood });
  sim.net.importState(state);
  sim.clock.set(nowMs);
  const booking = () => sim.net.exportState().opps.find(item => item.id === oppId)!;
  return { sim, booking };
}

test.each([
  ["fall-back tomorrow", fromLocal(2026, 11, 1, 0, NY) + 30 * MINUTE, fromLocal(2026, 11, 1, 18, NY), "can we move it to tomorrow at 7pm", "2026-11-02 19:00"],
  ["fall-back weekday", fromLocal(2026, 11, 1, 0, NY) + 30 * MINUTE, fromLocal(2026, 11, 1, 18, NY), "can we move it to monday at 7pm", "2026-11-02 19:00"],
  ["spring-forward tomorrow", fromLocal(2027, 3, 13, 23, NY) + 30 * MINUTE, fromLocal(2027, 3, 14, 18, NY), "move it to tomorrow at 7pm", "2027-03-14 19:00"],
  ["spring-forward weekday", fromLocal(2027, 3, 13, 23, NY) + 30 * MINUTE, fromLocal(2027, 3, 14, 18, NY), "move it to sunday at 7pm", "2027-03-14 19:00"],
])("natural reschedule advances calendar days across DST (%s)", async (_label, nowMs, meetingAt, text, expectedLocal) => {
  const { sim, booking } = await bookedPairAt(meetingAt, nowMs);

  await sim.say("a", text);

  const proposedAt = booking().reschedule?.proposedAt;
  expect(proposedAt).toBeDefined();
  expect(localBookingStart(proposedAt!, NY)).toBe(expectedLocal);
});

test("natural reschedule rejects nonexistent spring-forward times without staging a shifted offer", async () => {
  const nowMs = fromLocal(2027, 3, 13, 12, NY);
  const meetingAt = fromLocal(2027, 3, 14, 18, NY);
  const { sim, booking } = await bookedPairAt(meetingAt, nowMs);

  await sim.say("a", "move it to 2:30am");
  expect(booking().reschedule).toBeUndefined();

  await sim.say("a", "move it to tomorrow at 2:30am");
  expect(booking().reschedule).toBeUndefined();
  await sim.say("a", "move Sunday to Sunday at 2:30am");
  expect(booking().reschedule).toBeUndefined();

  await sim.say("a", "move it to tomorrow at 3:30am");
  expect(booking().reschedule?.proposedAt).toBeDefined();
  expect(localBookingStart(booking().reschedule!.proposedAt, NY)).toBe("2027-03-14 03:30");
});

test("natural reschedule rejects ambiguous fall-back times without staging an offer", async () => {
  const nowMs = fromLocal(2026, 10, 31, 12, NY);
  const meetingAt = fromLocal(2026, 11, 1, 18, NY);
  const { sim, booking } = await bookedPairAt(meetingAt, nowMs);

  await sim.say("a", "move it to 1:30am");
  expect(booking().reschedule).toBeUndefined();

  await sim.say("a", "move it to tomorrow at 1:30am");
  expect(booking().reschedule).toBeUndefined();
  await sim.say("a", "move Sunday to Sunday at 1:30am");
  expect(booking().reschedule).toBeUndefined();

  await sim.say("a", "move it to tomorrow at 2:30am");
  expect(booking().reschedule?.proposedAt).toBeDefined();
  expect(localBookingStart(booking().reschedule!.proposedAt, NY)).toBe("2026-11-01 02:30");
});
