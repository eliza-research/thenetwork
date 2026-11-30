import { describe, expect, test } from "vitest";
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

async function setup() {
  const w = new Mini([climber("a", "Ana Diaz"), climber("b", "Ben Ito")]);
  await w.onboard("a", "b");
  const { picked } = await pickedSlot(w);
  return { w, picked };
}

describe("a trip declared after a time was picked", () => {
  test("the meeting is not booked inside the trip", async () => {
    const { w, picked } = await setup();
    w.presence.push({ memberId: "a", city: "sf", type: "temporary", areas: [], from: picked.start - HOUR, to: picked.end + HOUR });
    await w.say("b", "Yes, the first time works");
    expect(w.meetings.filter(m => m.at >= picked.start - HOUR && m.at < picked.end + HOUR)).toEqual([]);
    expect(w.meetings.length).toBe(0);
  });

  test("a trip elsewhere in the week does not block the booking", async () => {
    const { w, picked } = await setup();
    w.presence.push({ memberId: "a", city: "sf", type: "temporary", areas: [], from: picked.end + 24 * HOUR, to: picked.end + 48 * HOUR });
    await w.say("b", "Yes, the first time works");
    expect(w.meetings.length).toBe(1);
    expect(w.meetings[0]!.at).toBe(picked.start);
  });

  test("a declared trip excludes an otherwise-offered slot from probe time options", async () => {
    const baseline = new Mini([climber("a", "Ana Diaz"), climber("b", "Ben Ito")]);
    await baseline.onboard("a", "b");
    const baseOpp = baseline.propose(["a", "b"]);
    expect(await baseline.runUntil(() => baseline.probed("a"), 2 * 24 * HOUR)).toBe(true);
    await baseline.say("a", "Yes, I am in");
    expect(await baseline.runUntil(() => baseline.probed("b"), 24 * HOUR)).toBe(true);
    const firstOption = baseline.to("b").find(sent => sent.meta.probe?.key === baseOpp)?.meta.timeOptions?.[0];
    expect(firstOption).toBeDefined();

    const w = new Mini([climber("a", "Ana Diaz"), climber("b", "Ben Ito")]);
    await w.onboard("a", "b");
    const oppId = w.propose(["a", "b"]);
    expect(await w.runUntil(() => w.probed("a"), 2 * 24 * HOUR)).toBe(true);
    const tripFrom = firstOption!.start - HOUR;
    const tripTo = firstOption!.end + HOUR;
    w.presence.push({ memberId: "a", city: "sf", type: "temporary", areas: [], from: tripFrom, to: tripTo });
    await w.say("a", "Yes, I am in");
    expect(await w.runUntil(() => w.probed("b"), 24 * HOUR)).toBe(true);
    const offered = w.to("b").find(sent => sent.meta.probe?.key === oppId)?.meta.timeOptions ?? [];
    expect(offered.length).toBeGreaterThan(0);
    expect(offered.some(slot => slot.start < tripTo && slot.end > tripFrom)).toBe(false);
  });

  test("estimated meetingTime fallback avoids a declared trip when neither member names a slot", async () => {
    const baseline = new Mini([climber("a", "Ana Diaz"), climber("b", "Ben Ito")]);
    await baseline.onboard("a", "b");
    baseline.propose(["a", "b"]);
    expect(await baseline.runUntil(() => baseline.probed("a"), 2 * 24 * HOUR)).toBe(true);
    await baseline.say("a", "Yes, I am in");
    expect(await baseline.runUntil(() => baseline.probed("b"), 24 * HOUR)).toBe(true);
    await baseline.say("b", "Yes, sounds good");
    expect(baseline.meetings.length).toBe(1);
    const baselineAt = baseline.meetings[0]!.at;

    const w = new Mini([climber("a", "Ana Diaz"), climber("b", "Ben Ito")]);
    await w.onboard("a", "b");
    w.propose(["a", "b"]);
    expect(await w.runUntil(() => w.probed("a"), 2 * 24 * HOUR)).toBe(true);
    await w.say("a", "Yes, I am in");
    expect(await w.runUntil(() => w.probed("b"), 24 * HOUR)).toBe(true);
    const tripFrom = baselineAt - HOUR;
    const tripTo = baselineAt + 3 * HOUR;
    w.presence.push({ memberId: "a", city: "sf", type: "temporary", areas: [], from: tripFrom, to: tripTo });
    await w.say("b", "Yes, sounds good");
    expect(w.meetings.length).toBe(1);
    expect(w.meetings[0]!.at).not.toBe(baselineAt);
    expect(w.meetings[0]!.at < tripFrom || w.meetings[0]!.at >= tripTo).toBe(true);
  });
});
