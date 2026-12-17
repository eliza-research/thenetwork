import { describe, expect, test } from "vitest";
import { lookingFor } from "../src/apps.ts";

describe("plat-lookingfor-chums", () => {
  test("plat-lookingfor-chums", () => {
    expect(lookingFor("looking for chums")).toContain("friends");
    expect(lookingFor("looking for a chum")).toContain("friends");
    expect(lookingFor("nothing in particular")).toEqual([]);
    expect(lookingFor("weekend football teammates")).not.toContain("friends");
    expect(lookingFor("my Valorant squad teammates")).not.toContain("friends");
  });
});
