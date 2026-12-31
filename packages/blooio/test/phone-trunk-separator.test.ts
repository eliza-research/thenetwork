import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("phone trunk separator", () => {
  test("a hyphen or dot before the parenthesised trunk 0 still drops the trunk", () => {
    expect(toE164("+44-(0)20 7946 0958")).toBe("+442079460958");
    expect(toE164("+44.(0)20 7946 0958")).toBe("+442079460958");
    expect(normalizeAddress("0044-(0)20 7946 0958")).toBe("+442079460958");
    expect(toE164("+44 (0)20 7946 0958")).toBe("+442079460958");
  });

  test("a significant zero after an unlisted country code stays", () => {
    expect(toE164("+48-(0)12 345 6789")).toBe("+480123456789");
  });
});
