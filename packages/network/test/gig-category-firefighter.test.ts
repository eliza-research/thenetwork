import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a firefighter gig reads as event_staff like a bartender gig", () => {
  expect(parseGigPosting("post a gig: need a firefighter in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 firefighters in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a firefighterx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("a firefighter offering their work reads as a local service offering", () => {
  expect(parseNaturalGigIntent("I'm a firefighter offering fire watch help")).toMatchObject({
    side: "offering",
    category: "event_staff",
  });
  expect(classify("I'm a firefighter offering fire watch help").desireId).toBe("offer_local_service");
});

test("a stated firefighter count reaches the confirmed gig, a refused count does not", async () => {
  expect(isGigCommand("need a firefighter in Brooklyn")).toBe(true);
  expect(isGigCommand("Do you need two firefighters?")).toBe(false);
  expect(isGigCommand("need a firefighterx in Brooklyn, $50/hr")).toBe(false);
  expect(isGigCommand("We don't need a firefighter in Brooklyn, $50/hr")).toBe(false);
  expect(parseGigPosting("post a gig: need two firefighters in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need a bartender, not two firefighters, $50/hr").slots).toBeUndefined();
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "peon", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "post a gig: need two firefighters in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "event_staff", slots: 2 }]);
});
