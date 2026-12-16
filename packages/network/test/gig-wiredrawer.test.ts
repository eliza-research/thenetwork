import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent, type GigPosting } from "../src/gigs.ts";
import { classify } from "../src/classify.ts";
import { Mini } from "./mini.ts";

test("a wiredrawer gig reads as labor_moving like a painter gig", () => {
  expect(parseGigPosting("post a gig: need a wiredrawer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 wiredrawers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a painter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a wiredrawer request starts a gig like a painter request", () => {
  expect(isGigCommand("need a wiredrawer")).toBe(true);
  expect(isGigCommand("looking for a wiredrawer")).toBe(true);
  expect(isGigCommand("Do you need two wiredrawers?")).toBe(false);
});

test("a wiredrawer offering services routes to offer_local_service like a painter", () => {
  const phrase = "I'm a wiredrawer offering local services";
  expect(parseNaturalGigIntent(phrase)).toMatchObject({ side: "offering", category: "labor_moving" });
  const c = classify(phrase);
  expect(c.kind).toBe("people_request");
  expect(c.desireId).toBe("offer_local_service");
});

test("a stated wiredrawer count reaches the confirmed gig", async () => {
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "peon", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "post a gig: need two wiredrawers in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "labor_moving", slots: 2 }]);
});
