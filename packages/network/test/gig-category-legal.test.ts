import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a lawyer, attorney, notary, or paralegal gig reads as writing_ops like a bookkeeper gig", () => {
  expect(parseGigPosting("post a gig: need a lawyer, $100/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 lawyers, $100/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need an attorney, $100/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need attorneys, $100/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a notary in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need notaries in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a paralegal, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need legal help, $100/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need legal services, $100/hr").category).toBe("writing_ops");
});

test("legal lookalikes and other categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bookkeeper, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a lawyerx, $100/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need legalese help, $100/hr").category).toBeUndefined();
});
