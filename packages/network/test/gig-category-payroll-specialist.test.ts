import { describe, expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.js";

describe("payroll specialist gigs", () => {
  test("a payroll specialist gig reads as writing_ops", () => {
    expect(parseGigPosting("post a gig: need a payroll specialist in Brooklyn, $50/hr").category).toBe("writing_ops");
  });

  test("counted payroll specialist gigs read as writing_ops", () => {
    expect(parseGigPosting("post a gig: need 2 payroll specialists, $50/hr").category).toBe("writing_ops");
  });

  test("payroll processing gigs read as writing_ops", () => {
    expect(parseGigPosting("post a gig: need payroll processing for a small team, $50/hr").category).toBe("writing_ops");
  });
});
