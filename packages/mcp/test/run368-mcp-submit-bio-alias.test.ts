import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-submit-bio-alias", () => {
  test("mcp-submit-bio-alias", () => {
    const host = defaultApps().slop;
    const result = checkArgs("submit_profile", { bio: "I like quiet weekends and long walks." }, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.about).toBe("I like quiet weekends and long walks.");
  });
});
