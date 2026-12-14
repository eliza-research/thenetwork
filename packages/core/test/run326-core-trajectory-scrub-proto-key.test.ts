import { describe, expect, test } from "vitest";
import { scrubTrajectoryValue } from "../src/trajectory/writer.ts";

describe("core-trajectory-scrub-proto-key", () => {
  test("core-trajectory-scrub-proto-key", () => {
    const out = scrubTrajectoryValue(JSON.parse("{\"__proto__\":{\"polluted\":true},\"a\":1}"));
    expect(Object.keys(out.value as object)).toContain("__proto__");
    expect((out.value as Record<string, unknown>).a).toBe(1);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});
