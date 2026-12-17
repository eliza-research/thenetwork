import { describe, expect, test } from "vitest";
import { lookingFor } from "../src/apps.ts";

describe("plat-lookingfor-recruiters", () => {
  test("plat-lookingfor-recruiters", () => {
    expect(lookingFor("looking for recruiters")).toContain("peon");
    expect(lookingFor("looking for a recruiter")).toContain("peon");
    expect(lookingFor("nothing in particular")).toEqual([]);
  });
});
