import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-lookingfor-coworkers", () => {
  test("plat-lookingfor-coworkers", () => {
    expect(lookingFor("looking for coworkers")).toContain("peon");
    expect(lookingFor("looking for a coworker")).toContain("peon");
    expect(lookingFor("nothing in particular")).toEqual([]);
    expect(lookingFor("looking for co-workers")).toContain("peon");
    expect(lookingFor("looking for a co worker")).toContain("peon");
  });
});
