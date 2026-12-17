import { describe, expect, test } from "vitest";
import { lookingFor } from "../src/apps.ts";

describe("plat-lookingfor-homies", () => {
  test("plat-lookingfor-homies", () => {
    expect(lookingFor("looking for homies")).toContain("friends");
    expect(lookingFor("looking for a homie")).toContain("friends");
    expect(lookingFor("nothing in particular")).toEqual([]);
  });
});
