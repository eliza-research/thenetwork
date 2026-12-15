import { describe, expect, test } from "vitest";
import { inferSinglesActivityKind } from "../src/external-recs/events.ts";

describe("plat-events-negated-alcohol", () => {
  test("plat-events-negated-alcohol", () => {
    expect(inferSinglesActivityKind("no alcohol, coffee and conversation")).toBe("coffee");
    expect(inferSinglesActivityKind("wine-free social with coffee")).toBe("coffee");
    expect(inferSinglesActivityKind("wine tasting social")).toBe("wine_bar");
    expect(inferSinglesActivityKind("bar-free coffee social")).toBe("coffee"); expect(inferSinglesActivityKind("drinks-free coffee social")).toBe("coffee"); expect(inferSinglesActivityKind("no alcohol wine tasting social")).toBe("wine_bar");
  });
});
