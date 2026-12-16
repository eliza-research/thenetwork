import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-lookingfor-girlfriends", () => {
  test("plat-lookingfor-girlfriends", () => {
    expect(lookingFor("looking for girlfriends")).toContain("slop");
    expect(lookingFor("looking for a girlfriend")).toContain("slop");
    expect(lookingFor("nothing in particular")).toEqual([]);
  });
});
