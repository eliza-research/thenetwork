import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: Record<string, unknown>) => ({ type: "matching_switch", at: 0, payload }) as never;
describe("matching-switch state in event lines", () => {
  test("a malformed or missing state reads as unknown, not on or off", () => {
    expect(describeEvent(row({ on: {} })).text).toBe("Proactive matching: switch state unknown");
    expect(describeEvent(row({ on: "false" })).text).toBe("Proactive matching: switch state unknown");
    expect(describeEvent(row({})).text).toBe("Proactive matching: switch state unknown");
    expect(describeEvent(row({ on: {} })).severity).toBeUndefined();
  });
  test("recorded on and off still render", () => {
    expect(describeEvent(row({ on: true }))).toMatchObject({ text: "Proactive matching turned on", severity: "info" });
    expect(describeEvent(row({ on: false }))).toMatchObject({ text: "Proactive matching turned off", severity: "warn" });
  });
});
