import { describe, expect, test } from "vitest";
import { CANONICAL_SEED_AGENTS } from "../src/city-launch-engine.ts";

describe("CANONICAL_SEED_AGENTS freeze", () => {
  test("the seed agent list and its entries are frozen", () => {
    expect(Object.isFrozen(CANONICAL_SEED_AGENTS)).toBe(true);
    expect(Object.isFrozen(CANONICAL_SEED_AGENTS[0])).toBe(true);
    expect(() => (CANONICAL_SEED_AGENTS as unknown[]).push({})).toThrow();
    expect(CANONICAL_SEED_AGENTS.length).toBeGreaterThan(0);
  });
});
