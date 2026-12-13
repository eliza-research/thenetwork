import { describe, expect, test } from "vitest";
import { boundedHomeHelpCommand } from "../service/bounded-home-help-intake.ts";

describe("home-help intake hyphenated choices", () => {
  test("move-furniture and service-unavailable read like the spaced choices", () => {
    expect(boundedHomeHelpCommand("SUBMIT HOME HELP | move-furniture | Greenpoint | 2026-10-10T19:00Z | 2026-10-10T20:00Z | 30 | service-unavailable"))
      .toMatchObject({ kind: "submit", draft: { task: "MoveFurniture", alternative: "ServiceUnavailable" } });
    expect(boundedHomeHelpCommand("SUBMIT HOME HELP | carry-boxes | Greenpoint | 2026-10-10T19:00Z | 2026-10-10T20:00Z | 30 | no-suitable-service"))
      .toMatchObject({ kind: "submit", draft: { task: "CarryBoxes", alternative: "NoSuitableService" } });
    expect(boundedHomeHelpCommand("SUBMIT HOME HELP | paint-walls | Greenpoint | 2026-10-10T19:00Z | 2026-10-10T20:00Z | 30 | service unavailable"))
      .toEqual({ kind: "invalid" });
  });
});
