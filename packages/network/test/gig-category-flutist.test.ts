import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a flutist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a flutist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 flutists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a band in Brooklyn, $50/hr").category).toBe("creative");
});

test("a flutist request starts a gig, but a question or lookalike does not", () => {
  expect(isGigCommand("need a flutist in Brooklyn")).toBe(true);
  expect(isGigCommand("need 2 flutists in Brooklyn")).toBe(true);
  expect(isGigCommand("Do you need two flutists?")).toBe(false);
  expect(parseGigPosting("post a gig: need a flute in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a flutistx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("a refused flutist count does not set slots", () => {
  expect(parseGigPosting("post a gig: need a flutist in Brooklyn, $50/hr, not 2 flutists").slots).toBeUndefined();
});

test("a stated flutist count reaches the confirmed gig", async () => {
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "peon", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "post a gig: need two flutists in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "creative", slots: 2 }]);
});
