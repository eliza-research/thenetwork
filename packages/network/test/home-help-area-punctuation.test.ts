import { describe, expect, test } from "vitest";
import { boundedHomeHelpCommand } from "../service/bounded-home-help-intake.ts";

const submit = (area: string) => boundedHomeHelpCommand(`SUBMIT HOME HELP | move furniture | ${area} | 2026-10-10T19:00Z | 2026-10-10T20:00Z | 30 | service unavailable`);

describe("home-help intake area punctuation", () => {
  test("a neighborhood typed without its period, hyphen or apostrophe still reads as that area", () => {
    expect(submit("St George")).toMatchObject({ kind: "submit", draft: { area: "St. George" } });
    expect(submit("Bed Stuy")).toMatchObject({ kind: "submit", draft: { area: "Bed-Stuy" } });
    expect(submit("Hells Kitchen")).toMatchObject({ kind: "submit", draft: { area: "Hell's Kitchen" } });
    expect(submit("Greenpoint")).toMatchObject({ kind: "submit", draft: { area: "Greenpoint" } });
    expect(submit("Nowhere")).toEqual({ kind: "invalid" });
  });
});
