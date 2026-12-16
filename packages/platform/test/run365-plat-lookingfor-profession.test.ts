import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-lookingfor-profession", () => {
  test("plat-lookingfor-profession", () => {
    expect(lookingFor("looking for a profession")).toContain("peon");
    expect(lookingFor("nothing in particular")).toEqual([]);
  });
});
