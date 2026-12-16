import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-lookingfor-mentorship", () => {
  test("plat-lookingfor-mentorship", () => {
    expect(lookingFor("looking for mentorship")).toContain("peon");
    expect(lookingFor("nothing in particular")).toEqual([]);
  });
});
