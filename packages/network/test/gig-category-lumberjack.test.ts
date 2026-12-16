import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a lumberjack gig reads as labor_moving like a handyman gig", () => {
  expect(parseGigPosting("post a gig: need a lumberjack in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 lumberjacks in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a lumberjack request starts a gig, but a question or lookalike does not", () => {
  expect(isGigCommand("need a lumberjack in Brooklyn")).toBe(true);
  expect(isGigCommand("need 2 lumberjacks in Brooklyn")).toBe(true);
  expect(isGigCommand("Do you need two lumberjacks?")).toBe(false);
  expect(parseGigPosting("post a gig: need lumber in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a lumberjackx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("a refused lumberjack count does not set slots", () => {
  expect(parseGigPosting("post a gig: need a lumberjack in Brooklyn, $50/hr, not 2 lumberjacks").slots).toBeUndefined();
});

test("a stated lumberjack count reaches the confirmed gig", async () => {
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "peon", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "post a gig: need two lumberjacks in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "labor_moving", slots: 2 }]);
});
