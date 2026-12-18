import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a phinist gig reads as creative like a musician or florist gig", () => {
  expect(parseGigPosting("post a gig: need a phinist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 phinists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("a phinist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a phinistx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("a singular phinist request starts a gig like the counted form", () => {
  expect(isGigCommand("need a phinist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for a phinist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a freelance phinist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 phinists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need a phinist in Brooklyn, $50/hr")).toMatchObject({
    category: "creative", title: "phinist", rateUnit: "hourly", rateMinCents: 5000,
  });
});

test("counted phinists read as slots", () => {
  expect(parseGigPosting("post a gig: need 2 phinists in Brooklyn, $50/hr")).toMatchObject({
    category: "creative", slots: 2,
  });
  expect(parseGigPosting("post a gig: need two phinists in Brooklyn, $50/hr")).toMatchObject({
    category: "creative", slots: 2,
  });
  expect(parseGigPosting("post a gig: need a tutor for three phinists").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a tutor for three phinists").slots).toBeUndefined();
});

test("a refused or questioned phinist is not a gig request", () => {
  expect(parseGigPosting("post a gig: no phinists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not a phinist")).toMatchObject({
    category: "tutoring", slots: 2,
  });
  expect(isGigCommand("Do you need a phinist?")).toBe(false);
  expect(isGigCommand("need a phinist?")).toBe(false);
  expect(isGigCommand("We don't need a phinist in Brooklyn, $50/hr")).toBe(false);
});

test("a stated phinist count reaches the confirmed gig", async () => {
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "career", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "need two phinists in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "creative", slots: 2 }]);
});
