import { describe, expect, test } from "vitest";
import { capitalConfigProblems, resolveCapital } from "../src/config.ts";

describe("cap-config-missing-keys", () => {
  test("cap-config-missing-keys", () => {
    const c = resolveCapital(); delete (c.credit as Record<string, unknown>).vouch; delete (c.penalty as Record<string, unknown>).fraud; delete (c.levers.vouch as Record<string, unknown>).base; const problems = capitalConfigProblems(c); expect(problems.some(p => p.startsWith("credit.vouch"))).toBe(true); expect(problems.some(p => p.startsWith("penalty.fraud"))).toBe(true); expect(problems.some(p => p.startsWith("levers.vouch.base"))).toBe(true);
    expect(capitalConfigProblems(resolveCapital())).toEqual([]);
  });
});
