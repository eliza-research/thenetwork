import { describe, expect, test } from "vitest";
import { lookingForDomains } from "../src/apps.ts";

describe("plat-lookingfor-meet-people", () => {
  test("plat-lookingfor-meet-people", () => {
    expect(lookingForDomains("I want to meet people")).toContain("friendship");
    expect(lookingForDomains("looking to meet people for dating")).toEqual(["dating"]);
    expect(lookingForDomains("looking to meet people for work")).toEqual(["business"]);
    expect(lookingForDomains("I want to meet people")).toEqual(["friendship"]);
  });
});
