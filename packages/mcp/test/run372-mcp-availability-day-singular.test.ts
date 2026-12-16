import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-availability-day-singular", () => {
  test("mcp-availability-day-singular", () => {
    const host = defaultApps().slop;
    const result = checkArgs("set_availability", { day: "monday", windows: ["evenings"] }, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.availability?.days).toEqual(["monday"]);
    const args = Object.freeze({ day: "monday", windows: ["evenings"] });
    const frozen = checkArgs("set_availability", args, ["slop"], host);
    expect(frozen.ok).toBe(true);
    expect(args.day).toBe("monday");
    expect("days" in args).toBe(false);
  });
});
