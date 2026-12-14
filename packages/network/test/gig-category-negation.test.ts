import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a negated gig category hint does not set the category", () => {
  expect(parseGigPosting("tutor wanted in Brooklyn, no bartending, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("bartender wanted in Brooklyn, moving experience not required").category).toBe("event_staff");
  expect(parseGigPosting("bartender wanted in Brooklyn, no moving help, $50/hr").category).toBe("event_staff");
});

test("a stated gig category is unchanged", () => {
  expect(parseGigPosting("bartender wanted in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("tutor wanted in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("need a tutor in Brooklyn, no bartending, $50/hr").category).toBe("tutoring");
});

test("intervening-word and coordinated category negations", () => {
  expect(parseGigPosting("tutor wanted in Brooklyn, no prior bartending, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("tutor wanted in Brooklyn, bartending experience not needed, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("tutor wanted in Brooklyn, bartending not necessary, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("tutor wanted in Brooklyn, don't want bartending, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("tutor wanted in Brooklyn, no more bartending, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("tutor wanted in Brooklyn, no bartending or moving, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("tutor wanted in Brooklyn, never need bartending, $50/hr").category).toBe("tutoring");
});
