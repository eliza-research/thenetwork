import { describe, expect, test } from "vitest";
import { SAFE_LOCAL_EXCHANGE_CATEGORIES } from "../src/external-recs/local-exchange.ts";

describe("safe local-exchange categories", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(SAFE_LOCAL_EXCHANGE_CATEGORIES)).toBe(true);
  });
});
