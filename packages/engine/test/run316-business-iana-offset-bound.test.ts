import { describe, expect, test } from "vitest";
import { ianaUtcOffsetHours } from "../src/packs/business/rules.ts";

describe("business-iana-offset-bound", () => {
  test("business-iana-offset-bound", () => {
    expect(ianaUtcOffsetHours("UTC+14:30")).toBeUndefined();
    expect(ianaUtcOffsetHours("UTC+14")).toBe(14);
    expect(ianaUtcOffsetHours("UTC+5:30")).toBe(5.5);
  });
});
