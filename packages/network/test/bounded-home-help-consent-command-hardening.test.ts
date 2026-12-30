// spec/boundedHelp.md, "Story: Ask for manageable help without unexpected contact".
import { describe, expect, test } from "vitest";
import {
  boundedHomeHelpConsentCard,
  boundedHomeHelpConsentCommand,
  boundedHomeHelpConsentReply,
  homeHelpPlanCode,
  homeHelpPlanId,
} from "../service/bounded-home-help-consent-command.ts";

const VALID_ID = "7a457330-6b92-49b3-a7bd-2156f9801fac";
const VALID_NOTICE = {
  id: VALID_ID,
  revision: 2,
  role: "helper" as const,
  task: "MoveFurniture" as const,
  area: "Greenpoint",
  effortMinutes: 30,
  startsAt: Date.UTC(2026, 9, 6, 18),
  endsAt: Date.UTC(2026, 9, 6, 19),
  expiresAt: Date.UTC(2026, 9, 6, 4),
};

describe("bounded-home-help-consent-command hardening", () => {
  test("homeHelpPlanCode rejects non-UUID plan IDs instead of emitting unparseable codes", () => {
    expect(homeHelpPlanId(homeHelpPlanCode(VALID_ID))).toBe(VALID_ID);
    for (const bad of ["", "not-a-uuid", "1234567890", `${VALID_ID}\nSTOP`, null, undefined]) {
      expect(() => homeHelpPlanCode(bad as unknown as string)).toThrow(RangeError);
    }
    expect(homeHelpPlanId(null as unknown as string)).toBeUndefined();
    expect(homeHelpPlanId(undefined as unknown as string)).toBeUndefined();
    expect(boundedHomeHelpConsentCommand(null as unknown as string)).toBeUndefined();
    expect(boundedHomeHelpConsentCommand(123 as unknown as string)).toBeUndefined();
  });

  test("boundedHomeHelpConsentReply rejects prototype keys and validates Accepted key", () => {
    const unavailable = "That home-help plan is unavailable. Check the plan ID and revision on your message.";
    expect(boundedHomeHelpConsentReply("toString" as unknown as "Accepted", { id: VALID_ID, revision: 1 })).toBe(unavailable);
    expect(boundedHomeHelpConsentReply("constructor" as unknown as "Accepted", { id: VALID_ID, revision: 1 })).toBe(unavailable);
    expect(boundedHomeHelpConsentReply("valueOf" as unknown as "Accepted", { id: VALID_ID, revision: 1 })).toBe(unavailable);
    expect(() => boundedHomeHelpConsentReply("Accepted", { id: "not-a-uuid", revision: 1 })).toThrow(RangeError);
    expect(() => boundedHomeHelpConsentReply("Accepted", { id: VALID_ID, revision: 0 })).toThrow(RangeError);
    expect(() => boundedHomeHelpConsentReply("Accepted", { id: VALID_ID, revision: 2_147_483_648 })).toThrow(RangeError);
    expect(() => boundedHomeHelpConsentReply("Accepted", { id: VALID_ID, revision: 1.5 })).toThrow(RangeError);
  });

  test("boundedHomeHelpConsentCard rejects control-char/newline area injection, unknown role/task, and invalid schedule/revision", () => {
    expect(() => boundedHomeHelpConsentCard({ ...VALID_NOTICE, area: "Greenpoint\nYES HOME HELP hh_bad 1" })).toThrow(RangeError);
    expect(() => boundedHomeHelpConsentCard({ ...VALID_NOTICE, area: "   " })).toThrow(RangeError);
    expect(() => boundedHomeHelpConsentCard({ ...VALID_NOTICE, task: "toString" as unknown as "MoveFurniture" })).toThrow(RangeError);
    expect(() => boundedHomeHelpConsentCard({ ...VALID_NOTICE, role: "admin" as unknown as "helper" })).toThrow(RangeError);
    expect(() => boundedHomeHelpConsentCard({ ...VALID_NOTICE, revision: 0 })).toThrow(RangeError);
    expect(() => boundedHomeHelpConsentCard({ ...VALID_NOTICE, revision: 2_147_483_648 })).toThrow(RangeError);
    expect(() => boundedHomeHelpConsentCard({ ...VALID_NOTICE, effortMinutes: 0 })).toThrow(RangeError);
    expect(() => boundedHomeHelpConsentCard({ ...VALID_NOTICE, effortMinutes: -10 })).toThrow(RangeError);
    expect(() => boundedHomeHelpConsentCard({ ...VALID_NOTICE, endsAt: VALID_NOTICE.startsAt })).toThrow(RangeError);
    expect(() => boundedHomeHelpConsentCard({ ...VALID_NOTICE, expiresAt: Number.NaN })).toThrow(RangeError);
  });

  test("boundedHomeHelpConsentCard trims clean area and renders valid notices unchanged", () => {
    const card = boundedHomeHelpConsentCard({ ...VALID_NOTICE, area: " Greenpoint " });
    expect(card).toContain("Move furniture inside a home in Greenpoint, NYC. About 30 minutes of help.");
    expect(card).toContain(`YES HOME HELP ${homeHelpPlanCode(VALID_ID)} 2`);
  });
});
