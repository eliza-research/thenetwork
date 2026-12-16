import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a cartoonist gig reads as creative like an illustrator gig", () => {
  expect(parseGigPosting("post a gig: need a cartoonist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 cartoonists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need an illustrator in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mural in Brooklyn, $50/hr").category).toBe("creative");
});

test("a stated cartoonist count is kept and a refused cartoonist is not requested", () => {
  expect(parseGigPosting("post a gig: need two cartoonists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: no cartoonists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two cartoonists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(isGigCommand("need a cartoonist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 cartoonists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two cartoonists?")).toBe(false);
});

test("a stated cartoonist count reaches the confirmed gig", async () => {
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "peon", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "post a gig: need two cartoonists in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "creative", slots: 2 }]);
});
