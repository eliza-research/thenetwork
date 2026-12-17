import { describe, expect, test } from "vitest";
import { lookingFor } from "../src/apps.ts";

describe("plat-lookingfor-newcomers", () => {
  test("plat-lookingfor-newcomers", () => {
    expect(lookingFor("looking for newcomers")).toContain("friends");
    expect(lookingFor("looking for a newcomer")).toContain("friends");
    expect(lookingFor("nothing in particular")).toEqual([]);
    expect(lookingFor("weekend football teammates")).not.toContain("friends");
    expect(lookingFor("my Valorant squad teammates")).not.toContain("friends");
  });
});
