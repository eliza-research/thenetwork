import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a netmaker gig reads as labor_moving like a painter or carpenter gig", () => {
  expect(parseGigPosting("post a gig: need a netmaker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 netmakers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a painter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a netmaker offering their work reads as a local service offering", () => {
  expect(parseNaturalGigIntent("I'm a netmaker selling custom nets")).toMatchObject({
    side: "offering",
    category: "labor_moving",
  });
  expect(classify("I'm a netmaker selling custom nets").desireId).toBe("offer_local_service");
});

test("a stated netmaker count reaches the confirmed gig", async () => {
  expect(isGigCommand("need a netmaker in Brooklyn")).toBe(true);
  expect(isGigCommand("Do you need two netmakers?")).toBe(false);
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "peon", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "post a gig: need two netmakers in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "labor_moving", slots: 2 }]);
});
