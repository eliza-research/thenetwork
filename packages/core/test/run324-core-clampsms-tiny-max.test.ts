import { describe, expect, test } from "vitest";
import { clampSms } from "../src/smsCopy.ts";

describe("core-clampsms-tiny-max", () => {
  test("core-clampsms-tiny-max", () => {
    expect(clampSms("hello there friend", undefined, 2).length).toBeLessThanOrEqual(2);
    expect(clampSms("hello there friend", undefined, 10)).toBe("hello t...");
    expect(clampSms("short", undefined, 10)).toBe("short");
  });
});
