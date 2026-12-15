import { describe, expect, test } from "vitest";
import { inferSinglesActivityKind } from "../src/external-recs/events.ts";

describe("plat-infer-activity-alcohol-free", () => {
  test("plat-infer-activity-alcohol-free", () => {
    expect(inferSinglesActivityKind("zero-proof cocktail night")).toBe("coffee");
    expect(inferSinglesActivityKind("alcohol-free bar social")).toBe("coffee");
    expect(inferSinglesActivityKind("cocktail night")).toBe("cocktail");
  });
});
