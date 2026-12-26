import { describe, expect, it } from "vitest";
import { copy } from "../src/copy.ts";

describe("welcome copy whitespace slots", () => {
  it("a whitespace-only inviter or learned hint is omitted, not printed empty", () => {
    expect(copy.welcome("Maya", "   ")).not.toContain("invited you");
    expect(copy.welcome("Maya", "  Sam ")).toContain("; Sam invited you");
    expect(copy.welcomeWithLearned("Maya", undefined, true, "   ")).toContain("Noted what you're looking for");
    expect(copy.welcomeWithLearned("Maya", undefined, true, " jazz ")).toContain("Noted (jazz)");
  });
  it("a blank first name greets 'there' instead of an empty slot", () => {
    expect(copy.welcome("  ")).toContain("Hi there,");
    expect(copy.welcomeAskAge(" ")).toContain("Hi there,");
    expect(copy.welcome("Maya", "Sam")).toContain("Hi Maya,");
    expect(copy.welcome("Maya", "Sam")).toContain("; Sam invited you");
  });
});
