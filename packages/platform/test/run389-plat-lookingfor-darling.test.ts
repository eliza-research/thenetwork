import { describe, expect, test } from "vitest";
import { lookingFor } from "../src/apps.ts";

describe("plat-lookingfor-darling", () => {
  test("plat-lookingfor-darling", () => {
    expect(lookingFor("looking for a darling")).toContain("slop");
    expect(lookingFor("looking for darlings")).toContain("slop");
    expect(lookingFor("nothing in particular")).toEqual([]);
  });
});
