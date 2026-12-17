import { describe, expect, test } from "vitest";
import { lookingFor } from "../src/apps.ts";

describe("plat-lookingfor-lovebird", () => {
  test("plat-lookingfor-lovebird", () => {
    expect(lookingFor("looking for a lovebird")).toContain("slop");
    expect(lookingFor("looking for lovebirds")).toContain("slop");
    expect(lookingFor("nothing in particular")).toEqual([]);
    expect(lookingFor("weekend football teammates")).not.toContain("slop");
    expect(lookingFor("my Valorant squad teammates")).not.toContain("slop");
  });
});
