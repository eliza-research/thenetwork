import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a librarian gig reads as writing_ops like a research assistant gig", () => {
  expect(parseGigPosting("post a gig: need a librarian in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 librarians in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a painter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a librarian offering their work reads as a local service offering", () => {
  expect(parseNaturalGigIntent("I'm a librarian offering cataloguing help")).toMatchObject({
    side: "offering",
    category: "writing_ops",
  });
  expect(classify("I'm a librarian offering cataloguing help").desireId).toBe("offer_local_service");
});

test("a stated librarian count reaches the confirmed gig", async () => {
  expect(isGigCommand("need a librarian in Brooklyn")).toBe(true);
  expect(isGigCommand("Do you need two librarians?")).toBe(false);
  expect(isGigCommand("need a librarianx in Brooklyn, $50/hr")).toBe(false);
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "peon", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "post a gig: need two librarians in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "writing_ops", slots: 2 }]);
});
