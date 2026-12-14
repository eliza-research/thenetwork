import { describe, expect, test } from "vitest";
import { isValidTimeZone } from "../src/quiet-hours.ts";

describe("blooio-timezone-padded", () => {
  test("blooio-timezone-padded", () => {
    expect(isValidTimeZone(" UTC ")).toBe(true);
    expect(isValidTimeZone("  ")).toBe(false);
  });
});
