import { describe, expect, test } from "vitest";
import { lookingForDomains } from "../src/apps.ts";

describe("plat-lookingfor-meet-people", () => {
  test("plat-lookingfor-meet-people", () => {
    expect(lookingForDomains("I want to meet people")).toContain("friendship");
  });
});
