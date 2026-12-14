import { describe, expect, test } from "vitest";
import { inferSinglesActivityKind } from "../src/external-recs/events.ts";

describe("inferSinglesActivityKind hyphenated names", () => {
  test("a hyphenated compound reads as the spaced activity", () => {
    expect(inferSinglesActivityKind("Wine-bar singles night")).toBe("wine_bar");
    expect(inferSinglesActivityKind("Happy-hour mixer")).toBe("drinks");
    expect(inferSinglesActivityKind("Live-music social")).toBe("live_music");
    expect(inferSinglesActivityKind("Run-club meetup")).toBe("hike");
    expect(inferSinglesActivityKind("Beer-garden social")).toBe("brewery");
    expect(inferSinglesActivityKind("Stand-up comedy night")).toBe("comedy");
  });

  test("a non-alcoholic or juice-bar name is still not a bar activity", () => {
    expect(inferSinglesActivityKind("Juice-bar social")).toBe("coffee");
    expect(inferSinglesActivityKind("Non-alcoholic beer tasting")).toBe("coffee");
    expect(inferSinglesActivityKind("Coffee and conversation")).toBe("coffee");
    expect(inferSinglesActivityKind("Wine bar singles night")).toBe("wine_bar");
  });
});
