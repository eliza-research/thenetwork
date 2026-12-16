import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-lookingfor-internship", () => {
  test("plat-lookingfor-internship", () => {
    expect(lookingFor("looking for an internship")).toContain("peon");
    expect(lookingFor("nothing in particular")).toEqual([]);
  });
});
