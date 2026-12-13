import { describe, expect, it } from "vitest";
import { normalizeAddress } from "../src/phone.ts";

describe("normalizeAddress blank shapes", () => {
  it("keys blank chat ids and malformed emails as blank, keeps real ones", () => {
    for (const raw of ["chat:", "chat:  ", "@", "a@@b", "a@", "@b", ""]) {
      expect(normalizeAddress(raw)).toBe("");
    }
    expect(normalizeAddress("chat:AbC")).toBe("chat:AbC");
    expect(normalizeAddress("Maya@Example.com")).toBe("maya@example.com");
    expect(normalizeAddress("212-555-0101")).toBe("+12125550101");
  });
});
