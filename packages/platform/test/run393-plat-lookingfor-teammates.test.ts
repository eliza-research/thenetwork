import { describe, expect, test } from "vitest";
import { lookingFor } from "../src/apps.ts";

describe("plat-lookingfor-teammates", () => {
  test("plat-lookingfor-teammates", () => {
    expect(lookingFor("looking for teammates")).toContain("peon");
    expect(lookingFor("looking for a teammate")).toContain("peon");
    expect(lookingFor("nothing in particular")).toEqual([]);
    expect(lookingFor("looking for teammates for weekend football")).not.toContain("peon");
    expect(lookingFor("looking for teammates for a Valorant squad")).not.toContain("peon");
    expect(lookingFor("looking for football teammates")).not.toContain("peon");
    expect(lookingFor("looking for teammates to build a startup")).toContain("peon");
  });
});
