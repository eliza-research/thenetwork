import { describe, expect, test } from "vitest";
import { fromDbAudienceCeiling, toDbAudienceCeiling } from "../src/external-recs/types.ts";

describe("audience-ceiling-unknown-fail-closed", () => {
  test("audience-ceiling-unknown-fail-closed", () => {
    expect(fromDbAudienceCeiling("adult_25" as never)).toBe("AudienceAdult21");
    expect(toDbAudienceCeiling("AudienceAdult25" as never)).toBe("adult_21");
    expect(fromDbAudienceCeiling("adult_18")).toBe("AudienceAdult18");
    expect(toDbAudienceCeiling("AudienceAllAges")).toBe("all_ages");
  });
});
