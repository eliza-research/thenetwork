import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-availability-note-singular", () => {
  test("mcp-availability-note-singular", () => {
    const host = defaultApps().slop;
    const result = checkArgs("set_availability", { days: ["monday"], note: "evenings only" }, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.availability?.notes).toBe("evenings only");
  });
});
