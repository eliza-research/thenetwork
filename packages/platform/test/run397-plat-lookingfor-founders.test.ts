import { describe, expect, test } from "vitest";
import { lookingFor } from "../src/apps.ts";

describe("plat-lookingfor-founders", () => {
  test("plat-lookingfor-founders", () => {
    expect(lookingFor("looking for founders")).toContain("peon");
    expect(lookingFor("looking for a founder")).toContain("peon");
    expect(lookingFor("nothing in particular")).toEqual([]);
    expect(lookingFor("weekend football teammates")).not.toContain("peon");
    expect(lookingFor("my Valorant squad teammates")).not.toContain("peon");
  });
});
