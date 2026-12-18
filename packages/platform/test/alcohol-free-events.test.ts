import { describe, expect, test } from "vitest";
import { eventPassesRedLines, inferSinglesActivityKind } from "../src/external-recs/events.ts";

describe("alcohol-free event activity", () => {
  test("qualified alcohol-free drinks are not alcohol activities", () => {
    expect(inferSinglesActivityKind("alcohol-free beer tasting")).toBe("coffee");
    expect(inferSinglesActivityKind("zero-proof cocktail night")).toBe("coffee");
    expect(inferSinglesActivityKind("non-alcoholic wine tasting")).toBe("coffee");
    expect(inferSinglesActivityKind("alcohol free drinks mixer")).toBe("coffee");
    expect(inferSinglesActivityKind("sober cocktail social")).toBe("coffee");
    expect(inferSinglesActivityKind("sober bar social")).toBe("coffee");
    expect(inferSinglesActivityKind("alcohol-free brewery tour")).toBe("coffee");
    expect(inferSinglesActivityKind("alcohol-free wine bar")).toBe("coffee");
    expect(eventPassesRedLines(
      { title: "Alcohol-free beer tasting", summary: "sober social", venue: "Community hall", startsAt: Date.UTC(2026, 0, 10, 18) },
      { strictSober: true },
    )).toBe(true);
  });

  test("unqualified alcohol venues and drinks keep their activity", () => {
    expect(inferSinglesActivityKind("craft beer night")).toBe("brewery");
    expect(inferSinglesActivityKind("wine tasting")).toBe("wine_bar");
    expect(inferSinglesActivityKind("alcohol-free options at a brewery")).toBe("brewery");
    expect(inferSinglesActivityKind("mocktail bar night")).toBe("coffee");
    expect(inferSinglesActivityKind("brewery tour")).toBe("brewery");
    expect(inferSinglesActivityKind("wine bar night")).toBe("wine_bar");
  });
});
