import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-lookingfor-boyfriends", () => {
  test("plat-lookingfor-boyfriends", () => {
    expect(lookingFor("looking for boyfriends")).toContain("slop");
    expect(lookingFor("looking for a boyfriend")).toContain("slop");
    expect(lookingFor("nothing in particular")).toEqual([]);
  });
});
