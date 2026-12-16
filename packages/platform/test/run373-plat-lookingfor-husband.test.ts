import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-lookingfor-husband", () => {
  test("plat-lookingfor-husband", () => {
    expect(lookingFor("looking for a husband")).toContain("slop");
    expect(lookingFor("nothing in particular")).toEqual([]);
    expect(lookingFor("looking for a wife")).toContain("slop");
  });
});
