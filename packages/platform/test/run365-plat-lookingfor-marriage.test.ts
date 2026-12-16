import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-lookingfor-marriage", () => {
  test("plat-lookingfor-marriage", () => {
    expect(lookingFor("looking for marriage")).toContain("slop");
    expect(lookingFor("nothing in particular")).toEqual([]);
  });
});
