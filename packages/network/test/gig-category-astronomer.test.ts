import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("an astronomer gig reads as tutoring like a tutor or coach gig", () => {
  expect(parseGigPosting("post a gig: need an astronomer in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 astronomers in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need an astronomy lesson in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("an astrologer or astronomer lookalike does not read as tutoring", () => {
  expect(parseGigPosting("post a gig: need an astrologer in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an astronomerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a stated astronomer count is kept and a refused astronomer is ignored", () => {
  expect(parseGigPosting("post a gig: need two astronomers in Brooklyn, $50/hr")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 waiters, not an astronomer")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: not two astronomers, need three waiters")).toMatchObject({ category: "event_staff", slots: 3 });
  expect(parseGigPosting("post a gig: no astronomers needed").category).toBeUndefined();
  expect(isGigCommand("need an astronomer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 astronomers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need an astronomer?")).toBe(false);
  expect(isGigCommand("We don't need an astronomer in Brooklyn, $50/hr")).toBe(false);
});

test("a stated astronomer count reaches the confirmed gig", async () => {
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "peon", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "post a gig: need two astronomers in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "tutoring", slots: 2 }]);
});
