import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a tausist gig reads as creative like a musician or florist gig", () => {
  expect(parseGigPosting("post a gig: need a tausist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 tausists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("a singular or counted tausist request starts a gig", () => {
  expect(isGigCommand("need a tausist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for a freelance tausist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 tausists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two tausists?")).toBe(false);
  expect(isGigCommand("need a tausist?")).toBe(false);
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need two tausists in Brooklyn, $50/hr"))
    .toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a tausist"))
    .toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: not two tausists, need three tutors"))
    .toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no tausists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tutor for three tausists").slots).toBeUndefined();
});

test("a bare taus or a tausist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a taus in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tausistx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("a stated tausist count reaches the confirmed gig", async () => {
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "career", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "need two tausists in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "creative", slots: 2 }]);
});
