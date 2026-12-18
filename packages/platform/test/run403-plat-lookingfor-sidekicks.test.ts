import { describe, expect, test } from "vitest";
import { lookingFor } from "../src/apps.ts";

describe("plat-lookingfor-sidekicks", () => {
  test("plat-lookingfor-sidekicks", () => {
    expect(lookingFor("looking for sidekicks")).toContain("friendship");
    expect(lookingFor("looking for a sidekick")).toContain("friendship");
    expect(lookingFor("nothing in particular")).toEqual([]);
    expect(lookingFor("weekend football teammates")).not.toContain("friendship");
    expect(lookingFor("my Valorant squad teammates")).not.toContain("friendship");
  });
});
