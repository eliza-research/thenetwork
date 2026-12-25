import { describe, expect, it } from "vitest";
import { findLeaks } from "../src/guard.ts";
import { maskPii } from "../src/pii.ts";

describe("ISO date lists are not phone numbers", () => {
  it("preserves a single-space list of ISO dates whole", () => {
    expect(maskPii("free 2026-12-01 2026-12-02")).toBe("free 2026-12-01 2026-12-02");
    expect(maskPii("Dates 2026-12-08 2026-12-09")).toBe("Dates 2026-12-08 2026-12-09");
    expect(maskPii("free 2026-12-01 2026-12-02.")).toBe("free 2026-12-01 2026-12-02.");
  });

  it("leaves no dangling digit when the list outgrows the phone pattern", () => {
    // The greedy phone pattern takes at most 15 digits, so two dates used to
    // mask as "[phone]2" and four as "[phone][phone]-04".
    expect(maskPii("dates 2026-12-01 2026-12-02 2026-12-03")).toBe("dates 2026-12-01 2026-12-02 2026-12-03");
    expect(maskPii("dates 2026-12-01 2026-12-02 2026-12-03 2026-12-04")).toBe("dates 2026-12-01 2026-12-02 2026-12-03 2026-12-04");
    expect(maskPii("dates 2026-12-01 2026-12-02 2026-12-03 2026-12-04 2026-12-05")).toBe("dates 2026-12-01 2026-12-02 2026-12-03 2026-12-04 2026-12-05");
  });

  it("preserves date lists separated by tabs, newlines and repeated spaces", () => {
    expect(maskPii("free 2026-12-01\t2026-12-02")).toBe("free 2026-12-01\t2026-12-02");
    expect(maskPii("free 2026-12-01\n2026-12-02")).toBe("free 2026-12-01\n2026-12-02");
    expect(maskPii("Dates 2026-12-08    2026-12-09")).toBe("Dates 2026-12-08    2026-12-09");
    expect(maskPii("between 2026-12-01 and 2026-12-02")).toBe("between 2026-12-01 and 2026-12-02");
    expect(maskPii("on 2026-12-01")).toBe("on 2026-12-01");
  });

  it("keeps a list of ISO dates clean in the leak guard", () => {
    expect(findLeaks("free 2026-12-01 2026-12-02")).toEqual([]);
    expect(findLeaks("dates 2026-12-01 2026-12-02 2026-12-03 2026-12-04")).toEqual([]);
  });

  it("still masks and blocks a real phone next to a date list", () => {
    expect(maskPii("free 2026-12-01 2026-12-02, call 4155550132")).toBe("free 2026-12-01 2026-12-02, call [phone]");
    expect(maskPii("call 4155550132, free 2026-12-01 2026-12-02")).toBe("call [phone], free 2026-12-01 2026-12-02");
    expect(findLeaks("free 2026-12-01 2026-12-02, call 4155550132")).toContain("contact:phone");
  });

  it("still masks digit groups that are not date lists", () => {
    expect(maskPii("call 212-555-0102")).toBe("call [phone]");
    expect(maskPii("call 415 555 2671")).toBe("call [phone]");
    expect(maskPii("call 2026-12-01 212-555-0102")).toBe("call [number]");
    expect(maskPii("2026-12-01 4155550132")).toBe("[number]");
    expect(maskPii("2026-12-01 2027")).toBe("[phone]");
    expect(maskPii("card 4111 1111 1111 1111")).toBe("card [number]");
    expect(maskPii("ssn 123-45-6789")).toBe("ssn [REDACTED_SSN]");
    expect(findLeaks("2026-12-01 2027")).toContain("contact:phone");
  });
});
