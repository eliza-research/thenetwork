import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a bendirist gig reads as creative like a florist or magician gig", () => {
  expect(parseGigPosting("post a gig: need a bendirist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 bendirists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a bendir player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need bendir players in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("a bare bendir or a bendirist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a bendir in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a bendiristx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("a singular or counted bendirist request starts a gig", () => {
  expect(isGigCommand("need a bendirist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for a bendir player in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a freelance bendirist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 bendirists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 bendir players in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a bendirist?")).toBe(false);
  expect(isGigCommand("We don't need a bendir player in Brooklyn, $50/hr")).toBe(false);
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need two bendirists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two bendir players in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a bendirist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no bendir players needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two bendirists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("need a tutor to help three bendirists").slots).toBeUndefined();
});

test("a stated bendir player count reaches the confirmed gig", async () => {
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "career", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "need two bendir players in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "creative", slots: 2 }]);
});
