import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-lookingfor-employees", () => {
  test("plat-lookingfor-employees", () => {
    expect(lookingFor("looking for employees")).toContain("peon");
    expect(lookingFor("looking for an employee")).toContain("peon");
    expect(lookingFor("nothing in particular")).toEqual([]);
  });
});
