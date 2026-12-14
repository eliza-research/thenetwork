import { describe, expect, test } from "vitest";
import { mockServiceMatches, normalizeMockServiceTag } from "../src/state.ts";

describe("mock service tag separators", () => {
  test("space and dot spellings name the same service", () => {
    expect(normalizeMockServiceTag("meta ads")).toBe("meta_ads");
    expect(normalizeMockServiceTag("gmail.web")).toBe("gmail_web");
    expect(mockServiceMatches("meta ads", "meta_ads")).toBe(true);
    expect(mockServiceMatches("corp treasury", "corp_treasury")).toBe(true);
    expect(mockServiceMatches("meta ads", "google_ads")).toBe(false);
  });
});
