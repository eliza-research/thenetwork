import { describe, expect, test } from "vitest";
import { GIG_GENERATORS } from "../src/packs/business/gig.ts";

describe("GIG_GENERATORS freeze", () => {
  test("the generator list and its entries are frozen", () => {
    expect(Object.isFrozen(GIG_GENERATORS)).toBe(true);
    expect(Object.isFrozen(GIG_GENERATORS[0])).toBe(true);
    expect(() => (GIG_GENERATORS as unknown as unknown[]).push({})).toThrow();
    expect(GIG_GENERATORS.map((g) => g.name)).toEqual(["worker_to_gigs", "gig_to_workers"]);
  });
});
