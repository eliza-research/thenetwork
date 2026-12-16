import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-lookingfor-vendors", () => {
  test("plat-lookingfor-vendors", () => {
    expect(lookingFor("looking for vendors")).toContain("peon");
    expect(lookingFor("looking for a vendor")).toContain("peon");
    expect(lookingFor("nothing in particular")).toEqual([]);
  });
});
