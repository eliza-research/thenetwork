import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a clogmaker gig reads as creative like other craft roles", () => {
  expect(parseGigPosting("post a gig: need a clogmaker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 clogmakers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a painter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a clogmaker offering services routes like a painter offering services", () => {
  expect(parseNaturalGigIntent("I'm a clogmaker offering handmade clogs")).toMatchObject({ side: "offering", category: "creative" });
  expect(classify("I'm a clogmaker offering handmade clogs").desireId).toBe("offer_local_service");
  expect(isGigCommand("need a clogmaker in Brooklyn")).toBe(true);
  expect(isGigCommand("Do you need two clogmakers?")).toBe(false);
});

test("a stated clogmaker count reaches the confirmed gig", async () => {
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "peon", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "post a gig: need two clogmakers in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "creative", slots: 2 }]);
});
