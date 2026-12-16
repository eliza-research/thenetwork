import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-lookingfor-investors", () => {
  test("plat-lookingfor-investors", () => {
    expect(lookingFor("looking for investors")).toContain("peon");
    expect(lookingFor("nothing in particular")).toEqual([]);
  });
});
