import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-lookingfor-customers", () => {
  test("plat-lookingfor-customers", () => {
    expect(lookingFor("looking for customers")).toContain("peon");
    expect(lookingFor("looking for a customer")).toContain("peon");
    expect(lookingFor("nothing in particular")).toEqual([]);
  });
});
