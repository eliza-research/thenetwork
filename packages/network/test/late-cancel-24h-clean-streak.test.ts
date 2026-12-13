import { expect, test } from "vitest";
import { HOUR } from "@thenetwork/core";
import { Mini } from "./mini.ts";

// spec/qualityAndLeague.md, "Weighted strikes preserve first-no-show grace and decay
// after two clean attendances": decay counts clean attendances after the last strike.
// A late cancellation inside 24 hours adds a strike, so the clean streak that came
// before it must not decay that new strike (the projected record already resets it).
async function bookedPairCancellingAt(leadHours: number) {
  const pair = ["a", "b"];
  const w = new Mini(pair.map(id => ({
    id, name: `${id.toUpperCase()}nton Q`, age: 30, area: "Greenpoint", quietHours: [22, 8], interests: ["climbing", "hiking"],
    skills: ["belaying"], wants: [{ objective: "find climbing partners", category: "hobby" as const }],
  })), { plans: false });
  await w.onboard(...pair);
  const id = w.propose(pair);
  await w.answerProbes(pair);
  const state = w.net.exportState();
  const opp = state.opps.find(item => item.id === id)!;
  expect(opp.stage).toBe("scheduled");
  const member = state.members.find(item => item.id === "a")!;
  member.strikes = 2;
  member.completedSinceNoShow = 4;
  w.net.importState(state);
  w.clock.set(opp.meetingAt! - leadHours * HOUR);
  await w.say("a", "I can't make it anymore");
  return w.net.exportState().members.find(item => item.id === "a")!;
}

test("a cancellation inside 24 hours restarts the clean-attendance decay streak", async () => {
  const member = await bookedPairCancellingAt(12);
  expect(member.lateCancels24h).toBe(1);
  expect(member.strikes).toBe(3);
  expect(member.completedSinceNoShow).toBe(0);
});

test("a cancellation inside 4 hours restarts the streak, and one over 24 hours adds no strike", async () => {
  const inside4h = await bookedPairCancellingAt(2);
  expect(inside4h.lateCancels4h).toBe(1);
  expect(inside4h.strikes).toBe(4);
  expect(inside4h.completedSinceNoShow).toBe(0);

  const over24h = await bookedPairCancellingAt(30);
  expect(over24h.lateCancels24h ?? 0).toBe(0);
  expect(over24h.strikes).toBe(2);
  expect(over24h.completedSinceNoShow).toBe(4);
});
