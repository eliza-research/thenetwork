import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-lookingfor-pen-pals", () => {
  test("plat-lookingfor-pen-pals", () => {
    expect(lookingFor("looking for pen pals")).toContain("friends");
    expect(lookingFor("nothing in particular")).toEqual([]);
    expect(lookingFor("looking for a pen pal")).toContain("friends");
  });
});
