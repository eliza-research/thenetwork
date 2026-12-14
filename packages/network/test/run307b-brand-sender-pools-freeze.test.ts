import { describe, expect, test } from "vitest";
import { DEFAULT_BRAND_SENDER_POOLS } from "../src/transport/router.ts";

describe("brand sender pools", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(DEFAULT_BRAND_SENDER_POOLS)).toBe(true);
  });
});
