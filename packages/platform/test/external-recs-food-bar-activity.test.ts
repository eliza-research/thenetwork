import { describe, expect, test } from "vitest";
import { eventPassesRedLines, inferEventActivityKind } from "../src/external-recs/events.ts";

describe("inferEventActivityKind food and tea bars", () => {
  test("a tea, smoothie, salad, or ramen bar is not an alcohol bar", () => {
    expect(inferEventActivityKind("Singles tea bar social")).toBe("coffee");
    expect(inferEventActivityKind("Smoothie bar meetup")).toBe("coffee");
    expect(inferEventActivityKind("Salad-bar lunch singles")).toBe("coffee");
    expect(inferEventActivityKind("Ramen bar dinner for singles")).toBe("coffee");
  });

  test("a sober member is not screened out of a tea bar event", () => {
    expect(eventPassesRedLines(
      { title: "Singles Tea Bar Social", summary: "Meet over tea.", venue: "Juniper Tea Bar", startsAt: undefined },
      { strictSober: true },
    )).toBe(true);
  });

  test("a real bar, pub, or tea bar serving wine is still alcohol", () => {
    expect(inferEventActivityKind("Singles night at the bar")).toBe("bar");
    expect(inferEventActivityKind("Pub social for singles")).toBe("bar");
    expect(inferEventActivityKind("Tea bar with wine pairings")).toBe("drinks");
  });
});
