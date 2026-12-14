import { describe, expect, test } from "vitest";
import { ancestorsOf, complementsOf, descendantsOf, hardConflictsOf } from "../src/tags/relations.ts";

describe("tag relation lookups", () => {
  test("mutating a returned collection does not rewrite the taxonomy", () => {
    const ancestors = ancestorsOf("interest:bouldering") as { tagId: string }[];
    const before = ancestors.map((a) => a.tagId);
    try {
      ancestors.push({ tagId: "interest:fake" });
    } catch {}
    expect(ancestorsOf("interest:bouldering").map((a) => a.tagId)).toEqual(before);

    const descendants = descendantsOf("interest:climbing") as Set<string>;
    descendants.add("interest:fake");
    expect(descendantsOf("interest:climbing").has("interest:fake")).toBe(false);

    const complements = complementsOf("pet:has_dogs") as unknown[];
    const complementCount = complements.length;
    try {
      complements.length = 0;
    } catch {}
    expect(complementsOf("pet:has_dogs")).toHaveLength(complementCount);

    const lanesEdge = () =>
      complementsOf("pet:has_dogs").find((edge) => edge.dst === "housing_type:pet_friendly");
    const lanes = lanesEdge()?.lanes as string[] | undefined;
    const lanesBefore = lanes ? [...lanes] : undefined;
    try {
      lanes?.push("Date");
    } catch {}
    expect(lanesEdge()?.lanes).toEqual(lanesBefore);
  });

  test("ordinary lookups keep their reading", () => {
    expect(ancestorsOf("interest:bouldering").map((a) => a.tagId)).toContain("interest:climbing");
    expect(descendantsOf("interest:climbing").has("interest:bouldering")).toBe(true);
    expect(complementsOf("pet:has_dogs").length).toBeGreaterThan(0);
    expect(hardConflictsOf("interest:unknown_tag")).toEqual([]);
    expect(ancestorsOf("interest:unknown_tag")).toEqual([]);
  });
});
