import { describe, expect, test } from "vitest";
import { EXCHANGE_TTL_MS } from "../src/exchange.ts";

describe("exchange TTLs", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(EXCHANGE_TTL_MS)).toBe(true);
  });
});
