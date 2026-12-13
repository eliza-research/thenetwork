import { describe, expect, test } from "vitest";
import { INTERNAL_RANKING_LEAK_PATTERNS, LeakGuard, SENSITIVE_TERMS, isSensitiveTerm } from "../src/guard.ts";

describe("guard tables are immutable", () => {
  test("sensitive terms cannot be deleted and ranking patterns cannot be emptied", () => {
    expect(() => (SENSITIVE_TERMS as Set<string>).delete("hiv")).toThrow();
    expect(() => (SENSITIVE_TERMS as Set<string>).clear()).toThrow();
    expect(isSensitiveTerm("hiv")).toBe(true);
    expect(Object.isFrozen(INTERNAL_RANKING_LEAK_PATTERNS)).toBe(true);
    const count = INTERNAL_RANKING_LEAK_PATTERNS.length;
    try { (INTERNAL_RANKING_LEAK_PATTERNS as RegExp[]).length = 0; } catch { /* frozen */ }
    expect(INTERNAL_RANKING_LEAK_PATTERNS).toHaveLength(count);
    expect(new LeakGuard().check("your clef score is high")).toContain("internal:ranking");
  });
});
