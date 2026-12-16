import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a hunter gig reads as labor_moving like a painter gig", () => {
  expect(parseGigPosting("post a gig: need a hunter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 hunters in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a painter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a hunter offering their work reads as a local service offering", () => {
  expect(parseNaturalGigIntent("I'm a hunter offering guided tracking help")).toMatchObject({
    side: "offering",
    category: "labor_moving",
  });
  expect(classify("I'm a hunter offering guided tracking help").desireId).toBe("offer_local_service");
});

test("a stated hunter count reaches the confirmed gig", async () => {
  expect(isGigCommand("need a hunter in Brooklyn")).toBe(true);
  expect(isGigCommand("Do you need two hunters?")).toBe(false);
  expect(isGigCommand("need a hunterx in Brooklyn, $50/hr")).toBe(false);
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "peon", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "post a gig: need two hunters in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "labor_moving", slots: 2 }]);
});
