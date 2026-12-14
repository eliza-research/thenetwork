import { describe, expect, test } from "vitest";
import { isVerifiedWorkEmail } from "../src/adapters/apollo.ts";

describe("isVerifiedWorkEmail", () => {
  test("a trailing dot does not turn a consumer domain into a work domain", () => {
    expect(isVerifiedWorkEmail("jane@gmail.com.", "verified")).toBe(false);
    expect(isVerifiedWorkEmail("jane@company.example.", "verified")).toBe(true);
  });

  test("an address with two at signs is not a work email", () => {
    expect(isVerifiedWorkEmail("jane@relay@company.example", "verified")).toBe(false);
    expect(isVerifiedWorkEmail("jane@company.example", "verified")).toBe(true);
  });
});
