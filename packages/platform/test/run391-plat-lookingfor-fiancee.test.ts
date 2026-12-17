import { describe, expect, test } from "vitest";
import { lookingFor } from "../src/apps.ts";

describe("plat-lookingfor-fiancee", () => {
  test("plat-lookingfor-fiancee", () => {
    expect(lookingFor("looking for a fiancee")).toContain("slop");
    expect(lookingFor("looking for fiancees")).toContain("slop");
    expect(lookingFor("nothing in particular")).toEqual([]);
  });
});
