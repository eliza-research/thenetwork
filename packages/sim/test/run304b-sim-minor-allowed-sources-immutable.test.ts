import { describe, expect, test } from "vitest";
import { MINOR_ALLOWED_SOURCES } from "../src/sources.ts";

describe("sim minor allowed sources are immutable", () => {
  test("cannot be mutated through the export", () => {
    expect(() => (MINOR_ALLOWED_SOURCES as Set<string>).add("gmail")).toThrow();
    expect(() => (MINOR_ALLOWED_SOURCES as Set<string>).delete("github")).toThrow();
    expect(MINOR_ALLOWED_SOURCES.has("github")).toBe(true);
    expect(MINOR_ALLOWED_SOURCES.has("gmail" as never)).toBe(false);
  });
});
