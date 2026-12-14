import { describe, expect, test } from "vitest";
import { normalizeAddress } from "../src/phone.ts";

describe("blooio-email-trailing-dot-domain", () => {
  test("blooio-email-trailing-dot-domain", () => {
    expect(normalizeAddress("Person@Example.com.")).toBe(normalizeAddress("person@example.com"));
    expect(normalizeAddress("person@example.com")).toBe("person@example.com");
  });
});
