import { describe, expect, test } from "vitest";
import { boundedHomeHelpCommand } from "../service/bounded-home-help-intake.ts";

const submit = (minutes: string) => boundedHomeHelpCommand(`SUBMIT HOME HELP | move furniture | Greenpoint | 2026-10-10T19:00Z | 2026-10-10T20:00Z | ${minutes} | service unavailable`);

describe("home-help intake effort unit", () => {
  test("a whole-minutes field with its unit still reads as that many minutes", () => {
    expect(submit("30 minutes")).toMatchObject({ kind: "submit", draft: { effortMinutes: 30 } });
    expect(submit("45 mins")).toMatchObject({ kind: "submit", draft: { effortMinutes: 45 } });
    expect(submit("30")).toMatchObject({ kind: "submit", draft: { effortMinutes: 30 } });
    expect(submit("half an hour")).toEqual({ kind: "invalid" });
  });
});
