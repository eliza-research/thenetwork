import { describe, expect, test } from "vitest";
import { formatWeatherPivot } from "../src/copy.ts";

describe("formatWeatherPivot whitespace opts", () => {
  test("a whitespace-only indoor backup postpones instead of naming an empty venue", () => {
    const text = formatWeatherPivot("chess", { indoorBackup: " ", originalVenue: " ", address: " ", when: " " });
    expect(text).toContain("postpone");
    expect(text).not.toContain("indoors to");
    expect(text).not.toContain("()");
  });
  test("a real indoor backup still moves the meetup indoors", () => {
    const text = formatWeatherPivot("chess", { indoorBackup: "Library", when: "Friday", address: "1 Main St" });
    expect(text).toContain("indoors to Library (1 Main St)");
  });
});
