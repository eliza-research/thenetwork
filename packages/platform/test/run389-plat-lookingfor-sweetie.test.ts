import { describe, expect, test } from "vitest";
import { lookingFor } from "../src/apps.ts";

describe("plat-lookingfor-sweetie", () => {
  test("plat-lookingfor-sweetie", () => {
    expect(lookingFor("looking for a sweetie")).toContain("slop");
    expect(lookingFor("looking for sweeties")).toContain("slop");
    expect(lookingFor("nothing in particular")).toEqual([]);
  });
});
