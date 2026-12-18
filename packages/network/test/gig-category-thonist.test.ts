import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a thonist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a thonist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 thonists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 1 thonist, $50/hr, Brooklyn")).toMatchObject({ category: "creative", slots: 1 });
  expect(parseGigPosting("post a gig: need two thonists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a thonist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for thonists").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a tutor for three thonists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: three slots for thonists")).toMatchObject({ category: "creative", slots: 3 });
  expect(parseGigPosting("post a gig: no thonists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two thonists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
});

test("a singular thonist request starts a gig like the counted form", () => {
  expect(isGigCommand("need a thonist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for a freelance thonist, remote, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 thonists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need a thonist in Brooklyn, $50/hr")).toMatchObject({
    category: "creative", title: "thonist", rateUnit: "hourly", rateMinCents: 5000,
  });
});

test("a question or refusal about a thonist is not a gig command", () => {
  expect(isGigCommand("Do you need a thonist?")).toBe(false);
  expect(isGigCommand("need a thonist?")).toBe(false);
  expect(isGigCommand("We don't need a thonist in Brooklyn, $50/hr")).toBe(false);
});

test("a stated thonist count reaches the confirmed gig", async () => {
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "career", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "need two thonists in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "creative", slots: 2 }]);
});
