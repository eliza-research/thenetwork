import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a nadaswaramist gig reads as creative like a musician or florist gig", () => {
  expect(parseGigPosting("post a gig: need a nadaswaramist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 nadaswaramists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("other gig categories are unchanged and a lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a nadaswaramistx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("a counted nadaswaramist request starts a gig and reads as slots", () => {
  expect(isGigCommand("need 2 nadaswaramists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two nadaswaramists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need two nadaswaramists in Brooklyn, $50/hr"))
    .toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: three slots for nadaswaramists"))
    .toMatchObject({ category: "creative", slots: 3 });
  expect(isGigCommand("Do you need two nadaswaramists?")).toBe(false);
});

test("a refused nadaswaramist does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: no nadaswaramists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not a nadaswaramist"))
    .toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: not two nadaswaramists, need three tutors"))
    .toMatchObject({ category: "tutoring", slots: 3 });
});

test("a nadaswaramist audience never supplies the worker count", () => {
  expect(parseGigPosting("need a tutor to help three nadaswaramists").slots).toBeUndefined();
  expect(parseGigPosting("need a nadaswaramist to play for 12 people").slots).toBeUndefined();
});

test("the poster confirms the requested nadaswaramist count", async () => {
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "career", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "need two nadaswaramists in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "creative", slots: 2 }]);
});
