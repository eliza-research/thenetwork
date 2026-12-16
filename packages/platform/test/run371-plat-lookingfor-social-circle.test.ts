import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-lookingfor-social-circle", () => {
  test("plat-lookingfor-social-circle", () => {
    expect(lookingFor("looking for a social circle")).toContain("friends");
    expect(lookingFor("nothing in particular")).toEqual([]);
  });
});
