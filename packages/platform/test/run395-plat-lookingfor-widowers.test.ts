import { describe, expect, test } from "vitest";
import { lookingFor } from "../src/apps.ts";

describe("plat-lookingfor-widowers", () => {
  test("plat-lookingfor-widowers", () => {
    expect(lookingFor("looking for widowers")).toContain("slop");
    expect(lookingFor("looking for a widower")).toContain("slop");
    expect(lookingFor("nothing in particular")).toEqual([]);
    expect(lookingFor("weekend football teammates")).not.toContain("slop");
    expect(lookingFor("my Valorant squad teammates")).not.toContain("slop");
    expect(lookingFor("looking for widows")).toContain("slop");
    expect(lookingFor("looking for a widow")).toContain("slop");
    expect(lookingFor("looking for widowed people")).toContain("slop");
  });
});
