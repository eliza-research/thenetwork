import { describe, expect, test } from "vitest";
import { sanitizeProspectFacets } from "../src/externalMatchmaker.ts";
describe("sanitizeProspectFacets forbidden-pattern boundaries", () => {
  test("values merely containing race/clef/ssn inside a word are kept", () => {
    expect(sanitizeProspectFacets({ interest: "embrace", activity: "bracelet making" }))
      .toEqual({ interest: "embrace", activity: "bracelet making" });
  });
  test("controls: the standalone forbidden terms still drop", () => {
    expect(sanitizeProspectFacets({ interest: "race" })).toEqual({});
    expect(sanitizeProspectFacets({ interest: "ssn" })).toEqual({});
  });
});
