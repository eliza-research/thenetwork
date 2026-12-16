import { describe, expect, test } from "vitest";
import { lookingFor, lookingForDomains } from "../src/apps.ts";

describe("plat-lookingfor-companionship", () => {
  test("plat-lookingfor-companionship", () => {
    expect(lookingFor("looking for companionship")).toContain("friends");
    expect(lookingForDomains("looking for companionship and romance")).toContain("friendship");
    expect(lookingForDomains("looking for companionship and romance")).toContain("dating");
    expect(lookingFor("nothing in particular")).toEqual([]);
  });
});
