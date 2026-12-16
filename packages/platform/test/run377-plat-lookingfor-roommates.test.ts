import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-lookingfor-roommates", () => {
  test("plat-lookingfor-roommates", () => {
    expect(lookingFor("looking for roommates")).toContain("friends");
    expect(lookingFor("looking for a roommate")).toContain("friends");
    expect(lookingFor("nothing in particular")).toEqual([]);
  });
});
