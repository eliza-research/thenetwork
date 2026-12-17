import { describe, expect, test } from "vitest";
import { lookingFor } from "../src/apps.ts";

describe("plat-lookingfor-cronies", () => {
  test("plat-lookingfor-cronies", () => {
    expect(lookingFor("looking for cronies")).toContain("friends");
    expect(lookingFor("looking for a crony")).toContain("friends");
    expect(lookingFor("nothing in particular")).toEqual([]);
    expect(lookingFor("weekend football teammates")).not.toContain("friends");
    expect(lookingFor("my Valorant squad teammates")).not.toContain("friends");
  });
});
