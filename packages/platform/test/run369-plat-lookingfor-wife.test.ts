import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-lookingfor-wife", () => {
  test("plat-lookingfor-wife", () => {
    expect(lookingFor("looking for a wife")).toContain("slop");
    expect(lookingFor("nothing in particular")).toEqual([]);
  });
});
