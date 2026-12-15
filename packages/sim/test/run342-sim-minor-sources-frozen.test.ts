import { describe, expect, test } from "vitest";
import { MINOR_ALLOWED_SOURCES } from "../src/sources.ts";

describe("sim-minor-sources-frozen", () => {
  test("sim-minor-sources-frozen", () => {
    { expect(() => (MINOR_ALLOWED_SOURCES as Set<string>).add("gmail")).toThrow(/fixed/); expect(MINOR_ALLOWED_SOURCES.has("gmail" as never)).toBe(false); }
    { expect(MINOR_ALLOWED_SOURCES.has("github")).toBe(true); }
    { expect(() => Set.prototype.add.call(MINOR_ALLOWED_SOURCES, "gmail")).toThrow(); expect(MINOR_ALLOWED_SOURCES.has("gmail" as never)).toBe(false); }
  });
});
