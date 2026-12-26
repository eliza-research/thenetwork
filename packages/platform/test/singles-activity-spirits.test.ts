import { describe, expect, it } from "vitest";
import { eventPassesRedLines, inferSinglesActivityKind } from "../src/external-recs/events.ts";

describe("inferSinglesActivityKind spirits tastings", () => {
  it("reads a spirits tasting as a drinks event, not coffee", () => {
    expect(inferSinglesActivityKind("Whiskey tasting night")).toBe("drinks");
    expect(inferSinglesActivityKind("Tequila tasting social")).toBe("drinks");
    expect(inferSinglesActivityKind("Gin tasting for singles")).toBe("drinks");
    expect(eventPassesRedLines(
      { title: "Whiskey tasting", summary: "", startsAt: undefined },
      { strictSober: true } as never,
    )).toBe(false);
  });
  it("keeps sober tastings and known kinds as they are", () => {
    expect(inferSinglesActivityKind("Coffee tasting morning")).toBe("coffee");
    expect(inferSinglesActivityKind("Wine tasting evening")).toBe("wine_bar");
    expect(inferSinglesActivityKind("Book club social")).toBe("coffee");
  });
});
