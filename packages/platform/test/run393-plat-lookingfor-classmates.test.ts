import { describe, expect, test } from "vitest";
import { lookingFor } from "../src/apps.ts";

describe("plat-lookingfor-classmates", () => {
  test("plat-lookingfor-classmates", () => {
    expect(lookingFor("looking for classmates")).toContain("friends");
    expect(lookingFor("looking for a classmate")).toContain("friends");
    expect(lookingFor("nothing in particular")).toEqual([]);
  });
});
