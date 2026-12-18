import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a gagakuist gig reads as creative like a musician or florist gig", () => {
  expect(parseGigPosting("post a gig: need a gagakuist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 gagakuists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("a gagakuist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a gagakuistx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("a singular gagakuist request starts a gig like the counted form", () => {
  expect(isGigCommand("need a gagakuist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for a gagakuist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a freelance gagakuist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 gagakuists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need a gagakuist in Brooklyn, $50/hr")).toMatchObject({
    category: "creative", title: "gagakuist", rateUnit: "hourly", rateMinCents: 5000,
  });
});

test("counted gagakuists read as slots", () => {
  expect(parseGigPosting("post a gig: need 2 gagakuists in Brooklyn, $50/hr")).toMatchObject({
    category: "creative", slots: 2,
  });
  expect(parseGigPosting("post a gig: need two gagakuists in Brooklyn, $50/hr")).toMatchObject({
    category: "creative", slots: 2,
  });
  expect(parseGigPosting("post a gig: need a tutor for three gagakuists").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a tutor for three gagakuists").slots).toBeUndefined();
});

test("a refused or questioned gagakuist is not a gig request", () => {
  expect(parseGigPosting("post a gig: no gagakuists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not a gagakuist")).toMatchObject({
    category: "tutoring", slots: 2,
  });
  expect(isGigCommand("Do you need a gagakuist?")).toBe(false);
  expect(isGigCommand("need a gagakuist?")).toBe(false);
  expect(isGigCommand("We don't need a gagakuist in Brooklyn, $50/hr")).toBe(false);
});

test("a stated gagakuist count reaches the confirmed gig", async () => {
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "career", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "need two gagakuists in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "creative", slots: 2 }]);
});
