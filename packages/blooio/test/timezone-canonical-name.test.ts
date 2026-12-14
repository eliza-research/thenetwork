import { describe, expect, test } from "vitest";
import { resolveTimeZone } from "../src/quiet-hours.ts";

describe("resolved time zone name", () => {
  test("case and alias spellings resolve to the canonical zone name", () => {
    expect(resolveTimeZone("america/new_york")).toBe("America/New_York");
    expect(resolveTimeZone("US/Eastern")).toBe("America/New_York");
    expect(resolveTimeZone("utc")).toBe("UTC");
  });

  test("canonical names and the city fallback are unchanged", () => {
    expect(resolveTimeZone("America/Chicago")).toBe("America/Chicago");
    expect(resolveTimeZone("Foo/Bar", "nyc")).toBe("America/New_York");
    expect(resolveTimeZone(undefined)).toBeNull();
  });
});
