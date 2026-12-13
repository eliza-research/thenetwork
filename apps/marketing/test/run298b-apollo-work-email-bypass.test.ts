import { describe, expect, test } from "vitest";
import { isVerifiedWorkEmail } from "../src/adapters/apollo.ts";

describe("isVerifiedWorkEmail bypass spellings", () => {
  test("multi-@, plus-tagged role and consumer subdomain/trailing-dot addresses are rejected", () => {
    expect(isVerifiedWorkEmail("a@b@gmail.com", "verified")).toBe(false);
    expect(isVerifiedWorkEmail("info+tag@acme.com", "verified")).toBe(false);
    expect(isVerifiedWorkEmail("jane@mail.gmail.com", "verified")).toBe(false);
    expect(isVerifiedWorkEmail("jane@gmail.com.", "verified")).toBe(false);
  });
  test("a plain verified work address still passes", () => {
    expect(isVerifiedWorkEmail("jane@acme.com", "verified")).toBe(true);
    expect(isVerifiedWorkEmail("jane@acme.com", "unverified")).toBe(false);
  });
});
