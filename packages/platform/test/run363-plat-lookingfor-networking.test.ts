import { describe, expect, test } from "vitest";
import { lookingForDomains } from "../src/apps.ts";

describe("plat-lookingfor-networking", () => {
  test("plat-lookingfor-networking", () => {
    expect(lookingForDomains("I want networking")).toContain("business");
  });
});
