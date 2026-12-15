import { describe, expect, test } from "vitest";
import { defaultApps } from "../src/apps.ts";
import { checkArgs } from "../src/tools.ts";

describe("mcp-redlines-mode-case", () => {
  test("mcp-redlines-mode-case", () => {
    const host = defaultApps().ntwrk;
    const result = checkArgs("set_red_lines", { redLines: ["vegan"], mode: " Replace " }, ["ntwrk"], host);
    expect(result.ok).toBe(true); if (result.ok) expect(result.redLines).toMatchObject({ redLines: ["vegan"], mode: "replace" });
    expect(checkArgs("set_red_lines", { redLines: ["vegan"], mode: "bogus" }, ["ntwrk"], host).ok).toBe(false);
  });
});
