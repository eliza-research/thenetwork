import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-availability-window-singular", () => {
  test("mcp-availability-window-singular", () => {
    const host = defaultApps().slop;
    const result = checkArgs("set_availability", { days: ["monday"], window: "evenings" }, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.availability?.windows).toEqual(["evenings"]);
  });
});
