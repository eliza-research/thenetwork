import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a printmaker gig reads as creative like an illustrator or mural gig", () => {
  expect(parseGigPosting("post a gig: need a printmaker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 printmakers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need an illustrator in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mural in Brooklyn, $50/hr").category).toBe("creative");
});

test("a printmaker request starts a gig, but a question or lookalike does not", () => {
  expect(isGigCommand("need a printmaker in Brooklyn")).toBe(true);
  expect(isGigCommand("need 2 printmakers in Brooklyn")).toBe(true);
  expect(isGigCommand("Do you need two printmakers?")).toBe(false);
  expect(parseGigPosting("post a gig: need a print in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a printmakerx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("a refused printmaker count does not set slots", () => {
  expect(parseGigPosting("post a gig: need a printmaker in Brooklyn, $50/hr, not 2 printmakers").slots).toBeUndefined();
});

test("a stated printmaker count reaches the confirmed gig", async () => {
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "peon", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "post a gig: need two printmakers in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "creative", slots: 2 }]);
});
