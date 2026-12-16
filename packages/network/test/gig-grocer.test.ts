import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a grocer gig reads as event_staff like a caterer or server gig", () => {
  expect(parseGigPosting("post a gig: need a grocer in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 grocers in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a caterer in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("a grocer offering their work reads as a local service offering", () => {
  expect(parseNaturalGigIntent("I'm a grocer selling fresh produce")).toMatchObject({
    side: "offering",
    category: "event_staff",
  });
  expect(classify("I'm a grocer selling fresh produce").desireId).toBe("offer_local_service");
});

test("a stated grocer count reaches the confirmed gig", async () => {
  expect(isGigCommand("need a grocer in Brooklyn")).toBe(true);
  expect(isGigCommand("Do you need two grocers?")).toBe(false);
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "peon", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "post a gig: need two grocers in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "event_staff", slots: 2 }]);
});
