import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a griot gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a griot in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 griots in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a stated griot count reaches the confirmed gig", async () => {
  expect(isGigCommand("need a griot in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two griots?")).toBe(false);
  expect(parseGigPosting("post a gig: no griots needed").category).toBeUndefined();
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "peon", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "post a gig: need two griots in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "creative", slots: 2 }]);
});
