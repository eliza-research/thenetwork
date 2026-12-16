import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-lookingfor-freelancing", () => {
  test("plat-lookingfor-freelancing", () => {
    expect(lookingFor("looking for freelancing")).toContain("peon");
    expect(lookingFor("nothing in particular")).toEqual([]);
  });
});
