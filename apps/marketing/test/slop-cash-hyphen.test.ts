import { describe, expect, test } from "vitest";
import { hasForbiddenSlopCash } from "../src/constants.ts";

describe("hasForbiddenSlopCash separators", () => {
  test("hyphen and slash spellings flag", () => {
    expect(hasForbiddenSlopCash("see slop-cash for details")).toBe(true);
    expect(hasForbiddenSlopCash("see slop/cash for details")).toBe(true);
    expect(hasForbiddenSlopCash("see slop cash for details")).toBe(true);
    expect(hasForbiddenSlopCash("a sloppy cashier")).toBe(false);
  });
});
