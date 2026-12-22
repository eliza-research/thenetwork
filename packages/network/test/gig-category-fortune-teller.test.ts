import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a fortune teller gig reads as creative like a magician gig", () => {
  expect(parseGigPosting("post a gig: need a fortune teller in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need fortune tellers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a fortune-teller in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need fortune-tellers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a fortuneteller in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need fortunetellers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 fortune tellers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two fortune-tellers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: hiring a fortune teller in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: hiring fortune tellers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: hiring 2 fortune tellers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: looking for fortune tellers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need fortune telling in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need fortune-telling in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need fortunetelling in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a magician in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a fortune teller")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three fortune tellers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no fortune tellers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no fortune telling needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no fortune-telling needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not fortune telling")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: fortune tellers are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: fortune tellers aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: fortune tellers are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: fortune tellers not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: fortune tellers will not be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: fortune-tellers won't be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a fortune teller is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a fortune-teller isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: fortune telling is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: fortune-telling isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: fortune telling is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: fortune telling will not be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a fortune tellerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need fortune tellingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a fortune in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a teller in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a fortune teller in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need fortune tellers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for fortune-tellers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a fortune teller in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring fortune tellers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 fortune tellers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two fortune tellers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two fortune tellers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a fortune teller?")).toBe(false);
});

test("bare no-longer refusal for fortune tellers", () => {
  expect(parseGigPosting("post a gig: fortune tellers no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: fortune telling no longer required").category).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
