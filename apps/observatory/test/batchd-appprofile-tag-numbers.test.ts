import { describe, expect, test } from "vitest";
import type { Facet } from "@thenetwork/core";
import { businessProfile, datingPrefs } from "../src/appProfile.ts";
import type { MemberDetail } from "../src/types.ts";

const facets = (tags: string[]) => [{ id: "f1", memberId: "m1", kind: "fact", value: "x", tags, scope: "matchable", provenance: "said", confidence: 0.9 }] as unknown as Facet[];

describe("panel numeric tags", () => {
  test("blank age bound and blank max miles are absent, not zero", () => {
    const prefs = datingPrefs(facets(["romance:age:25-", "slop:max_miles:"]));
    expect(prefs.ageRange).toBeUndefined();
    expect(prefs.maxMiles).toBeUndefined();
  });
  test("blank seniority and infinite openings are absent", () => {
    const detail = { member: { id: "m1" }, facets: facets(["peon:entity:job", "peon:seniority:", "peon:openings:Infinity"]), intents: [], opportunities: [] } as unknown as MemberDetail;
    const role = businessProfile(detail).roles[0];
    expect(role?.seniority).toBeUndefined();
    expect(role?.openings).toBeUndefined();
  });
  test("blank or non-finite pay is absent, a valid range shows", () => {
    const role = (pay: string) => businessProfile({ member: { id: "m1" }, facets: facets(["peon:entity:job", `peon:pay:${pay}`]), intents: [], opportunities: [] } as unknown as MemberDetail).roles[0];
    expect(role(" ")?.pay).toBeUndefined();
    expect(role("Infinity-200")?.pay).toBeUndefined();
    expect(role("150-")?.pay).toBeUndefined();
    expect(role("150-200")?.pay).toBe("$150-200k");
  });
  test("valid values still show", () => {
    expect(datingPrefs(facets(["romance:age:25-35", "slop:max_miles:10"])).ageRange).toEqual([25, 35]);
    const detail = { member: { id: "m1" }, facets: facets(["peon:entity:job", "peon:seniority:3", "peon:openings:2"]), intents: [], opportunities: [] } as unknown as MemberDetail;
    expect(businessProfile(detail).roles[0]?.openings).toBe(2);
  });
});
