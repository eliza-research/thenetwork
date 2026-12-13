import { describe, expect, test } from "vitest";
import { NETWORK_WARM_EDGES } from "../src/packs/network/ontology.ts";

describe("network warm edges are immutable", () => {
  test("warm edge types cannot be added or removed through the export", () => {
    expect(() => (NETWORK_WARM_EDGES as Set<string>).delete("vouched_for")).toThrow();
    expect(NETWORK_WARM_EDGES.has("vouched_for")).toBe(true);
    expect(NETWORK_WARM_EDGES.has("invited_by")).toBe(true);
  });
});
