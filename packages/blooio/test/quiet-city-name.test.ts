import { describe, expect, test } from "vitest";
import { resolveTimeZone } from "../src/quiet-hours.ts";
describe("resolveTimeZone city names", () => {
  test("spelled-out launch city names resolve", () => {
    expect(resolveTimeZone(undefined, "New York")).toBe("America/New_York");
    expect(resolveTimeZone(undefined, "San Francisco")).toBe("America/Los_Angeles");
    expect(resolveTimeZone(undefined, "Los Angeles")).toBe("America/Los_Angeles");
    expect(resolveTimeZone(undefined, "Atlantis")).toBeNull();
  });
});
