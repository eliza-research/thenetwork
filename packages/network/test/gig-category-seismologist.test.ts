import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a seismologist gig reads as writing_ops like a research assistant gig", () => {
  expect(parseGigPosting("post a gig: need a seismologist, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 seismologists, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a research assistant, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a seismologistx, $50/hr").category).toBeUndefined();
});

test("a refused seismologist does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a seismologist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no seismologists needed").category).toBeUndefined();
});

test("a seismologist offering their work reads as a local service offering", () => {
  expect(parseNaturalGigIntent("I'm a seismologist offering help")).toMatchObject({
    side: "offering",
    category: "writing_ops",
  });
  expect(classify("I'm a seismologist offering help").desireId).toBe("offer_local_service");
});

test("a stated seismologist count reaches the confirmed gig", async () => {
  expect(isGigCommand("need a seismologist in Brooklyn")).toBe(true);
  expect(isGigCommand("Do you need two seismologists?")).toBe(false);
  expect(isGigCommand("need a seismologistx in Brooklyn, $50/hr")).toBe(false);
  expect(isGigCommand("We don't need a seismologist in Brooklyn, $50/hr")).toBe(false);
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "peon", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "post a gig: need two seismologists in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "writing_ops", slots: 2 }]);
});
