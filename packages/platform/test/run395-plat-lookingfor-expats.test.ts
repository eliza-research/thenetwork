import { describe, expect, test } from "vitest";
import { lookingFor } from "../src/apps.ts";

describe("plat-lookingfor-expats", () => {
  test("plat-lookingfor-expats", () => {
    expect(lookingFor("looking for expats")).toContain("friends");
    expect(lookingFor("looking for an expat")).toContain("friends");
    expect(lookingFor("nothing in particular")).toEqual([]);
    expect(lookingFor("weekend football teammates")).not.toContain("friends");
    expect(lookingFor("my Valorant squad teammates")).not.toContain("friends");
  });
});
