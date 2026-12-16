import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-lookingfor-companionship", () => {
  test("plat-lookingfor-companionship", () => {
    expect(lookingFor("looking for companionship")).toContain("friends");
    expect(lookingFor("nothing in particular")).toEqual([]);
  });
});
