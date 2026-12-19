import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a kankleist gig reads as creative like a musician or florist gig", () => {
  expect(parseGigPosting("post a gig: need a kankleist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 kankleists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("a singular or counted kankleist request starts a gig", () => {
  expect(isGigCommand("need a kankleist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for a freelance kankleist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 kankleists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two kankleists?")).toBe(false);
  expect(isGigCommand("need a kankleist?")).toBe(false);
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need two kankleists in Brooklyn, $50/hr"))
    .toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a kankleist"))
    .toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: not two kankleists, need three tutors"))
    .toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no kankleists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tutor for three kankleists").slots).toBeUndefined();
});

test("a bare kankles or a kankleist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a kankles in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a kankleistx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("a stated kankleist count reaches the confirmed gig", async () => {
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "career", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "need two kankleists in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "creative", slots: 2 }]);
});
