import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";

describe("mcp-tools-availability-duplicate-days", () => {
  test("mcp-tools-availability-duplicate-days", () => {
    const host = { id: "ntwrk", name: "ntwrk" } as never; const res = checkArgs("set_availability", { days: ["Tue", "tue", " TUE "] }, [], host); expect(res.ok).toBe(true); if (res.ok) expect(res.availability?.days).toEqual(["Tue"]);
    const host2 = { id: "ntwrk", name: "ntwrk" } as never; const res2 = checkArgs("set_availability", { days: ["Tue", "Thu"] }, [], host2); expect(res2.ok).toBe(true); if (res2.ok) expect(res2.availability?.days).toEqual(["Tue", "Thu"]);
  });
});
