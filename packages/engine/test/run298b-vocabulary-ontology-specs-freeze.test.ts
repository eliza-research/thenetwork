import { describe, expect, test } from "vitest";
import { CONNECTION_ONTOLOGY_SPECS, CONNECTION_ONTOLOGY_TYPES, SPEND_COMFORT_TIERS } from "../src/packs/network/vocabulary.ts";

describe("vocabulary ontology spec freeze", () => {
  test("tiers, types and specs are frozen", () => {
    expect(Object.isFrozen(SPEND_COMFORT_TIERS)).toBe(true);
    expect(Object.isFrozen(CONNECTION_ONTOLOGY_TYPES)).toBe(true);
    expect(Object.isFrozen(CONNECTION_ONTOLOGY_SPECS)).toBe(true);
    expect(Object.values(CONNECTION_ONTOLOGY_SPECS).every((s) => Object.isFrozen(s) && Object.isFrozen(s.sizeRange) && Object.isFrozen(s.targetRungDelta))).toBe(true);
    expect(CONNECTION_ONTOLOGY_SPECS.dating.adultOnly).toBe(true);
    expect(CONNECTION_ONTOLOGY_SPECS.dating.sizeRange).toEqual([2, 2]);
  });
});
