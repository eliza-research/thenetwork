import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a bank teller gig reads as writing_ops like a bookkeeper gig", () => {
  expect(parseGigPosting("post a gig: need a bank teller in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a bank-teller in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 bank tellers in Brooklyn, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need two bank tellers in Brooklyn, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need bank teller work in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need bank-teller working in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need bank teller services in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a bookkeeper in Brooklyn, $50/hr").category).toBe("writing_ops");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a bank teller")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three bank tellers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no bank tellers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no bank teller work needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not bank teller work")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a bank tellerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a story teller in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a bank in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a teller in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a bank teller in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a bank-teller in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two bank tellers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a bank teller?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
