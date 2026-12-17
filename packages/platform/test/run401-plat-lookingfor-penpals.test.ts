import { describe, expect, test } from "vitest";
import { lookingFor } from "../src/apps.ts";

describe("plat-lookingfor-penpals", () => {
  test("plat-lookingfor-penpals", () => {
    expect(lookingFor("looking for penpals")).toContain("friends");
    expect(lookingFor("looking for a penpal")).toContain("friends");
    expect(lookingFor("nothing in particular")).toEqual([]);
    expect(lookingFor("weekend football teammates")).not.toContain("friends");
    expect(lookingFor("my Valorant squad teammates")).not.toContain("friends");
  });
});
