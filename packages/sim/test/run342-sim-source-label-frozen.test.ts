import { describe, expect, test } from "vitest";
import { SOURCE_LABEL } from "../src/sources.ts";

describe("sim-source-label-frozen", () => {
  test("sim-source-label-frozen", () => {
    { expect(Object.isFrozen(SOURCE_LABEL)).toBe(true); expect(() => { (SOURCE_LABEL as Record<string, string>).gmail = "Mail"; }).toThrow(); }
    { expect(SOURCE_LABEL.gmail).toBe("Gmail"); }
  });
});
