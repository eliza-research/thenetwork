import { describe, expect, test } from "vitest";
import { businessProfile } from "../src/appProfile.ts";

const detail = (tags: string[]) => ({
  member: { id: "m1" }, facets: [{ tags }], intents: [], opportunities: [],
}) as never;
const role = (tags: string[]) => businessProfile(detail(["peon:entity:job", ...tags])).roles[0]!;

describe("businessProfile count tags", () => {
  test("hex, negative, fractional and exponent counts are omitted", () => {
    expect(role(["peon:seniority:0x5", "peon:openings:-2"])).not.toHaveProperty("seniority");
    expect(role(["peon:seniority:0x5", "peon:openings:-2"])).not.toHaveProperty("openings");
    expect(role(["peon:seniority:2.5", "peon:openings:1e2"])).not.toHaveProperty("seniority");
    expect(role(["peon:seniority:2.5", "peon:openings:1e2"])).not.toHaveProperty("openings");
    expect(role(["peon:seniority:NaN", "peon:openings:Infinity"])).not.toHaveProperty("seniority");
    expect(role(["peon:seniority:NaN", "peon:openings:Infinity"])).not.toHaveProperty("openings");
  });

  test("plain counts are kept", () => {
    expect(role(["peon:seniority:5", "peon:openings:3"])).toMatchObject({ seniority: 5, openings: 3 });
    expect(role(["peon:seniority:0", "peon:openings:0"])).toMatchObject({ seniority: 0, openings: 0 });
  });
});
