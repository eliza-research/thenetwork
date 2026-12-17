import { describe, expect, test } from "vitest";
import { lookingFor } from "../src/apps.ts";

describe("plat-lookingfor-colleagues", () => {
  test("plat-lookingfor-colleagues", () => {
    expect(lookingFor("looking for colleagues")).toContain("peon");
    expect(lookingFor("looking for a colleague")).toContain("peon");
    expect(lookingFor("nothing in particular")).toEqual([]);
  });
});
