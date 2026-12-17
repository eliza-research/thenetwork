import { describe, expect, test } from "vitest";
import { lookingFor } from "../src/apps.ts";

describe("plat-lookingfor-contractors", () => {
  test("plat-lookingfor-contractors", () => {
    expect(lookingFor("looking for contractors")).toContain("peon");
    expect(lookingFor("looking for a contractor")).toContain("peon");
    expect(lookingFor("nothing in particular")).toEqual([]);
  });
});
