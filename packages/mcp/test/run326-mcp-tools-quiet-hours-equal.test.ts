import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";

describe("mcp-tools-quiet-hours-equal", () => {
  test("mcp-tools-quiet-hours-equal", () => {
    const host = { id: "ntwrk", name: "Network" } as never; expect(checkArgs("set_availability", { quietHours: { start: "22:00", end: "22:00" } }, [], host).ok).toBe(false);
    const host2 = { id: "ntwrk", name: "Network" } as never; expect(checkArgs("set_availability", { quietHours: { start: "22:00", end: "07:00" } }, [], host2).ok).toBe(true);
  });
});
