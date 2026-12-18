import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a jakheist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a jakheist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 jakheists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a jakhe player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 jakhe players in Brooklyn, $50/hr").category).toBe("creative");
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 1 jakheist, $50/hr, Brooklyn")).toMatchObject({ category: "creative", slots: 1 });
  expect(parseGigPosting("post a gig: need two jakheists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two jakhe players in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a jakheist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for jakheists").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a tutor for three jakheists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: three slots for jakheists")).toMatchObject({ category: "creative", slots: 3 });
  expect(parseGigPosting("post a gig: no jakheists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two jakheists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(isGigCommand("need 2 jakheists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two jakheists?")).toBe(false);
});

test("a jakheist audience never supplies the worker count", () => {
  expect(parseGigPosting("need a tutor to help three jakheists").slots).toBeUndefined();
  expect(parseGigPosting("need two photographers to take photos of 12 jakheists").slots).toBe(2);
  expect(isGigCommand("Need a jakheist?")).toBe(false);
});

test.each([
  ["need two jakheists", "creative", 2],
  ["need two jakhe players", "creative", 2],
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
