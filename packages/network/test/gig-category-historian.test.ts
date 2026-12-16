import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a historian gig reads as writing_ops like a writer or research assistant gig", () => {
  expect(parseGigPosting("post a gig: need a historian in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 historians in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a writer in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a research assistant in Brooklyn, $50/hr").category).toBe("writing_ops");
});

test("needing a historian starts a gig, but asking about one does not", () => {
  expect(isGigCommand("need a historian in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 historians in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a historian?")).toBe(false);
});

test("a refused historian does not set the category or the slot count", () => {
  expect(parseGigPosting("post a gig: need a cleaner, not a historian, $50/hr in Brooklyn").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need two writers, not 5 historians, in Brooklyn, $50/hr").slots).toBe(2);
});

test("a stated historian count reaches the confirmed gig", async () => {
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "peon", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "post a gig: need two historians in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "writing_ops", slots: 2 }]);
});
