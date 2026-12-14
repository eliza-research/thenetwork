import { describe, expect, test } from "vitest";
import { ROMANCE_FRAMING } from "../src/packs/friendship/copy.ts";

describe("engine-romance-framing-plurals", () => {
  test("engine-romance-framing-plurals", () => {
    expect(ROMANCE_FRAMING.test("meet your crushes")).toBe(true); expect(ROMANCE_FRAMING.test("find soulmates nearby")).toBe(true); expect(ROMANCE_FRAMING.test("romances blossom")).toBe(true);
    expect(ROMANCE_FRAMING.test("update your profile")).toBe(false); expect(ROMANCE_FRAMING.test("a date")).toBe(true);
  });
});
