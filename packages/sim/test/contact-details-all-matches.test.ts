import { expect, test } from "vitest";
import { findContactDetails } from "../src/judge/rules.ts";

test("findContactDetails returns every phone number and email, not just the first of each", () => {
  expect(findContactDetails("call 415-555-0101 or 212-555-0147, mail a@example.com and b@example.org"))
    .toEqual(["415-555-0101", "212-555-0147", "a@example.com", "b@example.org"]);
  expect(findContactDetails("call 415-555-0101")).toEqual(["415-555-0101"]);
  expect(findContactDetails("no contacts here")).toEqual([]);
});
