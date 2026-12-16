import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-lookingfor-collaborators", () => {
  test("plat-lookingfor-collaborators", () => {
    expect(lookingFor("looking for collaborators")).toContain("peon");
    expect(lookingFor("nothing in particular")).toEqual([]);
  });
});
