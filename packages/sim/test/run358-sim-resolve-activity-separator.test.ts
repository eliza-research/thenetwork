import { describe, expect, test } from "vitest";
import { resolveActivity } from "../src/plans.ts";

describe("sim-resolve-activity-separator", () => {
  test("sim-resolve-activity-separator", () => {
    { expect(resolveActivity("book_club")).toBeDefined(); expect(resolveActivity("book-club")).toEqual(resolveActivity("book club")); expect(resolveActivity("  Book   Club ")).toEqual(resolveActivity("book club")); }
    { expect(resolveActivity("underwater basket weaving xyz")).toBeUndefined(); }
  });
});
