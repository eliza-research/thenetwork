import { expect, test } from "vitest";
import { Mini } from "./mini.ts";

const member = (id: string, name: string) => ({
  id, name, age: 30, area: "Greenpoint", quietHours: [23, 7] as [number, number],
  interests: ["climbing", "hiking"], skills: ["belaying"], wants: [{ objective: "find climbing partners", category: "hobby" as const }],
});

async function bookedGroupOfFour() {
  const w = new Mini([member("a", "Anton Q"), member("b", "Bnton Q"), member("c", "Cnton Q"), member("d", "Dnton Q")], { plans: false, arrivalBriefs: true });
  await w.onboard("a", "b", "c", "d");
  const id = w.propose(["a", "b", "c", "d"]);
  await w.answerProbes(["a", "b", "c", "d"]);
  const meetingAt = Date.UTC(2026, 9, 7, 23);
  const state = w.net.exportState();
  const opp = state.opps.find(item => item.id === id)!;
  expect(opp.stage).toBe("scheduled");
  opp.meetingAt = meetingAt;
  state.meetups!.meetups.find(item => item.meetupId === id)!.startMs = meetingAt;
  w.net.importState(state);
  w.clock.set(meetingAt - 30 * 60_000);
  return { w, id };
}

test.each([
  { label: "sent an arrival update", update: "on my way" },
  { label: "sent no arrival update", update: undefined },
])("the rest of a booked group keep arrival help when a member who $label leaves the app", async ({ update }) => {
  const { w, id } = await bookedGroupOfFour();
  if (update) await w.say("c", update);
  w.net.forgetMember("c");
  const state = w.net.exportState();
  expect(state.opps.find(item => item.id === id)).toMatchObject({ stage: "scheduled", participants: ["a", "b", "d"] });
  expect(state.meetups?.meetups.find(item => item.meetupId === id)).toMatchObject({ participants: ["a", "b", "d"], closed: false });
  expect(JSON.stringify({ ...state, declinedIds: [] })).not.toContain("\"c\"");
  const before = w.mark();
  w.clock.set(w.clock.now() + 25 * 60_000);
  await w.say("a", "I'm here at the front patio");
  w.clock.set(w.clock.now() + 2 * 60_000);
  await w.net.tick(w.clock.now());
  const relayed = w.sent.slice(before).filter(message => message.to === "b" || message.to === "d").map(message => message.body);
  expect(relayed.some(body => body.includes("Anton"))).toBe(true);
});
