import { describe, expect, test } from "vitest";
import { countExclusion } from "../src/genkit.ts";

describe("eng-exclusion-proto-reason", () => {
  test("eng-exclusion-proto-reason", () => {
    const ctx = { memberExclusions: {} } as never;
    countExclusion(ctx, "__proto__" as never);
    countExclusion(ctx, "__proto__" as never);
    expect((ctx as { memberExclusions: Record<string, number> }).memberExclusions["__proto__"]).toBe(2);
  });
});
