import { describe, expect, test } from "vitest";
import { lookingFor } from "../src/apps.ts";

describe("plat-lookingfor-bachelor", () => {
  test("plat-lookingfor-bachelor", () => {
    expect(lookingFor("looking for a bachelor")).toContain("slop");
    expect(lookingFor("looking for bachelors")).toContain("slop");
    expect(lookingFor("nothing in particular")).toEqual([]);
  });
});
