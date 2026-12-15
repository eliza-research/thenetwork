import { describe, expect, test } from "vitest";
import { normalizeAddress } from "../src/phone.ts";

describe("bloo-normalize-email-spaces", () => {
  test("bloo-normalize-email-spaces", () => {
    expect(normalizeAddress("Alice @ Example.COM")).toBe("alice@example.com");
    expect(normalizeAddress("alice@example.com")).toBe("alice@example.com");
    expect(normalizeAddress('"john @ doe"@Example.COM')).toBe('"john @ doe"@example.com');
  });
});
