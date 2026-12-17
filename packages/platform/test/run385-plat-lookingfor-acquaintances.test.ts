import { describe, expect, test } from "vitest";
import { lookingFor } from "../src/apps.ts";

describe("plat-lookingfor-acquaintances", () => {
  test("plat-lookingfor-acquaintances", () => {
    expect(lookingFor("looking for acquaintances")).toContain("friends");
    expect(lookingFor("looking for an acquaintance")).toContain("friends");
    expect(lookingFor("nothing in particular")).toEqual([]);
  });
});
