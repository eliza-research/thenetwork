import { describe, expect, test } from "vitest";
import { lookingFor } from "../src/apps.ts";

describe("plat-lookingfor-playmates", () => {
  test("plat-lookingfor-playmates", () => {
    expect(lookingFor("looking for playmates")).toContain("friends");
    expect(lookingFor("looking for a playmate")).toContain("friends");
    expect(lookingFor("nothing in particular")).toEqual([]);
  });
});
