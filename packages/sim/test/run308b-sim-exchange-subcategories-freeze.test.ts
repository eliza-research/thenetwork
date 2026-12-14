import { describe, expect, test } from "vitest";
import { ALL_ACTIVE_EXCHANGE_SUBCATEGORIES } from "../src/realism/multiWeekLifecycles.ts";

describe("active exchange subcategories", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(ALL_ACTIVE_EXCHANGE_SUBCATEGORIES)).toBe(true);
  });
});
