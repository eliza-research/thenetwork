import { describe, expect, test } from "vitest";
import { lookingFor } from "../src/apps.ts";

describe("plat-lookingfor-freelancers", () => {
  test("plat-lookingfor-freelancers", () => {
    expect(lookingFor("looking for freelancers")).toContain("peon");
    expect(lookingFor("looking for a freelancer")).toContain("peon");
    expect(lookingFor("nothing in particular")).toEqual([]);
  });
});
