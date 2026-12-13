import { describe, expect, test } from "vitest";
import { isBareNoText } from "../src/inbound-classifier.ts";

describe("bare no tails", () => {
  test("cant and not-for-me tails read as bare no", () => {
    expect(isBareNoText("nope, can't")).toBe(true);
    expect(isBareNoText("nah, not for me")).toBe(true);
    expect(isBareNoText("nope, not today")).toBe(true);
    expect(isBareNoText("nope, can't wait")).toBe(false);
  });
});
