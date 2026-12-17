import { describe, expect, test } from "vitest";
import { lookingFor } from "../src/apps.ts";

describe("plat-lookingfor-matchmaker", () => {
  test("plat-lookingfor-matchmaker", () => {
    expect(lookingFor("looking for a matchmaker")).toContain("slop");
    expect(lookingFor("looking for matchmakers")).toContain("slop");
    expect(lookingFor("nothing in particular")).toEqual([]);
    expect(lookingFor("weekend football teammates")).not.toContain("slop");
    expect(lookingFor("my Valorant squad teammates")).not.toContain("slop");
  });
});
