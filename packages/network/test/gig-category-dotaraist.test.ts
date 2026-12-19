import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a dotaraist gig reads as creative like a magician or florist gig", () => {
  expect(parseGigPosting("post a gig: need a dotaraist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 dotaraists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a magician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a dotaraistx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("a singular or counted dotaraist request starts a gig, a question does not", () => {
  expect(isGigCommand("need a dotaraist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for a freelance dotaraist, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 dotaraists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two dotaraists?")).toBe(false);
  expect(isGigCommand("Need a dotaraist?")).toBe(false);
  expect(parseNaturalGigIntent("I'm a dotaraist offering sessions in Brooklyn, $50/hr"))
    .toMatchObject({ side: "offering", category: "creative" });
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 1 dotaraist, $50/hr, Brooklyn")).toMatchObject({ category: "creative", slots: 1 });
  expect(parseGigPosting("post a gig: need two dotaraists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a dotaraist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three dotaraists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no dotaraists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two dotaraists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("need a dotaraist to perform for 12 people").slots).toBeUndefined();
});

test.each([
  ["need a dotaraist", "creative", 1],
  ["need two dotaraists", "creative", 2],
] as const)("the poster confirms the requested worker count for %s", async (request, category, slots) => {
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "career", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", request + " in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category, slots }]);
});
