import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-lookingfor-neighbors", () => {
  test("plat-lookingfor-neighbors", () => {
    expect(lookingFor("looking for neighbors")).toContain("friends");
    expect(lookingFor("looking for a neighbor")).toContain("friends");
    expect(lookingFor("nothing in particular")).toEqual([]);
  });
});
