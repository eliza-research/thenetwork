import { describe, expect, test } from "vitest";
import { sanitizeProspectFacets } from "../src/externalMatchmaker.ts";

describe("core-facet-forbidden-synonyms", () => {
  test("core-facet-forbidden-synonyms", () => {
    { expect(sanitizeProspectFacets({ interest: "salary 200k and phone 555" })).toEqual({}); expect(sanitizeProspectFacets({ interest: "diagnosed last year" })).toEqual({}); expect(sanitizeProspectFacets({ interest: "hiking on weekends" })).toEqual({ interest: "hiking on weekends" }); }
    { expect(sanitizeProspectFacets({ vegetarian: true })).toEqual({ vegetarian: true }); }
  });
});
