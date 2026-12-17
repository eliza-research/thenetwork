import { describe, expect, test } from "vitest";
import { lookingFor } from "../src/apps.ts";

describe("plat-lookingfor-confidants", () => {
  test("plat-lookingfor-confidants", () => {
    expect(lookingFor("looking for confidants")).toContain("friends");
    expect(lookingFor("looking for a confidant")).toContain("friends");
    expect(lookingFor("nothing in particular")).toEqual([]);
    expect(lookingFor("weekend football teammates")).not.toContain("friends");
    expect(lookingFor("my Valorant squad teammates")).not.toContain("friends");
  });
});
