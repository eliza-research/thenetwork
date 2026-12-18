import { expect, test } from "vitest";
import { DAY, HOUR } from "@thenetwork/core";
import { crewFormedDeliveryKey, storedCrewFormedCurrent, type NetworkState } from "../src/network.ts";
import { Mini } from "./mini.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";

const ids = ["a", "b", "c", "d", "e", "f"];
const members = ids.map(id => ({ id, name: `${id.toUpperCase()}nton Q`, age: 30, area: "Prospect Heights", interests: ["coffee", "climbing"] }));

async function crewOfferAtNight() {
  const w = new Mini(members, { inlineJudge: holdEveryItem.inline, plans: true, matchingEnabled: true });
  await w.onboard(...ids);
  expect(await w.runUntil(() => w.net.reviewQueue().some(q => q.origin === "planner"), 14 * DAY)).toBe(true);
  const q = w.net.reviewQueue().find(q => q.origin === "planner")!;
  expect(w.net.review(q.oppId, "approve", { reviewer: "sim_staff", revision: q.revision })).toBe(true);
  await w.answerProbes(ids);
  const plan = w.net.exportState().opps.find(o => o.id === q.oppId)!;
  expect(plan.stage).toBe("scheduled");
  const going = plan.status.filter(([, status]) => status === "yes").map(([id]) => id);
  await w.run(plan.plan!.window.start + HOUR - w.clock.now());
  for (const id of going) await w.say(id, "Thanks for arranging this.");
  await w.run(3 * HOUR);
  for (const id of going) await w.say(id, "We all came, it was great. I'd do it again.");
  const offer = w.net.exportState().plans!.crewOffers.find(o => !o.resolved)!;
  expect(offer).toBeDefined();
  await w.until(22);
  const mark = w.mark();
  const [first, second, third, ...rest] = offer.offered;
  for (const id of [first!, second!, third!]) await w.say(id, "Yes, I'm in.");
  for (const id of rest) await w.say(id, "no");
  expect(w.log("crew_formed")).toHaveLength(1);
  expect(w.net.crews).toHaveLength(1);
  const formed = (id: string) => w.to(id, mark).some(s => s.body.includes("crew is on"));
  expect(formed(second!)).toBe(false);
  return { w, first: first!, second: second!, formed };
}

test("a waiting crew-formed notice stops when a minor signal ends the crew", async () => {
  const { w, first, second, formed } = await crewOfferAtNight();
  await w.say(first, "I'm 16, is that ok?");
  expect(w.net.crews).toEqual([]);
  await w.run(2 * DAY);
  expect(formed(second)).toBe(false);
});

test("a waiting crew-formed notice still arrives while the crew stands", async () => {
  const { w, second, formed } = await crewOfferAtNight();
  await w.run(2 * DAY);
  expect(formed(second)).toBe(true);
});

test("the stored crew-formed check follows the crew roster", () => {
  const state = {
    declinedIds: [],
    plans: { crews: [{ id: "crew1", members: ["friendship:a", "friendship:b"] }] },
  } as unknown as NetworkState;
  const key = crewFormedDeliveryKey("crew1", "friendship:a");
  const sequencedKey = `${key}:7`;
  expect(storedCrewFormedCurrent(state, "friendship:a", key)).toBe(true);
  expect(storedCrewFormedCurrent(state, "friendship:a", sequencedKey)).toBe(true);
  expect(storedCrewFormedCurrent(state, "friendship:c", key)).toBe(false);
  expect(storedCrewFormedCurrent(state, "friendship:a", `${key}:bad`)).toBe(false);
  state.plans!.crews = [];
  expect(storedCrewFormedCurrent(state, "friendship:a", key)).toBe(false);
  expect(storedCrewFormedCurrent(state, "friendship:a", sequencedKey)).toBe(false);
});
