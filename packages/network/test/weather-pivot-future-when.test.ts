import { describe, expect, test } from "vitest";
import { formatWeatherPivot } from "../src/copy.ts";

describe("formatWeatherPivot postpone wording", () => {
  test("a named future day is not called today's session", () => {
    const text = formatWeatherPivot("chess", { when: "Friday" });
    expect(text).toContain("chess Friday");
    expect(text).toContain("postpone it");
    expect(text).not.toContain("today");
  });
  test("without a named day the today wording is unchanged", () => {
    const text = formatWeatherPivot("chess");
    expect(text).toContain("postpone today's session");
  });
});
