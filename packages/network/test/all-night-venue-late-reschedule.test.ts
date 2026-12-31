import { expect, test } from "vitest";
import { fromLocal, seedVenuesForCity, type VenueRecord } from "@thenetwork/core";
import { localBookingStart } from "../src/rescheduling.ts";
import { Mini } from "./mini.ts";

const NY = "America/New_York";

function allNightVenue(): VenueRecord {
  const base = seedVenuesForCity("nyc")[0]!;
  return {
    ...base,
    id: "late-all-night-diner",
    name: "Late All Night Diner",
    status: "active",
    separateChecks: true,
    walkInGroupCapacity: 8,
    reservationRequired: false,
    hours: [0, 1, 2, 3, 4, 5, 6].map(weekday => ({ weekday, openMin: 0, closeMin: 1440 })),
  };
}

async function bookedGroup() {
  const venue = allNightVenue();
  const member = (id: string, name: string) => ({
    id, name, age: 30, area: venue.neighborhood, quietHours: [5, 6] as [number, number],
    interests: ["climbing", "hiking"], skills: ["belaying"], wants: [{ objective: "find climbing partners", category: "hobby" as const }],
  });
  const sim = new Mini([member("a", "Anton Q"), member("b", "Bnton Q"), member("c", "Cnton Q")], { plans: false, venues: [venue] });
  await sim.onboard("a", "b", "c");
  const oppId = sim.propose(["a", "b", "c"]);
  await sim.answerProbes(["a", "b", "c"]);
  const state = sim.net.exportState();
  const opp = state.opps.find(item => item.id === oppId)!;
  expect(opp.stage).toBe("scheduled");
  Object.assign(opp, { meetingAt: fromLocal(2026, 12, 18, 19, NY), venueId: venue.id, venue: venue.name, venueArea: venue.neighborhood });
  sim.net.importState(state);
  sim.clock.set(fromLocal(2026, 12, 16, 12, NY));
  const booking = () => sim.net.exportState().opps.find(item => item.id === oppId)!;
  return { sim, booking };
}

test.each([
  ["8pm", "move it to 8pm", "2026-12-18 20:00"],
  ["10:30pm", "move it to 10:30pm", "2026-12-18 22:30"],
  ["11pm", "move it to 11pm", "2026-12-18 23:00"],
])("a group booking at a venue open all night can move to %s", async (_label, text, expectedLocal) => {
  const { sim, booking } = await bookedGroup();
  const before = sim.sent.length;
  await sim.say("a", text);
  const replies = sim.sent.slice(before).filter(message => message.to === "a").map(message => message.body);
  expect(replies).not.toContain("I couldn't apply that time change.");
  const proposedAt = booking().reschedule?.proposedAt;
  expect(proposedAt).toBeDefined();
  expect(localBookingStart(proposedAt!, NY)).toBe(expectedLocal);
});
