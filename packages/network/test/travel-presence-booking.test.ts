// A member who declares a trip after picking a time: the booking judgment must not confirm the
// meeting for a slot inside that trip (docs/network.md: announced trips are time-option evidence;
// the reveal already re-checks booked-elsewhere clashes and calendar busy at booking time).
import { describe, expect, test } from "bun:test";
import { HOUR } from "@thenetwork/core";
import { Mini } from "./mini.ts";

const climber = (id: string, name: string) => ({ id, name, age: 30, area: "Greenpoint", interests: ["climbing", "hiking"], skills: ["belaying"], wants: [{ objective: "find a regular climbing partner", category: "hobby" as const }] });

async function pickedSlot(w: Mini) {
  const oppId = w.propose(["a", "b"]);
  expect(await w.runUntil(() => w.probed("a"), 2 * 24 * HOUR)).toBe(true);
  await w.say("a", "Yes, the first time works");
  expect(await w.runUntil(() => w.probed("b"), 24 * HOUR)).toBe(true);
  const picked = w.to("b").find(sent => sent.meta.probe?.key === oppId)?.meta.timeOptions?.[0];
  expect(picked).toBeDefined();
  return { oppId, picked: picked! };
}

describe("a trip declared after a time was picked", () => {
  test("the meeting is not booked inside the trip", async () => {
    const w = new Mini([climber("a", "Ana Diaz"), climber("b", "Ben Ito")], { review: "auto" });
    await w.onboard("a", "b");
    const { picked } = await pickedSlot(w);
    // Ana's current city changes: a declared stay in San Francisco covering the picked slot.
    w.presence.push({ memberId: "a", city: "sf", type: "temporary", areas: [], from: picked.start - HOUR, to: picked.end + HOUR });
    await w.say("b", "Yes, the first time works");
    expect(w.meetings.filter(m => m.at >= picked.start - HOUR && m.at < picked.end + HOUR)).toEqual([]);
    expect(w.meetings.length).toBe(0);
  });

  test("a trip elsewhere in the week does not block the booking", async () => {
    const w = new Mini([climber("a", "Ana Diaz"), climber("b", "Ben Ito")], { review: "auto" });
    await w.onboard("a", "b");
    const { picked } = await pickedSlot(w);
    w.presence.push({ memberId: "a", city: "sf", type: "temporary", areas: [], from: picked.end + 24 * HOUR, to: picked.end + 48 * HOUR });
    await w.say("b", "Yes, the first time works");
    expect(w.meetings.length).toBe(1);
    expect(w.meetings[0]!.at).toBe(picked.start);
  });
});
