import { describe, expect, test } from "vitest";
import { allNeighborhoods } from "../src/geo.ts";

describe("net-all-neighborhoods-same-name", () => {
  test("net-all-neighborhoods-same-name", () => {
    const chinatowns = allNeighborhoods().filter(n => n.name === "Chinatown");
    expect(chinatowns.length).toBeGreaterThanOrEqual(2);
    expect(new Set(chinatowns.map(n => `${n.lat},${n.lng}`)).size).toBe(chinatowns.length);
  });
});
