import { describe, expect, test } from "vitest";
import { EXCHANGE_PINNED } from "./exchange.ts";

describe("pinned exchange sim plan", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(EXCHANGE_PINNED)).toBe(true);
    expect(Object.isFrozen(EXCHANGE_PINNED.seeds)).toBe(true);
  });
});
