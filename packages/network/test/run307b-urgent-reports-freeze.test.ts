import { describe, expect, test } from "vitest";
import { URGENT_REPORTS } from "../src/reports.ts";

describe("urgent reports", () => {
  test("cannot be mutated through the export", () => {
    expect(URGENT_REPORTS.has("unsafe")).toBe(true);
    expect(() => (URGENT_REPORTS as Set<string>).add("x")).toThrow(TypeError);
    expect(() => (URGENT_REPORTS as Set<string>).delete("unsafe")).toThrow(TypeError);
    expect(() => (URGENT_REPORTS as Set<string>).clear()).toThrow(TypeError);
  });
});
