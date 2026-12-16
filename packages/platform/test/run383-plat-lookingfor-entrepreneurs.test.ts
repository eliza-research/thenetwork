import { describe, expect, test } from "vitest";
import { lookingFor } from "../src/apps.ts";

describe("plat-lookingfor-entrepreneurs", () => {
  test("plat-lookingfor-entrepreneurs", () => {
    expect(lookingFor("looking for entrepreneurs")).toContain("peon");
    expect(lookingFor("looking for an entrepreneur")).toContain("peon");
    expect(lookingFor("nothing in particular")).toEqual([]);
  });
});
