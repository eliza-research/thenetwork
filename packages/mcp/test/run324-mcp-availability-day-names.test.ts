import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-availability-day-names", () => {
  test("mcp-availability-day-names", () => {
    const host = defaultApps().ntwrk; expect(checkArgs("set_availability", { days: ["funday"] }, [], host).ok).toBe(false); expect(checkArgs("set_availability", { days: ["Mon", "tuesday", "mon"] }, [], host)).toMatchObject({ ok: true, availability: { days: ["Mon", "tuesday"] } });
    expect(checkArgs("set_availability", { days: ["saturday"] }, [], host).ok).toBe(true);
  });
});
