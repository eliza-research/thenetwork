import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-lookingfor-sellers", () => {
  test("plat-lookingfor-sellers", () => {
    expect(lookingFor("looking for sellers")).toContain("peon");
    expect(lookingFor("looking for a seller")).toContain("peon");
    expect(lookingFor("nothing in particular")).toEqual([]);
  });
});
