// spec/boundedHelp.md, "Story: Ask for manageable help without unexpected contact".
import { describe, expect, test } from "vitest";
import { HOUR } from "@thenetwork/core";
import { boundedHomeHelpCommand, boundedHomeHelpDraft } from "../service/bounded-home-help-intake.ts";

const NOW = Date.UTC(2026, 9, 5, 17, 0, 0);
const VALID_DETAILS = {
  task: "MoveFurniture" as const,
  area: "Greenpoint",
  startsAt: NOW + 48 * HOUR,
  endsAt: NOW + 50 * HOUR,
  effortMinutes: 30,
  alternative: "NoSuitableService" as const,
};

describe("bounded-home-help-intake hardening", () => {
  test("boundedHomeHelpCommand fails closed on non-string inputs instead of throwing TypeError", () => {
    for (const bad of [null, undefined, 123, {}]) {
      expect(boundedHomeHelpCommand(bad as unknown as string)).toBeUndefined();
    }
  });

  test("boundedHomeHelpCommand rejects ASCII control characters inside home-help commands", () => {
    expect(boundedHomeHelpCommand("OFFER HOME HELP\x00")).toEqual({ kind: "invalid" });
    expect(boundedHomeHelpCommand("SUBMIT HOME HELP | move furniture | Greenpoint | 2026-10-07T17:00Z | 2026-10-07T19:00Z | 30 | no suitable service\x1b")).toEqual({ kind: "invalid" });
  });

  test("boundedHomeHelpDraft fails closed on null/non-object details, negative previousExpiresAt, and overflowing or zero-truncating reviewSlaHours", () => {
    expect(boundedHomeHelpDraft(null as unknown as typeof VALID_DETAILS, NOW)).toBeUndefined();
    expect(boundedHomeHelpDraft(VALID_DETAILS, NOW, { previousExpiresAt: -1 })).toBeUndefined();
    expect(boundedHomeHelpDraft(VALID_DETAILS, NOW, { reviewSlaHours: 1e15 })).toBeUndefined();
    expect(boundedHomeHelpDraft(VALID_DETAILS, NOW, { reviewSlaHours: 1e-10 })).toBeUndefined();
  });

  test("boundedHomeHelpDraft still builds a valid draft for ordinary inputs", () => {
    const draft = boundedHomeHelpDraft(VALID_DETAILS, NOW);
    expect(draft).toBeDefined();
    expect(draft?.expiresAt).toBe(NOW + 12 * HOUR);
  });
});
