import { describe, expect, test } from "vitest";
import { normalizeAddress } from "../src/phone.ts";

describe("bloo-normalize-mailto-email", () => {
  test("bloo-normalize-mailto-email", () => {
    expect(normalizeAddress("mailto:Ana@Example.com")).toBe("ana@example.com");
    expect(normalizeAddress("ana@example.com")).toBe("ana@example.com");
  });
});
