import { describe, expect, test } from "vitest";
import { networkConstraints } from "../src/packs/network/ontology.ts";

describe("eng-constraints-romance-age-cap", () => {
  test("eng-constraints-romance-age-cap", () => {
    const facets = (tags: string[]) => [{ tags }] as never;
    expect(networkConstraints(facets(["romance:age:18-999"])).romance).toMatchObject({ ageMin: Infinity, ageMax: -Infinity });
    expect(networkConstraints(facets(["romance:age:25-40"])).romance).toMatchObject({ ageMin: 25, ageMax: 40 });
  });
});
