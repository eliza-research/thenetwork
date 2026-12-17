import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a skald gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a skald in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 skalds in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a skald request starts a gig, a question does not", () => {
  expect(isGigCommand("need a skald in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 skalds in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two skalds in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two skalds?")).toBe(false);
});

test("a stated skald count is kept and a refused count is not", () => {
  expect(parseGigPosting("post a gig: need two skalds in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need 2 skalds in Brooklyn, $50/hr, no need for 3 skalds").slots).toBe(2);
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr, not 2 skalds").slots).toBeUndefined();
});

test("a stated skald count reaches the confirmed gig", async () => {
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "peon", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "post a gig: need two skalds in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "creative", slots: 2 }]);
});
