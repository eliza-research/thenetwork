import { describe, expect, test } from "vitest";
import { lookingFor } from "../src/apps.ts";

describe("plat-lookingfor-singles", () => {
  test("plat-lookingfor-singles", () => {
    expect(lookingFor("looking for singles")).toContain("slop");
    expect(lookingFor("looking for a single")).toContain("slop");
    expect(lookingFor("nothing in particular")).toEqual([]);
  });
});
