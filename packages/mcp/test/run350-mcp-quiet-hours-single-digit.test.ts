import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";

describe("mcp-quiet-hours-single-digit", () => {
  test("mcp-quiet-hours-single-digit", () => {
    const host = { id: "ntwrk", name: "ntwrk" } as never;
    const res = checkArgs("set_availability", { quietHours: { start: "21:00", end: "9:00" } }, [], host);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.availability?.quietHours).toEqual({ start: "21:00", end: "09:00" });
    const bad = checkArgs("set_availability", { quietHours: { start: "25:00", end: "09:00" } }, [], host);
    expect(bad.ok).toBe(false);
  });
});
