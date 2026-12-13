import { describe, expect, test } from "vitest";
import { networkOntology } from "../src/packs/network/ontology.ts";

describe("networkOntology freeze", () => {
  test("the ontology, lanes and funnel probe are frozen", () => {
    expect(Object.isFrozen(networkOntology)).toBe(true);
    expect(Object.isFrozen(networkOntology.lanes)).toBe(true);
    expect(networkOntology.lanes.every((lane) => Object.isFrozen(lane))).toBe(true);
    expect(Object.isFrozen(networkOntology.funnelProbe)).toBe(true);
    expect(networkOntology.lanes.find((lane) => lane.id === "romance")?.minors).toBe("never");
    expect(networkOntology.funnelProbe).toEqual({ lane: "social", role: "peer" });
  });
});
