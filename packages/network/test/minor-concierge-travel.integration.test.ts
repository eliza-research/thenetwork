import { expect, test } from "vitest";
import { Mini } from "./mini.ts";

async function minorWorld() {
  const world = new Mini(
    [{ id: "teen", name: "Tess Teen", age: 16, area: "Williamsburg", interests: ["drawing"] }],
    { matchingEnabled: true },
  );
  await world.onboard("teen");
  return world;
}

test("minor concierge suggests solo public places in the network city", async () => {
  const world = await minorWorld();
  const mark = world.mark();
  await world.say("teen", "I like drawing and want ideas for something fun this week");
  const replies = world.to("teen", mark);
  expect(replies.some(r => r.meta.type === "concierge")).toBe(true);
  expect(world.meetings.length).toBe(0);
});

test("minor concierge sends no home-city places while the member is traveling elsewhere", async () => {
  const world = await minorWorld();
  const now = world.clock.now();
  world.presence.push({ memberId: "teen", city: "sf", type: "temporary", areas: [], from: now - 60_000, to: now + 7 * 24 * 60 * 60 * 1000 });
  const mark = world.mark();
  await world.say("teen", "I like drawing and want ideas for something fun this week");
  const replies = world.to("teen", mark);
  expect(replies.some(r => r.meta.type === "concierge")).toBe(false);
});
