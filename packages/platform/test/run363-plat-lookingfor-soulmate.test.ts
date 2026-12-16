import { describe, expect, test } from "vitest";
import { lookingForDomains } from "../src/apps.ts";

describe("plat-lookingfor-soulmate", () => {
  test("plat-lookingfor-soulmate", () => {
    expect(lookingForDomains("I want to find my soulmate")).toContain("dating");
  });
});
