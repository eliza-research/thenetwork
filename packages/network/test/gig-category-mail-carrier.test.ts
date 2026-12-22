import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a mail carrier gig reads as labor_moving like a mover gig", () => {
  expect(parseGigPosting("post a gig: need a mail carrier in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need mail carriers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mail-carrier in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 mail carriers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two mail-carriers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need mail carrying in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need mail-carrying in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a mail carrier")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three mail carriers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no mail carriers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no mail carrying needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: mail carriers are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not mail carrying")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not mail-carrying").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a mail carrierx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need mail carryingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need mail in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a carrier in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a mail carrier in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need mail carriers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for mail-carriers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring mail carriers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a mail carrier in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two mail carriers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need mail carriers?")).toBe(false);
});

test("bare-plural and hiring mail-carrier forms supply the title; refused contractions drop the count", () => {
  expect(parseGigPosting("Need MAIL CARRIERS in Brooklyn, $50/hr").title).toBe("mail carriers");
  expect(parseGigPosting("Looking for mail-carriers in Brooklyn, $50/hr").title).toBe("mail-carriers");
  expect(parseGigPosting("Hiring a mail carrier in Brooklyn, $50/hr").title).toBe("mail carrier");
  expect(parseGigPosting("Hiring mail carriers in Brooklyn, $50/hr").title).toBe("mail carriers");
  for (const refusal of ["are not", "aren't", "aren’t"]) {
    expect(parseGigPosting(`post a gig: need a Saturday courier in Brooklyn, $50/hr. Two mail carriers ${refusal} needed.`).slots).toBeUndefined();
  }
});

test("counted hiring mail carrier forms", () => {
  expect(isGigCommand("hiring two mail carriers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 mail carriers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("hiring two mail carriers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("hiring 2 mail carriers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
