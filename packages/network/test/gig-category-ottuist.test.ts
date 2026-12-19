import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("an ottuist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need an ottuist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 ottuists in Brooklyn, $50/hr"))
    .toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two ottuists in Brooklyn, $50/hr"))
    .toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a singular or counted ottuist request starts a gig", () => {
  expect(isGigCommand("need an ottuist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for an ottuist, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 ottuists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two ottuists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need an ottuist in Brooklyn, $50/hr")).toMatchObject({
    category: "creative", title: "ottuist", rateUnit: "hourly", rateMinCents: 5000,
  });
});

test("a refused ottuist or an ottuist audience does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not an ottuist"))
    .toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no ottuists needed").category).toBeUndefined();
  expect(parseGigPosting("need a tutor for three ottuists").slots).toBeUndefined();
  expect(isGigCommand("Do you need an ottuist?")).toBe(false);
  expect(isGigCommand("need an ottuist?")).toBe(false);
});

test("a stated ottuist count reaches the confirmed gig", async () => {
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "career", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "post a gig: need two ottuists in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "creative", slots: 2 }]);
});
