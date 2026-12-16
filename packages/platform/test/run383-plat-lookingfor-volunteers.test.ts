import { describe, expect, test } from "vitest";
import { lookingFor } from "../src/apps.ts";

describe("plat-lookingfor-volunteers", () => {
  test("plat-lookingfor-volunteers", () => {
    expect(lookingFor("looking for volunteers")).toContain("friends");
    expect(lookingFor("looking for a volunteer")).toContain("friends");
    expect(lookingFor("nothing in particular")).toEqual([]);
  });
});
