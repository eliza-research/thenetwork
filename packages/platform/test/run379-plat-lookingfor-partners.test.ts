import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-lookingfor-partners", () => {
  test("plat-lookingfor-partners", () => {
    expect(lookingFor("looking for partners")).toContain("slop");
    expect(lookingFor("looking for a partner")).toContain("slop");
    expect(lookingFor("nothing in particular")).toEqual([]);
  });
});
