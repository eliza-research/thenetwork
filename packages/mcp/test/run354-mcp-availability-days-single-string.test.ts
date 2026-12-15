import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-availability-days-single-string", () => {
  test("mcp-availability-days-single-string", () => {
    const host = defaultApps().ntwrk;
    const result = checkArgs("set_availability", { days: "monday" }, ["ntwrk"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.availability?.days).toEqual(["monday"]);
  });
});
