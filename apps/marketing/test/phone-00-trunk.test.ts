import { describe, expect, test } from "vitest";
import { keyedContactHash, normalizeE164Phone } from "../src/policy.ts";

describe("normalizeE164Phone international spellings", () => {
  test("reads the 00 exit code as the international prefix", () => {
    expect(normalizeE164Phone("0044 20 7946 0958")).toBe("+442079460958");
    expect(normalizeE164Phone("00 33 1 42 68 53 00")).toBe("+33142685300");
    expect(normalizeE164Phone("001 212 555 0101")).toBe("+12125550101");
  });

  test("drops a parenthesised trunk (0) after +33/+44", () => {
    expect(normalizeE164Phone("+44 (0)20 7946 0958")).toBe("+442079460958");
    expect(normalizeE164Phone("+33 (0)1 42 68 53 00")).toBe("+33142685300");
    expect(normalizeE164Phone("0044 (0)20 7946 0958")).toBe("+442079460958");
  });

  test("the same contact hashes the same in every spelling", () => {
    const env = { PLATFORM_HASH_KEY: "test-hash-key" };
    const plain = keyedContactHash("phone", "+44 20 7946 0958", env);
    expect(plain).not.toBeNull();
    expect(keyedContactHash("phone", "0044 20 7946 0958", env)).toBe(plain);
    expect(keyedContactHash("phone", "+44 (0)20 7946 0958", env)).toBe(plain);
  });

  test("keeps rejecting non-numbers and domestic spellings it cannot place", () => {
    expect(normalizeE164Phone("00044 20 7946 0958")).toBeNull();
    expect(normalizeE164Phone("+44 20 7946 0958 ext 9")).toBeNull();
    expect(normalizeE164Phone("020 7946 0958")).toBeNull();
    expect(normalizeE164Phone("+1 212 555 0101")).toBe("+12125550101");
    expect(normalizeE164Phone("212-555-0101")).toBe("+12125550101");
  });
});
