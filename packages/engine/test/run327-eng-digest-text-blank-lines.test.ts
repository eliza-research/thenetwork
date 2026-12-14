import { describe, expect, test } from "vitest";
import { digestText } from "../src/attention.ts";

describe("eng-digest-text-blank-lines", () => {
  test("eng-digest-text-blank-lines", () => {
    expect(digestText(["", " Coffee "])).toBe("Coffee"); expect(digestText(["", "Coffee", "Walk"])).toContain("Two things"); expect(() => digestText([" ", ""])).toThrow();
    expect(digestText(["Coffee", "Walk"])).toContain("1. Coffee");
  });
});
