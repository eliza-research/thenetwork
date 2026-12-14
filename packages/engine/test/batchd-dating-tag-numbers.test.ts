import { describe, expect, test } from "vitest";
import { baseMember, emptyInput, facet } from "../src/testkit.ts";
import { datingProfiles } from "../src/packs/dating/profile.ts";

function profile(tags: string[]) {
  const input = emptyInput();
  input.members.push(baseMember("m1", { prefs: { romanceOptIn: true, categoriesOptIn: ["romance"] } }));
  input.facets.push(facet("m1", 0, "fact", "x", tags));
  return datingProfiles(input).get("m1");
}
const wants = (v: string) => ["adventurous", "intellectual", "artsy", "ambitious", "homebody"].map(d => `dating:wants:${d}=${v}`);

describe("dating numeric tags", () => {
  test("blank/reversed age bounds and blank traits stay unset", () => {
    expect(profile(["romance:age:25-"])?.ageRange).toBeUndefined();
    expect(profile(["romance:age:40-25"])?.ageRange).toBeUndefined();
    expect(profile(wants(""))?.wants).toBeUndefined();
    expect(profile(["dating:religion_importance:"])?.values.religionImportance).toBeUndefined();
  });
  test("blank/infinite max_miles and scope radius stay unset", () => {
    expect(profile(["dating:max_miles:"])?.maxMiles).toBeUndefined();
    expect(profile(["dating:max_miles:Infinity"])?.maxMiles).toBeUndefined();
    expect(profile(["dating:max_miles:-5"])?.maxMiles).toBeUndefined();
    expect(profile(["slop:scope:radius:"])?.scope).toBeUndefined();
    expect(profile(["slop:scope:radius:Infinity"])?.scope).toBeUndefined();
    expect(profile(["dating:scope:radius:25"])?.scope).toEqual({ mode: "radius", miles: 25 });
    expect(profile(["dating:max_miles:50"])?.maxMiles).toBe(50);
  });
  test("valid values still parse", () => {
    const p = profile(["romance:age:25-35", ...wants("0.5"), "dating:religion_importance:2"]);
    expect(p?.ageRange).toEqual([25, 35]);
    expect(p?.wants).toEqual([0.5, 0.5, 0.5, 0.5, 0.5]);
    expect(p?.values.religionImportance).toBe(2);
  });
});
