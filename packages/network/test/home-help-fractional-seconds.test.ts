import { describe, expect, test } from "vitest";
import { boundedHomeHelpCommand } from "../service/bounded-home-help-intake.ts";

describe("home-help intake fractional seconds", () => {
  test("an ISO instant copied with milliseconds still reads as that instant", () => {
    expect(boundedHomeHelpCommand("SUBMIT HOME HELP | move furniture | Greenpoint | 2026-10-10T19:00:00.500Z | 2026-10-10T20:00:00.000Z | 30 | service unavailable"))
      .toMatchObject({ kind: "submit", draft: { startsAt: Date.parse("2026-10-10T19:00:00.500Z") } });
    expect(boundedHomeHelpCommand("SUBMIT HOME HELP | move furniture | Greenpoint | 2026-10-10T19:00Z | 2026-10-10T20:00Z | 30 | service unavailable"))
      .toMatchObject({ kind: "submit" });
    expect(boundedHomeHelpCommand("SUBMIT HOME HELP | move furniture | Greenpoint | 2026-02-30T19:00:00.500Z | 2026-10-10T20:00Z | 30 | service unavailable"))
      .toEqual({ kind: "invalid" });
  });
});
