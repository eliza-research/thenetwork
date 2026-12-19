import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a satoist gig reads as creative like a musician or florist gig", () => {
  expect(parseGigPosting("post a gig: need a satoist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 satoists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two satoists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("a singular satoist request starts a gig like the counted form", () => {
  expect(isGigCommand("need a satoist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for a satoist, remote, $50/hr")).toBe(true);
  expect(isGigCommand("need a freelance satoist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 satoists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need a satoist in Brooklyn, $50/hr")).toMatchObject({
    category: "creative", title: "satoist", rateUnit: "hourly", rateMinCents: 5000,
  });
});

test("a refused satoist, a question, or a lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a tutor, not a satoist, in Brooklyn, $50/hr")).toMatchObject({ category: "tutoring" });
  expect(parseGigPosting("post a gig: no satoists needed, $50/hr in Brooklyn").category).toBeUndefined();
  expect(isGigCommand("Do you need a satoist?")).toBe(false);
  expect(isGigCommand("need a satoist?")).toBe(false);
  expect(parseGigPosting("post a gig: need a satoistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a sato in Brooklyn, $50/hr").category).toBeUndefined();
});

test("the poster confirms the requested satoist count", async () => {
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "career", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "need two satoists in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "creative", slots: 2 }]);
});
