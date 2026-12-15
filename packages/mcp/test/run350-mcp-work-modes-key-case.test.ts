import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";

describe("mcp-work-modes-key-case", () => {
  test("mcp-work-modes-key-case", () => {
    const host = { id: "peon", name: "peon.biz" } as never;
    const res = checkArgs("manage_domains", { work_modes: { JobsSeeking: true } }, [], host);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.domains?.workModes).toEqual({ jobsSeeking: true });
    const bad = checkArgs("manage_domains", { work_modes: { banana: true } }, [], host);
    expect(bad.ok).toBe(false);
  });
});
