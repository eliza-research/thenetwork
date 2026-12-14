import { describe, expect, it } from "vitest";
import { normalizeAddress } from "./phone.ts";

describe("normalizeAddress email", () => {
  it("a trailing dot on the domain is the same recipient", () => {
    expect(normalizeAddress("User@Example.COM.")).toBe(normalizeAddress("user@example.com"));
  });
});
