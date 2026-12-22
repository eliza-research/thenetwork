import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (venue: unknown) => ({ type: "venue", at: 0, payload: { venue } }) as never;
describe("blank venue in event lines", () => {
  test("a blank or missing venue is stated as unspecified, not as a blank or undefined", () => {
    expect(describeEvent(row("   ")).text).toBe("Venue: unspecified");
    expect(describeEvent(row(undefined)).text).toBe("Venue: unspecified");
  });
  test("a named venue is stated trimmed", () => {
    expect(describeEvent(row("  Central Park  ")).text).toBe("Venue: Central Park");
  });
});
