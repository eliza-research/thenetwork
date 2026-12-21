import { describe, expect, test } from "vitest";
import { businessProfile } from "../src/appProfile.ts";
import type { MemberDetail } from "../src/types.ts";

const detail = (tags: string[]) =>
  ({
    member: { id: "j1" },
    facets: [{ id: "f1", kind: "fact", value: "job", scope: "matchable", tags }],
    intents: [],
    opportunities: [],
  }) as unknown as MemberDetail;

describe("businessProfile seniority scale", () => {
  test("a seniority past the 1..5 scale is not stated", () => {
    for (const bad of ["6", "99", "2.5", "0", "-1"]) {
      const p = businessProfile(detail(["career:entity:job", "career:family:nursing", `career:seniority:${bad}`, "career:openings:2"]));
      expect(p.roles, bad).toEqual([{ family: "nursing", openings: 2, verified: false }]);
    }
  });
  test("a seniority on the scale still reads", () => {
    const p = businessProfile(detail(["career:entity:job", "career:family:nursing", "career:seniority:5", "career:openings:2"]));
    expect(p.roles).toEqual([{ family: "nursing", seniority: 5, openings: 2, verified: false }]);
  });
});
