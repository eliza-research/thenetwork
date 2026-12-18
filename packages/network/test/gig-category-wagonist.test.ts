import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a wagonist gig reads as creative like a florist gig", () => {
  expect(parseGigPosting("post a gig: need a wagonist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 wagonists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a wagon player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a yamato-goto player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need two yamato goto players in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need two wagonists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not 3 wagonists")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three wagonists").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a tutor for three wagonists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need a wagonist to teach 12 people, $50/hr in Brooklyn").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no wagonists needed").category).toBeUndefined();
});

test("a singular wagonist request starts a gig like the counted form", () => {
  expect(isGigCommand("need a wagonist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a wagon player in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a yamato-goto player in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for a freelance wagonist, $50/hr in Brooklyn")).toBe(true);
  expect(isGigCommand("need 2 wagonists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two wagonists?")).toBe(false);
  expect(isGigCommand("need a wagonist?")).toBe(false);
  expect(isGigCommand("We don't need a wagonist in Brooklyn, $50/hr")).toBe(false);
});

test("a bare wagon or yamato-goto, or a wagonist lookalike, does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a wagon in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a yamato-goto in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a wagonistx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("a stated wagonist count reaches the confirmed gig", async () => {
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "career", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "need two wagonists in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "creative", slots: 2 }]);
});
