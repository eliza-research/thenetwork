import { describe, expect, test } from "vitest";
import { isKnownZip, normalizeZip } from "../src/packs/dating/zips.ts";

describe("normalizeZip ZIP+4 boundary", () => {
  test.each([
    ["10025", "10025"],
    ["zip 10025", "10025"],
    ["10025-1234", "10025"],
    ["zip 10025-1234 please", "10025"],
  ])("reads %j as %j", (text, expected) => {
    expect(normalizeZip(text)).toBe(expected);
  });

  test.each([
    "10025-12345",
    "10025-123",
    "10025-1234-5",
    "10025-10027",
  ])("does not truncate malformed ZIP+4 text %j", (text) => {
    expect(normalizeZip(text)).toBeUndefined();
    expect(isKnownZip(text)).toBe(false);
  });
});
