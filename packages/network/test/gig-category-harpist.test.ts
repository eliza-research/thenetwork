import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a harpist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a harpist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 harpists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a band in Brooklyn, $50/hr").category).toBe("creative");
});

test("a harpist request starts a gig, but a question or lookalike does not", () => {
  expect(isGigCommand("need a harpist in Brooklyn")).toBe(true);
  expect(isGigCommand("need 2 harpists in Brooklyn")).toBe(true);
  expect(isGigCommand("Do you need two harpists?")).toBe(false);
  expect(parseGigPosting("post a gig: need a harp in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a harpistx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("a refused harpist count does not set slots", () => {
  expect(parseGigPosting("post a gig: need a harpist in Brooklyn, $50/hr, not 2 harpists").slots).toBeUndefined();
});

test("a stated harpist count reaches the confirmed gig", async () => {
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "peon", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "post a gig: need two harpists in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "creative", slots: 2 }]);
});
