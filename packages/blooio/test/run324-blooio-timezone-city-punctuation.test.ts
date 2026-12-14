import { describe, expect, test } from "vitest";
import { resolveTimeZone } from "../src/quiet-hours.ts";

describe("blooio-timezone-city-punctuation", () => {
  test("blooio-timezone-city-punctuation", () => {
    expect(resolveTimeZone(undefined, "Chicago.")).toBe("America/Chicago"); expect(resolveTimeZone(undefined, "Miami,")).toBe("America/New_York");
    expect(resolveTimeZone(undefined, "chicago")).toBe("America/Chicago"); expect(resolveTimeZone(undefined, "nowhereville")).toBeNull();
  });
});
