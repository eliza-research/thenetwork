import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-lookingfor-spouse", () => {
  test("plat-lookingfor-spouse", () => {
    expect(lookingFor("looking for a spouse")).toContain("slop");
    expect(lookingFor("nothing in particular")).toEqual([]);
  });
});
