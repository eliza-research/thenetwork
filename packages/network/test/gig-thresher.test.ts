import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a thresher gig reads as labor like a painter gig", () => {
  expect(parseGigPosting("post a gig: need a thresher in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 threshers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr").category).toBe("photography");
});

test("a thresher offering their work reads as a local service offering", () => {
  expect(parseNaturalGigIntent("I'm a thresher offering threshing help")).toMatchObject({
    side: "offering",
    category: "labor_moving",
  });
  expect(classify("I'm a thresher offering threshing help").desireId).toBe("offer_local_service");
});

test("a stated thresher count reaches the confirmed gig", async () => {
  expect(isGigCommand("need a thresher in Brooklyn")).toBe(true);
  expect(isGigCommand("Do you need two threshers?")).toBe(false);
  expect(isGigCommand("need a thresherx in Brooklyn, $50/hr")).toBe(false);
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "peon", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "post a gig: need two threshers in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "labor_moving", slots: 2 }]);
});
