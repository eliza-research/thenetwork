import { describe, expect, test } from "vitest";
import { captureSeed } from "../src/engineCapture.ts";

describe("captureSeed", () => {
  test("a string seed is hashed, not read as seed 1", () => {
    expect(captureSeed("run-a")).not.toBe(1);
    expect(captureSeed("run-a")).not.toBe(captureSeed("run-b"));
    expect(captureSeed("run-a")).toBe(captureSeed("run-a"));
  });

  test("a numeric seed passes through and no seed stays 1", () => {
    expect(captureSeed(42)).toBe(42);
    expect(captureSeed(0)).toBe(0);
    expect(captureSeed(undefined)).toBe(1);
  });
});
