import { describe, expect, test } from "vitest";
import { lookingFor } from "../src/apps.ts";

describe("plat-lookingfor-lover", () => {
  test("plat-lookingfor-lover", () => {
    expect(lookingFor("looking for a lover")).toContain("slop");
    expect(lookingFor("looking for lovers")).toContain("slop");
    expect(lookingFor("nothing in particular")).toEqual([]);
  });
});
