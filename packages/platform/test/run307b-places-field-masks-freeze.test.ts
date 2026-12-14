import { describe, expect, test } from "vitest";
import { GOOGLE_PLACES_NEW_FIELD_MASK, GOOGLE_PLACES_NEW_SEARCH_FIELD_MASK } from "../src/venue-provider.ts";

describe("Places field masks", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(GOOGLE_PLACES_NEW_FIELD_MASK)).toBe(true);
    expect(Object.isFrozen(GOOGLE_PLACES_NEW_SEARCH_FIELD_MASK)).toBe(true);
  });
});
