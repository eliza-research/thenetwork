import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a hichirikiist gig reads as creative like a florist gig", () => {
  expect(parseGigPosting("post a gig: need a hichirikiist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 hichirikiists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a hichiriki player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need two hichiriki players in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need two hichirikiists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not 3 hichirikiists")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three hichirikiists").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a tutor for three hichirikiists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need a hichirikiist to teach 12 people, $50/hr in Brooklyn").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no hichirikiists needed").category).toBeUndefined();
});

test("a singular hichirikiist request starts a gig like the counted form", () => {
  expect(isGigCommand("need a hichirikiist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a hichiriki player in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for a freelance hichirikiist, $50/hr in Brooklyn")).toBe(true);
  expect(isGigCommand("need 2 hichirikiists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two hichirikiists?")).toBe(false);
  expect(isGigCommand("need a hichirikiist?")).toBe(false);
  expect(isGigCommand("We don't need a hichirikiist in Brooklyn, $50/hr")).toBe(false);
});

test("a bare hichiriki or a hichirikiist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a hichiriki in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a hichirikiistx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("a stated hichirikiist count reaches the confirmed gig", async () => {
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "career", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "need two hichirikiists in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "creative", slots: 2 }]);
});
