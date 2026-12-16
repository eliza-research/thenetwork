import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a playwright gig reads as writing_ops like a writer gig", () => {
  expect(parseGigPosting("post a gig: need a playwright in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 playwrights in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a writer in Brooklyn, $50/hr").category).toBe("writing_ops");
});

test("Playwright the test framework does not read as writing_ops", () => {
  expect(parseGigPosting("post a gig: need playwright testing help in Brooklyn, $50/hr").category).not.toBe("writing_ops");
});

test("playwright counts as a gig role for start commands and slots", () => {
  expect(isGigCommand("need a playwright in Brooklyn")).toBe(true);
  expect(isGigCommand("need 2 playwrights in Brooklyn")).toBe(true);
  expect(isGigCommand("Do you need two playwrights?")).toBe(false);
  expect(parseGigPosting("post a gig: need two playwrights in Brooklyn, $50/hr").slots).toBe(2);
});

test("a refused playwright count does not set slots", () => {
  expect(parseGigPosting("need painters, not 3 playwrights, $50/hr in Brooklyn").slots).toBeUndefined();
});

test("a stated playwright count reaches the confirmed gig", async () => {
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "peon", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "post a gig: need two playwrights in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "writing_ops", slots: 2 }]);
});
