import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("an actuary gig reads as writing_ops like a bookkeeper gig", () => {
  expect(parseGigPosting("post a gig: need an actuary, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 actuaries, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a bookkeeper, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need an actuaryx, $50/hr").category).toBeUndefined();
});

test("a refused actuary does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not an actuary")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no actuaries needed").category).toBeUndefined();
});

test("an actuary offering their work reads as a local service offering", () => {
  expect(parseNaturalGigIntent("I'm an actuary offering help")).toMatchObject({
    side: "offering",
    category: "writing_ops",
  });
  expect(classify("I'm an actuary offering help").desireId).toBe("offer_local_service");
});

test("a stated actuary count reaches the confirmed gig", async () => {
  expect(isGigCommand("need an actuary in Brooklyn")).toBe(true);
  expect(isGigCommand("Do you need two actuaries?")).toBe(false);
  expect(isGigCommand("need an actuaryx in Brooklyn, $50/hr")).toBe(false);
  expect(isGigCommand("We don't need an actuary in Brooklyn, $50/hr")).toBe(false);
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "peon", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "post a gig: need two actuaries in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "writing_ops", slots: 2 }]);
});
