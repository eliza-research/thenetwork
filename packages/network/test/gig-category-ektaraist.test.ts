import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("an ektaraist gig reads as creative like a musician or florist gig", () => {
  expect(parseGigPosting("post a gig: need an ektaraist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need ektara in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("a singular ektaraist request starts a gig like the counted form", () => {
  expect(isGigCommand("need an ektaraist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for an ektaraist, remote, $50/hr")).toBe(true);
  expect(isGigCommand("need a freelance ektaraist in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need an ektaraist in Brooklyn, $50/hr")).toMatchObject({
    category: "creative", title: "ektaraist", rateUnit: "hourly", rateMinCents: 5000,
  });
  expect(isGigCommand("need 2 ektaraists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need two ektaraists in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "creative",
  });
});

test("a stated ektaraist count reaches the confirmed gig", async () => {
  expect(isGigCommand("Do you need two ektaraists?")).toBe(false);
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "career", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "post a gig: need two ektaraists in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "creative", slots: 2 }]);
});

test("a question or refusal about an ektaraist is not a gig command", () => {
  expect(isGigCommand("Do you need an ektaraist?")).toBe(false);
  expect(isGigCommand("need an ektaraist?")).toBe(false);
  expect(isGigCommand("We don't need an ektaraist in Brooklyn, $50/hr")).toBe(false);
  expect(parseGigPosting("post a gig: no ektaraists needed, need a tutor in Brooklyn, $50/hr"))
    .toMatchObject({ category: "tutoring", title: "tutor" });
  expect(parseGigPosting("post a gig: not two ektaraists, need three tutors in Brooklyn, $50/hr"))
    .toMatchObject({ category: "tutoring", slots: 3 });
});

test("an ektaraist audience never supplies the worker count", () => {
  expect(parseGigPosting("post a gig: need a tutor for three ektaraists in Brooklyn, $50/hr"))
    .toMatchObject({ category: "tutoring", title: "tutor" });
  expect(parseGigPosting("post a gig: need a tutor for three ektaraists in Brooklyn, $50/hr").slots)
    .toBeUndefined();
});
