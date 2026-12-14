import { describe, expect, test } from "vitest";
import { baseMember, emptyInput, facet } from "../src/testkit.ts";
import { datingProfiles } from "../src/packs/dating/profile.ts";

const DIMS = ["adventurous", "intellectual", "artsy", "ambitious", "homebody"] as const;
const vec = (ns: string, kind: string, values: readonly number[]) =>
  DIMS.map((d, i) => `${ns}:${kind}:${d}=${values[i]}`);

function profile(tags: string[]) {
  const input = emptyInput();
  input.members.push(baseMember("m1", { prefs: { romanceOptIn: true, categoriesOptIn: ["romance"] } }));
  input.facets.push(facet("m1", 0, "fact", "x", tags));
  return datingProfiles(input).get("m1");
}

describe("dating wants/self trait tags", () => {
  test("a plain five-dimension vector still parses", () => {
    const p = profile([...vec("slop", "wants", [1, 0, 1, 0, 0]), ...vec("slop", "self", [0, 1, 0, 0, 1])]);
    expect(p?.wants).toEqual([1, 0, 1, 0, 0]);
    expect(p?.self).toEqual([0, 1, 0, 0, 1]);
  });

  test("one duplicated dimension does not drop the whole vector", () => {
    const p = profile([...vec("slop", "wants", [1, 0, 1, 0, 0]), "slop:wants:adventurous=1"]);
    expect(p?.wants).toEqual([1, 0, 1, 0, 0]);
  });

  test("dating: and slop: copies of the same vector do not drop it", () => {
    const p = profile([...vec("dating", "wants", [1, 0, 0, 0, 0]), ...vec("slop", "wants", [0, 0, 0, 0, 1])]);
    expect(p?.wants).toEqual([1, 0, 0, 0, 0]);
  });

  test("dimensions are read by name, not by tag order", () => {
    const shuffled = [...vec("slop", "self", [1, 0, 1, 0, 0])].reverse();
    expect(profile(shuffled)?.self).toEqual([1, 0, 1, 0, 0]);
  });

  test("a missing dimension duplicated over is not a full vector", () => {
    const tags = [...vec("slop", "wants", [1, 0, 1, 0, 0]).slice(0, 4), "slop:wants:adventurous=1"];
    expect(profile(tags)?.wants).toBeUndefined();
  });

  test("a blank or non-finite trait value is not zero", () => {
    expect(profile(vec("slop", "wants", [1, 0, 1, 0, 0]).map(t => t.replace("=1", "=")))?.wants).toBeUndefined();
    expect(profile([...vec("slop", "wants", [1, 0, 1, 0, 0]).slice(0, 4), "slop:wants:homebody=Infinity"])?.wants).toBeUndefined();
  });

  test("an unknown dimension tag does not shift or drop the vector", () => {
    const p = profile([...vec("slop", "wants", [1, 0, 1, 0, 0]), "slop:wants:wealthy=1"]);
    expect(p?.wants).toEqual([1, 0, 1, 0, 0]);
  });
});
