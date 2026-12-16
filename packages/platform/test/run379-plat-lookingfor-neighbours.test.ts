import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-lookingfor-neighbours", () => {
  test("plat-lookingfor-neighbours", () => {
    expect(lookingFor("looking for neighbours")).toContain("friends");
    expect(lookingFor("looking for a neighbour")).toContain("friends");
    expect(lookingFor("nothing in particular")).toEqual([]);
  });
});
