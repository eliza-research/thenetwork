import { describe, expect, test } from "vitest";
import { lookingFor } from "../src/apps.ts";

describe("plat-lookingfor-bachelors", () => {
  test("plat-lookingfor-bachelors", () => {
    expect(lookingFor("looking for bachelors")).toContain("slop");
    expect(lookingFor("looking for a bachelor")).toContain("slop");
    expect(lookingFor("nothing in particular")).toEqual([]);
    expect(lookingFor("weekend football teammates")).not.toContain("slop");
    expect(lookingFor("my Valorant squad teammates")).not.toContain("slop");
  });
});
