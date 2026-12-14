import { describe, expect, test } from "vitest";
import { reasonCategories } from "../src/relayClefFit.ts";

describe("reason-category-case-padding", () => {
  test("reason-category-case-padding", () => {
    expect(reasonCategories([" Scam: x"]).has("scam")).toBe(true);
    expect(reasonCategories(["SCAM"]).has("scam")).toBe(true);
    expect(reasonCategories(["clef: SCAM"]).has("scam")).toBe(true);
    expect(reasonCategories(["scam: x"]).has("scam")).toBe(true);
    expect(reasonCategories(["weather"]).size).toBe(0);
  });
});
