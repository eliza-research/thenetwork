import { describe, expect, test } from "vitest";
import { extractTargetCity } from "../src/classify.ts";

describe("extractTargetCity three-word cities", () => {
  test("reads a three-word city whole", () => {
    expect(extractTargetCity("I just moved to San Luis Obispo")).toBe("San Luis Obispo");
    expect(extractTargetCity("I just moved to Palm Beach Gardens")).toBe("Palm Beach Gardens");
    expect(extractTargetCity("I just moved to Hilton Head Island")).toBe("Hilton Head Island");
    expect(extractTargetCity("I just moved to Salt Lake City")).toBe("Salt Lake City");
  });

  test("still reads a one- or two-word city as before", () => {
    expect(extractTargetCity("I just moved to Austin")).toBe("Austin");
    expect(extractTargetCity("I just moved to San Antonio")).toBe("San Antonio");
  });
});
