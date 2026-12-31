import { describe, expect, test } from "vitest";
import { outputLeaks, passesOutputGate } from "../src/model-output-guard.ts";

describe("first-party app links in the output gate", () => {
  test("a www first-party link passes like the bare host", () => {
    expect(passesOutputGate("Join at https://ntwrk.party/join today")).toBe(true);
    expect(passesOutputGate("Join at https://www.ntwrk.party/join today")).toBe(true);
    expect(passesOutputGate("Join at www.slop.date today")).toBe(true);
  });

  test("a lookalike host and a phone number are still refused", () => {
    expect(outputLeaks("Join at https://www.ntwrk.party.evil.com/join today").length).toBeGreaterThan(0);
    expect(outputLeaks("Call 212-555-0102 today")).toContain("phone_pattern");
  });
});
